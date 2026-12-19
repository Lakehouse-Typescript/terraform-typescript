import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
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

async function fixture(t) {
  const records = new Map();
  const sessions = new Set();
  let modifyIndex = 0;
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
      send(sessions.has(id) ? 200 : 404, sessions.has(id) ? [{ ID: id }] : []);
      return;
    }
    if (route === '/v1/txn' && incoming.method === 'PUT') {
      const operations = JSON.parse(body.toString('utf8'));
      const results = [];
      for (const operation of operations) {
        const item = operation.KV;
        if (item.Verb === 'cas') {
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
        const keys = [...records.keys()].filter((entry) => entry.startsWith(key)).sort();
        send(keys.length ? 200 : 404, keys);
        return;
      }
      if (incoming.method === 'GET') {
        const pair = records.get(key);
        send(pair ? 200 : 404, pair ? [pair] : []);
        return;
      }
      if (incoming.method === 'PUT' && url.searchParams.has('acquire')) {
        const session = url.searchParams.get('acquire');
        const pair = records.get(key);
        if (!pair?.Session && session && sessions.has(session)) {
          store(key, body.toString('base64'), Number(url.searchParams.get('flags') ?? 0), session);
          send(200, 'true', 'text/plain');
        } else send(200, 'false', 'text/plain');
        return;
      }
      if (incoming.method === 'PUT' && url.searchParams.has('release')) {
        const session = url.searchParams.get('release');
        const pair = records.get(key);
        if (pair?.Session === session) {
          delete pair.Session;
          pair.ModifyIndex = ++modifyIndex;
          send(200, 'true', 'text/plain');
        } else send(200, 'false', 'text/plain');
        return;
      }
      if (incoming.method === 'PUT') {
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
  return { records, location };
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

test('locks state with sessions and releases or force-unlocks safely', async (t) => {
  const { location } = await fixture(t);
  const first = location();
  const release = await acquireConsulStateLock(first, 'apply');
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
  await initializeConsulState(location({}, 'blue'), 'blue');
});

