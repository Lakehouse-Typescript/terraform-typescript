import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createConnection } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import forge from 'node-forge';
import test from 'node:test';
import {
  acquireKubernetesStateLock,
  createKubernetesStateLocation,
  deleteKubernetesLease,
  deleteKubernetesState,
  forceUnlockKubernetesState,
  initializeKubernetesState,
  listKubernetesWorkspaces,
  readKubernetesState,
  writeKubernetesState,
} from '../dist/state/kubernetes-backend.js';

function apiFixture(t) {
  const secrets = new Map();
  const leases = new Map();
  const requests = [];
  const conflicts = [];
  let invalidJsonResponse = false;
  let emptyResponse = false;
  let omitListItems = false;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const kind = url.pathname.endsWith('/secrets') || url.pathname.includes('/secrets/') ? 'secrets'
      : url.pathname.endsWith('/leases') || url.pathname.includes('/leases/') ? 'leases' : undefined;
    if (!kind) {
      response.writeHead(404).end(JSON.stringify({ message: 'Unknown endpoint.' }));
      return;
    }
    const prefix = kind === 'secrets' ? '/api/v1/namespaces/' : '/apis/coordination.k8s.io/v1/namespaces/';
    const tail = url.pathname.slice(prefix.length);
    const [namespace, , encodedName] = tail.split('/');
    const name = encodedName ? decodeURIComponent(encodedName) : undefined;
    const store = kind === 'secrets' ? secrets : leases;
    let body = '';
    for await (const chunk of request) body += chunk;
    const value = body ? JSON.parse(body) : undefined;
    requests.push({ method: request.method, kind, name, namespace, authorization: request.headers.authorization, query: url.searchParams.get('labelSelector'), body: value });

    const conflictIndex = conflicts.findIndex((entry) => entry.method === request.method && entry.kind === kind
      && (entry.name === undefined || entry.name === name));
    if (conflictIndex >= 0) {
      const [conflict] = conflicts.splice(conflictIndex, 1);
      response.writeHead(conflict.status, { 'Content-Type': 'application/json' })
        .end(JSON.stringify(conflict.body ?? { message: 'resource version conflict' }));
      return;
    }
    if (invalidJsonResponse) {
      invalidJsonResponse = false;
      response.writeHead(200, { 'Content-Type': 'application/json' }).end('{broken');
      return;
    }
    if (emptyResponse) {
      emptyResponse = false;
      response.writeHead(200, { 'Content-Type': 'application/json' }).end();
      return;
    }
    if (request.method === 'GET' && !name) {
      if (omitListItems) {
        omitListItems = false;
        response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
        return;
      }
      const filters = (url.searchParams.get('labelSelector') ?? '').split(',').filter(Boolean)
        .map((pair) => pair.split('='));
      const items = [...store.values()].filter((entry) => filters.every(([key, expected]) => entry.metadata?.labels?.[key] === expected));
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ items }));
      return;
    }
    if (request.method === 'GET') {
      const entry = store.get(name);
      response.writeHead(entry ? 200 : 404, { 'Content-Type': 'application/json' })
        .end(JSON.stringify(entry ?? { message: 'not found' }));
      return;
    }
    if (request.method === 'POST') {
      if (store.has(value.metadata.name)) {
        response.writeHead(409, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'already exists' }));
        return;
      }
      const created = { ...value, metadata: { ...value.metadata, resourceVersion: '1' } };
      store.set(created.metadata.name, created);
      response.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify(created));
      return;
    }
    if (request.method === 'PUT') {
      const previous = store.get(name);
      const updated = { ...value, metadata: { ...value.metadata, resourceVersion: String(Number(previous?.metadata?.resourceVersion ?? 0) + 1) } };
      store.set(name, updated);
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(updated));
      return;
    }
    if (request.method === 'DELETE') {
      const current = store.get(name);
      const expected = value?.preconditions?.resourceVersion;
      if (!current) {
        response.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'not found' }));
        return;
      }
      if (expected && expected !== current.metadata?.resourceVersion) {
        response.writeHead(409, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'resource version changed' }));
        return;
      }
      store.delete(name);
      response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      return;
    }
    response.writeHead(405, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'Unsupported method.' }));
  });
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  return new Promise((resolve) => {
    server.once('listening', () => {
      const address = `http://127.0.0.1:${server.address().port}`;
      const location = (workspace = 'default', overrides = {}) => createKubernetesStateLocation({
        secret_suffix: 'coverage',
        namespace: 'testing',
        host: address,
        token: 'fixture-token',
        load_config_file: false,
        ...overrides,
      }, workspace);
      resolve({ address, location, secrets, leases, requests, conflicts,
        setInvalidJsonResponse: () => { invalidJsonResponse = true; },
        setEmptyResponse: () => { emptyResponse = true; },
        omitNextListItems: () => { omitListItems = true; } });
    });
  });
}

