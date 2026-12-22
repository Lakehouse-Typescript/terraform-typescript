import assert from 'node:assert/strict';
import test from 'node:test';
import { loadBackendSdk, requireBackendSdk } from '../dist/state/backend-sdk.js';

test('loads installed backend SDKs synchronously and asynchronously', async () => {
  assert.ok(requireBackendSdk('oci', 'oci-common'));
  assert.ok(await loadBackendSdk('oci', 'oci-common', () => import('oci-common')));
});

test('reports missing backend SDKs with the matching install command', async () => {
  assert.throws(() => requireBackendSdk('s3', '@terraform-typescript/missing-sync-sdk'), (error) => {
    assert.match(error.message, /The s3 backend requires its SDKs/u);
    assert.match(error.message, /npm install @aws-sdk\/client-s3/u);
    return true;
  });

  const missing = Object.assign(new Error("Cannot find package '@terraform-typescript/missing-async-sdk' imported from file:///tmp/backend-sdk.test.mjs"), {
    code: 'ERR_MODULE_NOT_FOUND',
  });
  await assert.rejects(
    loadBackendSdk('gcs', '@terraform-typescript/missing-async-sdk', () => Promise.reject(missing)),
    (error) => error.cause === missing && /The gcs backend requires its SDKs/u.test(error.message),
  );
});

test('preserves failures that are not missing SDK errors', async () => {
  const mismatch = Object.assign(new Error("Cannot find package 'different-package' imported from file:///tmp/backend-sdk.test.mjs"), {
    code: 'ERR_MODULE_NOT_FOUND',
  });
  await assert.rejects(loadBackendSdk('oci', 'oci-common', () => Promise.reject(mismatch)), (error) => error === mismatch);

  const reason = 'backend initialization failed';
  await assert.rejects(loadBackendSdk('oci', 'oci-common', async () => { throw reason; }), (error) => error === reason);
});
