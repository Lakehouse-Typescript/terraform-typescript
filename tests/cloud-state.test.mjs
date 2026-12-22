import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { S3Client } from '@aws-sdk/client-s3';
import {
  acquireS3StateLock, createS3StateLocation, deleteS3State, forceUnlockS3State, listS3Workspaces,
  readS3State, s3StateLocationForWorkspace, writeS3State,
} from '../dist/state/s3-backend.js';
import {
  acquireGcsStateLock, createGcsStateLocation, deleteGcsState, forceUnlockGcsState, gcsStateLocationForWorkspace,
  listGcsWorkspaces, readGcsState, writeGcsState,
} from '../dist/state/gcs-backend.js';
import {
  acquireAzureStateLock, azureStateLocationForWorkspace, createAzureStateLocation, deleteAzureState,
  forceUnlockAzureState, listAzureWorkspaces, readAzureState, writeAzureState,
} from '../dist/state/azure-backend.js';
import { initializeStateLocation } from '../dist/state/backend.js';

const failure = (name, statusCode) => Object.assign(new Error(name), { name, statusCode, code: statusCode });

function s3Fixture() {
  const objects = new Map();
  const items = new Map();
  let sequence = 0;
  const client = { async send(command) {
    const { Bucket, Key, Body, IfNoneMatch, IfMatch } = command.input;
    assert.equal(Bucket, 'bucket');
    switch (command.constructor.name) {
      case 'GetObjectCommand': {
        const object = objects.get(Key);
        if (!object) throw failure('NoSuchKey');
        return { ETag: object.etag, Body: {
          transformToByteArray: async () => Buffer.from(object.body),
          transformToString: async () => object.body,
        } };
      }
      case 'PutObjectCommand':
        if (IfNoneMatch && objects.has(Key)) throw failure('PreconditionFailed');
        objects.set(Key, { body: String(Body), etag: `"${++sequence}"`, input: command.input });
        return {};
      case 'DeleteObjectCommand':
        if (IfMatch && objects.get(Key)?.etag !== IfMatch) throw failure('PreconditionFailed');
        objects.delete(Key);
        return {};
      default: throw new Error(command.constructor.name);
    }
  } };
  const dynamodbClient = { async send(command) {
    const { Item, Key, ConditionExpression, TableName } = command.input;
    assert.equal(TableName, 'locks');
    const key = (Item ?? Key).LockID.S;
    switch (command.constructor.name) {
      case 'GetItemCommand': return items.has(key) ? { Item: items.get(key) } : {};
      case 'PutItemCommand':
        if (ConditionExpression && items.has(key)) throw failure('ConditionalCheckFailedException');
        items.set(key, Item);
        return {};
      case 'DeleteItemCommand': items.delete(key); return {};
      default: throw new Error(command.constructor.name);
    }
  } };
  const options = { bucket: 'bucket', key: 'state', region: 'us-east-1', workspaceKeyPrefix: '/workspaces/',
    useLockfile: true, dynamodbTable: 'locks', kmsKeyId: 'key-id', acl: 'private' };
  const location = { options, bucket: 'bucket', key: 'state', client, dynamodbClient, dynamodbTable: 'locks',
    useLockfile: true, encrypt: false, kmsKeyId: 'key-id', acl: 'private' };
  return { location, objects, items };
}

test('S3 state writes checksums, encryption settings and workspace keys', async () => {
  const { location, objects, items } = s3Fixture();
  assert.equal(await readS3State(location), undefined);
  assert.equal(s3StateLocationForWorkspace(location, 'blue').key, 'workspaces/blue/state');
  assert.equal(s3StateLocationForWorkspace(location, 'default').key, 'state');
  await writeS3State(location, '{"serial":1}');
  assert.equal(await readS3State(location), '{"serial":1}');
  assert.equal(objects.get('state').input.SSEKMSKeyId, 'key-id');
  assert.equal(objects.get('state').input.ACL, 'private');
  assert.equal(items.get('bucket/state-md5').Digest.S, createHash('md5').update('{"serial":1}').digest('hex'));
  await deleteS3State(location);
  assert.equal(await readS3State(location), undefined);
  assert.equal(items.size, 0);
});

