import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createHash } from 'node:crypto';
import forge from 'node-forge';
import test from 'node:test';
import {
  acquireHttpStateLock,
  createHttpStateLocation,
  forceUnlockHttpState,
  readHttpState,
  writeHttpState,
} from '../dist/state/http-backend.js';

async function mockServer(t, respond) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const current = {
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: Buffer.concat(chunks),
    };
    requests.push(current);
    const reply = await respond(current, requests.length - 1);
    response.writeHead(reply.status, reply.headers ?? {}).end(reply.body ?? '');
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return { address: `http://127.0.0.1:${server.address().port}/state?workspace=default`, requests };
}

async function secureMockServer(t) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = keys.publicKey;
  certificate.serialNumber = '01';
  certificate.validity.notBefore = new Date(Date.now() - 60_000);
  certificate.validity.notAfter = new Date(Date.now() + 3_600_000);
  certificate.setSubject([{ name: 'commonName', value: 'localhost' }]);
  certificate.setIssuer(certificate.subject.attributes);
  certificate.setExtensions([{ name: 'basicConstraints', cA: true }, {
    name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }],
  }]);
  certificate.sign(keys.privateKey, forge.md.sha256.create());
  const cert = forge.pki.certificateToPem(certificate);
  const privateKey = forge.pki.privateKeyToPem(keys.privateKey);
  const server = createHttpsServer({ key: privateKey, cert, requestCert: true, rejectUnauthorized: false }, (request, response) => {
    response.writeHead(200).end(request.socket.getPeerCertificate().subject?.CN ? 'secure' : 'no-client-cert');
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return { address: `https://127.0.0.1:${server.address().port}/state`, cert, privateKey };
}

function location(address, overrides = {}) {
  return createHttpStateLocation({ address, retryMax: 0, retryWaitMin: 0, retryWaitMax: 0, ...overrides }, 'default');
}

test('validates HTTP backend settings and applies defaults', () => {
  assert.throws(() => createHttpStateLocation({ address: 'http://localhost/state' }, 'work'), /does not support named workspaces/);
  assert.throws(() => createHttpStateLocation({ address: ' ' }, 'default'), /requires address/);
  assert.throws(() => createHttpStateLocation({ address: 'bad url' }, 'default'), /must be a valid URL/);
  assert.throws(() => createHttpStateLocation({ address: 'ftp://example.invalid/state' }, 'default'), /must use HTTP or HTTPS/);
  assert.throws(() => createHttpStateLocation({ address: 'http://localhost/state', lockAddress: 'not a url' }, 'default'), /lock_address/);
  assert.throws(() => createHttpStateLocation({ address: 'http://localhost/state', unlockAddress: 'file:///state' }, 'default'), /unlock_address/);
  assert.throws(() => createHttpStateLocation({ address: 'http://localhost/state', clientCertificatePem: 'cert' }, 'default'), /requires both/);
  assert.throws(() => createHttpStateLocation({ address: 'http://localhost/state', retryMax: -1 }, 'default'), /retry_max/);
  assert.throws(() => createHttpStateLocation({ address: 'http://localhost/state', retryWaitMin: 0.5 }, 'default'), /retry_wait_min/);
  assert.throws(() => createHttpStateLocation({ address: 'http://localhost/state', retryWaitMax: -1 }, 'default'), /retry_wait_max/);

  const defaults = createHttpStateLocation({ address: 'http://localhost/state' }, 'default');
  assert.equal(defaults.retryMax, 2);
  assert.equal(defaults.retryWaitMin, 1);
  assert.equal(defaults.retryWaitMax, 30);
  const configured = createHttpStateLocation({
    address: 'http://localhost/state', lockAddress: 'http://localhost/lock', unlockAddress: 'http://localhost/unlock',
    username: 'user', password: 'pass', updateMethod: 'PUT', lockMethod: 'POST', unlockMethod: 'DELETE',
    retryMax: 3, retryWaitMin: 0, retryWaitMax: 2, clientCaCertificatePem: 'ca',
    clientCertificatePem: 'cert', clientPrivateKeyPem: 'key', skipCertVerification: true,
  }, 'default');
  assert.equal(configured.updateMethod, 'PUT');
  assert.equal(configured.lockMethod, 'POST');
  assert.equal(configured.unlockMethod, 'DELETE');
  assert.equal(configured.retryMax, 3);
  assert.equal(configured.skipCertVerification, true);
  assert.equal(configured.clientCaCertificatePem, 'ca');
  assert.equal(configured.clientCertificatePem, 'cert');
  assert.equal(configured.clientPrivateKeyPem, 'key');
});

test('reads state content and handles empty, absent, and error responses', async (t) => {
  const replies = [
    { status: 200, body: 'state-json' }, { status: 200 }, { status: 204 }, { status: 404 },
    { status: 401 }, { status: 403 }, { status: 500 }, { status: 418 },
  ];
  const server = await mockServer(t, (_request, index) => replies[index] ?? { status: 200, body: 'state-json' });
  const state = location(server.address);
  assert.equal(await readHttpState(state), 'state-json');
  assert.equal(await readHttpState(state), undefined);
  assert.equal(await readHttpState(state), undefined);
  assert.equal(await readHttpState(state), undefined);
  await assert.rejects(readHttpState(state), /requires auth/);
  await assert.rejects(readHttpState(state), /rejected the configured credentials/);
  await assert.rejects(readHttpState(state), /internal server error/);
  await assert.rejects(readHttpState(state), /status 418 for GET/);
});

test('writes state with lock IDs and supports force unlock', async (t) => {
  const replies = [{ status: 200 }, { status: 201 }, { status: 204 }, { status: 500 }, { status: 500 }, { status: 200 }];
  const server = await mockServer(t, (_request, index) => replies[index] ?? { status: 200 });
  const state = location(server.address, {
    username: 'alice', password: 'secret', updateMethod: 'PUT', unlockAddress: new URL('/unlock', server.address).toString(),
  });
  state.lockId = 'lock-token';
  await writeHttpState(state, '{"value":1}');
  await writeHttpState(state, '{"value":2}');
  await writeHttpState(state, '{"value":3}');
  assert.equal(server.requests[0].method, 'PUT');
  assert.match(server.requests[0].url, /ID=lock-token/);
  assert.equal(server.requests[0].headers.authorization, `Basic ${Buffer.from('alice:secret').toString('base64')}`);
  assert.equal(server.requests[0].headers['content-type'], 'application/json');
  assert.equal(server.requests[0].body.toString(), '{"value":1}');
  assert.equal(server.requests[0].headers['content-md5'], createHash('md5').update(server.requests[0].body).digest('base64'));
  await assert.rejects(writeHttpState(state, 'fail'), /update returned status 500/);
  await assert.rejects(forceUnlockHttpState(state, 'id'), /unlock returned status 500/);
  await forceUnlockHttpState(state, 'id');
  assert.deepEqual(JSON.parse(server.requests.at(-1).body.toString()), { ID: 'id' });
  await assert.rejects(forceUnlockHttpState(location(server.address), 'id'), /does not configure an unlock_address/);
});

test('acquires and releases HTTP state locks and parses lock-holder details', async (t) => {
  let unlockStatus = 200;
  const server = await mockServer(t, (request) => {
    if (request.method === 'LOCK') return { status: 200 };
    if (request.method === 'UNLOCK') return { status: unlockStatus };
    return { status: 404 };
  });
  const state = location(server.address, {
    lockAddress: new URL('/lock', server.address).toString(),
    unlockAddress: new URL('/unlock', server.address).toString(),
  });
  const release = await acquireHttpStateLock(state, 'apply');
  assert.ok(state.lockId);
  assert.equal(state.lockInfo.Operation, 'apply');
  assert.equal(server.requests[0].method, 'LOCK');
  assert.equal(server.requests[0].headers['content-md5'], createHash('md5').update(server.requests[0].body).digest('base64'));
  await release();
  assert.equal(state.lockId, undefined);
  assert.equal(state.lockInfo, undefined);
  assert.equal(server.requests[1].method, 'UNLOCK');
  assert.deepEqual(JSON.parse(server.requests[1].body.toString()).ID, JSON.parse(server.requests[0].body.toString()).ID);

  const currentId = await acquireHttpStateLock(state, 'refresh');
  state.lockId = undefined;
  const requestCount = server.requests.length;
  await currentId();
  assert.equal(server.requests.length, requestCount);

  unlockStatus = 500;
  const failingReleaseState = location(server.address, {
    lockAddress: new URL('/lock', server.address).toString(), unlockAddress: new URL('/unlock', server.address).toString(),
  });
  const failingRelease = await acquireHttpStateLock(failingReleaseState, 'apply');
  await assert.rejects(failingRelease(), /unlock returned status/);

  const noAddress = location(server.address);
  await (await acquireHttpStateLock(noAddress, 'refresh'))();
  const noUnlock = location(server.address, { lockAddress: new URL('/lock', server.address).toString() });
  await (await acquireHttpStateLock(noUnlock, 'plan'))();
});

test('reports authentication failures, lock conflicts, and invalid timeout values', async (t) => {
  const replies = [
    { status: 401 }, { status: 403 }, { status: 409, body: '{"ID":"holder-1"}' },
    { status: 423, body: '[]' }, { status: 423, body: 'not-json' }, { status: 500 },
  ];
  const server = await mockServer(t, (_request, index) => replies[index] ?? { status: 200 });
  const state = location(server.address, { lockAddress: new URL('/lock', server.address).toString() });
  await assert.rejects(acquireHttpStateLock(state, 'apply'), /requires auth/);
  await assert.rejects(acquireHttpStateLock(state, 'apply'), /rejected the configured credentials/);
  await assert.rejects(acquireHttpStateLock(state, 'apply'), /locked by lock holder-1/);
  await assert.rejects(acquireHttpStateLock(state, 'apply'), /HTTP remote state is locked\./);
  await assert.rejects(acquireHttpStateLock(state, 'apply'), /HTTP remote state is locked\./);
  await assert.rejects(acquireHttpStateLock(state, 'apply'), /lock returned status 500/);
  await assert.rejects(acquireHttpStateLock(state, 'apply', -1), /non-negative duration/);
  await assert.rejects(acquireHttpStateLock(state, 'apply', Number.NaN), /non-negative duration/);
});

test('retries retryable responses and final network errors according to the retry limit', async (t) => {
  let calls = 0;
  const server = await mockServer(t, () => ({ status: ++calls === 1 ? 503 : 200, body: 'ok' }));
  const retrying = location(server.address, { retryMax: 1, retryWaitMin: 0, retryWaitMax: 0 });
  assert.equal(await readHttpState(retrying), 'ok');
  assert.equal(calls, 2);

  const dead = createHttpStateLocation({ address: 'http://127.0.0.1:1/state', retryMax: 1, retryWaitMin: 0, retryWaitMax: 0 }, 'default');
  await assert.rejects(readHttpState(dead), /ECONNREFUSED/);

  const defaultPort = createHttpStateLocation({ address: 'http://127.0.0.1/state', retryMax: 0 }, 'default');
  await assert.rejects(readHttpState(defaultPort), /ECONNREFUSED/);
});


test('retries lock conflicts and sends HTTPS client certificates with configured trust', async (t) => {
  let lockCalls = 0;
  const server = await mockServer(t, (request) => request.method === 'LOCK'
    ? { status: ++lockCalls === 1 ? 409 : 200 }
    : { status: 200 });
  const state = location(server.address, { lockAddress: new URL('/lock', server.address).toString() });
  const previousUser = process.env.USER;
  const previousUsername = process.env.USERNAME;
  delete process.env.USER;
  delete process.env.USERNAME;
  try {
    const release = await acquireHttpStateLock(state, 'apply', 100);
    assert.match(state.lockInfo.Who, /^terraform@/);
    await release();
  } finally {
    if (previousUser === undefined) delete process.env.USER;
    else process.env.USER = previousUser;
    if (previousUsername === undefined) delete process.env.USERNAME;
    else process.env.USERNAME = previousUsername;
  }
  assert.equal(lockCalls, 2);

  const authServer = await mockServer(t, () => ({ status: 200, body: 'authenticated' }));
  const credentialUrl = new URL(authServer.address);
  credentialUrl.username = 'url-user';
  credentialUrl.password = 'url-pass';
  assert.equal(await readHttpState(location(credentialUrl.toString())), 'authenticated');
  assert.equal(authServer.requests[0].headers.authorization,
    `Basic ${Buffer.from('url-user:url-pass').toString('base64')}`);

  const secure = await secureMockServer(t);
  const noClientCertificate = location(secure.address, { skipCertVerification: true });
  assert.equal(await readHttpState(noClientCertificate), 'no-client-cert');
  for (const skipCertVerification of [false, true]) {
    const httpsState = createHttpStateLocation({
      address: secure.address,
      skipCertVerification,
      clientCaCertificatePem: secure.cert,
      clientCertificatePem: secure.cert,
      clientPrivateKeyPem: secure.privateKey,
      retryMax: 0,
    }, 'default');
    assert.equal(await readHttpState(httpsState), 'secure');
  }
});
