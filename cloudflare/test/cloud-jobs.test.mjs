import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import sharp from 'sharp';

const source = fileURLToPath(new URL('../jobHandlers.js', import.meta.url));
const bundle = await build({
  entryPoints: [source], bundle: true, format: 'esm', platform: 'node',
  loader: { '.md': 'text' }, write: false
});
const { createCloudArchive, prepareCloudPhoto, serveCloudAudio } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('D1 archive keeps an existing result and its score set intact on a replay', async () => {
  const storage = new DatabaseSync(':memory:');
  try {
    const schema = await readFile(new URL('../migrations/0001_archive.sql', import.meta.url), 'utf8');
    storage.exec(schema);
    const db = {
      prepare(query) {
        return { bind: (...params) => () => storage.prepare(query).run(...params) };
      },
      async batch(statements) {
        storage.exec('BEGIN');
        try {
          const results = statements.map((run) => ({ success: true, row: run() }));
          storage.exec('COMMIT');
          return results;
        } catch (error) {
          storage.exec('ROLLBACK');
          throw error;
        }
      }
    };

    const archive = createCloudArchive(db);
    const result = {
      resultId: 'ABC123:stable',
      endedAt: '2026-12-09T19:30:00.000Z',
      roundsPlayed: 5,
      winner: { id: 'player-one', username: 'Name O’Neil' },
      players: [{
        id: 'player-one', username: 'Name O’Neil', score: 4,
        teamId: 'red', teamName: 'Red', isOwner: true
      }]
    };
    await archive.saveGameResult(result);
    await archive.saveGameResult({
      ...result, endedAt: '2026-12-09T19:50:00.000Z',
      players: [{ ...result.players[0], id: 'unrelated-player', score: 8 }]
    });
    const rows = storage.prepare('SELECT id, ended_at, winner_name FROM games').all();
    assert.deepEqual(rows.map((r) => ({ ...r })), [{
      id: result.resultId, ended_at: result.endedAt, winner_name: 'Name O’Neil'
    }]);
    const scores = storage.prepare('SELECT player_id, score, is_owner FROM game_scores').all();
    assert.deepEqual(scores.map((r) => ({ ...r })), [{
      player_id: 'player-one', score: 4, is_owner: 1
    }]);
  } finally {
    storage.close();
  }
});

test('Cloudflare re-encodes the image and strips metadata from the converter result', async () => {
  const jpeg = await sharp({
    create: { width: 3, height: 2, channels: 3, background: 'red' }
  }).jpeg().toBuffer();
  const comment = Buffer.from('private comment');
  const privateData = Buffer.concat([Buffer.from([0xff, 0xfe, 0, comment.length + 2]), comment]);
  const encoded = Buffer.concat([jpeg.subarray(0, 2), privateData, jpeg.subarray(2)]);
  const encodedUrl = `data:image/jpeg;base64,${encoded.toString('base64')}`;
  const images = {
    async info() { return { format: 'image/jpeg', width: 3, height: 2 }; },
    input() {
      return {
        transform: () => ({
          output: async () => ({
            response: () => new Response(encoded, { headers: { 'Content-Type': 'image/jpeg' } })
          })
        })
      };
    }
  };
  const result = await prepareCloudPhoto(images, encodedUrl);
  const photo = Buffer.from(result.split(',')[1], 'base64');
  assert(!photo.includes(comment));
  assert.equal((await sharp(photo).metadata()).width, 3);
});

test('R2 pronunciation delivers the requested byte range and only archive audio keys', async () => {
  const key = 'tts/provider-model/EN/example-0123456789ab.wav';
  const bytes = new TextEncoder().encode('123456');
  const metadata = { size: bytes.length, httpEtag: '"file"' };
  const calls = [];
  const env = {
    AUDIO: {
      async head(name) { calls.push(name); return metadata; },
      async get(name, { range }) {
        calls.push(name);
        return { ...metadata, body: bytes.slice(range.offset, range.offset + range.length) };
      }
    }
  };
  const response = await serveCloudAudio(new Request(
    `https://game.test/media/audio/${key}`, { headers: { Range: 'bytes=1-3' } }
  ), env);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-range'), 'bytes 1-3/6');
  assert.equal(await response.text(), '234');
  const invalid = await serveCloudAudio(new Request('https://game.test/media/audio/private.json'), env);
  assert.equal(invalid.status, 404);
  assert.deepEqual(calls, [key, key]);
});