test('initializes missing S3, GCS, and Azure state under their configured locks', async () => {
  const s3 = s3Fixture();
  await initializeStateLocation({ workspace: 'default', filename: 's3://bucket/state', s3: s3.location });
  assert.ok(await readS3State(s3.location));

  const gcs = gcsFixture();
  await initializeStateLocation({ workspace: 'default', filename: 'gs://bucket/state', gcs: gcs.location });
  assert.ok(await readGcsState(gcs.location));

  const azure = azureFixture();
  await initializeStateLocation({ workspace: 'default', filename: 'azurerm://account/container/state', azure: azure.location });
  assert.ok(await readAzureState(azure.location));
});

test('S3 and DynamoDB locks check ownership and clean up on conflicts', async () => {
  const { location, objects, items } = s3Fixture();
  const release = await acquireS3StateLock(location, 'plan');
  const id = JSON.parse(objects.get('state.tflock').body).ID;
  assert.equal(JSON.parse(items.get('bucket/state').Info.S).ID, id);
  await assert.rejects(acquireS3StateLock(location, 'apply'), /locked by another operation/);
  await assert.rejects(forceUnlockS3State(location, 'wrong'), AggregateError);
  await release();
  assert.equal(objects.has('state.tflock'), false);
  assert.equal(items.has('bucket/state'), false);
  await assert.rejects(forceUnlockS3State(location, id), AggregateError);

  const second = await acquireS3StateLock(location, 'apply');
  const secondId = JSON.parse(objects.get('state.tflock').body).ID;
  await forceUnlockS3State(location, secondId);
  await assert.rejects(second(), /No DynamoDB state lock/);
  await assert.rejects(acquireS3StateLock(location, 'plan', -1), /non-negative/);

  items.set('bucket/state', { Info: { S: '{"ID":"other"}' } });
  await assert.rejects(acquireS3StateLock(location, 'plan'), /locked by another operation/);
  assert.equal(objects.has('state.tflock'), false);
  const unlocked = { ...location, useLockfile: false, dynamodbClient: undefined, dynamodbTable: undefined };
  await (await acquireS3StateLock(unlocked, 'plan'))();
  await assert.rejects(forceUnlockS3State(unlocked, 'id'), /not enabled/);
});

test('S3 detects checksum mismatches and tolerates unavailable digest storage', async (t) => {
  const { location, items } = s3Fixture();
  await writeS3State(location, 'state');
  items.set('bucket/state-md5', { Digest: { S: '0'.repeat(32) } });
  const clock = t.mock.method(Date, 'now', (() => { let tick = 0; return () => (tick += 10_000); })());
  await assert.rejects(readS3State(location), /does not match/);
  clock.mock.restore();
  const warnings = [];
  t.mock.method(process.stderr, 'write', (text) => { warnings.push(String(text)); return true; });
  items.set('bucket/state-md5', { Digest: { S: 'invalid' } });
  assert.equal(await readS3State(location), 'state');
  assert.match(warnings[0], /invalid S3 state checksum/);
  const failing = { ...location, dynamodbClient: { send: async () => { throw new Error('unavailable'); } } };
  await writeS3State(failing, 'updated');
  assert.match(warnings[1], /unable to store/);
});

test('retries S3 checksum reads and lockfile acquisition before their deadlines', async (t) => {
  const checksum = s3Fixture();
  await writeS3State(checksum.location, 'state');
  checksum.items.set('bucket/state-md5', { Digest: { S: '0'.repeat(32) } });
  let nowCalls = 0;
  const checksumClock = t.mock.method(Date, 'now', () => [0, 0, 10_000][nowCalls++] ?? 10_000);
  const immediateTimer = t.mock.method(globalThis, 'setTimeout', (callback) => { callback(); return 0; });
  await assert.rejects(readS3State(checksum.location), /does not match/u);
  checksumClock.mock.restore();
  immediateTimer.mock.restore();

  const contested = s3Fixture();
  contested.objects.set('state.tflock', { body: JSON.stringify({ ID: 'existing-lock' }), etag: '"lock"' });
  let lockClock = 0;
  const lockClockMock = t.mock.method(Date, 'now', () => [0, 1, 2][lockClock++] ?? 2);
  await assert.rejects(acquireS3StateLock(contested.location, 'plan', 2), /lock ID existing-lock/u);
  lockClockMock.mock.restore();
});

