import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const alarmKey = 'alarm';
const filePattern = /^([a-zA-Z0-9_-]{1,128})\.sqlite$/;
const timerLimit = 2 ** 31 - 1;

function readAlarm(db) {
  const row = db.prepare('SELECT value FROM node_storage WHERE key = ?').get(alarmKey);
  return row ? Number(row.value) : null;
}

class LocalObject {
  constructor(filename, { pending, logger }) {
    this.db = new DatabaseSync(filename);
    try {
      this.db.exec('CREATE TABLE IF NOT EXISTS node_storage (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.pending = pending;
    this.logger = logger;
    this.sockets = new Set();
    this.tail = Promise.resolve();
    this.busy = false;
    this.stopping = false;
    this.timeout = null;

    const put = this.db.prepare(
      'INSERT INTO node_storage VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    );
    const lookup = this.db.prepare('SELECT value FROM node_storage WHERE key = ?');
    const remove = this.db.prepare('DELETE FROM node_storage WHERE key = ?');
    this.ctx = {
      storage: {
        sql: { exec: (query, ...args) => this.db.prepare(query).all(...args) },
        get: async (key) => {
          const row = lookup.get(`state:${key}`);
          return row ? JSON.parse(row.value) : undefined;
        },
        put: async (key, value) => { put.run(`state:${key}`, JSON.stringify(value)); },
        delete: async (key) => { remove.run(`state:${key}`); },
        setAlarm: async (when) => {
          put.run(alarmKey, String(when));
          if (!this.busy) this.arm();
        },
        deleteAlarm: async () => {
          remove.run(alarmKey);
          if (!this.busy) this.arm();
        }
      },
      blockConcurrencyWhile: (callback) => this.transaction(callback),
      getWebSockets: () => [...this.sockets],
      waitUntil: (work) => this.track(work),
      acceptWebSocket: (ws) => this.sockets.add(ws),
      setWebSocketAutoResponse() {}
    };
  }

  transaction(callback) {
    const result = this.tail.then(async () => {
      this.db.exec('BEGIN IMMEDIATE');
      this.busy = true;
      try {
        const value = await callback();
        this.db.exec('COMMIT');
        return value;
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      } finally {
        this.busy = false;
        this.arm();
      }
    });
    this.tail = result.catch(() => {});
    return result;
  }

  track(work) {
    const task = Promise.resolve(work).catch((error) => {
      this.logger.error(JSON.stringify({ event: 'node_background_failed', name: error?.name }));
    });
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task));
    return task;
  }

  arm() {
    clearTimeout(this.timeout);
    if (this.stopping || this.busy || !this.controller) return;
    const when = readAlarm(this.db);
    if (!Number.isFinite(when) || when === this.runningAlarm) return;
    this.timeout = setTimeout(() => this.track(this.runAlarm(when)),
      Math.min(timerLimit, Math.max(0, when - Date.now())));
    this.timeout.unref();
  }

  async runAlarm(when) {
    if (this.stopping) return;
    await this.tail;
    if (readAlarm(this.db) !== when || when > Date.now()) {
      this.arm();
      return;
    }

    // Suppress scheduling of the currently running alarm until it settles.
    this.runningAlarm = when;
    try {
      await this.controller.alarm();
      if (readAlarm(this.db) === when) await this.ctx.storage.deleteAlarm();
    } catch (error) {
      if (readAlarm(this.db) === when) await this.ctx.storage.setAlarm(Date.now() + 5000);
      throw error;
    } finally {
      this.runningAlarm = null;
      this.arm();
    }
  }

  stop() {
    this.stopping = true;
    clearTimeout(this.timeout);
    for (const socket of this.sockets) socket.terminate();
  }
}

function wrapSocket(attachment) {
  let identity = structuredClone(attachment);
  let socket;
  let closed;
  return {
    bind(ws) {
      socket = ws;
      if (closed) socket.close(...closed);
    },
    get readyState() { return socket?.readyState ?? 0; },
    deserializeAttachment: () => structuredClone(identity),
    serializeAttachment: (value) => { identity = structuredClone(value); },
    send: (message) => socket?.send(message),
    close(code, reason) {
      closed = [code, reason];
      socket?.close(code, reason);
    },
    terminate: () => socket?.terminate()
  };
}

export function createNodePlatform({ directory, controllers, env, logger = console }) {
  const upgrades = new AsyncLocalStorage();
  const objects = new Map();
  const pending = new Set();
  const restored = [];
  let stopping = false;

  const socketPlatform = {
    setAutoResponse() {},
    upgrade(ctx, _request, attachment) {
      const upgrade = upgrades.getStore();
      if (!upgrade) return new Response(null, { status: 426 });
      const actor = upgrade.actor;
      const wrapped = wrapSocket(attachment);
      ctx.acceptWebSocket(wrapped);
      upgrade.pending = {
        attach(ws) {
          wrapped.bind(ws);
          ws.on('message', (data, binary) => {
            if (!binary && data.toString() === 'ping') {
              ws.send('pong', () => {});
            } else {
              actor.track(actor.controller.webSocketMessage(wrapped, binary ? data : data.toString()));
            }
          });
          ws.once('close', () => {
            actor.sockets.delete(wrapped);
            actor.track(actor.controller.webSocketClose(wrapped));
          });
          ws.on('error', () => ws.terminate());
        },
        discard() {
          actor.sockets.delete(wrapped);
        }
      };
      // The Node HTTP server owns the underlying 101 response.
      return new Response(null);
    }
  };

  function objectFor(namespace, name) {
    if (stopping) throw new Error('The Node runtime is shutting down.');
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(name)) throw new Error('Invalid runtime object name.');
    const key = `${namespace}:${name}`;
    const cached = objects.get(key);
    if (cached) return cached;
    const filename = path.join(directory, namespace, `${name}.sqlite`);
    const actor = new LocalObject(filename, { logger, pending });
    try {
      actor.controller = controllers[namespace](actor.ctx, env, socketPlatform);
      objects.set(key, actor);
      actor.arm();
      return actor;
    } catch (error) {
      actor.db.close();
      throw error;
    }
  }

  for (const namespace of Object.keys(controllers)) {
    const folder = path.join(directory, namespace);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    env[namespace] = {
      getByName: (name) => ({
        fetch(input, options) {
          const actor = objectFor(namespace, name);
          const upgrade = upgrades.getStore();
          if (upgrade && namespace === 'ROOMS') upgrade.actor = actor;
          const request = input instanceof Request ? input : new Request(input, options);
          return actor.controller.fetch(request);
        }
      })
    };
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const match = entry.isFile() && filePattern.exec(entry.name);
      if (match) restored.push([namespace, match[1]]);
    }
  }

  for (const [namespace, name] of restored) {
    const filename = path.join(directory, namespace, `${name}.sqlite`);
    const db = new DatabaseSync(filename, { readOnly: true });
    let hasAlarm;
    try {
      const storage = db.prepare("SELECT name FROM sqlite_schema WHERE name = 'node_storage'").get();
      hasAlarm = Boolean(storage) && Number.isFinite(readAlarm(db));
    } finally {
      db.close();
    }
    if (hasAlarm) objectFor(namespace, name);
  }

  return {
    withUpgrade: (upgrade, work) => upgrades.run(upgrade, work),
    async close() {
      stopping = true;
      for (const actor of objects.values()) actor.stop();
      while (pending.size) await Promise.allSettled([...pending]);
      await Promise.allSettled([...objects.values()].map((actor) => actor.tail));
      for (const actor of objects.values()) actor.db.close();
      objects.clear();
    }
  };
}
