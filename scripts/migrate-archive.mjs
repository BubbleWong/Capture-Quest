import { pathToFileURL } from 'node:url';
import { Client } from 'pg';
import { readLimitedJson } from '../server/localWorkerHttp.js';

const sourceDatabase = 'capture_quest';
const pageSize = 100;
const payloadLimit = 64 * 1024;
const resultLimit = 512 * 1024;

const archives = [
  {
    name: 'games',
    keys: ['id'],
    fields: ['id', 'created_at', 'ended_at', 'rounds_played', 'winner_id', 'winner_name']
  },
  {
    name: 'game_scores',
    keys: ['game_id', 'player_id'],
    fields: [
      'game_id', 'player_id', 'player_name', 'score', 'team_id',
      'team_name', 'is_owner', 'created_at'
    ]
  }
];

const timeFields = new Set(['created_at', 'ended_at']);
const numberFields = new Set(['rounds_played', 'score', 'is_owner']);
const nullableFields = new Set(['ended_at', 'winner_id', 'winner_name', 'team_id', 'team_name']);
const optionalSourceFields = new Set(['team_id', 'team_name']);

class MigrationError extends Error {}

function migrationError(message) {
  throw new MigrationError(message);
}

function verifyConfiguration(environment, postgres) {
  const {
    CLOUDFLARE_ACCOUNT_ID: accountId,
    CAPTURE_QUEST_D1_DATABASE_ID: databaseId,
    CLOUDFLARE_API_TOKEN: token
  } = environment;
  if (!/^[0-9a-f]{32}$/i.test(accountId ?? '') ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(databaseId ?? '') ||
      !token?.trim()) {
    migrationError('Set the Cloudflare account ID, D1 database UUID and API token.');
  }
  if (postgres.database && postgres.database !== sourceDatabase) {
    migrationError('The configured PostgreSQL database is not capture_quest.');
  }
  const [primary = ''] = String(postgres.nodes ?? '').split(',').map((part) => part.trim());
  const address = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/.exec(primary);
  const port = address?.[3] ? Number(address[3]) : 5432;
  if (!address || !postgres.user || port < 1 || port > 65535) {
    migrationError('Configure a PostgreSQL source host and read-only user for capture_quest.');
  }
  return {
    accountId,
    databaseId,
    token: token.trim(),
    source: {
      host: address[1] || address[2],
      port,
      user: postgres.user,
      password: postgres.password,
      database: sourceDatabase,
      ssl: postgres.ssl ? {
        rejectUnauthorized: true,
        ...(postgres.sslCa ? { ca: postgres.sslCa } : {}),
        ...(postgres.sslServerName ? { servername: postgres.sslServerName } : {})
      } : false,
      connectionTimeoutMillis: 5000,
      statement_timeout: 15000,
      query_timeout: 20000,
      application_name: 'capture-quest-archive-migration'
    }
  };
}

function createD1Query({ accountId, databaseId, token }) {
  const url = 'https://api.cloudflare.com/client/v4/accounts/' +
    accountId + '/d1/database/' + databaseId + '/query';
  return async function d1Query(sql, params = []) {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ sql, params }),
      signal: AbortSignal.timeout(35000)
    });
    if (!response.ok) {
      await response.body?.cancel();
      migrationError('Cloudflare D1 query failed (HTTP ' + response.status + ').');
    }
    const payload = await readLimitedJson(response, resultLimit);
    const result = payload.result?.[0];
    if (!payload.success || payload.result?.length !== 1 || !result?.success ||
        result.meta?.served_by_primary === false) {
      migrationError('Cloudflare D1 did not confirm a successful primary query.');
    }
    return result.results ?? [];
  };
}

