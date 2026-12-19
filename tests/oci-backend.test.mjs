import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import forge from 'node-forge';
import { acquireOciStateLock, createOciStateLocation, deleteOciState, forceUnlockOciState,
  listOciWorkspaces, readOciState, writeOciState } from '../dist/state/oci-backend.js';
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
  assert.throws(() => createOciStateLocation({ ...base, key: '/state' }, 'default'), /key/);
  assert.throws(() => createOciStateLocation({ ...base, auth: 'ResourcePrincipal' }, 'default'), /region/);
  assert.throws(() => createOciStateLocation({ ...base, kms_key_id: 'key', sse_customer_key: 'key',
    sse_customer_key_sha256: 'hash' }, 'default'), /either/);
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
  } finally { await release(); }
  const blue = f.location('blue');
  const other = f.location('blue', { key: 'terraform.tfstate.backup' });
  await writeOciState(blue, '{"state":"blue"}');
  await writeOciState(other, '{"state":"backup"}');
  assert.deepEqual(await listOciWorkspaces(location), ['default', 'blue']);
  await deleteOciState(blue);
  assert.equal(await readOciState(blue), undefined);
  assert.equal(await readOciState(other), '{"state":"backup"}');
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
