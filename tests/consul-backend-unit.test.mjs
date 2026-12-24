import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  acquireConsulStateLock,
  createConsulStateLocation,
  deleteConsulState,
  forceUnlockConsulState,
  initializeConsulState,
  listConsulWorkspaces,
  readConsulState,
  writeConsulState,
} from '../dist/state/consul-backend.js';

test('normalizes Consul TLS, authentication, environment, and socket settings', (t) => {
  const keys = [
    'CONSUL_HTTP_SSL', 'CONSUL_HTTP_SSL_VERIFY', 'CONSUL_HTTP_TOKEN_FILE', 'CONSUL_HTTP_TOKEN',
    'CONSUL_HTTP_AUTH', 'CONSUL_CACERT', 'CONSUL_CAPATH', 'CONSUL_CLIENT_CERT', 'CONSUL_CLIENT_KEY',
    'CONSUL_TLS_SERVER_NAME', 'CONSUL_NAMESPACE', 'CONSUL_PARTITION',
  ];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const directory = mkdtempSync(join(tmpdir(), 'terraform-consul-settings-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const caFile = join(directory, 'root.pem');
  const caPath = join(directory, 'ca');
  mkdirSync(caPath);
  mkdirSync(join(caPath, 'nested'));
  writeFileSync(caFile, 'root-certificate');
  writeFileSync(join(caPath, 'additional.pem'), 'additional-certificate');
  writeFileSync(join(caPath, 'nested', 'ignored.pem'), 'nested-certificate');
  const certFile = join(directory, 'client.pem');
  const keyFile = join(directory, 'client.key');
  const tokenFile = join(directory, 'token');
  writeFileSync(certFile, 'client-certificate');
  writeFileSync(keyFile, 'client-private-key');
  writeFileSync(tokenFile, 'file-token\n');
  Object.assign(process.env, {
    CONSUL_HTTP_SSL: 'true', CONSUL_HTTP_SSL_VERIFY: 'false', CONSUL_HTTP_TOKEN_FILE: tokenFile,
    CONSUL_HTTP_AUTH: 'environment-user:environment-password', CONSUL_CACERT: caFile,
    CONSUL_CAPATH: caPath, CONSUL_CLIENT_CERT: certFile, CONSUL_CLIENT_KEY: keyFile,
    CONSUL_TLS_SERVER_NAME: 'consul.internal', CONSUL_NAMESPACE: 'staging', CONSUL_PARTITION: 'apps',
  });
  const unix = createConsulStateLocation({
    address: 'unix:///tmp/consul-test.sock', path: 'state', datacenter: 'west', gzip: 'FALSE', lock: 'TRUE',
  }, 'blue');
  assert.equal(unix.settings.socketPath, '/tmp/consul-test.sock');
  assert.equal(unix.settings.address.protocol, 'https:');
  assert.equal(unix.settings.headers['X-Consul-Token'], 'file-token');
  assert.equal(unix.settings.headers.Authorization,
    `Basic ${Buffer.from('environment-user:environment-password').toString('base64')}`);
  assert.equal(unix.settings.tls.rejectUnauthorized, false);
  assert.equal(unix.settings.tls.servername, 'consul.internal');
  assert.equal(unix.settings.tls.ca.length, 2);
  assert.equal(unix.settings.tls.cert.toString(), 'client-certificate');
  assert.equal(unix.settings.tls.key.toString(), 'client-private-key');
  assert.deepEqual(unix.settings.query, { dc: 'west', ns: 'staging', partition: 'apps' });
  assert.equal(unix.settings.gzip, false);
  assert.equal(unix.settings.locking, true);
  assert.match(unix.displayName, /^consul:\/\/unix:%2Ftmp%2Fconsul-test\.sock/u);

  delete process.env.CONSUL_HTTP_TOKEN_FILE;
  process.env.CONSUL_HTTP_TOKEN = 'environment-token';
  process.env.CONSUL_HTTP_SSL = '';
  process.env.CONSUL_HTTP_SSL_VERIFY = '';
  const plain = createConsulStateLocation({
    address: '127.0.0.1:8500', path: 'plain', http_auth: 'service-user',
  }, 'default');
  assert.equal(plain.settings.address.protocol, 'http:');
  assert.equal(plain.settings.tls.rejectUnauthorized, true);
  assert.equal(plain.settings.headers['X-Consul-Token'], 'environment-token');
  assert.equal(plain.settings.headers.Authorization, `Basic ${Buffer.from('service-user:').toString('base64')}`);
});

test('rejects invalid Consul address, path, TLS, and boolean settings', () => {
  const invalidCases = [
    [{ path: '' }, /requires a path/],
    [{ path: '/absolute' }, /must not begin with a slash/],
    [{ path: 'state', address: 'ftp://consul.example' }, /address or scheme is invalid/],
    [{ path: 'state', address: 'https://user:pass@consul.example' }, /address or scheme is invalid/],
    [{ path: 'state', address: 'http://consul.example', scheme: 'ftp' }, /address or scheme is invalid/],
    [{ path: 'state', scheme: 'ftp', address: 'consul.example' }, /address or scheme is invalid/],
    [{ path: 'state', gzip: 'sometimes' }, /Invalid Consul gzip setting/],
    [{ path: 'state', lock: 1 }, /Invalid Consul lock setting/],
    [{ path: 'state', datacenter: 7 }, /Invalid Consul datacenter setting/],
  ];
  for (const [settings, expected] of invalidCases) {
    assert.throws(() => createConsulStateLocation(settings, 'default'), expected);
  }

  const previousCert = process.env.CONSUL_CLIENT_CERT;
  const previousKey = process.env.CONSUL_CLIENT_KEY;
  delete process.env.CONSUL_CLIENT_CERT;
  delete process.env.CONSUL_CLIENT_KEY;
  try {
    assert.throws(() => createConsulStateLocation({
      address: 'http://127.0.0.1:8500', path: 'state', cert_file: '/tmp/client.pem',
    }, 'default'), /requires both cert_file and key_file/);
  } finally {
    if (previousCert === undefined) delete process.env.CONSUL_CLIENT_CERT;
    else process.env.CONSUL_CLIENT_CERT = previousCert;
    if (previousKey === undefined) delete process.env.CONSUL_CLIENT_KEY;
    else process.env.CONSUL_CLIENT_KEY = previousKey;
  }
});

async function fixture(t, options = {}) {
  const records = new Map();
  const sessions = new Set();
  let modifyIndex = 0;
  let rejectNextCasWith413 = options.rejectNextCasWith413 === true;
  let rejectNextCasWith500 = options.rejectNextCasWith500 === true;
  let rejectLockInfoWrite = options.rejectLockInfoWrite === true;
  let declineFirstLockAcquire = options.declineFirstLockAcquire === true;
  const server = createServer(async (incoming, outgoing) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(incoming.url, 'http://' + incoming.headers.host);
    const routeStart = url.pathname.indexOf('/v1/');
    const route = routeStart < 0 ? url.pathname : url.pathname.slice(routeStart);
    const send = (status, value, contentType = 'application/json') => {
      outgoing.writeHead(status, { 'Content-Type': contentType });
      outgoing.end(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
    };
    const keyFromRoute = () => route.slice('/v1/kv/'.length).split('/').map(decodeURIComponent).join('/');
    const store = (key, value, flags = 0, session) => {
      const pair = { Key: key, Value: value, ModifyIndex: ++modifyIndex, Flags: flags, ...(session ? { Session: session } : {}) };
      records.set(key, pair);
      return pair;
    };

    if (route === '/v1/session/create' && incoming.method === 'PUT') {
      if (options.invalidSessionResponse) {
        send(200, { ID: 17 });
        return;
      }
      const id = '00000000-0000-4000-8000-' + String(modifyIndex + 1).padStart(12, '0');
      sessions.add(id);
      send(200, { ID: id });
      return;
    }
    if (route.startsWith('/v1/session/destroy/') && incoming.method === 'PUT') {
      const id = decodeURIComponent(route.slice('/v1/session/destroy/'.length));
      sessions.delete(id);
      for (const pair of records.values()) {
        if (pair.Session === id) {
          delete pair.Session;
          pair.ModifyIndex = ++modifyIndex;
        }
      }
      send(200, 'true', 'text/plain');
      return;
    }
    if (route.startsWith('/v1/session/renew/') && incoming.method === 'PUT') {
      const id = decodeURIComponent(route.slice('/v1/session/renew/'.length));
      const active = sessions.has(id) && options.failRenewal !== true;
      send(active ? 200 : 404, active ? [{ ID: id }] : []);
      return;
    }
    if (route === '/v1/txn' && incoming.method === 'PUT') {
      const operations = JSON.parse(body.toString('utf8'));
      const results = [];
      for (const operation of operations) {
        const item = operation.KV;
        if (item.Verb === 'cas') {
          if (rejectNextCasWith413) {
            rejectNextCasWith413 = false;
            send(413, { Errors: [{ What: 'request body too large' }] });
            return;
          }
          if (rejectNextCasWith500) {
            rejectNextCasWith500 = false;
            send(500, { Errors: [{ What: 'internal transaction failure' }] });
            return;
          }
          if (options.invalidCasResponse) {
            send(200, { Results: [] });
            return;
          }
          if (options.invalidCasPairResponse) {
            send(200, { Results: [{}] });
            return;
          }
          if (options.invalidCasNonArrayResponse) {
            send(200, { Results: null });
            return;
          }
          const current = records.get(item.Key);
          if ((current?.ModifyIndex ?? 0) !== item.Index) {
            send(409, { Errors: [{ What: 'cas conflict' }] });
            return;
          }
          const pair = store(item.Key, item.Value, Number(item.Flags ?? 0));
          results.push({ KV: { ModifyIndex: pair.ModifyIndex } });
        } else if (item.Verb === 'delete-cas') {
          const current = records.get(item.Key);
          if (!current || current.ModifyIndex !== item.Index) {
            send(409, { Errors: [{ What: 'delete conflict' }] });
            return;
          }
          records.delete(item.Key);
          results.push({});
        }
      }
      send(200, { Results: results });
      return;
    }
    if (route.startsWith('/v1/kv/')) {
      const key = keyFromRoute();
      if (incoming.method === 'GET' && url.searchParams.has('keys')) {
        if (options.invalidWorkspaceList) {
          send(200, { Keys: 'not-an-array' });
          return;
        }
        const keys = options.workspaceKeys ?? [...records.keys()].filter((entry) => entry.startsWith(key)).sort();
        send(keys.length ? 200 : 404, keys);
        return;
      }
      if (incoming.method === 'GET') {
        if (options.invalidPairResponse) {
          send(200, { Key: key });
          return;
        }
        const pair = records.get(key);
        send(pair ? 200 : 404, pair ? [pair] : []);
        return;
      }
      if (incoming.method === 'PUT' && url.searchParams.has('acquire')) {
        if (declineFirstLockAcquire) {
          declineFirstLockAcquire = false;
          send(200, 'false', 'text/plain');
          return;
        }
        const session = url.searchParams.get('acquire');
        const pair = records.get(key);
        if (!pair?.Session && session && sessions.has(session)) {
          store(key, body.toString('base64'), Number(url.searchParams.get('flags') ?? 0), session);
          send(200, 'true', 'text/plain');
        } else send(200, 'false', 'text/plain');
        return;
      }
      if (incoming.method === 'PUT' && url.searchParams.has('release')) {
        if (options.declineLockRelease) {
          send(200, 'false', 'text/plain');
          return;
        }
        const session = url.searchParams.get('release');
        const pair = records.get(key);
        if (pair?.Session === session) {
          delete pair.Session;
          pair.ModifyIndex = ++modifyIndex;
          if (options.flagsAfterRelease !== undefined) pair.Flags = options.flagsAfterRelease;
          send(200, 'true', 'text/plain');
        } else send(200, 'false', 'text/plain');
        return;
      }
      if (incoming.method === 'PUT') {
        if (rejectLockInfoWrite && key.endsWith('/.lockinfo')) {
          rejectLockInfoWrite = false;
          send(500, { Errors: [{ What: 'lock metadata write failed' }] });
          return;
        }
        if (options.declineLockInfoWrite && key.endsWith('/.lockinfo')) {
          send(200, 'false', 'text/plain');
          return;
        }
        store(key, body.toString('base64'), Number(url.searchParams.get('flags') ?? 0));
        send(200, 'true', 'text/plain');
        return;
      }
      if (incoming.method === 'DELETE') {
        if (url.searchParams.has('recurse')) {
          for (const entry of [...records.keys()]) if (entry.startsWith(key)) records.delete(entry);
          send(200, 'true', 'text/plain');
          return;
        }
        const pair = records.get(key);
        const cas = url.searchParams.get('cas');
        if (cas !== null && pair?.ModifyIndex !== Number(cas)) {
          send(200, 'false', 'text/plain');
          return;
        }
        records.delete(key);
        send(200, 'true', 'text/plain');
        return;
      }
    }
    send(404, 'not found', 'text/plain');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = 'http://127.0.0.1:' + server.address().port;
  const location = (overrides = {}, workspace = 'default') =>
    createConsulStateLocation({ address, path: 'fixture/state', ...overrides }, workspace);
  return { records, location, sessions };
}

test('reads, writes, compresses, lists and deletes workspace state', async (t) => {
  const { records, location } = await fixture(t);
  const state = location({ gzip: true, lock: false });
  const source = JSON.stringify({ version: 4, serial: 3, outputs: { result: { value: 'hello' } } });

  assert.equal(await readConsulState(state), undefined);
  await writeConsulState(state, source);
  assert.equal(await readConsulState(state), source);
  assert.ok(state.modifyIndex > 0);

  const blue = location({}, 'blue');
  const green = location({}, 'green');
  records.set(blue.path, { Key: blue.path, Value: Buffer.from('blue').toString('base64'), ModifyIndex: 20, Flags: 0 });
  records.set(green.path + '/nested', { Key: green.path + '/nested', Value: '', ModifyIndex: 21, Flags: 0 });
  assert.deepEqual(await listConsulWorkspaces(state), ['default', 'blue']);
  await deleteConsulState(state);
  assert.equal(await readConsulState(state), undefined);
  assert.deepEqual(await listConsulWorkspaces(location({ path: 'empty' })), ['default']);
});

test('chunks large states, validates manifests and removes stale chunks', async (t) => {
  const { records, location } = await fixture(t);
  const state = location({ lock: false });
  const first = JSON.stringify({ payload: randomBytes(600_000).toString('base64') });
  await writeConsulState(state, first);
  const manifest = JSON.parse(Buffer.from(records.get(state.path).Value, 'base64').toString('utf8'));
  assert.equal(manifest.chunks.length, 2);
  assert.equal(await readConsulState(state), first);

  const staleChunks = [...manifest.chunks];
  const second = JSON.stringify({ payload: randomBytes(610_000).toString('base64') });
  await writeConsulState(state, second);
  assert.equal(await readConsulState(state), second);
  assert.ok(staleChunks.every((key) => !records.has(key)));

  const current = JSON.parse(Buffer.from(records.get(state.path).Value, 'base64').toString('utf8'));
  records.delete(current.chunks[0]);
  await assert.rejects(readConsulState(state), /chunk is missing/);
});

test('falls back to chunks when Consul rejects a small state write as too large', async (t) => {
  const { records, location } = await fixture(t, { rejectNextCasWith413: true });
  const state = location({ lock: false });
  const source = JSON.stringify({ payload: 'small but rejected by the server' });
  await writeConsulState(state, source);

  const stored = records.get(state.path);
  assert.ok(stored);
  const manifest = JSON.parse(Buffer.from(stored.Value, 'base64').toString('utf8'));
  assert.equal(manifest.chunks.length, 1);
  assert.equal(await readConsulState(state), source);
});

test('rejects invalid Consul sessions, workspace lists, entries, and transactions', async (t) => {
  const invalidSession = await fixture(t, { invalidSessionResponse: true });
  await assert.rejects(acquireConsulStateLock(invalidSession.location(), 'plan'), /did not return a lock session/u);

  const invalidWorkspaces = await fixture(t, { invalidWorkspaceList: true });
  await assert.rejects(listConsulWorkspaces(invalidWorkspaces.location()), /Invalid Consul workspace list/u);

  const invalidPair = await fixture(t);
  const malformedLocation = invalidPair.location({ lock: false });
  invalidPair.records.set(malformedLocation.path, {
    Key: 1, Value: null, ModifyIndex: 1, Flags: 0,
  });
  await assert.rejects(readConsulState(malformedLocation), /invalid state entry/u);

  const invalidTransaction = await fixture(t, { invalidCasResponse: true });
  await assert.rejects(writeConsulState(invalidTransaction.location({ lock: false }), '{"version":4}'),
    /invalid state transaction/u);

  const failedTransaction = await fixture(t, { rejectNextCasWith500: true });
  await assert.rejects(writeConsulState(failedTransaction.location({ lock: false }), '{"version":4}'), /HTTP 500/u);

  const raced = await fixture(t);
  const racedLocation = raced.location({ lock: false });
  racedLocation.modifyIndex = 7;
  await assert.rejects(writeConsulState(racedLocation, '{"version":4}'), /changed during this operation/u);

  const conflicting = await fixture(t);
  const conflictingLocation = conflicting.location();
  const lockKey = conflictingLocation.path + '/.lock';
  conflicting.records.set(lockKey, {
    Key: lockKey, Value: null, ModifyIndex: 1, Flags: 0, Session: 'existing-session',
  });
  await assert.rejects(acquireConsulStateLock(conflictingLocation, 'plan'), /conflicting flags/u);
  assert.equal(conflicting.sessions.size, 0);
});

test('keeps mismatched Consul lock metadata and makes lock release idempotent', async (t) => {
  const { records, location } = await fixture(t);
  const state = location();
  const release = await acquireConsulStateLock(state, 'apply');
  const infoPath = state.path + '/.lockinfo';
  const info = records.get(infoPath);
  assert.ok(info);
  records.set(infoPath, {
    ...info,
    Value: Buffer.from(JSON.stringify({ ID: 'another-lock' })).toString('base64'),
  });
  await release();
  await release();
  assert.ok(records.has(infoPath));
});

test('rejects malformed and corrupted manifests and deletes every state chunk', async (t) => {
  const { records, location } = await fixture(t);
  const empty = location({ path: 'fixture/empty', lock: false });
  records.set(empty.path, { Key: empty.path, Value: null, ModifyIndex: 1, Flags: 0 });
  assert.equal(await readConsulState(empty), '');

  const malformed = location({ path: 'fixture/malformed', lock: false });
  records.set(malformed.path, {
    Key: malformed.path,
    Value: Buffer.from(JSON.stringify({ 'current-hash': 'bad-hash', chunks: [] })).toString('base64'),
    ModifyIndex: 2,
    Flags: 0,
  });
  await assert.rejects(readConsulState(malformed), /invalid state manifest/);

  const chunked = location({ path: 'fixture/chunked', lock: false });
  const source = JSON.stringify({ payload: randomBytes(600_000).toString('base64') });
  await writeConsulState(chunked, source);
  const manifest = JSON.parse(Buffer.from(records.get(chunked.path).Value, 'base64').toString('utf8'));
  const chunkKey = manifest.chunks[0];
  records.set(chunkKey, { ...records.get(chunkKey), Value: Buffer.from('corrupt').toString('base64') });
  await assert.rejects(readConsulState(chunked), /checksum does not match/);
  await deleteConsulState(chunked);
  assert.equal(records.has(chunked.path), false);
  assert.equal(manifest.chunks.some((key) => records.has(key)), false);
});

test('handles malformed Consul workspace and state response shapes', async (t) => {
  const workspaces = await fixture(t, {
    workspaceKeys: ['fixture/state-env:blue', 17, 'unrelated', 'fixture/state-env:nested/child', 'fixture/state-env:'],
  });
  assert.deepEqual(await listConsulWorkspaces(workspaces.location()), ['default', 'blue']);

  const nonArray = await fixture(t, { invalidPairResponse: true });
  await assert.rejects(readConsulState(nonArray.location({ lock: false })), /invalid state entry/u);

  const flags = await fixture(t);
  const flagsLocation = flags.location({ lock: false });
  flags.records.set(flagsLocation.path, {
    Key: flagsLocation.path,
    Value: Buffer.from('{"version":4}').toString('base64'),
    ModifyIndex: 3,
  });
  assert.equal(await readConsulState(flagsLocation), '{"version":4}');

  const invalidTransactionShape = await fixture(t, { invalidCasPairResponse: true });
  await assert.rejects(writeConsulState(invalidTransactionShape.location({ lock: false }), '{"version":4}'),
    /invalid state transaction/u);

  const nonArrayTransactionResults = await fixture(t, { invalidCasNonArrayResponse: true });
  await assert.rejects(writeConsulState(nonArrayTransactionResults.location({ lock: false }), '{"version":4}'),
    /invalid state transaction/u);
});

test('covers Consul workspace deletion, manifests, chunk values, and state index fallback', async (t) => {
  const { records, location } = await fixture(t);
  const absent = location({ path: 'fixture/absent', lock: false });
  await deleteConsulState(absent);

  const malformedJson = location({ path: 'fixture/malformed-json', lock: false });
  records.set(malformedJson.path, {
    Key: malformedJson.path,
    Value: Buffer.from('{malformed state').toString('base64'),
    ModifyIndex: 4,
  });
  assert.equal(await readConsulState(malformedJson), '{malformed state');

  const chunked = location({ path: 'fixture/null-chunk', lock: false });
  const source = JSON.stringify({ payload: randomBytes(600_000).toString('base64') });
  await writeConsulState(chunked, source);
  const manifest = JSON.parse(Buffer.from(records.get(chunked.path).Value, 'base64').toString('utf8'));
  records.set(manifest.chunks[0], { ...records.get(manifest.chunks[0]), Value: null });
  await assert.rejects(readConsulState(chunked), /checksum does not match/u);

  const existing = location({ path: 'fixture/existing', lock: false });
  records.set(existing.path, {
    Key: existing.path,
    Value: Buffer.from('{"version":4}').toString('base64'),
    ModifyIndex: 5,
  });
  await writeConsulState(existing, '{"version":4,"serial":1}');
  assert.equal(await readConsulState(existing), '{"version":4,"serial":1}');
});

test('locks state with sessions and releases or force-unlocks safely', async (t) => {
  const { location } = await fixture(t);
  const first = location();
  const release = await acquireConsulStateLock(first, 'apply');
  await assert.rejects(acquireConsulStateLock(first, 'plan'), /already locked/);
  await assert.rejects(acquireConsulStateLock(location(), 'plan', 0), /locked/);
  const source = JSON.stringify({ version: 4, serial: 1 });
  await writeConsulState(first, source);
  first.lock.lost = true;
  await assert.rejects(writeConsulState(first, source), /lock was lost/);
  first.lock.lost = false;
  await release();

  const forced = location();
  const forcedRelease = await acquireConsulStateLock(forced, 'apply');
  const id = forced.lock.id;
  await assert.rejects(forceUnlockConsulState(forced, 'invalid'), /Invalid Consul lock ID/);
  await assert.rejects(forceUnlockConsulState(forced, '00000000-0000-4000-8000-999999999999'), /does not match/);
  await forceUnlockConsulState(forced, id);
  await assert.rejects(forcedRelease(), /lock was lost/);

  const unlocked = location({ lock: false });
  const releaseNoop = await acquireConsulStateLock(unlocked, 'test');
  await releaseNoop();
  await initializeConsulState(location({ lock: false }), 'default');
  await initializeConsulState(location({}, 'blue'), 'blue');
});

test('handles lock metadata fallbacks and release failures', async (t) => {
  const previousUser = process.env.USER;
  const previousUsername = process.env.USERNAME;
  t.after(() => {
    if (previousUser === undefined) delete process.env.USER;
    else process.env.USER = previousUser;
    if (previousUsername === undefined) delete process.env.USERNAME;
    else process.env.USERNAME = previousUsername;
  });
  delete process.env.USER;
  process.env.USERNAME = 'consul-user';

  const { records, location } = await fixture(t);
  const state = location();
  let release = await acquireConsulStateLock(state, 'plan');
  let info = JSON.parse(Buffer.from(records.get(state.path + '/.lockinfo').Value, 'base64').toString('utf8'));
  assert.match(info.Who, /^consul-user@/u);
  await release();

  delete process.env.USERNAME;
  release = await acquireConsulStateLock(state, 'plan');
  info = JSON.parse(Buffer.from(records.get(state.path + '/.lockinfo').Value, 'base64').toString('utf8'));
  assert.match(info.Who, /^terraform@/u);
  records.delete(state.path + '/.lockinfo');
  await release();

  const malformed = location();
  release = await acquireConsulStateLock(malformed, 'plan');
  records.set(malformed.path + '/.lockinfo', {
    ...records.get(malformed.path + '/.lockinfo'),
    Value: null,
  });
  await release();

  const declined = await fixture(t, { declineLockInfoWrite: true });
  await assert.rejects(acquireConsulStateLock(declined.location(), 'plan'), /did not store the state entry/u);
  assert.equal(declined.sessions.size, 0);

  const declinedRelease = await fixture(t, { declineLockRelease: true });
  const declineLocation = declinedRelease.location();
  const releaseDeclined = await acquireConsulStateLock(declineLocation, 'plan');
  await assert.rejects(releaseDeclined(), /lock was lost/u);
  assert.equal(declineLocation.lock, undefined);
});

test('validates lock timeout values before creating Consul sessions', async (t) => {
  const { location, sessions } = await fixture(t);
  await assert.rejects(acquireConsulStateLock(location(), 'plan', Number.NaN), /non-negative duration/u);
  await assert.rejects(acquireConsulStateLock(location(), 'plan', -1), /non-negative duration/u);
  assert.equal(sessions.size, 0);
});

test('leaves a lock key alone when its flags change during release', async (t) => {
  const { records, location } = await fixture(t, { flagsAfterRelease: 0 });
  const state = location();
  const release = await acquireConsulStateLock(state, 'plan');
  await release();
  const pair = records.get(state.path + '/.lock');
  assert.ok(pair);
  assert.equal(pair.Flags, 0);
});

test('uses Unix sockets and selects HTTPS transport for Consul requests', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-consul-socket-'));
  const socketPath = join(directory, 'consul.sock');
  const server = createServer((_incoming, outgoing) => {
    outgoing.writeHead(404, { 'Content-Type': 'application/json' });
    outgoing.end('[]');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  const unix = createConsulStateLocation({ address: `unix://${socketPath}`, path: 'fixture/state' }, 'default');
  assert.equal(await readConsulState(unix), undefined);

  const http = await fixture(t);
  const plainAddress = http.location().settings.address.href;
  const secure = createConsulStateLocation({
    address: plainAddress.replace('http:', 'https:'), path: 'fixture/state', lock: false,
  }, 'default');
  await assert.rejects(readConsulState(secure));

  const defaultPort = createConsulStateLocation({ address: 'http://127.0.0.1', path: 'fixture/state' }, 'default');
  await assert.rejects(readConsulState(defaultPort));
});

test('cleans up failed sessions and retries a contested lock acquisition', async (t) => {
  const failed = await fixture(t, { rejectLockInfoWrite: true });
  await assert.rejects(acquireConsulStateLock(failed.location(), 'plan'), /HTTP 500/u);
  assert.equal(failed.sessions.size, 0);

  const contested = await fixture(t, { declineFirstLockAcquire: true });
  const release = await acquireConsulStateLock(contested.location(), 'plan', 2_000);
  assert.equal(contested.sessions.size, 1);
  await release();
  assert.equal(contested.sessions.size, 0);
});

test('renews a Consul lock and marks it lost after renewal failures', async (t) => {
  const renewalCallbacks = [];
  t.mock.method(globalThis, 'setInterval', (callback, milliseconds) => {
    assert.equal(milliseconds, 7_000);
    renewalCallbacks.push(callback);
    return { unref() {} };
  });
  t.mock.method(globalThis, 'clearInterval', () => {});

  const healthy = await fixture(t);
  const healthyLocation = healthy.location();
  const releaseHealthy = await acquireConsulStateLock(healthyLocation, 'plan');
  const healthyLock = healthyLocation.lock;
  renewalCallbacks[0]();
  await releaseHealthy();
  assert.equal(healthyLock.lost, undefined);
  renewalCallbacks[0]();

  const failing = await fixture(t, { failRenewal: true });
  const failingLocation = failing.location();
  let nowCalls = 0;
  t.mock.method(Date, 'now', () => nowCalls++ < 2 ? 0 : 20_000);
  const releaseFailing = await acquireConsulStateLock(failingLocation, 'plan');
  renewalCallbacks[1]();
  await failingLocation.lock.renewal;
  assert.equal(failingLocation.lock.lost, true);
  await assert.rejects(writeConsulState(failingLocation, '{"version":4}'), /lock was lost/u);
  await releaseFailing();
});

