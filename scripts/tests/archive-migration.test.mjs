import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { runArchiveMigration } from '../migrate-archive.mjs';

const schema = await readFile(new URL('../../cloudflare/migrations/0001_archive.sql', import.meta.url), 'utf8');

function sourceConnection(db) {
  return {
    async query(sql, params = []) {
      if (sql === 'SELECT current_database() AS name') return { rows: [{ name: 'capture_quest' }] };
      if (sql.startsWith('BEGIN')) {
        assert.equal(sql, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        db.exec('BEGIN');
        return { rows: [] };
      }
      if (sql.startsWith('SET LOCAL')) return { rows: [] };
      if (sql === 'COMMIT' || sql === 'ROLLBACK') {
        db.exec(sql);
        return { rows: [] };
      }
      if (sql.includes('information_schema.columns')) {
        assert.equal(params[0], 'public');
        const rows = db.prepare('SELECT name AS column_name FROM pragma_table_info(?)').all(params[1]);
        return { rows };
      }
      const native = sql
        .replaceAll('public.', '')
        .replaceAll(/::(?:text|integer)/g, '')
        .replaceAll(/\$\d+/g, '?');
      assert.match(native, /^SELECT /);
      return { rows: db.prepare(native).all(...params) };
    }
  };
}

test('historical migration pages by key, preserves values, and rejects a destination conflict', async () => {
  const origin = new DatabaseSync(':memory:');
  const target = new DatabaseSync(':memory:');
  try {
    origin.exec(schema.replace(',\n    ingest_nonce TEXT', ''));
    target.exec(schema);
    const create = origin.prepare(
      'INSERT INTO games (id, created_at, ended_at, winner_name) VALUES (?, ?, ?, ?)'
    );
    for (let i = 0; i < 103; i += 1) {
      create.run(String(i).padStart(3, '0'), '2026-10-30 07:10:30.184321+00', null, "O'Neil 玩家");
    }
    origin.prepare(
      'INSERT INTO game_scores (game_id, player_id, player_name, is_owner, team_id) VALUES (?, ?, ?, ?, ?)'
    ).run('102', 'player-id', '玩家', 1, null);
    const d1Query = async (sql, args) => target.prepare(sql).all(...(args ?? []));
    const source = sourceConnection(origin);
    const plan = await runArchiveMigration({ source, d1Query });
    assert.equal(plan.tables.games.missing, 103);
    assert.equal(target.prepare('SELECT COUNT(*) AS count FROM games').get().count, 0);
    await assert.rejects(runArchiveMigration({ source, d1Query, mode: 'verify' }), /missing/);

    const applied = await runArchiveMigration({ source, d1Query, mode: 'apply' });
    assert.equal(applied.fullyVerified, true);
    assert.equal(applied.applied.games.verifiedAfterWrite, 103);
    assert.equal(target.prepare('SELECT COUNT(*) AS count FROM games').get().count, 103);
    const stored = target.prepare('SELECT created_at, ended_at, winner_name FROM games WHERE id=?').get('102');
    assert.deepEqual({ ...stored }, {
      created_at: '2026-10-30T07:10:30.184321Z',
      ended_at: null,
      winner_name: "O'Neil 玩家"
    });
    assert.equal(target.prepare('SELECT is_owner FROM game_scores').get().is_owner, 1);
    assert.equal((await runArchiveMigration({ source, d1Query, mode: 'verify' })).fullyVerified, true);
    const replay = await runArchiveMigration({ source, d1Query, mode: 'apply' });
    assert.equal(replay.applied.games.verifiedAfterWrite, 0);

    target.exec("UPDATE game_scores SET player_name='different' WHERE game_id='102'");
    target.exec("DELETE FROM games WHERE id='000'");
    await assert.rejects(runArchiveMigration({ source, d1Query, mode: 'apply' }), /differs/);
    assert.equal(target.prepare("SELECT id FROM games WHERE id='000'").get(), undefined);
  } finally {
    origin.close();
    target.close();
  }
});