test('reports DynamoDB lock-holder lookup failures and S3 lock cleanup failures', async () => {
  const lookup = s3Fixture();
  lookup.location.useLockfile = false;
  lookup.items.set('bucket/state', { Info: { S: '{"ID":"existing-lock"}' } });
  lookup.location.dynamodbClient = { async send(command) {
    if (command.constructor.name === 'PutItemCommand') throw failure('ConditionalCheckFailedException');
    throw new Error('DynamoDB lock lookup unavailable');
  } };
  await assert.rejects(acquireS3StateLock(lookup.location, 'plan'), /locked by another operation at bucket\/state/u);

  const cleanup = s3Fixture();
  cleanup.items.set('bucket/state', { Info: { S: '{"ID":"existing-lock"}' } });
  const originalSend = cleanup.location.client.send.bind(cleanup.location.client);
  cleanup.location.client.send = async (command) => {
    if (command.constructor.name === 'DeleteObjectCommand') throw new Error('S3 lock cleanup failed');
    return originalSend(command);
  };
  await assert.rejects(acquireS3StateLock(cleanup.location, 'plan'), AggregateError);
});

test('S3 validates settings and lists paginated workspaces', async (t) => {
  const options = { bucket: 'bucket', key: 'state', region: 'us-east-1', accessKey: 'access', secretKey: 'secret' };
  const location = createS3StateLocation(options, 'blue');
  t.after(() => location.client.destroy());
  assert.equal(location.key, 'env:/blue/state');
  assert.throws(() => createS3StateLocation({ ...options, bucket: '' }, 'default'), /bucket/);
  assert.throws(() => createS3StateLocation({ ...options, secretKey: '' }, 'default'), /both/);
  assert.throws(() => createS3StateLocation({ ...options, assumeRoleWithWebIdentity: { roleArn: 'role' } }, 'default'), /token/);
  const calls = [];
  t.mock.method(S3Client.prototype, 'send', async (command) => {
    calls.push(command.input);
    return calls.length === 1
      ? { Contents: [{ Key: 'env:/blue/state' }, { Key: 'env:/deep/nested/state' }, { Key: 'other' }],
        IsTruncated: true, NextContinuationToken: 'next' }
      : { Contents: [{ Key: 'env:/green/state' }, {}] };
  });
  assert.deepEqual(await listS3Workspaces(options), new Set(['blue', 'green']));
  assert.equal(calls[1].ContinuationToken, 'next');
});

test('constructs S3 profile, web-identity, and assumed-role credential chains', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-s3-credentials-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const tokenFile = join(directory, 'identity-token');
  writeFileSync(tokenFile, 'fixture-token');
  const base = { bucket: 'bucket', key: 'state', region: 'us-west-2' };
  const locations = [
    createS3StateLocation({ ...base, profile: 'fixture-profile' }, 'default'),
    createS3StateLocation({ ...base, accessKey: 'access', secretKey: 'secret', token: 'session' }, 'default'),
    createS3StateLocation({ ...base, assumeRoleWithWebIdentity: {
      roleArn: 'arn:aws:iam::123456789012:role/web', tokenFile, sessionName: 'from-file', durationSeconds: 900,
      policy: '{}', policyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'],
    } }, 'default'),
    createS3StateLocation({ ...base, assumeRoleWithWebIdentity: {
      roleArn: 'arn:aws:iam::123456789012:role/web', token: 'inline-token', sessionName: 'inline', durationSeconds: 900,
      policy: '{}', policyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'],
    } }, 'default'),
    createS3StateLocation({ ...base, assumeRole: {
      roleArn: 'arn:aws:iam::123456789012:role/state', sessionName: 'assumed', durationSeconds: 900,
      externalId: 'external', policy: '{}', policyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'],
      sourceIdentity: 'terraform', tags: { owner: 'state' }, transitiveTagKeys: ['owner'],
    } }, 'default'),
  ];
  t.after(() => locations.forEach((location) => location.client.destroy()));

  assert.equal(locations.length, 5);
  assert.ok(locations.every((location) => location.client));
});