test('stores, chunks, restores, shrinks, and deletes state through the Kubernetes API', async (t) => {
  const api = await apiFixture(t);
  const location = api.location();
  assert.equal(await readKubernetesState(location), undefined);
  assert.equal(api.requests[0].authorization, 'Bearer fixture-token');

  await writeKubernetesState(location, 'first state');
  assert.equal(await readKubernetesState(location), 'first state');
  assert.equal(api.secrets.size, 1);
  assert.equal(api.secrets.get(location.name).metadata.namespace, 'testing');
  assert.equal(api.secrets.get(location.name).metadata.labels.tfstateWorkspace, 'default');

  const largeState = randomBytes(1_100_000).toString('base64');
  await writeKubernetesState(location, largeState);
  assert.equal(api.secrets.size, 2);
  assert.equal(api.secrets.has(`${location.name}-part-1`), true);
  assert.equal(await readKubernetesState(location), largeState);

  await writeKubernetesState(location, 'smaller state');
  assert.equal(api.secrets.size, 1);
  assert.equal(await readKubernetesState(location), 'smaller state');
  await deleteKubernetesState(location);
  assert.equal(api.secrets.size, 0);
  assert.equal(await readKubernetesState(location), undefined);
});

test('rejects malformed state chunk names, gaps, invalid JSON, and unowned secrets', async (t) => {
  const api = await apiFixture(t);
  const location = api.location();
  const labels = {
    tfstate: 'true',
    tfstateSecretSuffix: 'coverage',
    tfstateWorkspace: 'default',
    'app.kubernetes.io/managed-by': 'terraform',
  };

  api.secrets.set(`${location.name}-part-2`, { metadata: { name: `${location.name}-part-2`, labels }, data: { tfstate: '' } });
  await assert.rejects(readKubernetesState(location), /part is missing/);
  api.secrets.clear();

  api.secrets.set('unexpected-name', { metadata: { name: 'unexpected-name', labels }, data: { tfstate: '' } });
  await assert.rejects(readKubernetesState(location), /unexpected name/);
  api.secrets.clear();

  api.secrets.set(location.name, { metadata: { name: location.name, labels }, data: {} });
  assert.equal(await readKubernetesState(location), undefined);
  api.secrets.clear();

  api.setInvalidJsonResponse();
  await assert.rejects(readKubernetesState(location), /invalid JSON response/);

  await writeKubernetesState(location, 'owned');
  const secret = api.secrets.get(location.name);
  api.conflicts.push({ method: 'GET', kind: 'secrets', name: location.name, status: 500, body: [] });
  await assert.rejects(writeKubernetesState(location, 'replacement'), /HTTP 500/);
  api.secrets.set(location.name, { ...secret, metadata: { ...secret.metadata, labels: { ...labels, tfstateWorkspace: 'elsewhere' } } });
  await assert.rejects(writeKubernetesState(location, 'replacement'), /does not belong to this state/);
  await deleteKubernetesState(location);
  assert.equal(api.secrets.has(location.name), true);
  api.secrets.set(location.name, { metadata: { name: location.name, labels }, data: {} });
  await deleteKubernetesState(location);
  assert.equal(api.secrets.has(location.name), false);
  const secretDelete = api.requests.findLast((request) => request.method === 'DELETE' && request.kind === 'secrets');
  assert.equal(secretDelete.body.preconditions, undefined);
});

