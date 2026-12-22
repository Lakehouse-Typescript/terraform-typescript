import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { GoogleAuth } from 'google-auth-library';
import {
  acquireGcsStateLock,
  createGcsStateLocation,
  forceUnlockGcsState,
  listGcsWorkspaces,
  readGcsState,
} from '../dist/state/gcs-backend.js';

const require = createRequire(import.meta.url);
const { Storage } = require('@google-cloud/storage');

function failure(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function fixture({ options = {}, hooks = {}, names = [] } = {}) {
  const objects = new Map();
  let generation = 0;
  const file = (name, fileOptions) => ({
    name,
    options: fileOptions,
    async save(source, settings) {
      await hooks.save?.(name, source, settings);
      objects.set(name, { source: Buffer.from(source), generation: String(++generation), settings });
    },
    async download() {
      if (hooks.download) return hooks.download(name);
      const object = objects.get(name);
      if (!object) throw failure('missing', 404);
      return [object.source];
    },
    async getMetadata() {
      if (hooks.getMetadata) return hooks.getMetadata(name);
      const object = objects.get(name);
      if (!object) throw failure('missing', 404);
      return [{ generation: object.generation }];
    },
    async delete(settings) {
      await hooks.delete?.(name, settings);
      objects.delete(name);
    },
  });
  const client = {
    bucket: () => ({
      file,
      getFiles: async ({ prefix }) => [[...new Set([...names, ...objects.keys()])]
        .filter((name) => name.startsWith(prefix)).map((name) => file(name))],
    }),
  };
  const location = createGcsStateLocation({ bucket: 'state-bucket', prefix: 'states', accessToken: 'source-token', ...options }, 'default');
  location.client = client;
  return { location, objects };
}

test('covers GCS state and lock failure responses', async () => {
  const storageFailure = new Error('storage unavailable');
  const failedRead = fixture({ hooks: { download: async () => { throw storageFailure; } } });
  await assert.rejects(readGcsState(failedRead.location), (error) => error === storageFailure);

  const missingResponse = new Error('missing');
  missingResponse.response = { status: 404 };
  const missingRead = fixture({ hooks: { download: async () => { throw missingResponse; } } });
  assert.equal(await readGcsState(missingRead.location), undefined);

  const malformedLock = fixture({ hooks: {
    download: async () => { throw new Error('download failed'); },
    getMetadata: async () => [{ generation: '1' }],
  } });
  await assert.rejects(forceUnlockGcsState(malformedLock.location, '1'), /download failed/);

  const noGeneration = fixture({
    hooks: {
      save: async (_name, _source, settings) => {
        if (settings?.preconditionOpts?.ifGenerationMatch === 0) return;
      },
      getMetadata: async () => [{}],
    },
  });
  await assert.rejects(acquireGcsStateLock(noGeneration.location, 'apply'), /did not return a generation/);

  const invalidLockJson = fixture({
    hooks: {
      download: async () => [Buffer.from('{')],
      getMetadata: async () => [{ generation: '1' }],
    },
  });
  await assert.rejects(forceUnlockGcsState(invalidLockJson.location, '1'), SyntaxError);

  const nullLock = fixture({
    hooks: {
      download: async () => [Buffer.from('null')],
      getMetadata: async () => [{ generation: '1' }],
    },
  });
  await assert.rejects(forceUnlockGcsState(nullLock.location, '1'), /No GCS state lock/);
});

test('retries generation conflicts and lists workspaces at prefixed and root paths', async () => {
  let attempts = 0;
  const retrying = fixture({ hooks: {
    save: async (_name, _source, settings) => {
      if (settings?.preconditionOpts?.ifGenerationMatch !== 0) return;
      attempts += 1;
      if (attempts === 1) throw failure('conflict', 409);
      if (attempts === 2) {
        const error = new Error('precondition failed');
        error.response = { status: 412 };
        throw error;
      }
    },
  } });
  const release = await acquireGcsStateLock(retrying.location, 'plan', 1000);
  assert.equal(attempts, 3);
  await release();

  const prefixed = fixture({ names: [
    'states/blue.tfstate', 'states/default.tfstate', 'states/ignore.txt', 'states/nested/green.tfstate',
  ] });
  assert.deepEqual(await listGcsWorkspaces(prefixed.location), new Set(['blue']));

  const root = fixture({ options: { prefix: '' }, names: [
    'default.tfstate', 'green.tfstate', 'nested/red.tfstate', 'notes.txt', '.tfstate',
  ] });
  assert.deepEqual(await listGcsWorkspaces(root.location), new Set(['green']));
});

test('validates GCS credentials objects and normalizes storage endpoint settings', () => {
  assert.throws(() => createGcsStateLocation({ bucket: 'state-bucket', credentials: 'null' }, 'default'), /JSON object/);
  assert.throws(() => createGcsStateLocation({ bucket: 'state-bucket', credentials: '[]' }, 'default'), /JSON object/);
  const location = createGcsStateLocation({
    bucket: 'state-bucket', prefix: '///nested///', accessToken: 'token',
    storageCustomEndpoint: 'https://storage.example.test/storage/v1/',
  }, 'default');
  assert.equal(location.prefix, 'nested');
  assert.equal(location.storageOptions.apiEndpoint, 'https://storage.example.test');
});

test('initializes GCS service-account impersonation once before storage calls', async (t) => {
  const originalBucket = Storage.prototype.bucket;
  let bucketCalls = 0;
  Storage.prototype.bucket = function () {
    bucketCalls += 1;
    return { file: () => ({ async download() { return [Buffer.from('state')]; } }) };
  };
  t.after(() => { Storage.prototype.bucket = originalBucket; });

  const { location } = fixture({ options: {
    impersonateServiceAccount: 'state@example.test',
    impersonateServiceAccountDelegates: ['delegate@example.test'],
  } });
  const auth = new GoogleAuth({});
  let authCalls = 0;
  auth.getClient = async () => {
    authCalls += 1;
    return { async getAccessToken() { return { token: 'source-token' }; } };
  };
  location.authSource = auth;

  const [first, second] = await Promise.all([readGcsState(location), readGcsState(location)]);
  assert.equal(first, 'state');
  assert.equal(second, 'state');
  assert.equal(authCalls, 1);
  assert.equal(bucketCalls, 2);
  assert.equal(location.impersonationReady, true);
});
