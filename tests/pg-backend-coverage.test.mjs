import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import {
  acquirePgStateLock,
  createPgStateLocation,
  deletePgState,
  initializePgState,
  listPgWorkspaces,
  readPgState,
  writePgState,
} from '../dist/state/pg-backend.js';

function postgres(t, respond = () => ({ rows: [], rowCount: 1 }), options = {}) {
  const clients = [];
  const queries = [];
  const ended = [];
  t.mock.method(pg.Client.prototype, 'connect', function () {
    clients.push(this);
    if (options.connectBehavior) return options.connectBehavior.call(this);
    return Promise.resolve();
  });
  t.mock.method(pg.Client.prototype, 'query', function (statement, values) {
    const text = typeof statement === 'string' ? statement : statement.text;
    queries.push({ text: text.replaceAll(/\s+/gu, ' ').trim(), values });
    return Promise.resolve(respond(text, values, clients.length));
  });
  t.mock.method(pg.Client.prototype, 'end', function () {
    ended.push(this);
    return Promise.resolve();
  });
  return { clients, queries, ended };
}

function location(workspace = 'default', overrides = {}) {
  return createPgStateLocation({
    conn_str: 'host=127.0.0.1 dbname=terraform user=alice sslmode=disable',
    schema_name: 'team "one"',
    ...overrides,
  }, workspace);
}

test('prepares PostgreSQL schema objects and reads, writes, lists, and deletes workspace state', async (t) => {
  const mock = postgres(t, (statement) => {
    if (statement.includes('information_schema.schemata')) return { rows: [], rowCount: 0 };
    if (statement.startsWith('SELECT data FROM')) return { rows: [{ data: 'saved-state' }], rowCount: 1 };
    if (statement.startsWith('SELECT name FROM')) return { rows: [{ name: 'blue' }, { name: 'green' }], rowCount: 2 };
    return { rows: [], rowCount: 1 };
  });
  const state = location('blue', {
    skip_schema_creation: false,
    skip_table_creation: false,
    skip_index_creation: false,
  });

  assert.equal(await readPgState(state), 'saved-state');
  await writePgState(state, 'next-state');
  assert.deepEqual(await listPgWorkspaces(state), ['default', 'blue', 'green']);
  await deletePgState(state);
  await assert.rejects(deletePgState(location()), /default workspace cannot be deleted/);

  assert.ok(mock.queries.some(({ text }) => text.startsWith('CREATE SCHEMA IF NOT EXISTS "team ""one"""')));
  assert.ok(mock.queries.some(({ text }) => text.startsWith('CREATE SEQUENCE IF NOT EXISTS public.global_states_id_seq')));
  assert.ok(mock.queries.some(({ text }) => text.startsWith('CREATE TABLE IF NOT EXISTS "team ""one""".states')));
  assert.ok(mock.queries.some(({ text }) => text.startsWith('CREATE UNIQUE INDEX IF NOT EXISTS states_by_name')));
  assert.equal(mock.queries.filter(({ text }) => text.startsWith('SELECT 1 FROM information_schema.schemata')).length, 1);
  assert.equal(mock.ended.length, 5);
});

test('builds a local PostgreSQL endpoint when optional connection fields are absent', () => {
  const state = createPgStateLocation({ conn_str: 'user=terraform', schema_name: 'public' }, 'default');
  assert.equal(state.displayName, 'pg://localhost:5432/terraform/public/default');
});