test('initializes state once and lists only matching non-default workspaces', async (t) => {
  const api = await apiFixture(t);
  const location = api.location();
  await initializeKubernetesState(location);
  const initialized = await readKubernetesState(location);
  assert.equal(JSON.parse(initialized).version, 4);
  const writeCount = api.requests.filter((request) => request.method === 'POST' && request.kind === 'secrets').length;
  await initializeKubernetesState(location);
  assert.equal(api.requests.filter((request) => request.method === 'POST' && request.kind === 'secrets').length, writeCount);

  api.secrets.set('tfstate-blue-coverage', { metadata: { name: 'tfstate-blue-coverage', labels: {
    tfstate: 'true', tfstateSecretSuffix: 'coverage', tfstateWorkspace: 'blue',
  } } });
  api.secrets.set('tfstate-default-coverage', { metadata: { name: 'tfstate-default-coverage', labels: {
    tfstate: 'true', tfstateSecretSuffix: 'coverage', tfstateWorkspace: 'default',
  } } });
  api.secrets.set('tfstate-other-coverage', { metadata: { name: 'tfstate-other-coverage', labels: {
    tfstate: 'true', tfstateSecretSuffix: 'other', tfstateWorkspace: 'other',
  } } });
  assert.deepEqual(await listKubernetesWorkspaces(location), ['default', 'blue']);
  api.omitNextListItems();
  assert.deepEqual(await listKubernetesWorkspaces(location), ['default']);
});

test('acquires, retries, validates, releases, and removes Kubernetes leases', async (t) => {
  const api = await apiFixture(t);
  const location = api.location();
  api.conflicts.push({ method: 'POST', kind: 'leases', status: 409 });
  const release = await acquireKubernetesStateLock(location, 'apply', 1_000);
  const lockName = `lock-${location.name}`;
  assert.equal(api.leases.get(lockName).spec.holderIdentity, location.lockId);
  await assert.rejects(acquireKubernetesStateLock(location, 'nested'), /already locked by this operation/);
  await assert.rejects(forceUnlockKubernetesState(location, 'wrong-id'), /lock ID does not match/);
  await release();
  await release();
  assert.equal(api.leases.get(lockName).spec.holderIdentity, undefined);
  assert.equal(location.lockId, undefined);
  await deleteKubernetesLease(location);
  assert.equal(api.leases.has(lockName), false);
  assert.ok(api.requests.filter((request) => request.method === 'POST' && request.kind === 'leases').length >= 2);

  await assert.rejects(forceUnlockKubernetesState(location, 'missing'), /already unlocked/);
  await assert.rejects(acquireKubernetesStateLock(location, 'apply', -1), /non-negative/);
  await assert.rejects(acquireKubernetesStateLock(location, 'apply', Number.NaN), /non-negative/);
  api.conflicts.push({ method: 'POST', kind: 'leases', status: 500, body: [] });
  await assert.rejects(acquireKubernetesStateLock(location, 'apply', 100), /HTTP 500/);

  api.leases.set(lockName, {
    metadata: { name: lockName, resourceVersion: '1', labels: {
      tfstate: 'true', tfstateSecretSuffix: 'coverage', tfstateWorkspace: 'default',
    } },
    spec: { holderIdentity: 'held-elsewhere' },
  });
  await assert.rejects(acquireKubernetesStateLock(location, 'plan', 1), /state is locked/);
  await deleteKubernetesLease(location);
  api.leases.set(lockName, {
    metadata: { name: lockName, resourceVersion: '2', labels: {
      tfstate: 'false', tfstateSecretSuffix: 'other', tfstateWorkspace: 'other',
    } },
    spec: {},
  });
  await assert.rejects(deleteKubernetesLease(location), /does not belong/);
  api.leases.delete(lockName);
  await deleteKubernetesLease(location);

  const unlockedLease = {
    metadata: { name: lockName, resourceVersion: '5', labels: {
      tfstate: 'true', tfstateSecretSuffix: 'coverage', tfstateWorkspace: 'default',
    } },
    spec: {},
  };
  api.leases.set(lockName, unlockedLease);
  for (const status of [404, 409]) {
    api.conflicts.push({ method: 'DELETE', kind: 'leases', status });
    await deleteKubernetesLease(location);
    assert.equal(api.leases.has(lockName), true);
  }
  await deleteKubernetesLease(location);
  assert.equal(api.leases.has(lockName), false);

  api.leases.set(lockName, {
    metadata: { name: lockName, labels: { tfstate: 'true', tfstateSecretSuffix: 'coverage', tfstateWorkspace: 'default' } },
    spec: {},
  });
  await deleteKubernetesLease(location);
  assert.equal(api.leases.has(lockName), true);
  api.leases.set(lockName, {
    ...api.leases.get(lockName),
    metadata: { ...api.leases.get(lockName).metadata, resourceVersion: '9' },
  });
  api.conflicts.push({ method: 'DELETE', kind: 'leases', status: 500, body: [] });
  await assert.rejects(deleteKubernetesLease(location), /HTTP 500/);
});

