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
import {
  acquireAzureStateLock,
  createAzureStateLocation,
  deleteAzureState,
  forceUnlockAzureState,
  listAzureWorkspaces,
  readAzureState,
  writeAzureState,
} from '../dist/state/azure-backend.js';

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
  const previousTenant = process.env.AZURE_TENANT_ID;
  const previousClientId = process.env.AZURE_CLIENT_ID;
  const previousFederatedTokenFile = process.env.AZURE_FEDERATED_TOKEN_FILE;
  process.env.SYSTEM_OIDCREQUESTURI = 'https://pipeline.example.test/oidc';
  process.env.AZURE_TENANT_ID = 'tenant-from-environment';
  process.env.AZURE_CLIENT_ID = 'client-from-environment';
  process.env.AZURE_FEDERATED_TOKEN_FILE = '/environment-token';
  t.after(() => {
    if (previousOidcRequestUri === undefined) delete process.env.SYSTEM_OIDCREQUESTURI;
    else process.env.SYSTEM_OIDCREQUESTURI = previousOidcRequestUri;
    if (previousTenant === undefined) delete process.env.AZURE_TENANT_ID;
    else process.env.AZURE_TENANT_ID = previousTenant;
    if (previousClientId === undefined) delete process.env.AZURE_CLIENT_ID;
    else process.env.AZURE_CLIENT_ID = previousClientId;
    if (previousFederatedTokenFile === undefined) delete process.env.AZURE_FEDERATED_TOKEN_FILE;
    else process.env.AZURE_FEDERATED_TOKEN_FILE = previousFederatedTokenFile;
  });
  const candidates = [
    location({ useCli: true }),
    location({ useCli: true, tenantId: 'tenant' }),
    location({ useAksWorkloadIdentity: true, tenantId: 'tenant', clientId: 'client', oidcTokenFilePath: '/token' }),
    location({ useAksWorkloadIdentity: true }),
    location({ useMsi: true, clientId: 'client' }),
    location({ useCli: undefined, useMsi: true }),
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

test('writes Azure snapshots with empty metadata and releases leases with generated IDs', async (t) => {
  const previousUser = process.env.USER;
  const previousUsername = process.env.USERNAME;
  delete process.env.USER;
  delete process.env.USERNAME;
  t.after(() => {
    if (previousUser === undefined) delete process.env.USER;
    else process.env.USER = previousUser;
    if (previousUsername === undefined) delete process.env.USERNAME;
    else process.env.USERNAME = previousUsername;
  });

  let metadata;
  let writtenLockId;
  let snapshotCount = 0;
  let releaseCount = 0;
  const blob = {
    async getProperties() { return { metadata }; },
    async createSnapshot() { snapshotCount += 1; },
    async uploadData(_contents, options) { assert.deepEqual(options.metadata, {}); },
    async setMetadata(value) {
      metadata = value;
      if (value.terraformlockid) writtenLockId = JSON.parse(Buffer.from(value.terraformlockid, 'base64')).ID;
    },
    getBlobLeaseClient(id) {
      return {
        async acquireLease() { return {}; },
        async releaseLease() { releaseCount += 1; assert.equal(id, writtenLockId); },
      };
    },
  };
  const value = location({ snapshot: true });
  value.serviceClient = { getContainerClient: () => ({ getBlockBlobClient: () => blob }) };

  await writeAzureState(value, '{"serial":1}');
  assert.equal(snapshotCount, 1);
  const release = await acquireAzureStateLock(value, 'coverage test');
  const lockInfo = JSON.parse(Buffer.from(metadata.terraformlockid, 'base64'));
  assert.equal(lockInfo.ID, value.leaseId);
  assert.match(lockInfo.Who, /^terraform@/u);
  await release();
  assert.equal(releaseCount, 1);
  assert.equal(metadata.terraformlockid, undefined);
});

test('deletes Azure state with and without lease conditions', async () => {
  const calls = [];
  let failure;
  const value = location();
  value.serviceClient = {
    getContainerClient: () => ({
      getBlockBlobClient: () => ({
        async delete(options) {
          calls.push(options);
          if (failure) throw failure;
        },
      }),
    }),
  };

  await deleteAzureState(value);
  value.leaseId = 'lease-id';
  await deleteAzureState(value);
  assert.deepEqual(calls, [{}, { conditions: { leaseId: 'lease-id' } }]);

  failure = Object.assign(new Error('state blob is already missing'), { statusCode: 404 });
  await deleteAzureState(value);
  failure = 'storage service unavailable';
  await assert.rejects(deleteAzureState(value), (error) => error === failure);
});

test('propagates non-conflict lease errors and uses the lease ID returned by Azure', async () => {
  const unavailable = location();
  unavailable.serviceClient = {
    getContainerClient: () => ({
      getBlockBlobClient: () => ({
        async getProperties() { return {}; },
        getBlobLeaseClient: () => ({
          async acquireLease() { throw new Error('lease service unavailable'); },
        }),
      }),
    }),
  };
  await assert.rejects(acquireAzureStateLock(unavailable, 'coverage test'), /lease service unavailable/u);

  let metadata = {};
  const released = [];
  const acquired = location();
  acquired.serviceClient = {
    getContainerClient: () => ({
      getBlockBlobClient: () => ({
        async getProperties() { return { metadata }; },
        async setMetadata(value) { metadata = value; },
        getBlobLeaseClient(id) {
          return {
            async acquireLease() { return { leaseId: 'server-issued-lease-id' }; },
            async releaseLease() { released.push(id); },
          };
        },
      }),
    }),
  };
  const release = await acquireAzureStateLock(acquired, 'coverage test');
  assert.equal(acquired.leaseId, 'server-issued-lease-id');
  await release();
  assert.equal(released.length, 1);
});

test('validates Azure lock metadata before release and supports force unlock', async () => {
  const makeLockedLocation = () => {
    let metadata = {};
    let releaseCount = 0;
    const value = location();
    value.serviceClient = {
      getContainerClient: () => ({
        getBlockBlobClient: () => ({
          async getProperties() { return { metadata }; },
          async setMetadata(next) { metadata = next; },
          getBlobLeaseClient: () => ({
            async acquireLease(id) { return { leaseId: id }; },
            async releaseLease() { releaseCount += 1; },
          }),
        }),
      }),
    };
    return {
      value,
      get metadata() { return metadata; },
      set metadata(next) { metadata = next; },
      get releaseCount() { return releaseCount; },
    };
  };

  const missing = makeLockedLocation();
  const releaseMissing = await acquireAzureStateLock(missing.value, 'coverage test');
  missing.metadata = {};
  await assert.rejects(releaseMissing(), /lock metadata is missing/u);
  assert.equal(missing.releaseCount, 0);

  const changed = makeLockedLocation();
  const releaseChanged = await acquireAzureStateLock(changed.value, 'coverage test');
  changed.metadata = {
    terraformlockid: Buffer.from(JSON.stringify({ ID: 'different-lock-id' })).toString('base64'),
  };
  await assert.rejects(releaseChanged(), /no longer matches the lock metadata/u);
  assert.equal(changed.releaseCount, 0);

  const forced = makeLockedLocation();
  forced.metadata = {
    terraformlockid: Buffer.from(JSON.stringify({ ID: 'forced-lock-id' })).toString('base64'),
  };
  await forceUnlockAzureState(forced.value, 'forced-lock-id');
  assert.equal(forced.metadata.terraformlockid, undefined);
  assert.equal(forced.releaseCount, 1);
});

test('loads Azure OIDC assertions from inline tokens, files, and request endpoints', async (t) => {
  t.mock.method(BlockBlobClient.prototype, 'downloadToBuffer', async () => Buffer.alloc(0));
  const readAssertion = async (value) => {
    await readAzureState(value);
    value.credential.msalClient.getTokenByClientAssertion = async (_scopes, getAssertion) => ({
      token: await getAssertion(),
      expiresOnTimestamp: Date.now() + 60_000,
    });
    return value.credential.getToken('scope');
  };

  const inline = location({ useOidc: true, tenantId: 'tenant', clientId: 'client', oidcToken: 'inline-assertion' });
  assert.equal((await readAssertion(inline)).token, 'inline-assertion');

  const directory = mkdtempSync(join(tmpdir(), 'terraform-azure-oidc-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const tokenPath = join(directory, 'id-token');
  writeFileSync(tokenPath, ' file-assertion \n');
  const fromFile = location({ useOidc: true, tenantId: 'tenant', clientId: 'client', oidcTokenFilePath: tokenPath });
  assert.equal((await readAssertion(fromFile)).token, 'file-assertion');

  const requests = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url: new URL(url), options });
    return Response.json({ id_token: 'requested-assertion' });
  });
  const fromRequest = location({
    useOidc: true,
    tenantId: 'tenant',
    clientId: 'client',
    oidcRequestUrl: 'https://oidc.example.test/token?api-version=2024-01-01&audience=custom',
    oidcRequestToken: 'request-token',
  });
  assert.equal((await readAssertion(fromRequest)).token, 'requested-assertion');
  assert.equal(requests[0].url.searchParams.get('api-version'), '2024-01-01');
  assert.equal(requests[0].url.searchParams.get('audience'), 'custom');
  assert.equal(requests[0].options.headers.authorization, 'Bearer request-token');

  fetch.mock.mockImplementation(async () => Response.json({}));
  const missing = location({
    useOidc: true,
    tenantId: 'tenant',
    clientId: 'client',
    oidcRequestUrl: 'https://oidc.example.test/token',
    oidcRequestToken: 'request-token',
  });
  await assert.rejects(readAssertion(missing), /did not contain an ID token/u);
});

