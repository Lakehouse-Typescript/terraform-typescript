import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BlockBlobClient } from '@azure/storage-blob';
import forge from 'node-forge';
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
import { createAzureStateLocation, readAzureState } from '../dist/state/azure-backend.js';

function location(overrides = {}) {
  return createAzureStateLocation({
    storageAccountName: 'account',
    containerName: 'container',
    key: 'state',
    environment: 'public',
    metadataHost: '',
    useCli: false,
    useAzureAdAuth: true,
    ...overrides,
  }, 'default');
}

async function rejectsBeforeStorageRequest(value, expected) {
  await assert.rejects(readAzureState(value), expected);
}

test('rejects unsupported and incomplete Azure credential configurations', async (t) => {
  const previous = process.env.SYSTEM_ACCESSTOKEN;
  delete process.env.SYSTEM_ACCESSTOKEN;
  t.after(() => {
    if (previous === undefined) delete process.env.SYSTEM_ACCESSTOKEN;
    else process.env.SYSTEM_ACCESSTOKEN = previous;
  });

  await rejectsBeforeStorageRequest(location(), /Azure authentication requires/);
  await rejectsBeforeStorageRequest(location({ clientSecret: 'secret' }), /client_secret authentication requires tenant_id and client_id/);
  await rejectsBeforeStorageRequest(location({ clientCertificate: 'invalid' }), /client certificate authentication requires tenant_id and client_id/);
  await rejectsBeforeStorageRequest(location({ useOidc: true }), /OIDC authentication requires tenant_id and client_id/);
  await rejectsBeforeStorageRequest(location({
    useOidc: true,
    tenantId: 'tenant',
    clientId: 'client',
    adoPipelineServiceConnectionId: 'connection',
  }), /Azure DevOps OIDC authentication requires/);
  await rejectsBeforeStorageRequest(location({
    clientCertificate: Buffer.from('not a certificate').toString('base64'),
    tenantId: 'tenant',
    clientId: 'client',
  }), /must be a PEM certificate or a valid PKCS#12 bundle/);

  const directory = mkdtempSync(join(tmpdir(), 'terraform-azure-credentials-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const secretPath = join(directory, 'client-secret');
  const certificatePath = join(directory, 'certificate.pfx');
  writeFileSync(secretPath, ' file-secret \n');
  writeFileSync(certificatePath, 'not a certificate');
  await rejectsBeforeStorageRequest(location({ clientSecretFilePath: secretPath }), /client_secret authentication requires/);
  await rejectsBeforeStorageRequest(location({
    clientCertificatePath: certificatePath,
    tenantId: 'tenant',
    clientId: 'client',
  }), /must be a PEM certificate or a valid PKCS#12 bundle/);
});

test('requires resource groups and subscriptions before Azure management requests', async () => {
  await rejectsBeforeStorageRequest(location({ lookupBlobEndpoint: true }), /lookup_blob_endpoint requires resource_group_name/);

  const withoutSubscription = location({ resourceGroupName: 'group', useAzureAdAuth: false });
  withoutSubscription.credential = { getToken: async () => ({ token: 'unused' }) };
  await rejectsBeforeStorageRequest(withoutSubscription, /requires subscription_id or an active Azure CLI subscription/);
});

test('reports management authentication and response failures', async (t) => {
  const noToken = location({ resourceGroupName: 'group', subscriptionId: 'subscription', useAzureAdAuth: false });
  noToken.credential = { getToken: async () => undefined };
  await rejectsBeforeStorageRequest(noToken, /did not return a management token/);

  const unauthorized = location({ resourceGroupName: 'group', subscriptionId: 'subscription', useAzureAdAuth: false });
  unauthorized.credential = { getToken: async () => ({ token: 'fixture-token' }) };
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('permission denied', { status: 403 }));
  await rejectsBeforeStorageRequest(unauthorized, /request failed with 403: permission denied/);
  assert.equal(fetch.mock.callCount(), 1);
  fetch.mock.restore();

  const missingKey = location({ resourceGroupName: 'group', subscriptionId: 'subscription', useAzureAdAuth: false });
  missingKey.credential = { getToken: async () => ({ token: 'fixture-token' }) };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ keys: [{ name: 'key1' }] }));
  await rejectsBeforeStorageRequest(missingKey, /did not return an access key/);

  const missingEndpoint = location({
    lookupBlobEndpoint: true,
    resourceGroupName: 'group',
    subscriptionId: 'subscription',
    useAzureAdAuth: false,
  });
  missingEndpoint.credential = { getToken: async () => ({ token: 'fixture-token' }) };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ properties: {} }));
  await rejectsBeforeStorageRequest(missingEndpoint, /did not return a blob endpoint/);
});

