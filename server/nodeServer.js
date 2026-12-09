import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer, STATUS_CODES } from 'node:http';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import application from '../cloudflare/app.js';
import { GameRoomController } from '../cloudflare/gameRoom.js';
import { JobBrokerController } from '../cloudflare/jobBroker.js';
import { TrafficLimitsController } from '../cloudflare/trafficLimits.js';
import { createChallengeAudioCache } from './challengeAudio.js';
import { createDatabase } from './database.js';
import { createLlm } from './llm.js';
import { createJobHandlers } from './localWorkerJobs.js';
import { createNodePlatform } from './nodePlatform.js';
import { config as runtimeConfig, projectRoot } from './runtimeConfig.js';
import { requestSpeechAudio, speechCacheKey } from './speech.js';

const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav'
};
const audioRoute = /^\/media\/audio\/([a-f0-9]{64}\.(?:wav|mp3))$/;

function createLocalArchive(directory) {
  const db = new DatabaseSync(path.join(directory, 'archive.sqlite'));
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS games (
        id TEXT PRIMARY KEY, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        ended_at TEXT NOT NULL, rounds_played INTEGER NOT NULL,
        winner_id TEXT, winner_name TEXT
      );
      CREATE TABLE IF NOT EXISTS game_scores (
        game_id TEXT NOT NULL REFERENCES games(id), player_id TEXT NOT NULL,
        player_name TEXT NOT NULL, score INTEGER NOT NULL,
        team_id TEXT, team_name TEXT, is_owner INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (game_id, player_id)
      )
    `);
    const game = db.prepare(`
      INSERT INTO games (id, ended_at, rounds_played, winner_id, winner_name)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
    `);
    const score = db.prepare(`
      INSERT INTO game_scores (game_id, player_id, player_name, score, team_id, team_name, is_owner)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    return {
      enabled: true,
      async saveGameResult(result) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const inserted = game.run(result.resultId, result.endedAt, result.roundsPlayed,
            result.winner?.id || null, result.winner?.username || result.winner?.name || null);
          if (inserted.changes) {
            for (const player of result.players) {
              score.run(result.resultId, player.id, player.username, player.score,
                player.teamId, player.teamName, player.isOwner ? 1 : 0);
            }
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
      close: () => db.close()
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function byteRange(header, length) {
  if (!header || header.includes(',')) return undefined;
  const range = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!range || !length || (!range[1] && !range[2])) return null;
  const start = range[1] ? Number(range[1]) : Math.max(0, length - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(length - 1, Number(range[2])) : length - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= length) return null;
  return { start, end };
}

async function serveFile(request, root, relative, { immutable = false } = {}) {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
  const location = path.resolve(root, relative);
  if (!location.startsWith(`${root}${path.sep}`)) return new Response(null, { status: 404 });
  let asset;
  let info;
  try {
    asset = await fs.realpath(location);
    if (!asset.startsWith(`${root}${path.sep}`)) return new Response(null, { status: 404 });
    info = await fs.stat(asset);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return new Response(null, { status: 404 });
    throw error;
  }
  if (!info.isFile()) return new Response(null, { status: 404 });

  const range = byteRange(request.headers.get('Range'), info.size);
  if (range === null) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${info.size}` } });
  }
  const headers = {
    'Content-Type': types[path.extname(asset)] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'Content-Length': String(range ? range.end - range.start + 1 : info.size),
    'X-Content-Type-Options': 'nosniff'
  };
  if (range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${info.size}`;
  const body = request.method === 'GET' ? Readable.toWeb(createReadStream(asset, range)) : null;
  return new Response(body, { status: range ? 206 : 200, headers });
}

async function createDiskAudio(directory, openRouter) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await fs.realpath(directory);
  const pending = new Map();
  async function save(name, payload) {
    const target = path.join(root, name);
    try {
      await fs.access(target);
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const { buffer } = await requestSpeechAudio(openRouter, payload);
    const temporary = path.join(root, `${crypto.randomUUID()}.tmp`);
    try {
      await fs.writeFile(temporary, buffer, { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, target);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
  return {
    async prepareAudio(payload) {
      if (!openRouter?.apiKey || !openRouter.ttsModel) return '';
      const key = speechCacheKey(openRouter, payload);
      if (!key) return '';
      const name = crypto.createHash('sha256').update(key).digest('hex') + path.extname(key);
      if (!pending.has(name)) pending.set(name, save(name, payload).finally(() => pending.delete(name)));
      await pending.get(name);
      return `/media/audio/${name}`;
    },
    serve(request) {
      const match = audioRoute.exec(new URL(request.url).pathname);
      if (!match) return new Response(null, { status: 404 });
      return serveFile(request, root, match[1], { immutable: true });
    }
  };
}

function parseOrigin(publicBaseUrl) {
  if (!publicBaseUrl) return '';
  const url = new URL(publicBaseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || url.pathname !== '/') throw new Error('A valid public origin is required.');
  return url.origin;
}

function requestFromNode(incoming, publicOrigin, trustProxy) {
  const host = incoming.headers.host;
  if (!host || /[\s,/\\@?#]/.test(host) || !incoming.url?.startsWith('/') ||
      incoming.url.startsWith('//')) throw new Error('Invalid request target.');
  const origin = publicOrigin || new URL(`http://${host}`).origin;
  const url = new URL(origin + incoming.url);
  const headers = new Headers();
  for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
    headers.append(incoming.rawHeaders[index], incoming.rawHeaders[index + 1]);
  }
  const forwarded = String(incoming.headers['x-forwarded-for'] || '').split(',').at(-1).trim();
  const ip = trustProxy && isIP(forwarded) ? forwarded : incoming.socket.remoteAddress || 'local';
  headers.set('CF-Connecting-IP', ip);
  const method = incoming.method;
  const body = method === 'GET' || method === 'HEAD' ? undefined : Readable.toWeb(incoming);
  return new Request(url, { headers, method, body, duplex: body ? 'half' : undefined });
}

async function deliver(response, outgoing) {
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) await pipeline(Readable.fromWeb(response.body), outgoing);
  else outgoing.end();
}

function rejectUpgrade(socket, status) {
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export async function createNodeServer({
  config = runtimeConfig,
  handlers,
  dataDirectory = process.env.CAPTURE_QUEST_DATA_DIRECTORY ||
    path.join(os.homedir(), '.local/state/capture-quest/node'),
  assetDirectory = path.join(projectRoot, 'dist/public'),
  publicBaseUrl = process.env.CAPTURE_QUEST_PUBLIC_URL,
  host = process.env.CAPTURE_QUEST_HOST || '127.0.0.1',
  port = Number(process.env.CAPTURE_QUEST_PORT || 3000),
  trustProxy = process.env.CAPTURE_QUEST_TRUST_PROXY === '1',
  logger = console
} = {}) {
  const publicOrigin = parseOrigin(publicBaseUrl);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('The Node listen port is invalid.');
  await fs.mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  const assets = await fs.realpath(assetDirectory);
  let revision = 'node';
  let assetVersion = 'node';
  const manifest = path.join(path.dirname(assets), 'asset-manifest.json');
  try {
    assetVersion = JSON.parse(await fs.readFile(manifest, 'utf8')).version || assetVersion;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (process.env.CAPTURE_QUEST_REVISION) revision = process.env.CAPTURE_QUEST_REVISION;

  let database;
  let audio;
  let platform;
  try {
    if (!handlers) {
      if (config.mode === 'production' && !config.openRouter?.apiKey) {
        throw new Error('OPENROUTER_API_KEY is required for production.');
      }
      database = config.postgres?.nodes && config.postgres?.user
        ? await createDatabase(config, logger)
        : createLocalArchive(dataDirectory);
      audio = config.s3?.enabled
        ? createChallengeAudioCache(config)
        : await createDiskAudio(path.join(dataDirectory, 'audio'), config.openRouter);
      handlers = createJobHandlers({ database, audioCache: audio, llm: createLlm(config, logger) });
    }

    const env = {
      RUNTIME: 'node',
      PUBLIC_BASE_URL: publicOrigin,
      JOB_HANDLERS: handlers,
      ASSET_VERSION: assetVersion,
      DEPLOYMENT_SHA: revision,
      ASSETS: {
        fetch(request) {
          const pathname = new URL(request.url).pathname;
          let relative;
          try {
            relative = decodeURIComponent(pathname).slice(1) || 'index.html';
          } catch {
            return new Response(null, { status: 400 });
          }
          if (/[\\\u0000]/.test(relative) || relative.split('/').some((name) => name.startsWith('.'))) {
            return new Response(null, { status: 404 });
          }
          return serveFile(request, assets, relative);
        }
      }
    };
    platform = createNodePlatform({
      directory: path.join(dataDirectory, 'runtime'), env, logger,
      controllers: {
        ROOMS: (ctx, binding, socketPlatform) => new GameRoomController(ctx, binding, socketPlatform),
        BROKER: (ctx, binding) => new JobBrokerController(ctx, binding),
        LIMITS: (ctx, binding) => new TrafficLimitsController(ctx, binding)
      }
    });

    const dispatch = (request) => application.fetch(request, env, { serveAudio: audio?.serve });
    const webSockets = new WebSocketServer({ noServer: true, maxPayload: 540000 });
    const server = createServer({ headersTimeout: 15000, requestTimeout: 30000 }, async (incoming, outgoing) => {
      let request;
      try {
        request = requestFromNode(incoming, publicOrigin, trustProxy);
      } catch {
        outgoing.writeHead(400);
        outgoing.end();
        return;
      }
      try {
        await deliver(await dispatch(request), outgoing);
      } catch (error) {
        logger.warn(JSON.stringify({ event: 'node_request_failed', name: error?.name }));
        if (!outgoing.headersSent) {
          outgoing.writeHead(503);
          outgoing.end();
        }
      }
    });
    server.on('upgrade', async (incoming, socket, head) => {
      const upgrade = {};
      socket.on('error', () => socket.destroy());
      let status = 400;
      try {
        const request = requestFromNode(incoming, publicOrigin, trustProxy);
        if (!/^\/api\/games\/[^/]+\/ws$/.test(new URL(request.url).pathname)) {
          rejectUpgrade(socket, 404);
          return;
        }
        status = 503;
        const response = await platform.withUpgrade(upgrade, () => dispatch(request));
        await response.body?.cancel();
        if (response.ok && upgrade.pending && !socket.destroyed) {
          let connected = false;
          webSockets.handleUpgrade(incoming, socket, head, (ws) => {
            upgrade.pending.attach(ws);
            connected = true;
          });
          if (!connected) upgrade.pending.discard();
          return;
        }
        status = response.ok ? 426 : response.status;
      } catch (error) {
        logger.warn(JSON.stringify({ event: 'node_upgrade_failed', name: error?.name }));
      }
      upgrade.pending?.discard();
      if (!socket.destroyed) rejectUpgrade(socket, status);
    });

    let closing;
    return {
      server,
      listen: () => new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve(server.address());
        });
      }),
      close() {
        if (!closing) closing = (async () => {
          const stopped = server.listening
            ? new Promise((resolve) => server.close(resolve)) : Promise.resolve();
          for (const socket of webSockets.clients) socket.terminate();
          await Promise.all([stopped, new Promise((resolve) => webSockets.close(resolve))]);
          await platform.close();
          await database?.close();
        })();
        return closing;
      }
    };
  } catch (error) {
    await platform?.close();
    await database?.close();
    throw error;
  }
}

async function main() {
  const runtime = await createNodeServer();
  try {
    const address = await runtime.listen();
    console.info(JSON.stringify({ event: 'node_runtime_listening', address: address.address, port: address.port }));
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => runtime.close().catch(() => { process.exitCode = 1; }));
    }
  } catch (error) {
    await runtime.close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(JSON.stringify({ event: 'node_startup_failed',
      reason: error.code || error.name }));
    process.exitCode = 1;
  });
}