test('requires Kubernetes string settings and a state suffix', () => {
  assert.throws(() => createKubernetesStateLocation({ secret_suffix: 7 }, 'default'), /must be a string/);
  assert.throws(() => createKubernetesStateLocation({}, 'default'), /requires secret_suffix/);
  assert.throws(() => createKubernetesStateLocation({ secret_suffix: 'team', namespace: 7 }, 'default'), /must be a string/);
});

test('updates an existing unheld lease without replacing its metadata', async (t) => {
  const api = await apiFixture(t);
  const location = api.location();
  const lockName = `lock-${location.name}`;
  api.leases.set(lockName, {
    apiVersion: 'coordination.k8s.io/v1',
    kind: 'Lease',
    metadata: {
      name: lockName,
      namespace: 'testing',
      resourceVersion: '7',
      labels: {
        tfstate: 'true', tfstateSecretSuffix: 'coverage', tfstateWorkspace: 'default',
      },
      annotations: { retained: 'yes' },
    },
    spec: { leaseDurationSeconds: 30 },
  });

  const release = await acquireKubernetesStateLock(location, 'refresh');
  const updated = api.leases.get(lockName);
  assert.equal(updated.metadata.annotations.retained, 'yes');
  assert.equal(updated.spec.leaseDurationSeconds, 30);
  assert.equal(updated.spec.holderIdentity, location.lockId);
  await release();
});

test('validates API host, booleans, paths, and exec settings before sending requests', async (t) => {
  const api = await apiFixture(t);
  const malformedHost = api.location('default', { host: 'https://user:password@example.test' });
  await assert.rejects(readKubernetesState(malformedHost), /host must be an HTTP or HTTPS URL/);
  const invalidBoolean = api.location('default', { host: 'https://example.test', insecure: 'sometimes' });
  await assert.rejects(readKubernetesState(invalidBoolean), /Invalid Kubernetes insecure setting/);
  const invalidPaths = api.location('default', { config_paths: 'not-a-list' });
  await assert.rejects(readKubernetesState(invalidPaths), /config_paths setting must be a list/);
  const invalidPathEntry = api.location('default', { config_paths: [42] });
  await assert.rejects(readKubernetesState(invalidPathEntry), /config_paths setting must be a list/);
  assert.equal(await readKubernetesState(api.location('default', { config_paths: [] })), undefined);
  const invalidExec = api.location('default', { exec: 'not-an-object' });
  await assert.rejects(readKubernetesState(invalidExec), /exec setting must be an object/);
  const missingExecFields = api.location('default', { exec: { command: 'credential' } });
  await assert.rejects(readKubernetesState(missingExecFields), /requires command and api_version/);
  const invalidExecEnvironment = api.location('default', {
    exec: { command: 'credential', api_version: 'client.authentication.k8s.io/v1', env: { TOKEN: 3 } },
  });
  await assert.rejects(readKubernetesState(invalidExecEnvironment), /Invalid Kubernetes exec environment/);

  const location = api.location();
  assert.equal(await readKubernetesState(location), undefined);
  assert.ok(api.requests.every((request) => request.method === 'GET'));
});

