import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  acquireStateLocationLock,
  backupStateLocation,
  forceUnlockStateLocation,
  initializeStateLocation,
  listStateLocationWorkspaces,
  readStateLocation,
  stateLocationForWorkspace,
  writeStateLocation,
} from '../dist/state/backend.js';
import { createHttpStateLocation } from '../dist/state/http-backend.js';
import { createInmemStateLocation } from '../dist/state/inmem-backend.js';
import { stateLocationForBackend } from '../dist/state/local-backend.js';
import { emptyStateSource } from '../dist/state/statefile.js';

test('routes in-memory state operations and preserves local workspace behavior', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'terraform-state-router-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lockedInmem = createInmemStateLocation({ lock_id: 'router-lock' }, 'default');
  const remote = { workspace: 'default', filename: lockedInmem.displayName, inmem: lockedInmem };
  await assert.rejects(forceUnlockStateLocation(remote, 'wrong-lock'), /does not match/);
  await forceUnlockStateLocation(remote, 'router-lock');

  const state = emptyStateSource(randomUUID());
  await initializeStateLocation(remote);
  await writeStateLocation(remote, state);
  assert.equal((await readStateLocation(remote)).found, true);
  assert.deepEqual(await listStateLocationWorkspaces(remote), ['default']);
  await backupStateLocation(remote, state, join(root, 'backups', 'state.tfstate'), root);
  const release = await acquireStateLocationLock(remote, 0, 'router test');
  await release();
  await release();
  await assert.rejects(forceUnlockStateLocation(remote, 'no-longer-locked'), /not locked/);

  const blue = stateLocationForWorkspace(remote, 'blue');
  assert.equal(blue.filename, 'inmem://blue');
  await initializeStateLocation(blue);
  assert.deepEqual(await listStateLocationWorkspaces(remote), ['blue', 'default']);
  await assert.rejects(Promise.resolve().then(() => stateLocationForWorkspace(remote, '../blue')), /not a valid path segment/);

  const local = {
    workspace: 'default',
    filename: join(root, 'terraform.tfstate'),
    defaultFilename: join(root, 'terraform.tfstate'),
    workspaceDirectory: join(root, 'terraform.tfstate.d'),
  };
  await writeStateLocation(local, state);
  assert.equal((await readStateLocation(local)).found, true);
  assert.deepEqual(await listStateLocationWorkspaces(local), ['default']);
  assert.equal(stateLocationForWorkspace(local, 'default').filename, local.defaultFilename);
  assert.equal(stateLocationForWorkspace(local, 'blue').filename, join(local.workspaceDirectory, 'blue', 'terraform.tfstate'));
  await backupStateLocation(local, state, join(root, 'ignored-backup.tfstate'), root);
  const releaseLocal = await acquireStateLocationLock(local, 0, 'local router test');
  await releaseLocal();
  await assert.rejects(forceUnlockStateLocation(local, 'other-process'), /cannot be force-unlocked/);

  const missingWorkspaceDirectory = { ...local, filename: join(root, 'missing.tfstate'), workspaceDirectory: join(root, 'missing') };
  assert.deepEqual(await listStateLocationWorkspaces(missingWorkspaceDirectory), ['default']);
  mkdirSync(join(root, 'valid-workspaces', 'blue'), { recursive: true });
  mkdirSync(join(root, 'valid-workspaces', ' invalid'), { recursive: true });
  const directories = { ...local, workspaceDirectory: join(root, 'valid-workspaces') };
  assert.deepEqual(await listStateLocationWorkspaces(directories), ['default', 'blue']);
});

test('routes HTTP state reads, writes, locks, workspaces, initialization, and backups', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'terraform-http-state-router-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  let currentState;
  let currentLock;
  const releasedLockIds = new Set();
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: request.method, url: request.url, body });

    if (request.url === '/state' && request.method === 'GET') {
      response.statusCode = currentState === undefined ? 404 : 200;
      response.end(currentState ?? '');
      return;
    }
    if (request.url === '/state' && request.method === 'PUT') {
      currentState = body;
      response.statusCode = 200;
      response.end();
      return;
    }
    if (request.url === '/lock' && request.method === 'LOCK') {
      const lock = JSON.parse(body);
      if (currentLock) {
        response.statusCode = 409;
        response.end(JSON.stringify(currentLock));
        return;
      }
      currentLock = lock;
      response.statusCode = 200;
      response.end();
      return;
    }
    if (request.url === '/unlock' && request.method === 'UNLOCK') {
      const unlock = JSON.parse(body);
      if (currentLock?.ID === unlock.ID) {
        currentLock = undefined;
        releasedLockIds.add(unlock.ID);
      }
      response.statusCode = currentLock === undefined || releasedLockIds.has(unlock.ID) ? 200 : 409;
      response.end();
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));

  const port = server.address().port;
  const address = `http://127.0.0.1:${port}/state`;
  const http = createHttpStateLocation({
    address,
    updateMethod: 'PUT',
    lockAddress: `http://127.0.0.1:${port}/lock`,
    unlockAddress: `http://127.0.0.1:${port}/unlock`,
    retryMax: 0,
  }, 'default');
  const location = { workspace: 'default', filename: address, http };

  await initializeStateLocation(location);
  const missing = await readStateLocation(location);
  assert.equal(missing.found, false);
  assert.equal(missing.source, emptyStateSource());

  const state = emptyStateSource(randomUUID());
  await writeStateLocation(location, state);
  const written = await readStateLocation(location);
  assert.equal(written.found, true);
  assert.ok(written.state);
  assert.equal(currentState, `${state.trim()}\n`);
  assert.deepEqual(await listStateLocationWorkspaces(location), ['default']);
  assert.equal(stateLocationForWorkspace(location, 'default').workspace, 'default');
  assert.throws(() => stateLocationForWorkspace(location, 'blue'), /does not support named workspaces/);

  const release = await acquireStateLocationLock(location, 0, 'router HTTP test');
  const lockId = http.lockInfo.ID;
  assert.equal(currentLock.ID, lockId);
  await release();
  assert.equal(currentLock, undefined);
  await forceUnlockStateLocation(location, lockId);

  const backup = join(root, 'backups', 'state.tfstate');
  await backupStateLocation(location, state, backup, root);
  assert.equal((await readStateLocation(location)).found, true);
  assert.deepEqual(requests.map(({ method, url }) => `${method} ${url}`), [
    'GET /state',
    'GET /state',
    'PUT /state',
    'GET /state',
    'LOCK /lock',
    'UNLOCK /unlock',
    'UNLOCK /unlock',
    'GET /state',
  ]);
});