test('initializes an empty workspace while holding and releasing its advisory lock', async (t) => {
  const mock = postgres(t, (statement) => {
    if (statement.startsWith('SELECT data FROM')) return { rows: [], rowCount: 0 };
    if (statement.startsWith('SELECT id FROM')) return { rows: [], rowCount: 0 };
    if (statement.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 };
    if (statement.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
  const state = location('default', {
    skip_schema_creation: true,
    skip_table_creation: true,
    skip_index_creation: true,
  });

  await initializePgState(state);

  assert.equal(state.lock, undefined);
  assert.equal(mock.clients.length, 2);
  assert.equal(mock.queries.filter(({ text }) => text.startsWith('INSERT INTO')).length, 1);
  assert.ok(mock.queries.some(({ text, values }) => text.startsWith('SELECT pg_try_advisory_lock') && values[0] === '-1'));
  assert.ok(mock.queries.some(({ text }) => text.startsWith('SELECT pg_advisory_unlock($1::bigint) AS unlocked')));
});

test('reuses a locked PostgreSQL client for state reads and unlocks only once', async (t) => {
  const mock = postgres(t, (statement) => {
    if (statement.startsWith('SELECT id FROM')) return { rows: [{ id: '42' }], rowCount: 1 };
    if (statement.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 };
    if (statement.startsWith('SELECT data FROM')) return { rows: [{ data: 'locked-state' }], rowCount: 1 };
    if (statement.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
  const state = location();
  const release = await acquirePgStateLock(state, 'test');

  await assert.rejects(acquirePgStateLock(state, 'nested'), /already locked by this operation/);
  assert.equal(await readPgState(state), 'locked-state');
  assert.equal(mock.clients.length, 2);
  assert.equal(state.lock?.key, '42');
  await release();
  await release();
  assert.equal(state.lock, undefined);
  assert.equal(mock.ended.length, 2);
});

test('releases a partially acquired lock and reports state-lock contention', async (t) => {
  const mock = postgres(t, (statement, values) => {
    if (statement.startsWith('SELECT id FROM')) return { rows: [{ id: '42' }], rowCount: 1 };
    if (statement.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ locked: values[0] === '42' }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
  const state = location();

  await assert.rejects(acquirePgStateLock(state, 'test', 0), /state is locked/);
  assert.ok(mock.queries.some(({ text, values }) => text.startsWith('SELECT pg_advisory_unlock($1::bigint)') && values[0] === '42'));
  assert.equal(mock.ended.length, 2);
});

test('reports a lost PostgreSQL lock and closes the connection', async (t) => {
  const mock = postgres(t, (statement) => {
    if (statement.startsWith('SELECT id FROM')) return { rows: [{ id: '42' }], rowCount: 1 };
    if (statement.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 };
    if (statement.includes('pg_advisory_unlock')) return { rows: [{ unlocked: false }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
  const state = location();
  const release = await acquirePgStateLock(state, 'test');

  await assert.rejects(release(), /state lock was lost/);
  assert.equal(state.lock, undefined);
  assert.equal(mock.ended.length, 2);
});

test('retries PostgreSQL schema preparation after a query failure', async (t) => {
  let fail = true;
  const mock = postgres(t, (statement) => {
    if (statement.includes('information_schema.schemata') && fail) {
      fail = false;
      throw new Error('schema lookup failed');
    }
    if (statement.includes('information_schema.schemata')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
    if (statement.startsWith('SELECT data FROM')) return { rows: [{ data: 'recovered' }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
  const state = location('default', {
    skip_schema_creation: false,
    skip_table_creation: true,
    skip_index_creation: true,
  });

  await assert.rejects(readPgState(state), /schema lookup failed/);
  assert.equal(await readPgState(state), 'recovered');
  assert.equal(mock.queries.filter(({ text }) => text.startsWith('SELECT 1 FROM information_schema.schemata')).length, 2);
  assert.equal(mock.ended.length, 3);
});

test('validates PostgreSQL connection types, ports, timeouts, and SSL modes', async () => {
  assert.throws(() => createPgStateLocation({ schema_name: 'bad\0schema' }, 'default'), /schema name/);
  assert.throws(() => location('default', { conn_str: 42 }), /conn_str setting must be a string/);
  assert.throws(() => location('default', { conn_str: 'port=abc' }), /Invalid PostgreSQL port/);
  assert.throws(() => location('default', { conn_str: 'connect_timeout=2147484' }), /connection timeout/);
  assert.throws(() => location('default', { conn_str: 'sslmode=prefer' }), /sslmode/);
  assert.throws(() => location('default', { skip_index_creation: 'sometimes' }), /skip_index_creation/);
  await assert.rejects(acquirePgStateLock(location(), 'test', -1), /non-negative duration/);
  const unixSocket = createPgStateLocation({ conn_str: 'host=/var/run/postgresql user=alice' }, 'default');
  assert.equal(unixSocket.settings.connection.ssl, false);
  const booleanStrings = createPgStateLocation({
    skip_schema_creation: 'TRUE',
    skip_table_creation: 'false',
    skip_index_creation: '1',
  }, 'default');
  assert.deepEqual([
    booleanStrings.settings.skipSchema,
    booleanStrings.settings.skipTable,
    booleanStrings.settings.skipIndex,
  ], [true, false, true]);
});

test('does not initialize a workspace that already has state', async (t) => {
  const mock = postgres(t, (statement) => statement.startsWith('SELECT data FROM')
    ? { rows: [{ data: 'existing-state' }], rowCount: 1 }
    : { rows: [], rowCount: 1 });
  const state = location('default', {
    skip_schema_creation: true,
    skip_table_creation: true,
    skip_index_creation: true,
  });

  await initializePgState(state);
  assert.equal(state.lock, undefined);
  assert.equal(mock.clients.length, 1);
  assert.equal(mock.queries.some(({ text }) => text.startsWith('SELECT pg_try_advisory_lock')), false);
});

test('returns promptly when a workspace advisory lock is already held', async (t) => {
  const mock = postgres(t, (statement) => {
    if (statement.startsWith('SELECT id FROM')) return { rows: [], rowCount: 0 };
    if (statement.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ locked: false }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
  const state = location('default', {
    skip_schema_creation: true,
    skip_table_creation: true,
    skip_index_creation: true,
  });

  await assert.rejects(acquirePgStateLock(state, 'test'), /state is locked/);
  assert.equal(mock.queries.filter(({ text }) => text.startsWith('SELECT id FROM')).length, 1);
  assert.equal(mock.ended.length, 1);
});

test('waits for an advisory lock while its timeout remains positive', async (t) => {
  const mock = postgres(t, (statement) => {
    if (statement.startsWith('SELECT id FROM')) return { rows: [], rowCount: 0 };
    if (statement.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ locked: false }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
  const state = location('default', {
    skip_schema_creation: true,
    skip_table_creation: true,
    skip_index_creation: true,
  });

  await assert.rejects(acquirePgStateLock(state, 'test', 5), /state is locked/);
  assert.ok(mock.queries.filter(({ text }) => text.startsWith('SELECT pg_try_advisory_lock')).length >= 1);
  assert.equal(mock.ended.length, 1);
});

test('handles an existing workspace id that could not be locked', async (t) => {
  const mock = postgres(t, (statement) => {
    if (statement.startsWith('SELECT id FROM')) return { rows: [{ id: '42' }], rowCount: 1 };
    if (statement.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ locked: false }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
  const state = location('default', {
    skip_schema_creation: true,
    skip_table_creation: true,
    skip_index_creation: true,
  });

  await assert.rejects(acquirePgStateLock(state, 'test'), /state is locked/);
  assert.equal(mock.queries.filter(({ text }) => text.startsWith('SELECT pg_try_advisory_lock')).length, 1);
  assert.equal(mock.ended.length, 1);
});

test('handles a workspace created while the global advisory lock is held', async (t) => {
  let idReads = 0;
  const mock = postgres(t, (statement, values) => {
    if (statement.startsWith('SELECT id FROM')) {
      idReads += 1;
      return idReads === 1 ? { rows: [], rowCount: 0 } : { rows: [{ id: '73' }], rowCount: 1 };
    }
    if (statement.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ locked: values[0] === '-1' || values[0] === '73' }], rowCount: 1 };
    if (statement.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
  const state = location();
  const release = await acquirePgStateLock(state, 'test');

  assert.equal(state.lock?.key, '73');
  assert.ok(mock.queries.some(({ text }) => text.startsWith('SELECT pg_advisory_unlock(-1::bigint)')));
  await release();
  assert.equal(mock.ended.length, 2);
});

test('releases the global lock when a concurrently created workspace cannot be locked', async (t) => {
  let idReads = 0;
  const mock = postgres(t, (statement, values) => {
    if (statement.startsWith('SELECT id FROM')) {
      idReads += 1;
      return idReads === 1 ? { rows: [], rowCount: 0 } : { rows: [{ id: '73' }], rowCount: 1 };
    }
    if (statement.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ locked: values[0] === '-1' }], rowCount: 1 };
    if (statement.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
  const state = location('default', {
    skip_schema_creation: true,
    skip_table_creation: true,
    skip_index_creation: true,
  });

  await assert.rejects(acquirePgStateLock(state, 'test'), /state is locked/);
  assert.equal(state.lock, undefined);
  assert.ok(mock.queries.some(({ text }) => text.startsWith('SELECT pg_advisory_unlock(-1::bigint)')));
  assert.equal(mock.ended.length, 1);
});

test('closes a PostgreSQL client when the connection handshake fails', async (t) => {
  const mock = postgres(t, () => ({ rows: [], rowCount: 1 }), {
    connectBehavior() { return Promise.reject(new Error('database unavailable')); },
  });
  const state = location('default', {
    skip_schema_creation: true,
    skip_table_creation: true,
    skip_index_creation: true,
  });

  await assert.rejects(readPgState(state), /database unavailable/);
  assert.equal(mock.ended.length, 1);
});

test('decodes PostgreSQL URIs and quoted connection strings with SSL options', (t) => {
  const uri = createPgStateLocation({
    conn_str: 'postgresql://alice:p%40ss@db.example:5433/warehouse?sslmode=verify-ca&connect_timeout=4&application_name=terraform&options=-c%20search_path%3Dteam',
    sslrootcert: undefined,
  }, 'blue');
  assert.equal(uri.settings.connection.password, 'p@ss');
  assert.equal(uri.settings.connection.database, 'warehouse');
  assert.equal(uri.settings.connection.connectionTimeoutMillis, 4000);
  assert.equal(uri.settings.connection.application_name, 'terraform');
  assert.equal(uri.settings.connection.options, '-c search_path=team');
  assert.equal(uri.settings.connection.ssl.rejectUnauthorized, true);
  assert.equal(typeof uri.settings.connection.ssl.checkServerIdentity, 'function');
  assert.equal(uri.settings.connection.ssl.checkServerIdentity('db.example', {}), undefined);

  const emptyHost = createPgStateLocation({ conn_str: 'postgresql://alice@/warehouse?sslmode=disable' }, 'default');
  assert.equal(emptyHost.settings.connection.host, 'localhost');

  const quoted = createPgStateLocation({
    conn_str: " host = 'db server' user=alice password='p\\'ss' dbname=warehouse sslmode=disable ",
  }, 'default');
  assert.equal(quoted.settings.connection.host, 'db server');
  assert.equal(quoted.settings.connection.password, "p'ss");
  assert.equal(quoted.settings.connection.database, 'warehouse');
  assert.throws(() => createPgStateLocation({ conn_str: 'postgresql://%' }, 'default'), /Invalid PostgreSQL connection string/);
  assert.throws(() => createPgStateLocation({ conn_str: '=missing-key' }, 'default'), /Invalid PostgreSQL connection string/);
  assert.throws(() => createPgStateLocation({ conn_str: 'host=trailing\\' }, 'default'), /Invalid PostgreSQL connection string/);
  assert.throws(() => createPgStateLocation({ conn_str: "host='unfinished" }, 'default'), /Invalid PostgreSQL connection string/);
  assert.equal(createPgStateLocation({ conn_str: '   ' }, 'default').settings.connection.host, 'localhost');

  const oldConnection = process.env.PG_CONN_STR;
  const oldSslMode = process.env.PGSSLMODE;
  delete process.env.PG_CONN_STR;
  process.env.PGSSLMODE = 'verify-full';
  try {
    const empty = createPgStateLocation({ conn_str: '' }, 'default');
    assert.equal(empty.settings.connection.host, 'localhost');
    assert.equal(empty.settings.connection.ssl.rejectUnauthorized, true);
    assert.equal(empty.settings.connection.ssl.checkServerIdentity, undefined);
  } finally {
    if (oldConnection === undefined) delete process.env.PG_CONN_STR;
    else process.env.PG_CONN_STR = oldConnection;
    if (oldSslMode === undefined) delete process.env.PGSSLMODE;
    else process.env.PGSSLMODE = oldSslMode;
  }
});

test('uses environment user settings when the operating system user lookup fails', (t) => {
  const originalEnvironment = new Map(['PGUSER', 'PGDATABASE', 'USER', 'USERNAME']
    .map((key) => [key, process.env[key]]));
  for (const key of originalEnvironment.keys()) delete process.env[key];
  const userInfo = t.mock.method(os, 'userInfo', () => { throw new Error('user lookup unavailable'); });
  syncBuiltinESMExports();
  try {
    const state = createPgStateLocation({ conn_str: 'host=localhost' }, 'default');
    assert.equal(state.settings.connection.user, '');
    assert.equal(state.settings.connection.database, '');
  } finally {
    userInfo.mock.restore();
    syncBuiltinESMExports();
    for (const [key, value] of originalEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('reads configured PostgreSQL CA, client certificate, and key files', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-pg-certs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, 'root.pem');
  const certificate = join(directory, 'client.pem');
  const key = join(directory, 'client.key');
  writeFileSync(root, 'root-ca');
  writeFileSync(certificate, 'client-cert');
  writeFileSync(key, 'client-key');

  const state = createPgStateLocation({
    conn_str: `sslmode=verify-full sslrootcert=${root} sslcert=${certificate} sslkey=${key}`,
  }, 'default');
  assert.equal(state.settings.connection.ssl.ca.toString(), 'root-ca');
  assert.equal(state.settings.connection.ssl.cert.toString(), 'client-cert');
  assert.equal(state.settings.connection.ssl.key.toString(), 'client-key');
  assert.equal(state.settings.connection.ssl.checkServerIdentity, undefined);

  const missingRequiredRoot = createPgStateLocation({
    conn_str: `sslmode=require sslrootcert=${join(directory, 'missing.pem')}`,
  }, 'default');
  assert.equal(missingRequiredRoot.settings.connection.ssl.rejectUnauthorized, false);
  assert.equal(missingRequiredRoot.settings.connection.ssl.ca, undefined);
});