test('handles malformed Azure lock metadata and state blob creation failures', async () => {
  const failedCreate = location();
  failedCreate.serviceClient = {
    getContainerClient: () => ({
      getBlockBlobClient: () => ({
        async getProperties() { throw Object.assign(new Error('state blob is missing'), { statusCode: 404 }); },
        async uploadData() { throw Object.assign(new Error('state blob creation failed'), { statusCode: 500 }); },
      }),
    }),
  };
  await assert.rejects(acquireAzureStateLock(failedCreate, 'coverage test'), /state blob creation failed/u);

  const malformed = location();
  malformed.serviceClient = {
    getContainerClient: () => ({
      getBlockBlobClient: () => ({
        async getProperties() {
          return { metadata: { terraformlockid: Buffer.from('[]').toString('base64') } };
        },
      }),
    }),
  };
  await assert.rejects(forceUnlockAzureState(malformed, 'lock-id'), /No Azure state lock exists/u);

  let propertyReads = 0;
  const lockErrorLocation = location();
  lockErrorLocation.serviceClient = {
    getContainerClient: () => ({
      getBlockBlobClient: () => ({
        async getProperties() {
          propertyReads += 1;
          if (propertyReads > 1) throw new Error('lock metadata unavailable');
          return {};
        },
        getBlobLeaseClient: () => ({
          async acquireLease() { throw { status: 409 }; },
        }),
      }),
    }),
  };
  await assert.rejects(acquireAzureStateLock(lockErrorLocation, 'coverage test'), /\[object Object\]/u);
});

