import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import forge from 'node-forge';
import { azureStorageEndpoint, resolveAzureCloud } from '../dist/state/azure-cloud.js';
import { stateLocationForBackend } from '../dist/state/local-backend.js';

const execute = promisify(execFile);
const backend = new URL('../dist/state/azure-backend.js', import.meta.url).href;
const metadata = {
  name: 'PrivateCloud',
  resourceManager: 'https://management.example.test/',
  microsoftGraphResourceId: 'https://graph.example.test/',
  authentication: { loginEndpoint: 'https://login.example.test/' },
  suffixes: { storage: 'core.example.test' },
};

test('resolves built-in Azure clouds and storage endpoints', async () => {
  for (const [environment, suffix] of [
    ['public', 'core.windows.net'], ['usgovernment', 'core.usgovcloudapi.net'], ['china', 'core.chinacloudapi.cn'],
    ['Global', 'core.windows.net'], ['Canary', 'core.windows.net'], ['USGovernmentL4', 'core.usgovcloudapi.net'],
    ['USGovernmentL5', 'core.usgovcloudapi.net'], ['DoD', 'core.usgovcloudapi.net'],
  ]) {
    const cloud = await resolveAzureCloud({ environment, metadataHost: '' });
    assert.equal(cloud.custom, false);
    assert.equal(azureStorageEndpoint('account', cloud), `https://account.blob.${suffix}`);
  }
  await assert.rejects(resolveAzureCloud({ environment: 'constructor', metadataHost: '' }), /Unsupported Azure cloud/);
});

test('wraps Azure metadata transport failures with endpoint context', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => { throw new Error('network unavailable'); };

  await assert.rejects(resolveAzureCloud({ metadataHost: 'metadata.example.test' }), (error) => {
    assert.match(error.message, /Azure metadata request to https:\/\/metadata\.example\.test failed/);
    assert.equal(error.cause.message, 'network unavailable');
    return true;
  });
});

test('discovers custom cloud endpoints from the metadata host', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options]);
    return new Response('\uFEFF' + JSON.stringify(metadata));
  });
  const cloud = await resolveAzureCloud({ metadataHost: 'metadata.example.test:8443', environment: 'ignored' });
  assert.equal(calls[0][0], 'https://metadata.example.test:8443/metadata/endpoints?api-version=2022-09-01');
  assert.ok(calls[0][1].signal instanceof AbortSignal);
  assert.deepEqual(cloud, {
    managementEndpoint: 'https://management.example.test', authorityHost: 'https://login.example.test',
    storageSuffix: 'core.example.test', custom: true,
  });
  assert.equal(azureStorageEndpoint('account', cloud), 'https://account.blob.core.example.test');
});

test('normalizes AzureRM metadata host settings and environment variables', (t) => {
  const previous = process.env.ARM_METADATA_HOSTNAME;
  process.env.ARM_METADATA_HOSTNAME = 'environment.example.test';
  t.after(() => {
    if (previous === undefined) delete process.env.ARM_METADATA_HOSTNAME;
    else process.env.ARM_METADATA_HOSTNAME = previous;
  });
  const settings = { storage_account_name: 'account', container_name: 'container', key: 'state' };
  assert.equal(stateLocationForBackend('.', 'azurerm', settings, 'default').azure.options.metadataHost, 'environment.example.test');
  const configured = stateLocationForBackend('.', 'azurerm', { ...settings, metadata_host: 'configured.example.test' }, 'default');
  assert.equal(configured.azure.options.metadataHost, 'configured.example.test');
});

test('validates metadata hosts and responses', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('unavailable', { status: 503 }));
  for (const host of ['https://example.test', 'example.test/path', 'user@example.test', 'example.test?query', '[']) {
    await assert.rejects(resolveAzureCloud({ metadataHost: host }), /metadata_host must be a hostname/);
  }
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(resolveAzureCloud({ metadataHost: 'example.test' }), /status 503/);
  for (const [body, message] of [
    ['{', /valid JSON/], ['null', /missing name/], [JSON.stringify({ ...metadata, name: '' }), /missing name/],
    [JSON.stringify({ ...metadata, resourceManager: '' }), /missing resourceManager/],
    [JSON.stringify({ ...metadata, microsoftGraphResourceId: '' }), /missing microsoftGraphResourceId/],
    [JSON.stringify({ ...metadata, resourceManager: 'http://management.example.test' }), /HTTPS endpoint/],
    [JSON.stringify({ ...metadata, resourceManager: 'https://[' }), /HTTPS endpoint/],
    [JSON.stringify({ ...metadata, suffixes: { storage: 'evil.test/path' } }), /DNS suffix/],
  ]) {
    fetch.mock.mockImplementation(async () => new Response(body));
    await assert.rejects(resolveAzureCloud({ metadataHost: 'example.test' }), message);
  }
  fetch.mock.mockImplementation(async () => new Response(JSON.stringify({ ...metadata, suffixes: {} })));
  const cloud = await resolveAzureCloud({ metadataHost: 'example.test' });
  assert.throws(() => azureStorageEndpoint('account', cloud), /storage DNS suffix/);
});

