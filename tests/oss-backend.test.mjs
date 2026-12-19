import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createOssStateLocation } from '../dist/state/oss-backend.js';
import { checkPortableBackendPlans } from './fixtures/portable-backend-plans.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;
const resources = 'variable "value" { default = "one" }\n'
  + 'resource "terraform_data" "example" { input = var.value }\n'
  + 'output "value" { value = terraform_data.example.output }\n';

async function fixture(t, locking = true) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-oss-'));
  const server = fork(fileURLToPath(new URL('./fixtures/oss-storage.mjs', import.meta.url)), [], {
    env: process.env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let errors = '';
  server.stderr.on('data', (chunk) => { errors += chunk; });
  const { port } = await new Promise((resolve, reject) => {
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
  const endpoint = 'http://127.0.0.1:' + port;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(ALICLOUD_|ALIBABA_CLOUD_|OSS_ENDPOINT$|https?_proxy$|all_proxy$|no_proxy$)/iu.test(key)));
  Object.assign(env, { NO_PROXY: '127.0.0.1,localhost', CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1' });
  delete env.TF_WORKSPACE; delete env.TF_DATA_DIR;
  const root = join(directory, 'current'), native = join(directory, 'reference');
  mkdirSync(root); mkdirSync(native);
  const config = 'terraform {\n  backend "oss" {\n    bucket = "statebucket"\n    endpoint = "' + endpoint
    + '"\n    access_key = "test-access"\n    secret_key = "test-secret"\n'
    + (locking ? '    tablestore_endpoint = "' + endpoint + '"\n    tablestore_instance_name = "instance"\n    tablestore_table = "statelock"\n' : '')
    + '  }\n}\n';
  writeFileSync(join(root, 'main.tf'), config + resources);
  writeFileSync(join(native, 'main.tf'), config + resources);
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

test('validates OSS paths, ACLs and optional locking', () => {
  const base = { bucket: 'statebucket', region: 'cn-beijing' };
  assert.equal(createOssStateLocation(base, 'blue').key, 'env:/blue/terraform.tfstate');
  assert.equal(createOssStateLocation({ ...base, prefix: '', key: 'state/file' }, 'default').key, 'state/file');
  assert.throws(() => createOssStateLocation({ ...base, key: '/state' }, 'default'), /key/);
  assert.throws(() => createOssStateLocation({ ...base, acl: 'wrong' }, 'default'), /ACL/);
  assert.throws(() => createOssStateLocation({ ...base, tablestore_table: 'locks' }, 'default'), /endpoint/);
});

test('stores state and workspaces without a TableStore table', async (t) => {
  const f = await fixture(t, false);
  f.run(f.root, ['init']); f.run(f.root, ['apply', '-auto-approve']);
  assert.equal(f.run(f.root, ['output', '-raw', 'value']).stdout, 'one');
  f.run(f.root, ['workspace', 'new', 'blue']);
  f.run(f.root, ['apply', '-auto-approve', '-var=value=blue']);
  f.run(f.root, ['workspace', 'select', 'default']);
  f.run(f.root, ['workspace', 'delete', '-force', 'blue']);
  assert.doesNotMatch(f.run(f.root, ['workspace', 'list']).stdout, /blue/);
});

test('shares TableStore locks, checksums and state with Terraform', { skip: !reference }, async (t) => {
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

test('respects a TableStore lock held by Terraform', { skip: !reference || process.platform === 'win32' }, async (t) => {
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