test('uses in-cluster service settings and resolves relative exec credential commands', async (t) => {
  const api = await apiFixture(t);
  const previousHost = process.env.KUBERNETES_SERVICE_HOST;
  const previousPort = process.env.KUBERNETES_SERVICE_PORT;
  try {
    delete process.env.KUBERNETES_SERVICE_HOST;
    delete process.env.KUBERNETES_SERVICE_PORT;
    await assert.rejects(readKubernetesState(api.location('default', { in_cluster_config: true })), /service host and port/);

    process.env.KUBERNETES_SERVICE_PORT = '443';
    for (const host of ['2001:db8::1', '[2001:db8::1]']) {
      process.env.KUBERNETES_SERVICE_HOST = host;
      assert.equal(await readKubernetesState(api.location('default', {
        in_cluster_config: true,
        cluster_ca_certificate: 'fixture-ca',
      })), undefined);
    }
  } finally {
    if (previousHost === undefined) delete process.env.KUBERNETES_SERVICE_HOST;
    else process.env.KUBERNETES_SERVICE_HOST = previousHost;
    if (previousPort === undefined) delete process.env.KUBERNETES_SERVICE_PORT;
    else process.env.KUBERNETES_SERVICE_PORT = previousPort;
  }

  const directory = mkdtempSync(join(tmpdir(), 'terraform-kube-relative-exec-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const plugin = join(directory, 'credential.mjs');
  const configPath = join(directory, 'config.json');
  writeFileSync(plugin, '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ apiVersion: "client.authentication.k8s.io/v1", kind: "ExecCredential", status: { token: "relative-token" } }));\n', { mode: 0o755 });
  writeFileSync(configPath, JSON.stringify({
    apiVersion: 'v1',
    kind: 'Config',
    'current-context': 'selected',
    clusters: [{ name: 'cluster', cluster: { server: api.address } }],
    users: [{ name: 'user', user: { exec: {
      apiVersion: 'client.authentication.k8s.io/v1',
      command: './credential.mjs',
      args: [],
      interactiveMode: 'Never',
    } } }],
    contexts: [{ name: 'selected', context: { cluster: 'cluster', user: 'user' } }],
  }));
  const configured = createKubernetesStateLocation({ secret_suffix: 'relative', config_path: configPath }, 'default');
  assert.equal(await readKubernetesState(configured), undefined);
  assert.equal(api.requests.at(-1).authorization, 'Bearer relative-token');
});

test('reports kubeconfig references to missing contexts, clusters, and users', async (t) => {
  const api = await apiFixture(t);
  const directory = mkdtempSync(join(tmpdir(), 'terraform-kube-invalid-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const configurations = [
    [{ 'current-context': 'missing', contexts: [], clusters: [], users: [] }, /selected Kubernetes context was not found/],
    [{ 'current-context': 'selected', contexts: [{ name: 'selected', context: { cluster: 'missing' } }], clusters: [], users: [] },
      /selected Kubernetes cluster was not found/],
    [{ 'current-context': 'selected', contexts: [{ name: 'selected', context: { cluster: 'cluster', user: 'missing' } }],
      clusters: [{ name: 'cluster', cluster: { server: api.address } }], users: [] }, /selected Kubernetes user was not found/],
  ];
  for (const [index, [configuration, error]] of configurations.entries()) {
    const path = join(directory, `config-${index}.json`);
    writeFileSync(path, JSON.stringify(configuration));
    await assert.rejects(readKubernetesState(api.location('default', { config_path: path, load_config_file: true })), error);
  }

  const invalidRoot = join(directory, 'not-an-object.json');
  writeFileSync(invalidRoot, '[]');
  await assert.rejects(readKubernetesState(api.location('default', { config_path: invalidRoot, load_config_file: true })),
    /configuration must be an object/);

  const malformedCluster = join(directory, 'malformed-cluster.json');
  writeFileSync(malformedCluster, JSON.stringify({ clusters: [{ name: 'malformed', cluster: 'not-an-object' }] }));
  await assert.rejects(readKubernetesState(api.location('default', { config_path: malformedCluster, load_config_file: true })),
    /cluster\.server is missing/);

  const malformedUser = join(directory, 'malformed-user.json');
  writeFileSync(malformedUser, JSON.stringify({ users: [{ name: 'ignored', user: 'not-an-object' }] }));
  assert.equal(await readKubernetesState(api.location('default', { config_path: malformedUser, load_config_file: true })), undefined);

  const absent = api.location('default', { config_path: join(directory, 'absent.json'), load_config_file: true });
  assert.equal(await readKubernetesState(absent), undefined);

  const savedEnvironment = new Map(['HOME', 'KUBE_CONFIG_PATH', 'KUBE_CONFIG_PATHS', 'KUBECONFIG']
    .map((name) => [name, process.env[name]]));
  process.env.HOME = directory;
  for (const name of ['KUBE_CONFIG_PATH', 'KUBE_CONFIG_PATHS', 'KUBECONFIG']) delete process.env[name];
  try {
    assert.equal(await readKubernetesState(api.location('default', { load_config_file: true })), undefined);
    const homeConfig = join(directory, 'home-config.json');
    writeFileSync(homeConfig, JSON.stringify({ clusters: [], users: [], contexts: [] }));
    assert.equal(await readKubernetesState(api.location('default', {
      config_path: '~/home-config.json', load_config_file: true,
    })), undefined);
    await assert.rejects(readKubernetesState(api.location('default', { config_path: '~', load_config_file: true })));
  } finally {
    for (const [name, value] of savedEnvironment) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }

  const firstPath = join(directory, 'first-config.json');
  const secondPath = join(directory, 'second-config.json');
  writeFileSync(firstPath, JSON.stringify({ 'current-context': 'selected',
    clusters: [{ name: 'cluster', cluster: { server: api.address } }],
    contexts: [{ name: 'selected', context: { cluster: 'cluster' } }] }));
  writeFileSync(secondPath, JSON.stringify({ 'current-context': 'later',
    clusters: [{ name: 'later-cluster', cluster: { server: 'http://127.0.0.1:1' } }],
    contexts: [{ name: 'later', context: { cluster: 'later-cluster' } }] }));
  const merged = createKubernetesStateLocation({ secret_suffix: 'coverage', namespace: 'testing',
    token: 'fixture-token', config_paths: [firstPath, secondPath], load_config_file: true }, 'default');
  assert.equal(await readKubernetesState(merged), undefined);

  api.omitNextListItems();
  assert.equal(await readKubernetesState(api.location()), undefined);
  api.setEmptyResponse();
  assert.equal(await readKubernetesState(api.location()), undefined);
});

test('loads kubeconfig certificate files and applies basic authentication', async (t) => {
  const api = await apiFixture(t);
  const directory = mkdtempSync(join(tmpdir(), 'terraform-kube-certificate-paths-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const filename of ['ca.pem', 'client.pem', 'client-key.pem']) writeFileSync(join(directory, filename), 'fixture data');
  const configPath = join(directory, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    apiVersion: 'v1', kind: 'Config', 'current-context': 'selected',
    clusters: [{ name: 'cluster', cluster: { server: api.address, 'certificate-authority': 'ca.pem' } }],
    users: [{ name: 'user', user: { 'client-certificate': 'client.pem', 'client-key': 'client-key.pem',
      username: 'fixture-user', password: 'fixture-password' } }],
    contexts: [{ name: 'selected', context: { cluster: 'cluster', user: 'user' } }],
  }));
  const savedEnvironment = new Map(['KUBE_TOKEN', 'KUBE_USER', 'KUBE_PASSWORD'].map((name) => [name, process.env[name]]));
  for (const name of savedEnvironment.keys()) delete process.env[name];
  try {
    const location = createKubernetesStateLocation({ secret_suffix: 'coverage', namespace: 'testing',
      config_path: configPath, load_config_file: true }, 'default');
    assert.equal(await readKubernetesState(location), undefined);
    assert.equal(api.requests.at(-1).authorization,
      `Basic ${Buffer.from('fixture-user:fixture-password').toString('base64')}`);
    const directCredentials = api.location('default', { token: '', username: 'direct-user', password: 'direct-password',
      client_certificate: 'fixture-certificate', client_key: 'fixture-key' });
    assert.equal(await readKubernetesState(directCredentials), undefined);
    assert.equal(api.requests.at(-1).authorization,
      `Basic ${Buffer.from('direct-user:direct-password').toString('base64')}`);
  } finally {
    for (const [name, value] of savedEnvironment) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('uses fallback usernames when acquiring a Kubernetes lease', async (t) => {
  const api = await apiFixture(t);
  const savedEnvironment = new Map(['USER', 'USERNAME'].map((name) => [name, process.env[name]]));
  try {
    delete process.env.USER;
    process.env.USERNAME = 'fixture-user';
    const location = api.location();
    const release = await acquireKubernetesStateLock(location, 'apply');
    const lock = api.leases.get(`lock-${location.name}`);
    assert.match(lock.metadata.annotations['app.terraform.io/lock-info'], /fixture-user@/);
    await release();

    delete process.env.USERNAME;
    const fallbackLocation = api.location('fallback');
    const releaseFallback = await acquireKubernetesStateLock(fallbackLocation, 'apply');
    const fallbackLock = api.leases.get(`lock-${fallbackLocation.name}`);
    assert.match(fallbackLock.metadata.annotations['app.terraform.io/lock-info'], /terraform@/);
    await releaseFallback();
  } finally {
    for (const [name, value] of savedEnvironment) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('uses a configured CA when calling an HTTPS Kubernetes API', async (t) => {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = keys.publicKey;
  certificate.serialNumber = '02';
  certificate.validity.notBefore = new Date(Date.now() - 60_000);
  certificate.validity.notAfter = new Date(Date.now() + 3_600_000);
  certificate.setSubject([{ name: 'commonName', value: '127.0.0.1' }]);
  certificate.setIssuer(certificate.subject.attributes);
  certificate.setExtensions([{ name: 'basicConstraints', cA: true }, {
    name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }],
  }]);
  certificate.sign(keys.privateKey, forge.md.sha256.create());
  const cert = forge.pki.certificateToPem(certificate);
  const server = createHttpsServer({ key: forge.pki.privateKeyToPem(keys.privateKey), cert }, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"items":[]}');
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const host = `https://127.0.0.1:${server.address().port}`;
  const location = createKubernetesStateLocation({ secret_suffix: 'secure', namespace: 'testing', host,
    cluster_ca_certificate: cert, load_config_file: false }, 'default');
  assert.equal(await readKubernetesState(location), undefined);
  const insecure = createKubernetesStateLocation({ secret_suffix: 'secure-insecure', namespace: 'testing', host,
    insecure: true, load_config_file: false }, 'default');
  assert.equal(await readKubernetesState(insecure), undefined);
  const stringInsecure = createKubernetesStateLocation({ secret_suffix: 'secure-string', namespace: 'testing', host,
    insecure: 'true', cluster_ca_certificate: cert, load_config_file: false }, 'default');
  assert.equal(await readKubernetesState(stringInsecure), undefined);
  const stringSecure = createKubernetesStateLocation({ secret_suffix: 'secure-false-string', namespace: 'testing', host,
    insecure: 'false', cluster_ca_certificate: cert, load_config_file: false }, 'default');
  assert.equal(await readKubernetesState(stringSecure), undefined);
});

test('passes exec cluster information through a Kubernetes proxy', async (t) => {
  const requests = [];
  const target = createServer((request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization });
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"items":[]}');
  });
  await new Promise((resolve, reject) => target.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise((resolve, reject) => target.close((error) => error ? reject(error) : resolve())));
  const targetAddress = `http://127.0.0.1:${target.address().port}`;
  const proxy = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"items":[]}');
  });
  proxy.on('connect', (_request, socket, head) => {
    const upstream = createConnection(target.address().port, '127.0.0.1');
    upstream.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error', (error) => socket.destroy(error));
  });
  await new Promise((resolve, reject) => proxy.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise((resolve, reject) => proxy.close((error) => error ? reject(error) : resolve())));
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  const directory = mkdtempSync(join(tmpdir(), 'terraform-kube-exec-proxy-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const caPath = join(directory, 'ca.pem');
  const configPath = join(directory, 'config.json');
  const plugin = join(directory, 'credential.mjs');
  const infoPath = join(directory, 'exec-info.json');
  writeFileSync(caPath, 'proxy CA fixture');
  writeFileSync(plugin, `import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], process.env.KUBERNETES_EXEC_INFO);
process.stdout.write(JSON.stringify({ apiVersion: 'client.authentication.k8s.io/v1beta1', kind: 'ExecCredential',
  status: { token: 'proxy-token' } }));`);
  writeFileSync(configPath, JSON.stringify({
    apiVersion: 'v1', kind: 'Config', 'current-context': 'selected',
    clusters: [{ name: 'cluster', cluster: { server: targetAddress, 'certificate-authority': 'ca.pem',
      'tls-server-name': 'api.internal', 'insecure-skip-tls-verify': true, 'proxy-url': proxyUrl } }],
    users: [{ name: 'user', user: { exec: { command: process.execPath, args: [plugin, infoPath],
      interactiveMode: 'Never', provideClusterInfo: true } } }],
    contexts: [{ name: 'selected', context: { cluster: 'cluster', user: 'user' } }],
  }));
  const location = createKubernetesStateLocation({ secret_suffix: 'proxy', namespace: 'testing',
    config_path: configPath, load_config_file: true }, 'default');
  assert.equal(await readKubernetesState(location), undefined);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].authorization, 'Bearer proxy-token');
  const execInfo = JSON.parse((await import('node:fs')).readFileSync(infoPath, 'utf8'));
  assert.equal(execInfo.apiVersion, 'client.authentication.k8s.io/v1beta1');
  assert.equal(execInfo.spec.cluster['tls-server-name'], 'api.internal');
  assert.equal(execInfo.spec.cluster['insecure-skip-tls-verify'], true);
  assert.equal(execInfo.spec.cluster['certificate-authority-data'], Buffer.from('proxy CA fixture').toString('base64'));
  assert.equal(execInfo.spec.cluster['proxy-url'], proxyUrl);
});