function certificate() {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } });
  const privateKey = forge.pki.privateKeyFromPem(pair.privateKey);
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(pair.publicKey);
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 3_600_000);
  cert.setSubject([{ name: 'commonName', value: '127.0.0.1' }]);
  cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([{ name: 'basicConstraints', cA: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, keyCertSign: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] }]);
  cert.sign(privateKey, forge.md.sha256.create());
  return { key: pair.privateKey, cert: forge.pki.certificateToPem(cert) };
}

test('uses discovered endpoints for AzureRM lookup and authentication', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-azure-cloud-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const tls = certificate();
  const certPath = join(directory, 'ca.pem');
  writeFileSync(certPath, tls.cert);
  const requests = [];
  let origin;
  const server = createServer(tls, async (request, response) => {
    const url = new URL(request.url, origin);
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({ method: request.method, url: url.pathname + url.search, authorization: request.headers.authorization, body });
    const json = (value) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(value)); };
    if (url.pathname === '/metadata/endpoints') {
      return json({ name: 'PrivateCloud', resourceManager: origin + '/arm/',
        microsoftGraphResourceId: origin + '/graph/', authentication: { loginEndpoint: origin },
        suffixes: { storage: 'core.example.test' } });
    }
    if (url.pathname.includes('/.well-known/openid-configuration')) {
      const tenant = url.pathname.split('/')[1];
      return json({ authorization_endpoint: `${origin}/${tenant}/oauth2/v2.0/authorize`,
        token_endpoint: `${origin}/${tenant}/oauth2/v2.0/token`, issuer: `${origin}/${tenant}/v2.0`, jwks_uri: origin + '/keys' });
    }
    if (url.pathname.endsWith('/oauth2/v2.0/token')) {
      return json({ access_token: 'fixture-token', token_type: 'Bearer', expires_in: 3600, ext_expires_in: 3600 });
    }
    if (url.pathname.endsWith('/listKeys')) return json({ keys: [{ value: Buffer.alloc(32, 1).toString('base64') }] });
    if (url.pathname.startsWith('/arm/subscriptions/')) {
      return json({ properties: { primaryEndpoints: { blob: origin } } });
    }
    response.statusCode = 404;
    response.setHeader('x-ms-error-code', 'BlobNotFound');
    response.setHeader('content-type', 'application/xml');
    response.end('<Error><Code>BlobNotFound</Code><Message>Missing</Message></Error>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  origin = `https://127.0.0.1:${server.address().port}`;
  const script = `
    import { createAzureStateLocation, readAzureState } from ${JSON.stringify(backend)};
    const options = { storageAccountName: 'account', containerName: 'container', key: 'state',
      metadataHost: ${JSON.stringify(new URL(origin).host)}, environment: 'ignored', lookupBlobEndpoint: true,
      subscriptionId: 'subscription', resourceGroupName: 'group', useAzureAdAuth: true, useCli: false,
      tenantId: '00000000-0000-0000-0000-000000000001', clientId: '00000000-0000-0000-0000-000000000002',
      clientSecret: 'fixture-secret' };
    const location = createAzureStateLocation(options, 'default');
    if (await readAzureState(location) !== undefined || await readAzureState(location) !== undefined) process.exitCode = 1;
    const shared = createAzureStateLocation({ ...options, useAzureAdAuth: false }, 'default');
    if (await readAzureState(shared) !== undefined) process.exitCode = 1;
  `;
  await execute(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: certPath }, timeout: 30_000,
  });
  assert.equal(requests.filter((request) => request.url.startsWith('/metadata/endpoints')).length, 2);
  const tokens = requests.filter((request) => request.url.includes('/oauth2/v2.0/token?'));
  const token = tokens[0];
  assert.ok(token, JSON.stringify(requests.map(({ method, url }) => ({ method, url }))));
  assert.equal(new URLSearchParams(token.body).get('scope'), `${origin}/arm/.default`);
  assert.ok(tokens.some((request) => new URLSearchParams(request.body).get('scope') === 'https://storage.azure.com/.default'));
  assert.ok(requests.some((request) => request.url.startsWith('/arm/subscriptions/subscription/resourceGroups/group/')
    && request.authorization === 'Bearer fixture-token'));
  assert.ok(requests.some((request) => request.url.startsWith('/container/state') && request.authorization === 'Bearer fixture-token'));
  assert.ok(requests.some((request) => request.method === 'POST' && request.url.includes('/listKeys?')
    && request.authorization === 'Bearer fixture-token'));
  assert.ok(requests.some((request) => request.url.startsWith('/container/state') && request.authorization?.startsWith('SharedKey account:')));
});
