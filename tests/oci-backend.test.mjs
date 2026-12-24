import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import forge from 'node-forge';
import * as OciCommon from 'oci-common';
import { ObjectStorageClient } from 'oci-objectstorage';
import { acquireOciStateLock, createOciStateLocation, deleteOciState, forceUnlockOciState,
  initializeOciState, listOciWorkspaces, readOciState, writeOciState } from '../dist/state/oci-backend.js';
import { checkPortableBackendPlans } from './fixtures/portable-backend-plans.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;
const resources = `variable "value" { default = "one" }
resource "terraform_data" "example" { input = var.value }
output "value" { value = terraform_data.example.output }
`;

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-oci-'));
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  cert.setSubject([{ name: 'commonName', value: 'objectstorage.us-phoenix-1.example.test' }]);
  cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([{ name: 'basicConstraints', cA: true }, { name: 'subjectAltName',
    altNames: [{ type: 2, value: 'objectstorage.us-phoenix-1.example.test' }, { type: 7, ip: '127.0.0.1' }] }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const tlsKey = join(directory, 'tls.key');
  const tlsCert = join(directory, 'tls.crt');
  const keyFile = join(directory, 'api.key');
  const publicFile = join(directory, 'api.pub');
  writeFileSync(tlsKey, forge.pki.privateKeyToPem(keys.privateKey), { mode: 0o600 });
  writeFileSync(tlsCert, forge.pki.certificateToPem(cert));
  writeFileSync(keyFile, privateKey, { mode: 0o600 });
  writeFileSync(publicFile, publicKey);
  const server = fork(fileURLToPath(new URL('./fixtures/oci-object-storage.mjs', import.meta.url)), [], {
    env: { ...process.env, OCI_TEST_TLS_KEY: tlsKey, OCI_TEST_TLS_CERT: tlsCert, OCI_TEST_PUBLIC_KEY: publicFile },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let errors = '';
  server.stderr.on('data', (chunk) => { errors += chunk; });
  const address = await new Promise((resolve, reject) => {
    server.once('message', resolve);
    server.once('error', reject);
    server.once('exit', (code) => reject(new Error(`Storage fixture exited with ${code}: ${errors}`)));
  });
  t.after(async () => {
    if (server.exitCode === null) {
      const closed = new Promise((resolve) => server.once('exit', resolve));
      server.kill('SIGTERM');
      await closed;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(OCI_|https?_proxy$|all_proxy$|no_proxy$)/iu.test(key)));
  Object.assign(env, {
    OCI_HOME_OVERRIDE: directory, OCI_object_storage_endpoint: `https://127.0.0.1:${address.port}`,
    OCI_custom_cert_location: tlsCert, NO_PROXY: '127.0.0.1,localhost',
    CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1',
  });
  delete env.TF_WORKSPACE;
  delete env.TF_DATA_DIR;
  const nativeEnv = { ...env, OCI_domain_name_override: 'example.test',
    HTTPS_PROXY: `http://127.0.0.1:${address.proxyPort}` };
  delete nativeEnv.OCI_object_storage_endpoint;
  const settings = { namespace: 'testnamespace', bucket: 'statebucket', region: 'us-phoenix-1',
    tenancy_ocid: 'ocid1.tenancy.oc1..test', user_ocid: 'ocid1.user.oc1..test',
    fingerprint: 'aa:bb:cc', private_key_path: keyFile };
  const root = join(directory, 'current');
  const native = join(directory, 'reference');
  mkdirSync(root);
  mkdirSync(native);
  const config = `terraform {
  backend "oci" {
    namespace = "testnamespace"
    bucket = "statebucket"
    region = "us-phoenix-1"
    tenancy_ocid = "ocid1.tenancy.oc1..test"
    user_ocid = "ocid1.user.oc1..test"
    fingerprint = "aa:bb:cc"
    private_key_path = "${keyFile}"
  }
}
`;
  writeFileSync(join(root, 'main.tf'), config + resources);
  writeFileSync(join(native, 'main.tf'), config + resources);
  const run = (cwd, args, useReference = false, status = 0) => {
    const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
      cwd, env: useReference ? nativeEnv : env, encoding: 'utf8', timeout: 60_000, maxBuffer: 5 * 1024 * 1024,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result;
  };
  const prior = {};
  for (const key of ['OCI_HOME_OVERRIDE', 'OCI_object_storage_endpoint', 'OCI_custom_cert_location', 'NO_PROXY']) {
    prior[key] = process.env[key];
    process.env[key] = env[key];
  }
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const location = (workspace = 'default', extra = {}) => createOciStateLocation({ ...settings, ...extra }, workspace, directory);
  return { directory, root, native, config, env, nativeEnv, run, location };
}

test('exchanges saved plans with Terraform', { skip: !reference }, async (t) => {
  checkPortableBackendPlans(await fixture(t));
});

test('validates OCI paths, authentication, and encryption settings', () => {
  const base = { namespace: 'team', bucket: 'state' };
  assert.equal(createOciStateLocation(base, 'blue').key, 'tf-state-env/blue/terraform.tfstate');
  assert.equal(createOciStateLocation({ ...base, key: 'a/b', workspace_key_prefix: 'envs/' }, 'default').key, 'a/b');
  assert.throws(() => createOciStateLocation({ bucket: 'state' }, 'default'), /namespace/);
  assert.throws(() => createOciStateLocation({ ...base, bucket: 'bad.bucket' }, 'default'), /valid bucket/);
  assert.throws(() => createOciStateLocation({ ...base, key: '/state' }, 'default'), /key/);
  assert.throws(() => createOciStateLocation({ ...base, workspace_key_prefix: '/envs' }, 'default'), /workspace prefix/);
  assert.throws(() => createOciStateLocation({ ...base, workspace_key_prefix: 'envs//nested' }, 'default'), /workspace prefix/);
  assert.throws(() => createOciStateLocation({ ...base, auth: 'ResourcePrincipal' }, 'default'), /region/);
  assert.throws(() => createOciStateLocation({ ...base, auth: 'unsupported' }, 'default'), /authentication mode is invalid/);
  assert.throws(() => createOciStateLocation({ ...base, bucket: 4 }, 'default'), /OCI bucket setting must be a string/);
  assert.throws(() => createOciStateLocation({ ...base, kms_key_id: 'key', sse_customer_key: 'key',
    sse_customer_key_sha256: 'hash' }, 'default'), /either/);
  assert.throws(() => createOciStateLocation({ ...base, sse_customer_key: 'key' }, 'default'), /both the key/);
  assert.throws(() => createOciStateLocation({ ...base, sse_customer_key_sha256: 'hash' }, 'default'), /both the key/);
  assert.throws(() => createOciStateLocation({ ...base, sse_customer_key: 'key', sse_customer_key_sha256: 'hash',
    sse_customer_algorithm: 'AES128' }, 'default'), /algorithm must be AES256/);
  assert.throws(() => createOciStateLocation({ ...base, auth: 'SecurityToken', region: 'us-phoenix-1' }, 'default'), /config_file_profile/);
  assert.throws(() => createOciStateLocation({ ...base, private_key: 'inline', private_key_path: 'file.pem' }, 'default'), /either private_key/);
  assert.doesNotMatch(createOciStateLocation({ ...base, private_key: 'secret' }, 'default').displayName, /secret/);
});

test('stores state, checks locks, and deletes only the selected workspace', async (t) => {
  const f = await fixture(t);
  const location = f.location();
  assert.equal(await readOciState(location), undefined);
  await writeOciState(location, '{"state":"one"}');
  assert.equal(await readOciState(location), '{"state":"one"}');
  const release = await acquireOciStateLock(location, 'test');
  try {
    await assert.rejects(acquireOciStateLock(f.location(), 'test', 10), /locked/);
    await assert.rejects(forceUnlockOciState(f.location(), randomUUID()), /does not match/);
  } finally { await release(); await release(); }
  const blue = f.location('blue');
  const other = f.location('blue', { key: 'terraform.tfstate.backup' });
  await writeOciState(blue, '{"state":"blue"}');
  await writeOciState(other, '{"state":"backup"}');
  assert.deepEqual(await listOciWorkspaces(location), ['default', 'blue']);
  await deleteOciState(blue);
  assert.equal(await readOciState(blue), undefined);
  assert.equal(await readOciState(other), '{"state":"backup"}');
});

test('validates OCI object bodies and checksum responses', async (t) => {
  const f = await fixture(t);
  const location = f.location();
  const content = Buffer.from('{"state":"checked"}');
  let head = { eTag: 'etag-one' };
  let response = {
    value: Readable.from([content]), contentMd5: createHash('md5').update(content).digest('base64'),
  };
  let getArguments;
  const headMock = t.mock.method(ObjectStorageClient.prototype, 'headObject', async () => head);
  t.mock.method(ObjectStorageClient.prototype, 'getObject', async (args) => {
    getArguments = args;
    return response;
  });
  assert.equal(await readOciState(location), content.toString());
  assert.equal(getArguments.ifMatch, 'etag-one');

  head = {};
  response = { value: Readable.from([content]), contentMd5: 'malformed-checksum' };
  assert.equal(await readOciState(location), content.toString());
  assert.equal(getArguments.ifMatch, undefined);
  response = { value: Readable.from([content]), contentMd5: Buffer.alloc(16, 1).toString('base64') };
  await assert.rejects(readOciState(location), /checksum does not match/);
  response = { value: Readable.from([]) };
  await assert.rejects(readOciState(location), /object is empty/);

  headMock.mock.mockImplementation(async () => { throw Object.assign(new Error('missing'), { statusCode: 404 }); });
  assert.equal(await readOciState(location), undefined);
  headMock.mock.mockImplementation(async () => { throw new Error('storage failed'); });
  await assert.rejects(readOciState(location), /storage failed/);
});

test('paginates OCI workspace listings and deletes matching object versions', async (t) => {
  const f = await fixture(t);
  const location = f.location();
  const requests = [];
  let pages = [
    { listObjects: { objects: [
      { name: 'tf-state-env/blue/terraform.tfstate' },
      { name: 'tf-state-env/nested/blue/terraform.tfstate' },
      { name: 'tf-state-env/default/terraform.tfstate' },
      { name: 'outside/green/terraform.tfstate' },
    ], nextStartWith: 'page-two' } },
    { listObjects: { objects: undefined } },
  ];
  t.mock.method(ObjectStorageClient.prototype, 'listObjects', async (args) => {
    requests.push(args);
    return pages.shift();
  });
  assert.deepEqual(await listOciWorkspaces(location), ['default', 'blue']);
  assert.equal(requests[0].prefix, 'tf-state-env/');
  assert.equal(requests[1].start, 'page-two');

  const noPrefix = f.location();
  noPrefix.settings.prefix = '';
  pages = [{ listObjects: { objects: [{ name: 'blue/terraform.tfstate' }] } }];
  assert.deepEqual(await listOciWorkspaces(noPrefix), ['default', 'blue']);
  assert.equal(requests.at(-1).prefix, '');

  requests.length = 0;
  pages = [
    { listObjects: { objects: [], nextStartWith: 'repeat' } },
    { listObjects: { objects: [], nextStartWith: 'repeat' } },
  ];
  await assert.rejects(listOciWorkspaces(location), /listing did not advance/);

  const versions = f.location('blue');
  let versionPages = [
    { objectVersionCollection: { items: [
      { name: versions.key, versionId: 'old-version' },
      { name: versions.key, versionId: 'current-version' },
      { name: 'other-object', versionId: 'unrelated-version' },
      { name: versions.key },
    ] }, opcNextPage: 'next-page' },
    { objectVersionCollection: { items: undefined } },
  ];
  const deleted = [];
  const versionCalls = [];
  t.mock.method(ObjectStorageClient.prototype, 'listObjectVersions', async (args) => {
    versionCalls.push(args);
    return versionPages.shift();
  });
  t.mock.method(ObjectStorageClient.prototype, 'deleteObject', async (args) => { deleted.push(args); });
  await deleteOciState(versions);
  assert.equal(versionCalls[1].page, 'next-page');
  assert.deepEqual(deleted.map((item) => item.versionId), ['old-version', 'current-version', undefined]);
  await assert.rejects(deleteOciState(location), /default workspace cannot be deleted/);

  versionPages = [
    { objectVersionCollection: { items: [], nextPage: 'same' }, opcNextPage: 'same' },
    { objectVersionCollection: { items: [], nextPage: 'same' }, opcNextPage: 'same' },
  ];
  await assert.rejects(deleteOciState(versions), /version listing did not advance/);
});

test('writes OCI customer and KMS encryption options', async (t) => {
  const f = await fixture(t);
  const writes = [];
  t.mock.method(ObjectStorageClient.prototype, 'putObject', async (args) => { writes.push(args); });
  const kmsLocation = f.location('default', { kms_key_id: 'kms-key' });
  await writeOciState(kmsLocation, '{"state":"kms"}');
  assert.equal(writes[0].opcSseKmsKeyId, 'kms-key');
  assert.equal(writes[0].contentType, 'application/json');
  assert.equal(writes[0].contentLength, Buffer.byteLength('{"state":"kms"}'));
  const customerLocation = f.location('blue', {
    sse_customer_key: 'customer-key', sse_customer_key_sha256: 'customer-hash', sse_customer_algorithm: 'AES256',
  });
  await writeOciState(customerLocation, '{"state":"customer"}');
  assert.equal(writes[1].opcSseCustomerKey, 'customer-key');
  assert.equal(writes[1].opcSseCustomerKeySha256, 'customer-hash');
  assert.equal(writes[1].opcSseCustomerAlgorithm, 'AES256');
});

test('initializes OCI state under a conditional lock and skips existing state', async (t) => {
  const f = await fixture(t);
  const location = f.location();
  let stateExists = false;
  let heads = 0;
  const writes = [];
  let lockBody;
  t.mock.method(ObjectStorageClient.prototype, 'headObject', async ({ objectName }) => {
    if (objectName.endsWith('.lock')) throw new Error('unexpected lock head request');
    heads += 1;
    if (!stateExists) throw Object.assign(new Error('missing'), { statusCode: 404 });
    return {};
  });
  t.mock.method(ObjectStorageClient.prototype, 'putObject', async (request) => {
    writes.push(request);
    if (request.objectName.endsWith('.lock')) lockBody = request.putObjectBody;
  });
  t.mock.method(ObjectStorageClient.prototype, 'getObject', async () => ({
    value: Readable.from([lockBody]), eTag: 'lock-etag',
  }));
  const deleted = [];
  t.mock.method(ObjectStorageClient.prototype, 'deleteObject', async (request) => { deleted.push(request); });

  await initializeOciState(location);
  assert.equal(heads, 2);
  assert.equal(writes.length, 2);
  assert.ok(writes[0].objectName.endsWith('.lock'));
  assert.equal(writes[1].objectName, location.key);
  assert.equal(deleted.length, 1);
  stateExists = true;
  await initializeOciState(location);
  assert.equal(heads, 3);
  assert.equal(writes.length, 2);
});

test('handles OCI lock retry deadlines and invalid lock responses', async (t) => {
  const location = createOciStateLocation({ namespace: 'namespace', bucket: 'bucket', region: 'us-phoenix-1' }, 'default');
  await assert.rejects(acquireOciStateLock(location, 'test', -1), /non-negative duration/);
  location.lockId = 'held';
  await assert.rejects(acquireOciStateLock(location, 'test'), /already locked/);
  delete location.lockId;

  let writes = 0;
  location.settings.client = Promise.resolve({
    putObject: async () => {
      writes += 1;
      throw Object.assign(new Error('conditional conflict'), { statusCode: writes === 1 ? 409 : 412 });
    },
  });
  const now = [100, 100, 105];
  t.mock.method(Date, 'now', () => now.shift() ?? 105);
  await assert.rejects(acquireOciStateLock(location, 'test', 5), (error) => {
    assert.match(error.message, /locked at/);
    assert.equal(error.cause.statusCode, 412);
    return true;
  });
  assert.equal(writes, 2);

  location.settings.client = Promise.resolve({ putObject: async () => { throw new Error('object storage failed'); } });
  await assert.rejects(acquireOciStateLock(location, 'test'), /object storage failed/);

  const invalidLock = { ...location, lockId: undefined };
  let lockBody = 'not-json';
  location.settings.client = Promise.resolve({
    getObject: async () => ({ value: Readable.from([lockBody]) }),
  });
  await assert.rejects(forceUnlockOciState(invalidLock, 'expected'), /information is invalid/);
  lockBody = JSON.stringify({ ID: 'expected' });
  await assert.rejects(forceUnlockOciState(invalidLock, 'expected'), /no entity tag/);

  const previousUser = process.env.USER;
  const previousUsername = process.env.USERNAME;
  delete process.env.USER;
  delete process.env.USERNAME;
  let capturedLock;
  location.settings.client = Promise.resolve({
    putObject: async (request) => { capturedLock = request.putObjectBody; },
    getObject: async () => ({ value: Readable.from([capturedLock]), eTag: 'lock-etag' }),
    deleteObject: async () => {},
  });
  try {
    const release = await acquireOciStateLock(location, 'test');
    assert.match(JSON.parse(capturedLock.toString()).Who, /^terraform@/u);
    await release();
    await release();
  } finally {
    if (previousUser === undefined) delete process.env.USER;
    else process.env.USER = previousUser;
    if (previousUsername === undefined) delete process.env.USERNAME;
    else process.env.USERNAME = previousUsername;
  }
});

test('loads OCI API key profiles and supports non-API authentication providers', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'terraform-oci-auth-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const environment = new Map(Object.entries(process.env).filter(([name]) => name.startsWith('OCI_')
    || ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].includes(name)));
  for (const name of environment.keys()) delete process.env[name];
  process.env.OCI_HOME_OVERRIDE = root;
  delete process.env.OCI_object_storage_endpoint;
  process.env.OCI_domain_name_override = 'example.test';
  process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
  process.env.NO_PROXY = '';
  t.after(() => {
    for (const name of Object.keys(process.env)) if (name.startsWith('OCI_')
      || ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].includes(name)) {
      delete process.env[name];
    }
    for (const [name, value] of environment) process.env[name] = value;
  });

  const observations = [];
  const providerForRegion = () => {
    const region = OciCommon.Region.fromRegionId('us-phoenix-1')
      || OciCommon.Region.register('us-phoenix-1', OciCommon.Realm.OC1);
    return {
      getPassphrase: () => undefined,
      getAuthType: () => 'test',
      getDelegationToken: () => undefined,
      getRegion: () => region,
    };
  };
  t.mock.method(ObjectStorageClient.prototype, 'headObject', async function () {
    observations.push({ endpoint: this.endpoint, region: this._regionId });
    throw Object.assign(new Error('not found'), { statusCode: 404 });
  });
  const incomplete = createOciStateLocation({
    namespace: 'namespace', bucket: 'bucket', region: 'us-phoenix-1', tenancy_ocid: 'ocid1.tenancy',
  }, 'default', root);
  await assert.rejects(readOciState(incomplete), /API key authentication requires tenancy/);

  const keys = forge.pki.rsa.generateKeyPair({ bits: 1024, e: 0x10001 });
  const privateKeyPath = join(root, 'api-key.pem');
  writeFileSync(privateKeyPath, forge.pki.privateKeyToPem(keys.privateKey));
  const ociDirectory = join(root, '.oci');
  mkdirSync(ociDirectory);
  writeFileSync(join(ociDirectory, 'config'), `[TEST]\ntenancy=ocid1.tenancy\nuser=ocid1.user\nfingerprint=aa:bb:cc\nkey_file=${privateKeyPath}\nregion=us-phoenix-1\n`);
  const apiKey = createOciStateLocation({ namespace: 'namespace', bucket: 'bucket', config_file_profile: 'TEST' }, 'default', root);
  assert.equal(await readOciState(apiKey), undefined);
  assert.equal(observations.at(-1).region, 'us-phoenix-1');
  assert.match(observations.at(-1).endpoint, /example\.test$/u);
  writeFileSync(join(ociDirectory, 'config'), `[TEST]\ntenancy=ocid1.tenancy\nuser=ocid1.user\nfingerprint=aa:bb:cc\nkey_file=${privateKeyPath}\nregion=us-phoenix-1\n\n[DEFAULT]\ntenancy=ocid1.tenancy\nuser=ocid1.user\nfingerprint=aa:bb:cc\nkey_file=${privateKeyPath}\nregion=us-phoenix-1\n`);
  const defaultProfileApiKey = createOciStateLocation({ namespace: 'namespace', bucket: 'bucket' }, 'default', root);
  assert.equal(await readOciState(defaultProfileApiKey), undefined);
  const noConfigHome = join(root, 'no-config-home');
  mkdirSync(noConfigHome);
  process.env.OCI_HOME_OVERRIDE = noConfigHome;
  const apiKeyWithoutCredentials = createOciStateLocation({ namespace: 'namespace', bucket: 'bucket' }, 'default', root);
  await assert.rejects(readOciState(apiKeyWithoutCredentials), /API key authentication requires tenancy/);
  const inlineKey = forge.pki.privateKeyToPem(keys.privateKey);
  const inlineApiKey = createOciStateLocation({
    namespace: 'namespace', bucket: 'bucket', tenancy_ocid: 'ocid1.tenancy', user_ocid: 'ocid1.user',
    fingerprint: 'aa:bb:cc', private_key: inlineKey, region: 'us-phoenix-1',
  }, 'default', root);
  assert.equal(await readOciState(inlineApiKey), undefined);
  const missingProfile = createOciStateLocation({
    namespace: 'namespace', bucket: 'bucket', config_file_profile: 'MISSING',
  }, 'default', root);
  await assert.rejects(readOciState(missingProfile), /configuration file was not found/);

  process.env.OCI_object_storage_endpoint = 'ftp://example.test';
  const invalidEndpoint = createOciStateLocation({
    namespace: 'namespace', bucket: 'bucket', tenancy_ocid: 'ocid1.tenancy', user_ocid: 'ocid1.user',
    fingerprint: 'aa:bb:cc', private_key: inlineKey, region: 'us-phoenix-1',
  }, 'default', root);
  await assert.rejects(readOciState(invalidEndpoint), /endpoint is invalid/);
  process.env.OCI_object_storage_endpoint = 'http://localhost:9000';
  const httpEndpoint = createOciStateLocation({
    namespace: 'namespace', bucket: 'bucket', tenancy_ocid: 'ocid1.tenancy', user_ocid: 'ocid1.user',
    fingerprint: 'aa:bb:cc', private_key: inlineKey, region: 'us-phoenix-1',
  }, 'default', root);
  assert.equal(await readOciState(httpEndpoint), undefined);

  process.env.OCI_HOME_OVERRIDE = root;
  const securityToken = createOciStateLocation({
    namespace: 'namespace', bucket: 'bucket', auth: 'SecurityToken', region: 'us-phoenix-1', config_file_profile: 'TEST',
  }, 'default', root);
  assert.equal(await readOciState(securityToken), undefined);

  const resourceBuilder = t.mock.method(OciCommon.ResourcePrincipalAuthenticationDetailsProvider, 'builder', providerForRegion);
  delete process.env.OCI_HOME_OVERRIDE;
  const resourcePrincipal = createOciStateLocation({
    namespace: 'namespace', bucket: 'bucket', auth: 'ResourcePrincipal', region: 'us-phoenix-1',
  }, 'default', root);
  assert.equal(await readOciState(resourcePrincipal), undefined);
  assert.equal(resourceBuilder.mock.callCount(), 1);
  process.env.OCI_HOME_OVERRIDE = root;

  let okeBuilderArgs;
  const okeBuilder = t.mock.method(OciCommon.OkeWorkloadIdentityAuthenticationDetailsProvider, 'builder', (...args) => {
    okeBuilderArgs = args;
    return providerForRegion();
  });
  const okeIdentity = createOciStateLocation({ namespace: 'namespace', bucket: 'bucket', auth: 'OkeWorkloadIdentity' }, 'default', root);
  assert.equal(await readOciState(okeIdentity), undefined);
  assert.deepEqual(okeBuilderArgs, [undefined, undefined]);
  okeBuilder.mock.mockImplementation(() => {
    const provider = providerForRegion();
    delete provider.getRegion;
    return provider;
  });
  delete process.env.OCI_object_storage_endpoint;
  const missingRegion = createOciStateLocation({ namespace: 'namespace', bucket: 'bucket', auth: 'OkeWorkloadIdentity' }, 'default', root);
  await assert.rejects(readOciState(missingRegion), /region could not be determined/);
  process.env.OCI_object_storage_endpoint = 'http://localhost:9000';
  const endpointWithoutRegion = createOciStateLocation({
    namespace: 'namespace', bucket: 'bucket', auth: 'OkeWorkloadIdentity',
  }, 'default', root);
  assert.equal(await readOciState(endpointWithoutRegion), undefined);

  const instanceRegions = [];
  t.mock.method(OciCommon.InstancePrincipalsAuthenticationDetailsProviderBuilder.prototype, 'build', async function () {
    instanceRegions.push(this.region?.regionId);
    return { ...providerForRegion(), getRegion: () => this.region };
  });
  const instancePrincipal = createOciStateLocation({
    namespace: 'namespace', bucket: 'bucket', auth: 'InstancePrincipal', region: 'coverage-custom-region-1',
  }, 'default', root);
  assert.equal(await readOciState(instancePrincipal), undefined);
  assert.equal(instanceRegions.at(-1), 'coverage-custom-region-1');

  const certificate = forge.pki.createCertificate();
  certificate.publicKey = keys.publicKey;
  certificate.serialNumber = '02';
  certificate.validity.notBefore = new Date(Date.now() - 60_000);
  certificate.validity.notAfter = new Date(Date.now() + 60_000);
  certificate.setSubject([{ name: 'commonName', value: 'instance.example.test' }]);
  certificate.setIssuer(certificate.subject.attributes);
  certificate.sign(keys.privateKey, forge.md.sha256.create());
  writeFileSync(join(root, 'ip_cert.pem'), forge.pki.certificateToPem(certificate));
  writeFileSync(join(root, 'intermediate.pem'), forge.pki.certificateToPem(certificate));
  writeFileSync(join(root, 'ip_key.pem'), forge.pki.privateKeyToPem(keys.privateKey));
  const instanceWithDefaultCertificateDirectory = createOciStateLocation({
    namespace: 'namespace', bucket: 'bucket', auth: 'InstancePrincipalWithCerts', region: 'us-phoenix-1',
  }, 'default', root);
  assert.equal(await readOciState(instanceWithDefaultCertificateDirectory), undefined);

  writeFileSync(join(root, 'ip_key.pem'), forge.pki.encryptRsaPrivateKey(keys.privateKey, 'coverage-passphrase', {
    algorithm: 'aes256',
  }));
  writeFileSync(join(root, 'leaf_passphrase'), 'coverage-passphrase\n');
  process.env.OCI_test_certificates_location = '~';
  const instanceWithCerts = createOciStateLocation({
    namespace: 'namespace', bucket: 'bucket', auth: 'InstancePrincipalWithCerts', region: 'us-phoenix-1',
    tenancy_ocid: 'ocid1.tenancy',
  }, 'default', root);
  assert.equal(await readOciState(instanceWithCerts), undefined);
  assert.equal(instanceRegions.at(-1), 'us-phoenix-1');

  const relativeCertificates = join(root, 'certificates');
  mkdirSync(relativeCertificates);
  for (const name of ['ip_cert.pem', 'intermediate.pem', 'ip_key.pem', 'leaf_passphrase']) {
    writeFileSync(join(relativeCertificates, name), readFileSync(join(root, name)));
  }
  process.env.OCI_test_certificates_location = '~/certificates';
  const instanceWithRelativeCertificateDirectory = createOciStateLocation({
    namespace: 'namespace', bucket: 'bucket', auth: 'InstancePrincipalWithCerts', region: 'us-phoenix-1',
    tenancy_ocid: 'ocid1.tenancy',
  }, 'default', root);
  assert.equal(await readOciState(instanceWithRelativeCertificateDirectory), undefined);
});