test('uses Azure resource-group environment defaults for endpoint and key lookups', async (t) => {
  const previousResourceGroup = process.env.ARM_RESOURCE_GROUP_NAME;
  process.env.ARM_RESOURCE_GROUP_NAME = 'environment-group';
  t.after(() => {
    if (previousResourceGroup === undefined) delete process.env.ARM_RESOURCE_GROUP_NAME;
    else process.env.ARM_RESOURCE_GROUP_NAME = previousResourceGroup;
  });

  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url: new URL(url), method: options.method });
    return options.method === 'GET'
      ? Response.json({ properties: { primaryEndpoints: { blob: 'https://custom.blob.example.test/' } } })
      : Response.json({ keys: [{ value: 'looked-up-key' }] });
  });
  t.mock.method(BlockBlobClient.prototype, 'downloadToBuffer', async () => Buffer.alloc(0));

  const value = location({
    lookupBlobEndpoint: true,
    resourceGroupName: undefined,
    subscriptionId: 'subscription',
    useAzureAdAuth: false,
  });
  value.credential = { getToken: async () => ({ token: 'fixture-token' }) };
  assert.equal(await readAzureState(value), undefined);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(({ url }) => url.pathname.includes('/resourceGroups/environment-group/')));
});

test('handles Azure lease conflicts and skips nested workspace blobs', async () => {
  let propertyReads = 0;
  const conflict = Object.assign(new Error('lease conflict'), { status: 409 });
  const blob = {
    async getProperties() {
      propertyReads += 1;
      throw Object.assign(new Error('missing blob'), { statusCode: 404 });
    },
    async uploadData() { throw Object.assign(new Error('already created'), { status: 412 }); },
    getBlobLeaseClient() { return { async acquireLease() { throw conflict; } }; },
  };
  const value = location();
  value.serviceClient = {
    getContainerClient() {
      return {
        getBlockBlobClient: () => blob,
        async *listBlobsFlat() {
          yield { name: 'stateenv:blue' };
          yield { name: 'stateenv:nested/green' };
          yield { name: 'stateenv:' };
        },
      };
    },
  };

  await assert.rejects(acquireAzureStateLock(value, 'coverage test', 0), /Azure state is locked/u);
  assert.equal(propertyReads, 2);
  assert.deepEqual([...await listAzureWorkspaces(value)], ['blue']);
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
  fetch.mock.mockImplementation(async () => Response.json({ access_token: 'default-expiry-token' }));
  const defaultExpiryStartedAt = Date.now();
  const defaultExpiry = await identity.credential.getToken('scope');
  assert.ok(defaultExpiry.expiresOnTimestamp >= defaultExpiryStartedAt + 3_599_000);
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

  const plainPfx = forge.pkcs12.toPkcs12Asn1(pair.privateKey, certificate, null, { algorithm: '3des', useMac: false });
  const plainPfxBytes = Buffer.from(forge.asn1.toDer(plainPfx).getBytes(), 'binary');
  const unencrypted = location({
    clientCertificate: plainPfxBytes.toString('base64'),
    tenantId: 'tenant',
    clientId: 'client',
  });
  assert.equal(await readAzureState(unencrypted), undefined);
  assert.ok(unencrypted.credential);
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

  writeFileSync(cli, '#!/bin/sh\nprintf "subscription-from-default-cli\\n"\n', { mode: 0o755 });
  const defaultCli = location({ useCli: undefined, useAzureAdAuth: false, resourceGroupName: 'group' });
  defaultCli.credential = { getToken: async () => ({ token: 'fixture-token' }) };
  await rejectsBeforeStorageRequest(defaultCli, /did not return an access key/);

  rmSync(cli);
  const missingCli = location({ useCli: true, useAzureAdAuth: false, resourceGroupName: 'group' });
  missingCli.credential = { getToken: async () => ({ token: 'fixture-token' }) };
  await rejectsBeforeStorageRequest(missingCli, /requires subscription_id or an active Azure CLI subscription/);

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