function gcsFixture(options = {}) {
  const objects = new Map();
  let generation = 0;
  const file = (name) => ({ name,
    async save(source, settings) {
      if (settings?.preconditionOpts?.ifGenerationMatch === 0 && objects.has(name)) throw failure('conflict', 412);
      objects.set(name, { source: Buffer.from(source), generation: String(++generation), settings });
    },
    async download() { if (!objects.has(name)) throw failure('missing', 404); return [objects.get(name).source]; },
    async getMetadata() { if (!objects.has(name)) throw failure('missing', 404); return [{ generation: objects.get(name).generation }]; },
    async delete(settings) {
      const object = objects.get(name);
      if (!object) { if (settings?.ignoreNotFound) return; throw failure('missing', 404); }
      if (settings?.ifGenerationMatch && settings.ifGenerationMatch !== object.generation) throw failure('conflict', 412);
      objects.delete(name);
    },
  });
  const client = { bucket: () => ({ file, getFiles: async ({ prefix }) => [[...objects.keys()]
    .filter((name) => name.startsWith(prefix)).map(file)] }) };
  const location = createGcsStateLocation({ bucket: 'bucket', prefix: '/states/', accessToken: 'fixture', ...options }, 'default');
  location.client = client;
  return { location, objects };
}

test('GCS state and generation locks use workspace paths', async () => {
  const { location, objects } = gcsFixture({ kmsEncryptionKey: 'kms-key' });
  assert.equal(location.objectName, 'states/default.tfstate');
  assert.equal(gcsStateLocationForWorkspace(location, 'blue').lockObjectName, 'states/blue.tflock');
  assert.equal(await readGcsState(location), undefined);
  await writeGcsState(location, 'state');
  assert.equal(await readGcsState(location), 'state');
  assert.equal(objects.get(location.objectName).settings.kmsKeyName, 'kms-key');
  const blue = gcsStateLocationForWorkspace(location, 'blue');
  await writeGcsState(blue, 'blue');
  const release = await acquireGcsStateLock(location, 'plan');
  const id = objects.get(location.lockObjectName).generation;
  await assert.rejects(acquireGcsStateLock(location, 'apply'), /GCS state is locked/);
  await assert.rejects(forceUnlockGcsState(location, 'bad'), /numeric/);
  await assert.rejects(forceUnlockGcsState(location, '9999'), /does not match/);
  assert.deepEqual(await listGcsWorkspaces(location), new Set(['blue']));
  await release();
  await assert.rejects(forceUnlockGcsState(location, id), /No GCS state lock/);
  await acquireGcsStateLock(location, 'apply');
  await forceUnlockGcsState(location, objects.get(location.lockObjectName).generation);
  await deleteGcsState(blue);
  assert.equal(await readGcsState(blue), undefined);
  await assert.rejects(acquireGcsStateLock(location, 'plan', NaN), /non-negative/);
});

test('GCS validates credentials and encryption keys', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-gcs-options-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = Buffer.alloc(32, 7).toString('base64');
  writeFileSync(join(directory, 'key'), key + '\n');
  writeFileSync(join(directory, 'credentials.json'), '{"type":"authorized_user"}');
  const location = createGcsStateLocation({ bucket: 'bucket', credentials: 'credentials.json', encryptionKey: 'key' }, 'blue', directory);
  assert.deepEqual(location.encryptionKey, Buffer.alloc(32, 7));
  assert.throws(() => createGcsStateLocation({ bucket: '', accessToken: 'fixture' }, 'default'), /bucket/);
  assert.throws(() => createGcsStateLocation({ bucket: 'bucket', credentials: 'invalid' }, 'default', directory), /JSON/);
  assert.throws(() => createGcsStateLocation({ bucket: 'bucket', encryptionKey: 'invalid' }, 'default'), /32 bytes/);
  assert.throws(() => createGcsStateLocation({ bucket: 'bucket', encryptionKey: key, kmsEncryptionKey: 'kms' }, 'default'), /either/);
  assert.equal(location.objectName, 'blue.tfstate');
});

