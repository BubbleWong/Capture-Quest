import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createNodeServer } from '../../server/nodeServer.js';
import { createHybridClient, requestJson, testPhoto } from '../hybrid-smoke.mjs';

test('native Node uses local room and result storage across a restart', { timeout: 30000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'capture-quest-node-'));
  const assets = path.join(directory, 'public');
  await fs.mkdir(assets);
  await fs.writeFile(path.join(assets, 'index.html'), '<title>Capture Quest</title>');
  let runtime;
  let client;

  async function start() {
    runtime = await createNodeServer({
      config: { mode: 'development', openRouter: { mockWhenMissingKey: true } },
      dataDirectory: path.join(directory, 'data'),
      assetDirectory: assets,
      port: 0
    });
    const { port } = await runtime.listen();
    return `http://127.0.0.1:${port}`;
  }

  try {
    let base = await start();
    const health = await requestJson(base, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.architecture, 'node');
    assert.equal(health.body.workerOnline, true);
    assert.match(await (await fetch(base)).text(), /Capture Quest/);

    const denied = await fetch(`${base}/api/games`, {
      method: 'POST', headers: { Origin: 'https://unexpected.test' }, body: '{}'
    });
    assert.equal(denied.status, 403);

    client = createHybridClient(base, 'node owner');
    const created = await client.action('create_game', { username: 'Node tester' });
    assert.equal(created.ok, true);
    await client.waitForState((state) => state.status === 'lobby');
    client.close();
    await runtime.close();

    base = await start();
    client = createHybridClient(base, 'resuming node owner');
    const resumed = await client.action('rejoin_game', {
      gameId: created.gameId, playerId: created.playerId, resumeToken: created.resumeToken
    });
    assert.equal(resumed.ok, true);
    await client.waitForState((state) => state.status === 'lobby');
    assert.equal((await client.action('start_game', { gameId: created.gameId })).ok, true);
    const state = await client.waitForState((current) => current.currentRound?.status === 'active', 8000);
    assert.equal((await client.action('submit_capture', {
      gameId: created.gameId, challengeId: state.currentRound.id, imageDataUrl: testPhoto
    })).ok, true);
    await client.waitForState((current) => current.roundsAwarded > 0, 8000);
    assert.equal((await client.action('end_game', { gameId: created.gameId })).ok, true);
    await client.waitForState((current) => current.archivalStatus === 'saved', 8000);

    const db = new DatabaseSync(path.join(directory, 'data/archive.sqlite'), { readOnly: true });
    try {
      const stored = db.prepare('SELECT id FROM games').all();
      assert.equal(stored.length, 1);
      assert(stored[0].id.startsWith(`${created.gameId}:`));
      assert.equal(db.prepare('SELECT COUNT(*) AS total FROM game_scores').get().total, 1);
    } finally {
      db.close();
    }
  } finally {
    client?.close();
    await runtime?.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