test('shares state and conditional locks with Terraform', { skip: !reference }, async (t) => {
  const f = await fixture(t);
  f.run(f.root, ['init']);
  f.run(f.root, ['apply', '-auto-approve']);
  f.run(f.native, ['init'], true);
  assert.equal(f.run(f.native, ['output', '-raw', 'value'], true).stdout, 'one');
  f.run(f.native, ['plan', '-detailed-exitcode'], true);
  f.run(f.native, ['apply', '-auto-approve', '-var=value=native'], true);
  assert.equal(f.run(f.root, ['output', '-raw', 'value']).stdout, 'native');
  const release = await acquireOciStateLock(f.location(), 'test');
  try { assert.match(f.run(f.native, ['plan', '-lock-timeout=0s'], true, 1).stderr, /lock/i); }
  finally { await release(); }
  f.run(f.native, ['workspace', 'new', 'blue'], true);
  f.run(f.native, ['apply', '-auto-approve', '-var=value=blue'], true);
  f.run(f.root, ['workspace', 'select', 'blue']);
  assert.equal(f.run(f.root, ['output', '-raw', 'value']).stdout, 'blue');
  f.run(f.root, ['workspace', 'select', 'default']);
  f.run(f.root, ['workspace', 'delete', '-force', 'blue']);
});

test('respects a lock held by Terraform', { skip: !reference || process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  f.run(f.root, ['init']);
  f.run(f.native, ['init'], true);
  writeFileSync(join(f.native, 'main.tf'), f.config + `resource "terraform_data" "hold" {
  provisioner "local-exec" { command = "node hold.mjs" }
}
`);
  writeFileSync(join(f.native, 'hold.mjs'), `import { existsSync, writeFileSync } from 'node:fs';
writeFileSync('ready', '');
const timer = setInterval(() => { if (existsSync('continue')) clearInterval(timer); }, 20);
setTimeout(() => clearInterval(timer), 30000).unref();`);
  const child = spawn(reference, ['apply', '-auto-approve'], { cwd: f.native, env: f.nativeEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const finished = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  try {
    const deadline = Date.now() + 25_000;
    while (!existsSync(join(f.native, 'ready')) && child.exitCode === null && Date.now() < deadline) await delay(30);
    assert.ok(existsSync(join(f.native, 'ready')), output);
    await assert.rejects(acquireOciStateLock(f.location(), 'test'), /locked/);
  } finally {
    writeFileSync(join(f.native, 'continue'), '');
    assert.equal(await finished, 0, output);
  }
});