test('requires an Azure login endpoint for custom cloud identity credentials', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    name: 'PrivateCloud',
    resourceManager: 'https://management.example.test',
    microsoftGraphResourceId: 'https://graph.example.test',
    suffixes: { storage: 'core.example.test' },
  }));
  await rejectsBeforeStorageRequest(location({
    metadataHost: 'metadata.example.test',
    clientSecret: 'secret',
    tenantId: 'tenant',
    clientId: 'client',
  }), /did not provide an authentication login endpoint/);
});

test('creates shared-key and SAS clients with the correct endpoint query separators', async (t) => {
  t.mock.method(BlockBlobClient.prototype, 'downloadToBuffer', async () => Buffer.alloc(0));

  const sharedKey = location({ useAzureAdAuth: false, accessKey: 'shared-key' });
  assert.equal(await readAzureState(sharedKey), undefined);
  assert.match(sharedKey.serviceClient.url, /^https:\/\/account\.blob\.core\.windows\.net/u);

  const sas = location({ sasToken: '?sig=single' });
  assert.equal(await readAzureState(sas), undefined);
  assert.ok(sas.serviceClient.url.endsWith('?sig=single'));

  const sasWithQuery = location({
    sasToken: '?sig=second',
    lookupBlobEndpoint: true,
    resourceGroupName: 'group',
    subscriptionId: 'subscription',
    useAzureAdAuth: false,
  });
  sasWithQuery.credential = { getToken: async () => ({ token: 'fixture-token' }) };
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    properties: { primaryEndpoints: { blob: 'https://custom.blob.example.test?existing=1' } },
  }));
  assert.equal(await readAzureState(sasWithQuery), undefined);
  assert.ok(sasWithQuery.serviceClient.url.endsWith('?existing=1&sig=second'));
});

test('routes Azure state initialization, reads, writes, locks, workspaces, and backups', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'terraform-azure-router-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const blobs = new Map();
  const metadata = new Map();
  const location = createAzureStateLocation({
    storageAccountName: 'account', containerName: 'container', key: 'state',
    useAzureAdAuth: false, accessKey: 'fixture-key',
  }, 'default');
  location.serviceClient = {
    getContainerClient() {
      return {
        getBlockBlobClient(name) {
          return {
            async downloadToBuffer() { return blobs.get(name) ?? Buffer.alloc(0); },
            async getProperties() {
              if (!blobs.has(name)) throw Object.assign(new Error('missing blob'), { statusCode: 404 });
              return { metadata: metadata.get(name) ?? {} };
            },
            async uploadData(contents) { blobs.set(name, Buffer.from(contents)); },
            async setMetadata(value) { metadata.set(name, value); },
            getBlobLeaseClient(id) {
              return {
                async acquireLease() { return { leaseId: id }; },
                async releaseLease() {},
              };
            },
          };
        },
        async *listBlobsFlat({ prefix }) {
          for (const name of blobs.keys()) if (name.startsWith(prefix)) yield { name };
        },
      };
    },
  };
  const remote = { workspace: 'default', filename: location.displayName, azure: location };

  await initializeStateLocation(remote);
  assert.equal((await readStateLocation(remote)).found, true);

  const source = JSON.stringify({
    version: 4, terraform_version: '1.9.0', serial: 1, lineage: 'router-test', outputs: {}, resources: [],
  });
  await writeStateLocation(remote, source);
  assert.equal((await readStateLocation(remote)).state?.serial, 1n);
  assert.deepEqual(await listStateLocationWorkspaces(remote), ['default']);
  assert.equal(stateLocationForWorkspace(remote, 'blue').azure.blobName, 'stateenv:blue');

  const release = await acquireStateLocationLock(remote, 0, 'Azure router test');
  await release();
  await assert.rejects(forceUnlockStateLocation(remote, 'missing-lock'), /No Azure state lock exists/u);

  const backup = join(root, 'backup', 'terraform.tfstate');
  await backupStateLocation(remote, source, backup, root);
  assert.equal((await readStateLocation(remote)).found, true);
});