test('routes named workspace selection for every remote backend', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'terraform-workspace-router-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cases = [
    ['s3', { bucket: 'statebucket', key: 'state', region: 'us-east-1' }],
    ['gcs', { bucket: 'statebucket' }],
    ['azurerm', { storage_account_name: 'account', container_name: 'container', key: 'state' }],
    ['pg', { conn_str: 'postgresql://user:pass@localhost:5432/db?sslmode=disable' }],
    ['consul', { address: 'http://127.0.0.1:8500', path: 'team/state' }],
    ['kubernetes', { secret_suffix: 'tf', namespace: 'default', token: 'fixture' }],
    ['cos', { bucket: 'statebucket-123', region: 'ap-guangzhou' }],
    ['inmem', {}],
    ['oss', { bucket: 'statebucket', region: 'cn-beijing' }],
    ['oci', { namespace: 'team', bucket: 'state' }],
    ['remote', { hostname: 'example.test', organization: 'org', token: 'fixture', workspaces: { prefix: 'team-' } }],
  ];

  for (const [backend, settings] of cases) {
    const initial = stateLocationForBackend(root, backend, settings, 'default');
    const selected = stateLocationForWorkspace(initial, 'blue');
    assert.equal(selected.workspace, 'blue', backend);
    assert.notEqual(selected.filename, initial.filename, backend);
  }
  const http = stateLocationForBackend(root, 'http', { address: 'https://example.test/state' }, 'default');
  assert.equal(stateLocationForWorkspace(http, 'default').filename, http.filename);
  assert.throws(() => stateLocationForWorkspace(http, 'blue'), /does not support named workspaces/);
  const incomplete = { workspace: 'default', filename: 'missing' };
  assert.throws(() => stateLocationForWorkspace(incomplete, 'blue'), /does not include workspace paths/);
});

test('routes backend operations to the selected storage connector', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'terraform-route-dispatch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const names = ['hcp', 's3', 'http', 'gcs', 'azure', 'pg', 'consul', 'kubernetes', 'cos', 'oss', 'oci', 'inmem'];
  const probe = (name) => {
    const error = new Error(`routed to ${name}`);
    let reads = 0;
    const location = { workspace: 'default', filename: join(root, 'state.tfstate') };
    Object.defineProperty(location, name, {
      get() {
        reads += 1;
        if (reads === 1) return {};
        throw error;
      },
    });
    return { location, error };
  };

  for (const name of names) {
    const { location, error } = probe(name);
    await assert.rejects(readStateLocation(location), (actual) => actual === error, name);
  }
  for (const name of names) {
    const { location, error } = probe(name);
    await assert.rejects(writeStateLocation(location, '{}'), (actual) => actual === error, name);
  }
  for (const name of names) {
    const { location, error } = probe(name);
    await assert.rejects(acquireStateLocationLock(location, 0, 'dispatch test'), (actual) => actual === error, name);
  }
  for (const name of names.filter((item) => item !== 'pg')) {
    const { location, error } = probe(name);
    await assert.rejects(forceUnlockStateLocation(location, 'lock'), (actual) => actual === error, name);
  }
  await assert.rejects(forceUnlockStateLocation({ workspace: 'default', filename: 'postgres', pg: {} }, 'lock'), /released by their owning database session/);
  for (const name of names.filter((item) => item !== 'http' && item !== 'inmem')) {
    const { location, error } = probe(name);
    await assert.rejects(listStateLocationWorkspaces(location), (actual) => actual === error, name);
  }
  assert.ok((await listStateLocationWorkspaces({ workspace: 'default', filename: 'inmem', inmem: {} })).includes('default'));
  for (const name of names) {
    const { location, error } = probe(name);
    await assert.rejects(initializeStateLocation(location), (actual) => actual === error, name);
  }

  const backupPath = join(root, 'remote', 'backup.tfstate');
  await backupStateLocation({ workspace: 'default', filename: 'hcp://state', hcp: {} }, '{}', backupPath, root);
  assert.equal(readFileSync(backupPath, 'utf8'), '{}\n');

  const s3Location = {
    workspace: 'default', filename: 's3://bucket/key',
    s3: {
      options: { bucket: 'bucket', key: 'key' }, bucket: 'bucket', key: 'key',
      client: { send: async () => ({}) }, encrypt: false, useLockfile: false,
    },
  };
  assert.equal((await readStateLocation(s3Location)).found, false);

  const notFound = Object.assign(new Error('missing object'), { code: 404 });
  const gcsLocation = {
    workspace: 'default', filename: 'gs://bucket/state',
    gcs: {
      options: {}, bucket: 'bucket', prefix: '', objectName: 'state', lockObjectName: 'state.tflock',
      authSource: {}, storageOptions: {}, client: { bucket: () => ({ file: () => ({ download: async () => { throw notFound; } }) }) },
      impersonationReady: true,
    },
  };
  assert.equal((await readStateLocation(gcsLocation)).found, false);
});