function utcTimestamp(value) {
  // PostgreSQL renders timestamptz in UTC below. Keep microseconds without JS Date.
  const match = /^(\d{4,}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(?:Z|\+00(?::00)?)$/.exec(value);
  if (!match) return value;
  return match[1] + 'T' + match[2] + '.' + (match[3] ?? '').padEnd(6, '0') + 'Z';
}

function cleanRow(table, row) {
  return Object.fromEntries(table.fields.map((field) => {
    const value = row[field];
    if (value === null && nullableFields.has(field)) return [field, null];
    if (numberFields.has(field)) {
      if (!Number.isInteger(value)) migrationError('Unexpected integer in ' + table.name + '.');
      return [field, value];
    }
    if (typeof value !== 'string') migrationError('Unexpected field type in ' + table.name + '.');
    return [field, timeFields.has(field) ? utcTimestamp(value) : value];
  }));
}

async function sourceProjection(source, table) {
  const result = await source.query(
    'SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2',
    ['public', table.name]
  );
  const names = new Set(result.rows.map((row) => row.column_name));
  if ([...names].some((name) => !table.fields.includes(name)) ||
      table.fields.some((field) => !names.has(field) && !optionalSourceFields.has(field))) {
    migrationError('The PostgreSQL schema differs from the supported archive in ' + table.name + '.');
  }
  return table.fields.map((field) => {
    if (!names.has(field)) return 'NULL::text AS ' + field;
    if (timeFields.has(field)) return field + '::text AS ' + field;
    if (field === 'is_owner') return 'is_owner::integer AS is_owner';
    return field;
  }).join(', ');
}

async function* sourcePages(source, table, projection) {
  const keyColumns = table.keys.join(', ');
  const placeholders = table.keys.map((_, index) => '$' + (index + 1)).join(', ');
  let cursor = [];
  for (;;) {
    const after = cursor.length ? ' WHERE (' + keyColumns + ') > (' + placeholders + ')' : '';
    const result = await source.query(
      'SELECT ' + projection + ' FROM public.' + table.name + after +
        ' ORDER BY ' + keyColumns + ' LIMIT $' + (cursor.length + 1),
      [...cursor, pageSize]
    );
    if (!result.rows.length) return;
    yield result.rows.map((row) => cleanRow(table, row));
    if (result.rows.length < pageSize) return;
    cursor = table.keys.map((field) => result.rows.at(-1)[field]);
  }
}

function* batchRows(table, rows) {
  let batch = [];
  let size = 2;
  for (const row of rows) {
    const rowSize = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (rowSize + 2 > payloadLimit) {
      migrationError('A row in ' + table.name + ' exceeds the bounded transfer size.');
    }
    if (size + rowSize > payloadLimit) {
      yield batch;
      batch = [];
      size = 2;
    }
    batch.push(row);
    size += rowSize;
  }
  if (batch.length) yield batch;
}

function keyOf(table, row) {
  return JSON.stringify(table.keys.map((field) => row[field]));
}

async function findMissing(d1Query, table, rows) {
  const keyRows = rows.map((row) => Object.fromEntries(
    table.keys.map((field) => [field, row[field]])
  ));
  const where = table.keys.map((field) =>
    "dst." + field + " = json_extract(lookup.value, '$." + field + "')"
  ).join(' AND ');
  const existing = await d1Query(
    'SELECT ' + table.fields.map((field) => 'dst.' + field).join(', ') +
    ' FROM json_each(?) AS lookup JOIN ' + table.name + ' AS dst ON ' + where,
    [JSON.stringify(keyRows)]
  );
  const byKey = new Map(existing.map((row) => [keyOf(table, row), cleanRow(table, row)]));
  if (byKey.size !== existing.length || byKey.size > rows.length) {
    migrationError('Unexpected destination rows in ' + table.name + '.');
  }

  return rows.filter((source) => {
    const destination = byKey.get(keyOf(table, source));
    if (!destination) return true;
    if (table.fields.some((field) => destination[field] !== source[field])) {
      migrationError('Existing D1 row differs from PostgreSQL in ' + table.name + '.');
    }
    return false;
  });
}

async function insertMissing(d1Query, table, rows) {
  const extract = table.fields.map((field) => "json_extract(value, '$." + field + "')").join(', ');
  await d1Query(
    'INSERT INTO ' + table.name + ' (' + table.fields.join(', ') + ')' +
    ' SELECT ' + extract + ' FROM json_each(?) WHERE true' +
    ' ON CONFLICT (' + table.keys.join(', ') + ') DO NOTHING',
    [JSON.stringify(rows)]
  );
}

async function inspectTable(source, d1Query, table, projection, expected, apply = false) {
  const totals = { rows: 0, present: 0, missing: 0, verifiedAfterWrite: 0 };
  for await (const page of sourcePages(source, table, projection)) {
    for (const rows of batchRows(table, page)) {
      const missing = await findMissing(d1Query, table, rows);
      totals.rows += rows.length;
      totals.present += rows.length - missing.length;
      totals.missing += missing.length;
      if (apply && missing.length) {
        await insertMissing(d1Query, table, missing);
        if ((await findMissing(d1Query, table, rows)).length) {
          migrationError('D1 readback is incomplete for ' + table.name + '.');
        }
        totals.verifiedAfterWrite += missing.length;
      }
    }
  }
  if (totals.rows !== expected) migrationError('PostgreSQL keyset read was incomplete in ' + table.name + '.');
  return totals;
}

export async function runArchiveMigration({ source, d1Query, mode = 'plan' }) {
  if (!['plan', 'verify', 'apply'].includes(mode)) migrationError('Unknown archive migration mode.');
  await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const id = await source.query('SELECT current_database() AS name');
    if (id.rows[0]?.name !== sourceDatabase) migrationError('Connected to an unexpected PostgreSQL database.');
    await source.query("SET LOCAL TIME ZONE 'UTC'");
    await source.query("SET LOCAL DateStyle TO 'ISO, YMD'");

    const projections = new Map();
    const counts = new Map();
    const planned = {};
    const applied = {};
    for (const table of archives) {
      const projection = await sourceProjection(source, table);
      const count = await source.query('SELECT COUNT(*) AS total FROM public.' + table.name);
      const expected = Number(count.rows[0]?.total);
      if (!Number.isSafeInteger(expected) || expected < 0) {
        migrationError('Could not verify the PostgreSQL count for ' + table.name + '.');
      }
      await d1Query('SELECT ' + table.fields.join(', ') + ' FROM ' + table.name + ' LIMIT 0');
      projections.set(table.name, projection);
      counts.set(table.name, expected);
      planned[table.name] = await inspectTable(source, d1Query, table, projection, expected);
    }

    if (mode === 'apply') {
      for (const table of archives) {
        applied[table.name] = await inspectTable(source, d1Query, table,
          projections.get(table.name), counts.get(table.name), true);
      }
    }
    const fullyVerified = mode === 'apply' ||
      Object.values(planned).every((table) => table.missing === 0);
    if (mode === 'verify' && !fullyVerified) migrationError('Some PostgreSQL archive rows are missing in D1.');
    await source.query('COMMIT');
    return { mode, fullyVerified, tables: planned, ...(mode === 'apply' ? { applied } : {}) };
  } catch (error) {
    await source.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

async function main(args) {
  if (args.length > 1 || args.some((arg) => !['--plan', '--verify', '--apply'].includes(arg))) {
    migrationError('Usage: node scripts/migrate-archive.mjs [--plan|--verify|--apply]');
  }
  const mode = args[0]?.slice(2) ?? 'plan';
  const { config } = await import('../server/runtimeConfig.js');
  const settings = verifyConfiguration(process.env, config.postgres);
  const source = new Client(settings.source);
  try {
    await source.connect();
    const report = await runArchiveMigration({ source, d1Query: createD1Query(settings), mode });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await source.end().catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    // Driver and API errors can contain credentials, hostnames or game data.
    const message = error instanceof MigrationError ? error.message : 'PostgreSQL or D1 archive migration failed.';
    console.error(message);
    process.exitCode = 1;
  }
}