test('caches Azure credentials and supports CLI, workload, managed identity, and OIDC candidates', async (t) => {
  t.mock.method(BlockBlobClient.prototype, 'downloadToBuffer', async () => Buffer.alloc(0));
  const previousOidcRequestUri = process.env.SYSTEM_OIDCREQUESTURI;
  process.env.SYSTEM_OIDCREQUESTURI = 'https://pipeline.example.test/oidc';
  t.after(() => {
    if (previousOidcRequestUri === undefined) delete process.env.SYSTEM_OIDCREQUESTURI;
    else process.env.SYSTEM_OIDCREQUESTURI = previousOidcRequestUri;
  });
  const candidates = [
    location({ useCli: true }),
    location({ useAksWorkloadIdentity: true, tenantId: 'tenant', clientId: 'client', oidcTokenFilePath: '/token' }),
    location({ useMsi: true, clientId: 'client' }),
    location({ useOidc: true, tenantId: 'tenant', clientId: 'client', oidcRequestToken: 'request-token' }),
    location({
      useOidc: true,
      tenantId: 'tenant',
      clientId: 'client',
      adoPipelineServiceConnectionId: 'connection',
      oidcRequestToken: 'request-token',
    }),
    location({
      useCli: true,
      useMsi: true,
      msiEndpoint: 'http://identity.example.test/token',
      clientId: 'client',
    }),
  ];
  for (const candidate of candidates) {
    assert.equal(await readAzureState(candidate), undefined);
    assert.ok(candidate.credential);
  }

  const cached = candidates.at(-1);
  const initialCredential = cached.credential;
  cached.serviceClient = undefined;
  assert.equal(await readAzureState(cached), undefined);
  assert.strictEqual(cached.credential, initialCredential);
});

test('requests custom managed identity tokens with configured headers and expiry fields', async (t) => {
  t.mock.method(BlockBlobClient.prototype, 'downloadToBuffer', async () => Buffer.alloc(0));
  const identity = location({
    useMsi: true,
    msiEndpoint: 'http://identity.example.test/token',
    clientId: 'client-id',
  });
  assert.equal(await readAzureState(identity), undefined);
  assert.ok(identity.credential);
  const previousIdentityHeader = process.env.IDENTITY_HEADER;
  const previousMsiSecret = process.env.MSI_SECRET;
  process.env.IDENTITY_HEADER = 'identity-header';
  process.env.MSI_SECRET = 'fallback-secret';
  t.after(() => {
    if (previousIdentityHeader === undefined) delete process.env.IDENTITY_HEADER;
    else process.env.IDENTITY_HEADER = previousIdentityHeader;
    if (previousMsiSecret === undefined) delete process.env.MSI_SECRET;
    else process.env.MSI_SECRET = previousMsiSecret;
  });

  const requests = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url: new URL(url), options });
    return Response.json({ access_token: 'managed-token', expires_on: '1700000000' });
  });
  await assert.rejects(identity.credential.getToken([]), /requires a token scope/);
  const token = await identity.credential.getToken(['https://storage.azure.com/.default', 'ignored']);
  assert.deepEqual(token, { token: 'managed-token', expiresOnTimestamp: 1_700_000_000_000 });
  assert.equal(requests[0].url.searchParams.get('api-version'), '2018-02-01');
  assert.equal(requests[0].url.searchParams.get('resource'), 'https://storage.azure.com/');
  assert.equal(requests[0].url.searchParams.get('clientid'), 'client-id');
  assert.equal(requests[0].options.headers.Metadata, 'true');
  assert.equal(requests[0].options.headers['X-IDENTITY-HEADER'], 'identity-header');

  delete process.env.IDENTITY_HEADER;
  fetch.mock.mockImplementation(async (url, options) => {
    requests.push({ url: new URL(url), options });
    return Response.json({ access_token: 'second-token', expires_in: '60' });
  });
  const second = await identity.credential.getToken('https://resource.example.test');
  assert.equal(second.token, 'second-token');
  assert.equal(requests[1].options.headers.secret, 'fallback-secret');
  assert.ok(second.expiresOnTimestamp > Date.now());

  fetch.mock.mockImplementation(async () => new Response('unavailable', { status: 500 }));
  await assert.rejects(identity.credential.getToken('scope'), /managed identity request failed with 500/);
  fetch.mock.mockImplementation(async () => Response.json({ expires_in: '60' }));
  await assert.rejects(identity.credential.getToken('scope'), /did not contain an access token/);
});

