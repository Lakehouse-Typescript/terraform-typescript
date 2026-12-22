import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fork, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import forge from 'node-forge';
import { createCosStateLocation } from '../dist/state/cos-backend.js';
import { checkPortableBackendPlans } from './fixtures/portable-backend-plans.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;
const resources = 'variable "value" { default = "one" }\n'
  + 'resource "terraform_data" "example" { input = var.value }\n'
  + 'output "value" { value = terraform_data.example.output }\n';
const md5 = (value) => createHash('md5').update(value).digest('hex');

async function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-cos-'));
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey; cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 86400000); cert.validity.notAfter = new Date(Date.now() + 86400000);
  cert.setSubject([{ name: 'commonName', value: 'tag.example.test' }]); cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([{ name: 'basicConstraints', cA: true }, { name: 'subjectAltName', altNames: [
    { type: 2, value: 'tag.example.test' }, { type: 2, value: 'sts.example.test' },
    { type: 2, value: 'cos-custom.example.test' }, { type: 2, value: 'statebucket-123.cos-custom.example.test' },
    { type: 2, value: 'statebucket-123.cos.ap-test.myqcloud.com' },
    { type: 2, value: 'statebucket-123.cos.accelerate.myqcloud.com' },
    { type: 2, value: 'statebucket-123.cos-internal.ap-test.tencentcos.cn' },
  ] }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const keyFile = join(directory, 'tls.key'), certFile = join(directory, 'tls.crt');
  writeFileSync(keyFile, forge.pki.privateKeyToPem(keys.privateKey), { mode: 0o600 });
  writeFileSync(certFile, forge.pki.certificateToPem(cert));
  const server = fork(fileURLToPath(new URL('./fixtures/cos-storage.mjs', import.meta.url)), [], {
    env: { ...process.env, COS_TEST_TLS_KEY: keyFile, COS_TEST_TLS_CERT: certFile, ...options }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let errors = '';
  server.stderr.on('data', (chunk) => { errors += chunk; });
  const { proxyPort } = await new Promise((resolve, reject) => {
    server.once('message', resolve); server.once('error', reject);
    server.once('exit', (code) => reject(new Error('Storage fixture exited with ' + code + ': ' + errors)));
  });
  t.after(async () => {
    if (server.exitCode === null) {
      const closed = new Promise((resolve) => server.once('exit', resolve));
      server.kill('SIGTERM'); await closed;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(TENCENTCLOUD_|https?_proxy$|all_proxy$|no_proxy$)/iu.test(key)));
  const proxy = 'http://127.0.0.1:' + proxyPort;
  Object.assign(env, { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: '127.0.0.1,localhost',
    NODE_EXTRA_CA_CERTS: certFile, SSL_CERT_FILE: certFile, CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1' });
  delete env.TF_WORKSPACE; delete env.TF_DATA_DIR;
  const root = join(directory, 'current'), native = join(directory, 'reference');
  mkdirSync(root); mkdirSync(native);
  const config = 'terraform {\n  backend "cos" {\n    bucket = "statebucket-123"\n    region = "ap-test"\n'
    + '    endpoint = "http://cos-internal.ap-test.tencentcos.cn"\n    domain = "example.test"\n'
    + '    secret_id = "test-access"\n    secret_key = "test-secret"\n  }\n}\n';
  writeFileSync(join(root, 'main.tf'), config + resources); writeFileSync(join(native, 'main.tf'), config + resources);
  const run = (cwd, args, useReference = false, status = 0) => {
    const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
      cwd, env, encoding: 'utf8', timeout: 60000, maxBuffer: 5 * 1024 * 1024,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr + (errors ? '\n' + errors : ''));
    return result;
  };
  return { directory, root, native, config, env, run };
}

test('exchanges saved plans with Terraform', { skip: !reference }, async (t) => {
  checkPortableBackendPlans(await fixture(t));
});

test('validates COS paths, ACLs and role settings', () => {
  const base = { bucket: 'statebucket-123', region: 'ap-guangzhou' };
  assert.equal(createCosStateLocation(base, 'blue').key, 'blue/terraform.tfstate');
  assert.equal(createCosStateLocation({ ...base, prefix: 'team', key: 'state/file' }, 'default').key, 'team/state/file');
  assert.throws(() => createCosStateLocation({ ...base, key: '/state' }, 'default'), /key/);
  assert.throws(() => createCosStateLocation({ ...base, acl: 'public-read-write' }, 'default'), /ACL/);
  assert.throws(() => createCosStateLocation({ ...base, assume_role: { role_arn: 'role' } }, 'default'), /session_name/);
});

test('validates COS input types and provider credential profiles', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-cos-credentials-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const base = { bucket: 'statebucket-123', region: 'ap-test' };
  const location = (values) => createCosStateLocation({ ...base, ...values }, 'default', directory);
  const { readCosState } = await import('../dist/state/cos-backend.js');

  assert.throws(() => createCosStateLocation({ region: 'ap-test' }, 'default'), /bucket name/);
  assert.throws(() => createCosStateLocation({ ...base, bucket: 'bad-bucket' }, 'default'), /bucket name/);
  assert.throws(() => createCosStateLocation({ ...base, region: 'Bad_Region' }, 'default'), /valid region/);
  assert.throws(() => createCosStateLocation({ ...base, prefix: '../escape' }, 'default'), /prefix/);
  assert.throws(() => createCosStateLocation({ ...base, encrypt: 'false' }, 'default'), /encrypt.*boolean/);
  assert.throws(() => createCosStateLocation({ ...base, assume_role: [] }, 'default'), /assume_role.*object/);
  assert.throws(() => createCosStateLocation({ ...base, assume_role: { session_name: 'job' } }, 'default'), /role_arn/);

  await assert.rejects(readCosState(location({ profile: '../escape' })), /profile name is invalid/);
  await assert.rejects(readCosState(location({ profile: 'missing', shared_credentials_dir: directory })), /profile was not found/);
  await assert.rejects(readCosState(location({ profile: 'missing', shared_credentials_dir: '~/terraform-ts-no-profile' })), /profile was not found/);

  writeFileSync(join(directory, 'broken.credential'), '{');
  await assert.rejects(readCosState(location({ profile: 'broken', shared_credentials_dir: directory })), SyntaxError);
  writeFileSync(join(directory, 'array.credential'), '[]');
  await assert.rejects(readCosState(location({ profile: 'array', shared_credentials_dir: directory })), /credentials file is invalid/);
  writeFileSync(join(directory, 'default.credential'), '{"secretId":" ","secretKey":false}');
  await assert.rejects(readCosState(location({ shared_credentials_dir: directory })), /secret ID and key or a CAM role/);
  await assert.rejects(readCosState(location({ secret_id: 'partial', shared_credentials_dir: directory })), /secret ID and key or a CAM role/);

  writeFileSync(join(directory, 'complete.credential'), JSON.stringify({ secretId: ' access ', secretKey: ' secret ', token: ' token ' }));
  await assert.rejects(readCosState(location({ profile: 'complete', shared_credentials_dir: directory, endpoint: 'http://user:pass@cos.example.test' })), /endpoint is invalid/);
  await assert.rejects(readCosState(location({ secret_id: 'access', secret_key: 'secret', assume_role_role_arn: 'role/one' })), /ARN and session name must both be configured/);
  await assert.rejects(readCosState(location({ secret_id: 'access', secret_key: 'secret', assume_role: {
    role_arn: 'role/one', session_name: 'test', session_duration: 43201,
  } })), /between 0 and 43200/);
  await assert.rejects(readCosState(location({ secret_id: 'access', secret_key: 'secret', endpoint: 'https://cos.example.test/path' })), /endpoint is invalid/);

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('', { status: 500 });
    await assert.rejects(readCosState(location({ cam_role_name: 'worker', shared_credentials_dir: directory })), /credentials could not be read/);
    globalThis.fetch = async () => new Response(JSON.stringify({ Code: 'Failure' }), { status: 200 });
    await assert.rejects(readCosState(location({ cam_role_name: 'worker', shared_credentials_dir: directory })), /credentials are invalid/);
    globalThis.fetch = async () => new Response(JSON.stringify({ Code: 'Success', TmpSecretId: 'id', TmpSecretKey: 'key',
      Token: 'token', ExpiredTime: Math.floor(Date.now() / 1000) + 3600 }), { status: 200 });
    await assert.rejects(readCosState(location({ cam_role_name: 'worker', shared_credentials_dir: directory,
      endpoint: 'http://user:pass@cos.example.test' })), /endpoint is invalid/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function runCosApi(f, source, environment = {}) {
  const moduleUrl = new URL('../dist/state/cos-backend.js', import.meta.url).href;
  const routerUrl = new URL('../dist/state/backend.js', import.meta.url).href;
  const script = `import assert from 'node:assert/strict';\nimport { createHash } from 'node:crypto';\n`
    + `const api = await import(${JSON.stringify(moduleUrl)});\n`
    + `const router = await import(${JSON.stringify(routerUrl)});\n`
    + `const base = { bucket: 'statebucket-123', region: 'ap-test', endpoint: 'http://cos-internal.ap-test.tencentcos.cn', `
    + `domain: 'example.test', secret_id: 'test-access', secret_key: 'test-secret' };\n`
    + source;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(), env: { ...f.env, ...environment }, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

test('covers COS lock records, checksums, workspace pagination and state operations', async (t) => {
  const f = await fixture(t);
  runCosApi(f, `
const location = api.createCosStateLocation(base, 'default');
const routed = { workspace: 'default', filename: location.displayName, cos: location };
assert.equal(await api.readCosState(location), undefined);
await api.initializeCosState(location);
assert.match(await api.readCosState(location), /\"version\"/u);
await api.initializeCosState(location);
const routedState = JSON.stringify({ version: 4, terraform_version: '1.9.0', serial: 0, lineage: 'routed', outputs: {}, resources: [] });
await router.writeStateLocation(routed, routedState);
assert.equal((await router.readStateLocation(routed)).found, true);
assert.deepEqual(await router.listStateLocationWorkspaces(routed), ['default']);
assert.equal(router.stateLocationForWorkspace(routed, 'blue').cos.workspace, 'blue');
await router.initializeStateLocation(routed);
const routedRelease = await router.acquireStateLocationLock(routed, 0, 'router COS test');
await routedRelease();
await assert.rejects(router.forceUnlockStateLocation(routed, 'missing-lock'), /lock ID does not match/u);
await assert.rejects(api.deleteCosState(location), /default workspace cannot be deleted/u);
await assert.rejects(api.acquireCosStateLock(location, 'invalid', Number.NaN), /non-negative duration/u);
await assert.rejects(api.acquireCosStateLock(location, 'invalid', -1), /non-negative duration/u);

const release = await api.acquireCosStateLock(location, 'covered-lock');
const competitor = { ...location, lockId: undefined };
await assert.rejects(api.acquireCosStateLock(location, 'nested'), /already locked by this operation/u);
await assert.rejects(api.acquireCosStateLock(competitor, 'contender'), /state is locked at/u);
await assert.rejects(api.acquireCosStateLock(competitor, 'waiting-contender', 20), /state is locked at/u);
await release();
await release();
assert.equal(location.lockId, undefined);
await assert.rejects(api.forceUnlockCosState(location, 'wrong-id'), /lock ID does not match/u);

const hash = (value) => createHash('md5').update(value).digest('hex');
for (const [key, source, message] of [
  ['manual-valid.tflock', '{\"ID\":\"manual\"}', null],
  ['manual-invalid-json.tflock', 'not-json', /lock information is invalid/u],
  ['manual-invalid-record.tflock', 'null', /lock information is invalid/u],
]) {
  const writer = { ...location, key };
  const unlock = { ...location, key: key.slice(0, -'.tflock'.length) };
  await api.writeCosState(writer, source);
  if (message) await assert.rejects(api.forceUnlockCosState(unlock, hash(source)), message);
  else await api.forceUnlockCosState(unlock, hash(source));
}

for (const key of ['missing-checksum', 'malformed-checksum', 'mismatched-checksum']) {
  const invalid = api.createCosStateLocation({ ...base, key: 'coverage-' + key }, 'default');
  await api.writeCosState(invalid, 'stored bytes');
  await assert.rejects(api.readCosState(invalid), /checksum is invalid/u);
}
await assert.rejects(api.readCosState(api.createCosStateLocation({ ...base, key: 'coverage-access-denied' }, 'default')));
const noCode404 = api.createCosStateLocation(base, 'default');
noCode404.settings.clients = Promise.resolve(async () => ({ object: { getObject: async () => { throw { statusCode: 404 }; } }, tag: {} }));
assert.equal(await api.readCosState(noCode404), undefined);
const unexpected = api.createCosStateLocation(base, 'default');
unexpected.settings.clients = Promise.resolve(async () => ({ object: { getObject: async () => { throw Object.assign(new Error('denied'), { statusCode: 403, code: 'AccessDenied' }); } }, tag: {} }));
await assert.rejects(api.readCosState(unexpected), /denied/u);

const unencrypted = api.createCosStateLocation({ ...base, key: 'unencrypted-state', encrypt: false, acl: 'public-read' }, 'default');
await api.writeCosState(unencrypted, 'unencrypted');
assert.equal(await api.readCosState(unencrypted), 'unencrypted');
const removable = api.createCosStateLocation({ ...base, key: 'removable-state' }, 'blue');
await api.writeCosState(removable, 'remove me');
await api.deleteCosState(removable);
assert.equal(await api.readCosState(removable), undefined);

for (const prefix of ['fallback', 'repeat']) {
  const root = api.createCosStateLocation({ ...base, prefix }, 'default');
  for (const workspace of ['default', 'blue', 'green']) {
    await api.writeCosState(api.cosStateLocationForWorkspace(root, workspace), workspace);
  }
  if (prefix === 'fallback') assert.deepEqual(await api.listCosWorkspaces(root), ['default', 'blue', 'green']);
  else await assert.rejects(api.listCosWorkspaces(root), /listing did not advance/u);
}
const stuck = api.createCosStateLocation({ ...base, prefix: 'stuck' }, 'default');
await assert.rejects(api.listCosWorkspaces(stuck), /listing did not advance/u);
`);
});

test('covers default, accelerated, custom COS endpoints and assumed credentials', async (t) => {
  const f = await fixture(t);
  runCosApi(f, `
for (const values of [
  { endpoint: '' },
  { endpoint: '', accelerate: true },
  { endpoint: 'https://cos-custom.example.test' },
  { endpoint: 'cos-custom.example.test' },
  { endpoint: 'https://statebucket-123.cos-custom.example.test' },
  { endpoint: 'cos-internal.ap-test.tencentcos.cn' },
  { assume_role: { role_arn: 'role/test', session_name: 'coverage', session_duration: 3600,
    policy: '{\"version\":\"2.0\"}', external_id: 'external-test' } },
]) {
  const location = api.createCosStateLocation({ ...base, ...values }, 'default');
  assert.equal(await api.readCosState(location), undefined);
  if (values.assume_role) assert.equal(await api.readCosState(location), undefined);
}
`);
});

test('covers COS empty listings, proxy bypass, and expired credential refresh', async (t) => {
  const f = await fixture(t, { COS_TEST_STS_EXPIRED: '1' });
  runCosApi(f, `
const empty = api.createCosStateLocation(base, 'default');
empty.settings.clients = Promise.resolve(async () => ({ object: { getBucket: async () => ({ IsTruncated: 'false' }) }, tag: {} }));
assert.deepEqual(await api.listCosWorkspaces(empty), ['default']);
const noUserName = api.createCosStateLocation(base, 'default');
const release = await api.acquireCosStateLock(noUserName, 'username-fallback');
await release();

const { createRequire } = await import('node:module');
const Cos = createRequire(import.meta.url)('cos-nodejs-sdk-v5');
const originalGetObject = Cos.prototype.getObject;
try {
  Cos.prototype.getObject = async () => { throw new Error('proxy bypass fixture'); };
  await assert.rejects(api.readCosState(api.createCosStateLocation(base, 'default')), /proxy bypass fixture/u);
} finally {
  Cos.prototype.getObject = originalGetObject;
}

const camRole = api.createCosStateLocation({ ...base, cam_role_name: 'worker', assume_role: {
  role_arn: 'role/test', session_name: 'coverage',
}, endpoint: 'http://user:pass@cos.example.test' }, 'default');
const originalFetch = globalThis.fetch;
let metadataExpiry = 0;
globalThis.fetch = async () => new Response(JSON.stringify({ Code: 'Success', TmpSecretId: 'test-access', TmpSecretKey: 'test-secret',
  Token: 'base-token', ExpiredTime: metadataExpiry }), { status: 200 });
try {
  await assert.rejects(api.readCosState(camRole), /endpoint is invalid/u);
  await assert.rejects(api.readCosState(camRole), /endpoint is invalid/u);
  metadataExpiry = Math.floor(Date.now() / 1000) + 3600;
  const cachedBase = api.createCosStateLocation({ ...base, prefix: 'cached-base', cam_role_name: 'worker', assume_role: {
    role_arn: 'role/test', session_name: 'coverage',
  }, endpoint: 'http://user:pass@cos.example.test' }, 'default');
  await assert.rejects(api.readCosState(cachedBase), /endpoint is invalid/u);
  await assert.rejects(api.readCosState(cachedBase), /endpoint is invalid/u);
} finally {
  globalThis.fetch = originalFetch;
}
`, { TENCENTCLOUD_ASSUME_ROLE_SESSION_DURATION: '7200', USER: '', USERNAME: '' });

  const bypass = await fixture(t);
  runCosApi(bypass, `
const location = api.createCosStateLocation(base, 'default');
await assert.rejects(api.readCosState(location));
`, { NO_PROXY: '*' });
});

test('rejects incomplete Tencent role credentials', async (t) => {
  const f = await fixture(t, { COS_TEST_STS_INCOMPLETE: '1' });
  runCosApi(f, `
const location = api.createCosStateLocation({ ...base, assume_role: {
  role_arn: 'role/test', session_name: 'coverage',
} }, 'default');
await assert.rejects(api.readCosState(location), /role credentials are incomplete/u);
`);
});

test('handles existing COS tag locks and reports lock cleanup failures', async (t) => {
  const lockTag = md5(Buffer.from('statebucket-123:terraform.tfstate.tflock'));
  const duplicate = await fixture(t, { COS_TEST_PRECREATE_LOCK_TAG: lockTag });
  runCosApi(duplicate, `
const location = api.createCosStateLocation(base, 'default');
await assert.rejects(api.acquireCosStateLock(location, 'duplicate'), /state is locked at/u);
`);

  const cleanupFailure = await fixture(t, { COS_TEST_FAIL_DELETE_TAG: '1' });
  runCosApi(cleanupFailure, `
const location = api.createCosStateLocation(base, 'default');
await assert.rejects(api.acquireCosStateLock(location, 'cleanup-failure'), /temporary tag could not be released/u);
`);

  const tagFailure = await fixture(t, { COS_TEST_FAIL_CREATE_TAG: '1' });
  runCosApi(tagFailure, `
const location = api.createCosStateLocation(base, 'default');
await assert.rejects(api.acquireCosStateLock(location, 'tag-failure'));
`);
});

test('stores checksummed state and manages COS workspaces', async (t) => {
  const f = await fixture(t);
  f.run(f.root, ['init']); f.run(f.root, ['apply', '-auto-approve']);
  assert.equal(f.run(f.root, ['output', '-raw', 'value']).stdout, 'one');
  f.run(f.root, ['workspace', 'new', 'blue']); f.run(f.root, ['apply', '-auto-approve', '-var=value=blue']);
  f.run(f.root, ['workspace', 'select', 'default']); f.run(f.root, ['workspace', 'new', 'green']);
  assert.match(f.run(f.root, ['workspace', 'list']).stdout, /blue/);
  f.run(f.root, ['workspace', 'select', 'default']); f.run(f.root, ['workspace', 'delete', '-force', 'blue']);
  assert.doesNotMatch(f.run(f.root, ['workspace', 'list']).stdout, /blue/);
});

test('shares COS state and tag locks with Terraform', { skip: !reference }, async (t) => {
  const f = await fixture(t);
  f.run(f.root, ['init']); f.run(f.root, ['apply', '-auto-approve']);
  f.run(f.native, ['init'], true);
  assert.equal(f.run(f.native, ['output', '-raw', 'value'], true).stdout, 'one');
  f.run(f.native, ['plan', '-detailed-exitcode'], true);
  f.run(f.native, ['apply', '-auto-approve', '-var=value=native'], true);
  assert.equal(f.run(f.root, ['output', '-raw', 'value']).stdout, 'native');
  f.run(f.native, ['workspace', 'new', 'blue'], true);
  f.run(f.native, ['apply', '-auto-approve', '-var=value=blue'], true);
  f.run(f.root, ['workspace', 'select', 'blue']);
  assert.equal(f.run(f.root, ['output', '-raw', 'value']).stdout, 'blue');
});

test('respects a COS lock held by Terraform', { skip: !reference || process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  f.run(f.root, ['init']); f.run(f.native, ['init'], true);
  writeFileSync(join(f.native, 'main.tf'), f.config + 'resource "terraform_data" "hold" {\n'
    + '  provisioner "local-exec" { command = "node hold.mjs" }\n}\n');
  writeFileSync(join(f.native, 'hold.mjs'), "import { existsSync, writeFileSync } from 'node:fs';\n"
    + "writeFileSync('ready', '');\nconst timer = setInterval(() => { if (existsSync('continue')) clearInterval(timer); }, 20);\n"
    + 'setTimeout(() => clearInterval(timer), 30000).unref();');
  const child = spawn(reference, ['apply', '-auto-approve'], { cwd: f.native, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; }); child.stderr.on('data', (chunk) => { output += chunk; });
  const finished = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  try {
    const deadline = Date.now() + 25000;
    while (!existsSync(join(f.native, 'ready')) && child.exitCode === null && Date.now() < deadline) await delay(30);
    assert.ok(existsSync(join(f.native, 'ready')), output);
    assert.match(f.run(f.root, ['plan', '-lock-timeout=0s'], false, 1).stderr, /locked/);
  } finally {
    writeFileSync(join(f.native, 'continue'), '');
    assert.equal(await finished, 0, output);
  }
});
