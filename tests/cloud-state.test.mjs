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

test('S3 reads handle alternate missing-object errors, empty bodies, and malformed locks', async () => {
  const missing = s3Fixture();
  missing.location.dynamodbClient = undefined;
  missing.location.dynamodbTable = undefined;
  missing.location.client.send = async () => {
    throw Object.assign(new Error('missing'), { $metadata: { httpStatusCode: 404 } });
  };
  assert.equal(await readS3State(missing.location), undefined);

  missing.location.client.send = async () => { throw new Error('access denied'); };
  await assert.rejects(readS3State(missing.location), /access denied/u);

  const emptyBody = s3Fixture();
  emptyBody.location.client.send = async () => ({
    Body: { transformToByteArray: async () => Buffer.alloc(0) },
  });
  assert.equal(await readS3State(emptyBody.location), undefined);

  const malformedLock = s3Fixture();
  malformedLock.location.dynamodbTable = undefined;
  malformedLock.location.dynamodbClient = undefined;
  for (const body of ['{"ID":3}', 'null', '']) {
    malformedLock.objects.set('state.tflock', { body, etag: '"lock"' });
    await assert.rejects(forceUnlockS3State(malformedLock.location, 'lock'), /No S3 state lock exists/u);
  }
});

test('S3 locking recognizes metadata and code conditional conflicts', async () => {
  const fileLock = s3Fixture();
  fileLock.location.dynamodbTable = undefined;
  fileLock.location.dynamodbClient = undefined;
  fileLock.location.client.send = async (command) => {
    if (command.constructor.name === 'PutObjectCommand') {
      throw Object.assign(new Error('conflict'), { $metadata: { httpStatusCode: 412 } });
    }
    if (command.constructor.name === 'GetObjectCommand') {
      return { Body: { transformToString: async () => '{"ID":"metadata-holder"}' } };
    }
    throw new Error(command.constructor.name);
  };
  await assert.rejects(acquireS3StateLock(fileLock.location, 'plan'), /lock ID metadata-holder/u);

  const dynamodbLock = s3Fixture();
  dynamodbLock.location.useLockfile = false;
  dynamodbLock.location.dynamodbClient = { async send(command) {
    if (command.constructor.name === 'PutItemCommand') {
      throw Object.assign(new Error('conflict'), { code: 'ConditionalCheckFailedException' });
    }
    if (command.constructor.name === 'GetItemCommand') return {};
    throw new Error(command.constructor.name);
  } };
  await assert.rejects(acquireS3StateLock(dynamodbLock.location, 'plan'), /locked by another operation at bucket\/state/u);
});

test('S3 configuration resolves environment regions and optional client settings', (t) => {
  const previousRegion = process.env.AWS_REGION;
  const previousDefaultRegion = process.env.AWS_DEFAULT_REGION;
  delete process.env.AWS_REGION;
  process.env.AWS_DEFAULT_REGION = 'eu-central-1';
  try {
    const environmentRegion = createS3StateLocation({ bucket: 'bucket', key: 'state' }, 'default');
    assert.equal(environmentRegion.options.bucket, 'bucket');
    t.after(() => environmentRegion.client.destroy());
  } finally {
    if (previousRegion === undefined) delete process.env.AWS_REGION;
    else process.env.AWS_REGION = previousRegion;
    if (previousDefaultRegion === undefined) delete process.env.AWS_DEFAULT_REGION;
    else process.env.AWS_DEFAULT_REGION = previousDefaultRegion;
  }
  assert.throws(() => createS3StateLocation({ bucket: 'bucket', key: 'state' }, 'default'), /requires a region/u);

  const configured = createS3StateLocation({
    bucket: 'bucket', key: 'state', region: 'us-east-1', endpoint: 'http://localhost:9000', usePathStyle: true,
    dynamodbEndpoint: 'http://localhost:8000', dynamodbTable: 'locks',
    assumeRole: { roleArn: 'arn:aws:iam::123456789012:role/state' },
  }, 'blue');
  t.after(() => {
    configured.client.destroy();
    configured.dynamodbClient.destroy();
  });
  assert.ok(configured.dynamodbClient);
  assert.equal(configured.useLockfile, false);
  assert.equal(configured.encrypt, false);
});