function azureFixture() {
  const blobs = new Map();
  const blob = (name) => {
    const current = () => { const value = blobs.get(name); if (!value) throw failure('missing', 404); return value; };
    const checkLease = (options) => {
      const value = current();
      if (options?.conditions?.leaseId && value.lease !== options.conditions.leaseId) throw failure('lease mismatch', 412);
      return value;
    };
    return {
      async downloadToBuffer(_offset, _count, options) { return checkLease(options).data; },
      async getProperties(options) { return { metadata: { ...checkLease(options).metadata } }; },
      async createSnapshot(options) { checkLease(options).snapshots++; },
      async uploadData(data, options) {
        if (options?.conditions?.ifNoneMatch && blobs.has(name)) throw failure('already exists', 412);
        const previous = blobs.has(name) ? checkLease(options) : undefined;
        blobs.set(name, { ...previous, data: Buffer.from(data), metadata: { ...options?.metadata }, snapshots: previous?.snapshots ?? 0 });
      },
      async setMetadata(metadata, options) { checkLease(options).metadata = { ...metadata }; },
      async delete(options) { checkLease(options); blobs.delete(name); },
      getBlobLeaseClient(id) { return {
        async acquireLease() { const value = current(); if (value.lease) throw failure('leased', 409); value.lease = id; return { leaseId: id }; },
        async releaseLease() { const value = current(); if (value.lease !== id) throw failure('lease mismatch', 412); delete value.lease; },
      }; },
    };
  };
  const container = { getBlockBlobClient: blob, async *listBlobsFlat({ prefix }) {
    for (const name of blobs.keys()) if (name.startsWith(prefix)) yield { name };
  } };
  const location = createAzureStateLocation({ storageAccountName: 'account', containerName: 'container', key: 'state', snapshot: true }, 'default');
  location.serviceClient = { getContainerClient: () => container };
  return { location, blobs };
}

test('Azure state preserves metadata and snapshots across writes', async () => {
  const { location, blobs } = azureFixture();
  assert.equal(await readAzureState(location), undefined);
  await writeAzureState(location, 'first');
  blobs.get('state').metadata.owner = 'fixture';
  await writeAzureState(location, 'second');
  assert.equal(await readAzureState(location), 'second');
  assert.equal(blobs.get('state').metadata.owner, 'fixture');
  assert.equal(blobs.get('state').snapshots, 1);
  const blue = azureStateLocationForWorkspace(location, 'blue');
  assert.equal(blue.blobName, 'stateenv:blue');
  await writeAzureState(blue, 'blue');
  assert.deepEqual(await listAzureWorkspaces(location), new Set(['blue']));
  await deleteAzureState(blue);
  await deleteAzureState(blue);
  assert.equal(await readAzureState(blue), undefined);
  await deleteAzureState(location);
  assert.equal(blobs.size, 0);
});

test('Azure leases check ownership and support force unlock', async () => {
  const { location, blobs } = azureFixture();
  const release = await acquireAzureStateLock(location, 'plan');
  const id = location.leaseId;
  assert.ok(id);
  assert.equal(JSON.parse(Buffer.from(blobs.get('state').metadata.terraformlockid, 'base64')).ID, id);
  await assert.rejects(acquireAzureStateLock(location, 'apply'), /Azure state is locked/);
  await assert.rejects(forceUnlockAzureState(location, 'wrong'), /does not match/);
  await writeAzureState(location, 'state');
  await release();
  assert.equal(location.leaseId, undefined);
  await assert.rejects(forceUnlockAzureState(location, id), /No Azure state lock/);
  await acquireAzureStateLock(location, 'apply');
  const other = azureStateLocationForWorkspace(location, 'default');
  await forceUnlockAzureState(other, location.leaseId);
  assert.equal(blobs.get('state').lease, undefined);
  await assert.rejects(acquireAzureStateLock(location, 'plan', -1), /non-negative/);
});

test('Azure locations resolve credential paths and preserve empty-state semantics', async () => {
  const options = {
    storageAccountName: 'account', containerName: 'container', key: 'state',
    clientIdFilePath: 'credentials/client-id', clientSecretFilePath: 'credentials/secret',
    clientCertificatePath: 'credentials/certificate.pfx', oidcTokenFilePath: 'credentials/oidc-token',
  };
  const location = createAzureStateLocation(options, 'blue', '/workspace');
  assert.equal(location.options.clientIdFilePath, '/workspace/credentials/client-id');
  assert.equal(location.options.clientSecretFilePath, '/workspace/credentials/secret');
  assert.equal(location.options.clientCertificatePath, '/workspace/credentials/certificate.pfx');
  assert.equal(location.options.oidcTokenFilePath, '/workspace/credentials/oidc-token');
  assert.equal(location.blobName, 'stateenv:blue');
  assert.throws(() => createAzureStateLocation({ ...options, storageAccountName: '' }, 'default'), /storage_account_name/);
  assert.throws(() => createAzureStateLocation({ ...options, containerName: '' }, 'default'), /container_name/);
  assert.throws(() => createAzureStateLocation({ ...options, key: '' }, 'default'), /key/);

  const fixture = azureFixture();
  fixture.blobs.set('state', { data: Buffer.alloc(0), metadata: {}, snapshots: 0 });
  assert.equal(await readAzureState(fixture.location), undefined);
  fixture.location.leaseId = 'previous-lease';
  const nextWorkspace = azureStateLocationForWorkspace(fixture.location, 'green');
  assert.equal(nextWorkspace.blobName, 'stateenv:green');
  assert.equal('leaseId' in nextWorkspace, false);
});