test('decodes PEM and encrypted PKCS#12 client certificates', async (t) => {
  t.mock.method(BlockBlobClient.prototype, 'downloadToBuffer', async () => Buffer.alloc(0));
  const pair = forge.pki.rsa.generateKeyPair({ bits: 1024, e: 0x10001 });
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = pair.publicKey;
  certificate.serialNumber = '01';
  certificate.validity.notBefore = new Date(Date.now() - 60_000);
  certificate.validity.notAfter = new Date(Date.now() + 60_000);
  certificate.setSubject([{ name: 'commonName', value: 'fixture.example.test' }]);
  certificate.setIssuer(certificate.subject.attributes);
  certificate.sign(pair.privateKey, forge.md.sha256.create());

  const pem = `${forge.pki.certificateToPem(certificate)}${forge.pki.privateKeyToPem(pair.privateKey)}`;
  const pemLocation = location({
    clientCertificate: Buffer.from(pem).toString('base64'),
    tenantId: 'tenant',
    clientId: 'client',
  });
  assert.equal(await readAzureState(pemLocation), undefined);
  assert.ok(pemLocation.credential);

  const pfx = forge.pkcs12.toPkcs12Asn1(pair.privateKey, certificate, 'secret', { algorithm: '3des' });
  const pfxBytes = Buffer.from(forge.asn1.toDer(pfx).getBytes(), 'binary');
  const pfxLocation = location({
    clientCertificate: pfxBytes.toString('base64'),
    clientCertificatePassword: 'secret',
    tenantId: 'tenant',
    clientId: 'client',
  });
  assert.equal(await readAzureState(pfxLocation), undefined);
  assert.ok(pfxLocation.credential);
});

test('resolves Azure CLI subscriptions and reports OIDC assertion failures', async (t) => {
  t.mock.method(BlockBlobClient.prototype, 'downloadToBuffer', async () => Buffer.alloc(0));
  const directory = mkdtempSync(join(tmpdir(), 'terraform-azure-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const pathBefore = process.env.PATH;
  t.after(() => {
    if (pathBefore === undefined) delete process.env.PATH;
    else process.env.PATH = pathBefore;
  });

  const cli = join(directory, 'az');
  writeFileSync(cli, '#!/bin/sh\nprintf "subscription-from-cli\\n"\n', { mode: 0o755 });
  process.env.PATH = directory;
  const fromCli = location({ useCli: true, useAzureAdAuth: false, resourceGroupName: 'group' });
  fromCli.credential = { getToken: async () => ({ token: 'fixture-token' }) };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(new URL(url));
    return Response.json({ keys: [] });
  });
  await rejectsBeforeStorageRequest(fromCli, /did not return an access key/);
  assert.ok(requests[0].pathname.includes('/subscriptions/subscription-from-cli/'));

  writeFileSync(cli, '#!/bin/sh\nprintf "\\n"\n', { mode: 0o755 });
  const emptyCli = location({ useCli: true, useAzureAdAuth: false, resourceGroupName: 'group' });
  emptyCli.credential = { getToken: async () => ({ token: 'fixture-token' }) };
  await rejectsBeforeStorageRequest(emptyCli, /requires subscription_id or an active Azure CLI subscription/);

  const missingAssertion = location({ useOidc: true, tenantId: 'tenant', clientId: 'client' });
  await readAzureState(missingAssertion);
  await assert.rejects(missingAssertion.credential.getToken('scope'), (error) => {
    return `${error.message} ${error.cause?.message ?? ''}`.includes('Azure OIDC authentication requires');
  });

  const missingTokenFile = location({
    useOidc: true,
    tenantId: 'tenant',
    clientId: 'client',
    oidcTokenFilePath: join(directory, 'missing-token'),
  });
  await readAzureState(missingTokenFile);
  await assert.rejects(missingTokenFile.credential.getToken('scope'), (error) => {
    return `${error.message} ${error.cause?.message ?? ''}`.includes('ENOENT');
  });

  const requestUrl = location({
    useOidc: true,
    tenantId: 'tenant',
    clientId: 'client',
    oidcRequestUrl: 'https://oidc.example.test/token',
    oidcRequestToken: 'request-token',
  });
  await readAzureState(requestUrl);
  const oidcFetch = t.mock.method(globalThis, 'fetch', async () => new Response('OIDC service unavailable', { status: 503 }));
  await assert.rejects(requestUrl.credential.getToken('scope'), /Azure OIDC token request failed with 503/);
  assert.equal(oidcFetch.mock.callCount(), 1);
  const calledUrl = new URL(oidcFetch.mock.calls[0].arguments[0]);
  assert.equal(calledUrl.searchParams.get('api-version'), '2019-06-01');
  assert.equal(calledUrl.searchParams.get('audience'), 'api://AzureADTokenExchange');
});

test('retries failed Azure cloud metadata discovery without retaining the rejected lookup', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('temporary failure', { status: 503 }));
  const value = location({ metadataHost: 'metadata.example.test', sasToken: 'sig=retry' });
  await rejectsBeforeStorageRequest(value, /status 503/);
  assert.equal(value.cloud, undefined);
});