test('S3 writes AES-encrypted state and accepts bodyless or non-Error service results', async () => {
  const writes = [];
  const encrypted = s3Fixture();
  encrypted.location.encrypt = true;
  encrypted.location.kmsKeyId = undefined;
  encrypted.location.acl = undefined;
  encrypted.location.dynamodbTable = undefined;
  encrypted.location.dynamodbClient = undefined;
  encrypted.location.client.send = async (command) => { writes.push(command.input); return {}; };
  await writeS3State(encrypted.location, 'plain');
  assert.equal(writes[0].ServerSideEncryption, 'AES256');
  assert.equal('ACL' in writes[0], false);

  encrypted.location.client.send = async () => ({});
  assert.equal(await readS3State(encrypted.location), undefined);
  encrypted.location.client.send = async () => { throw 'service unavailable'; };
  await assert.rejects(readS3State(encrypted.location), (error) => error === 'service unavailable');

  const fileLock = s3Fixture();
  fileLock.location.dynamodbTable = undefined;
  fileLock.location.dynamodbClient = undefined;
  fileLock.location.client.send = async () => { throw 'lock write failed'; };
  await assert.rejects(acquireS3StateLock(fileLock.location, 'plan'), (error) => error === 'lock write failed');

  const dynamodbLock = s3Fixture();
  dynamodbLock.location.useLockfile = false;
  dynamodbLock.location.dynamodbClient = { async send() { throw 'DynamoDB unavailable'; } };
  await assert.rejects(acquireS3StateLock(dynamodbLock.location, 'plan'), (error) => error === 'DynamoDB unavailable');
});

test('S3 writes without optional encryption settings and formats non-Error digest failures', async (t) => {
  const plain = s3Fixture();
  plain.location.kmsKeyId = undefined;
  plain.location.acl = undefined;
  plain.location.encrypt = false;
  plain.location.dynamodbTable = undefined;
  plain.location.dynamodbClient = undefined;
  await writeS3State(plain.location, 'plain');
  assert.equal('ServerSideEncryption' in plain.objects.get('state').input, false);
  assert.equal('ACL' in plain.objects.get('state').input, false);

  const warningOutput = [];
  t.mock.method(process.stderr, 'write', (value) => { warningOutput.push(String(value)); return true; });
  const unavailableDigest = s3Fixture();
  unavailableDigest.location.dynamodbClient = { async send() { throw 'digest service unavailable'; } };
  await writeS3State(unavailableDigest.location, 'updated');
  assert.match(warningOutput[0], /digest service unavailable/u);
});

test('S3 resolves configured KMS and ACL settings and handles empty workspace pages', async (t) => {
  const configured = createS3StateLocation({
    bucket: 'bucket', key: 'state', region: 'us-east-1', kmsKeyId: 'kms-key', acl: 'private',
  }, 'default');
  t.after(() => configured.client.destroy());
  assert.equal(configured.kmsKeyId, 'kms-key');
  assert.equal(configured.acl, 'private');

  const calls = [];
  t.mock.method(S3Client.prototype, 'send', async (command) => {
    calls.push(command.input);
    return {};
  });
  assert.deepEqual(await listS3Workspaces({ bucket: 'bucket', key: 'state', region: 'us-east-1' }), new Set());
  assert.equal(calls.length, 1);
});

test('S3 workspace listing rejects missing and repeated continuation tokens and closes clients', async (t) => {
  let tokens;
  let requests = 0;
  const destroy = t.mock.method(S3Client.prototype, 'destroy');
  t.mock.method(S3Client.prototype, 'send', async () => {
    requests += 1;
    return tokens.length ? { IsTruncated: true, NextContinuationToken: tokens.shift() } : {};
  });
  for (tokens of [[undefined], ['a', 'b', 'a']]) {
    await assert.rejects(listS3Workspaces({ bucket: 'bucket', key: 'state', region: 'us-east-1' }), /continuation token/);
  }
  assert.equal(requests, 4);
  assert.equal(destroy.mock.callCount(), 2);
});