test('Azure state reads, writes, and deletes propagate service failures', async () => {
  const { location } = azureFixture();
  const container = location.serviceClient.getContainerClient('container');
  const blob = container.getBlockBlobClient('state');
  container.getBlockBlobClient = () => blob;
  blob.downloadToBuffer = async () => { throw failure('download unavailable', 503); };
  await assert.rejects(readAzureState(location), /download unavailable/);
  blob.getProperties = async () => { throw failure('properties unavailable', 500); };
  await assert.rejects(writeAzureState(location, 'state'), /properties unavailable/);
  blob.delete = async () => { throw failure('delete unavailable', 500); };
  await assert.rejects(deleteAzureState(location), /delete unavailable/);
});

test('Azure lease cleanup releases acquired leases after metadata failures', async () => {
  const { location, blobs } = azureFixture();
  const container = location.serviceClient.getContainerClient('container');
  const blob = container.getBlockBlobClient('state');
  container.getBlockBlobClient = () => blob;
  blob.setMetadata = async () => { throw failure('metadata write rejected', 500); };
  await assert.rejects(acquireAzureStateLock(location, 'plan'), /metadata write rejected/);
  assert.equal(location.leaseId, undefined);
  assert.equal(blobs.get('state').lease, undefined);
});

test('Azure lock release checks that lock metadata still identifies its lease', async () => {
  const missing = azureFixture();
  const missingRelease = await acquireAzureStateLock(missing.location, 'plan');
  delete missing.blobs.get('state').metadata.terraformlockid;
  await assert.rejects(missingRelease(), /lock metadata is missing/);

  const changed = azureFixture();
  const changedRelease = await acquireAzureStateLock(changed.location, 'plan');
  changed.blobs.get('state').metadata.terraformlockid = Buffer.from(JSON.stringify({ ID: 'changed' })).toString('base64');
  await assert.rejects(changedRelease(), /no longer matches the lock metadata/);
});

test('Azure retries lock conflicts and tolerates unavailable lock metadata', async () => {
  const { location } = azureFixture();
  const release = await acquireAzureStateLock(location, 'plan');
  await assert.rejects(acquireAzureStateLock(location, 'apply', 5), /Azure state is locked/);

  const container = location.serviceClient.getContainerClient('container');
  const blob = container.getBlockBlobClient('state');
  container.getBlockBlobClient = () => blob;
  const getProperties = blob.getProperties;
  let propertyReads = 0;
  blob.getProperties = async (options) => {
    propertyReads += 1;
    if (propertyReads === 2) throw failure('lock metadata unavailable', 500);
    return getProperties(options);
  };
  await assert.rejects(acquireAzureStateLock(location, 'apply'), /Azure state is locked at .*leased/);
  await release();
});

test('Azure handles a concurrent state blob create and status-only errors', async () => {
  const fixture = azureFixture();
  const container = fixture.location.serviceClient.getContainerClient('container');
  const blob = container.getBlockBlobClient('state');
  container.getBlockBlobClient = () => blob;
  const getProperties = blob.getProperties;
  let firstRead = true;
  blob.getProperties = async (options) => {
    if (firstRead) {
      firstRead = false;
      throw Object.assign(new Error('missing'), { status: 404 });
    }
    return getProperties(options);
  };
  const uploadData = blob.uploadData;
  blob.uploadData = async (data, options) => {
    if (options?.conditions?.ifNoneMatch) {
      await uploadData(data, options);
      throw Object.assign(new Error('created concurrently'), { status: 412 });
    }
    return uploadData(data, options);
  };
  const release = await acquireAzureStateLock(fixture.location, 'plan');
  assert.ok(fixture.location.leaseId);
  await release();

  const statusOnlyNotFound = createAzureStateLocation({ storageAccountName: 'account', containerName: 'container', key: 'state' }, 'default');
  statusOnlyNotFound.serviceClient = {
    getContainerClient: () => ({
      getBlockBlobClient: () => ({ downloadToBuffer: async () => { throw { status: 404 }; } }),
    }),
  };
  assert.equal(await readAzureState(statusOnlyNotFound), undefined);
});