test('S3 reports both release failures and propagates non-missing lock reads', async () => {
  const dualFailure = s3Fixture();
  const release = await acquireS3StateLock(dualFailure.location, 'plan');
  dualFailure.location.client.send = async (command) => {
    if (command.constructor.name === 'DeleteObjectCommand') throw new Error('S3 release failed');
    throw new Error(command.constructor.name);
  };
  dualFailure.location.dynamodbClient.send = async (command) => {
    if (command.constructor.name === 'GetItemCommand') return dualFailure.items.has('bucket/state')
      ? { Item: dualFailure.items.get('bucket/state') } : {};
    if (command.constructor.name === 'DeleteItemCommand') throw new Error('DynamoDB release failed');
    throw new Error(command.constructor.name);
  };
  await assert.rejects(release(), AggregateError);

  const readFailure = s3Fixture();
  readFailure.location.dynamodbTable = undefined;
  readFailure.location.dynamodbClient = undefined;
  readFailure.location.client.send = async () => { throw new Error('S3 lock read failed'); };
  await assert.rejects(forceUnlockS3State(readFailure.location, 'lock'), /S3 lock read failed/u);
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

test('covers S3 fallback keys, untagged locks, and DynamoDB retry paths', async (t) => {
  const noPrefix = s3Fixture();
  noPrefix.location.options = { ...noPrefix.location.options, workspaceKeyPrefix: undefined };
  assert.equal(s3StateLocationForWorkspace(noPrefix.location, 'blue').key, 'env:/blue/state');

  const staticAssumption = createS3StateLocation({
    bucket: 'bucket', key: 'state', region: 'us-east-1', accessKey: 'access', secretKey: 'secret',
    assumeRole: { roleArn: 'arn:aws:iam::123456789012:role/state' },
  }, 'default');
  t.after(() => staticAssumption.client.destroy());
  assert.ok(staticAssumption.client);

  const lock = s3Fixture();
  lock.location.dynamodbClient = undefined;
  lock.location.dynamodbTable = undefined;
  lock.location.useLockfile = true;
  const previousUser = process.env.USER;
  const previousUsername = process.env.USERNAME;
  delete process.env.USER;
  delete process.env.USERNAME;
  try {
    await acquireS3StateLock(lock.location, 'plan');
    assert.match(JSON.parse(lock.objects.get('state.tflock').body).Who, /^terraform@/u);
  } finally {
    if (previousUser === undefined) delete process.env.USER;
    else process.env.USER = previousUser;
    if (previousUsername === undefined) delete process.env.USERNAME;
    else process.env.USERNAME = previousUsername;
  }

  const absentHolder = s3Fixture();
  absentHolder.location.dynamodbTable = undefined;
  absentHolder.location.dynamodbClient = undefined;
  absentHolder.location.client.send = async (command) => {
    if (command.constructor.name === 'PutObjectCommand') throw failure('PreconditionFailed');
    if (command.constructor.name === 'GetObjectCommand') throw failure('NoSuchKey');
    throw new Error(command.constructor.name);
  };
  await assert.rejects(acquireS3StateLock(absentHolder.location, 'plan'), (error) => {
    assert.match(error.message, /locked by another operation at bucket\/state/u);
    assert.doesNotMatch(error.message, /lock ID/u);
    return true;
  });

  const retrying = s3Fixture();
  retrying.location.useLockfile = false;
  retrying.items.set('bucket/state', { Info: { S: '{"ID":"existing"}' } });
  const originalDynamoSend = retrying.location.dynamodbClient.send.bind(retrying.location.dynamodbClient);
  let putAttempts = 0;
  retrying.location.dynamodbClient.send = async (command) => {
    if (command.constructor.name === 'PutItemCommand' && putAttempts++ === 0) {
      retrying.items.delete('bucket/state');
      throw failure('ConditionalCheckFailedException');
    }
    return originalDynamoSend(command);
  };
  const immediateTimer = t.mock.method(globalThis, 'setTimeout', (callback) => { callback(); return 0; });
  const release = await acquireS3StateLock(retrying.location, 'plan', 10_000);
  immediateTimer.mock.restore();
  assert.equal(putAttempts, 2);
  await release();
});

test('covers S3 lock cleanup when lock identity changes and DynamoDB lock data is malformed', async () => {
  const noEtag = s3Fixture();
  noEtag.location.dynamodbTable = undefined;
  noEtag.location.dynamodbClient = undefined;
  noEtag.objects.set('state.tflock', { body: '{"ID":"current"}' });
  const originalSend = noEtag.location.client.send.bind(noEtag.location.client);
  noEtag.location.client.send = async (command) => {
    if (command.constructor.name === 'DeleteObjectCommand') assert.equal(command.input.IfMatch, undefined);
    return originalSend(command);
  };
  await forceUnlockS3State(noEtag.location, 'current');
  assert.equal(noEtag.objects.has('state.tflock'), false);

  const changed = s3Fixture();
  changed.location.dynamodbTable = undefined;
  changed.location.dynamodbClient = undefined;
  const release = await acquireS3StateLock(changed.location, 'plan');
  changed.objects.set('state.tflock', { body: '{"ID":"replacement"}', etag: '"replacement"' });
  await assert.rejects(release(), /different operation/u);

  const malformed = s3Fixture();
  malformed.location.useLockfile = false;
  malformed.items.set('bucket/state', { Info: { S: '{"ID":false}' } });
  await assert.rejects(acquireS3StateLock(malformed.location, 'plan'), (error) => {
    assert.match(error.message, /locked by another operation at bucket\/state/u);
    assert.doesNotMatch(error.message, /lock ID/u);
    return true;
  });
  await assert.rejects(forceUnlockS3State(malformed.location, 'anything'), /No DynamoDB state lock/u);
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
