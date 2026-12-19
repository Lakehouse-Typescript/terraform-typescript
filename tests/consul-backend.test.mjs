import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { acquireConsulStateLock, createConsulStateLocation, forceUnlockConsulState,
  readConsulState, writeConsulState } from '../dist/state/consul-backend.js';
import { checkPortableBackendPlans } from './fixtures/portable-backend-plans.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const server = process.env.TERRAFORM_TEST_CONSUL_ADDRESS;
const reference = process.env.TERRAFORM_REFERENCE;
const token = process.env.TERRAFORM_TEST_CONSUL_TOKEN;
const resources = `variable "value" { default = "one" }
resource "terraform_data" "example" { input = var.value }
output "value" { value = terraform_data.example.output }
`;

async function fixture(t, gzip = false) {
  const address = new URL(server.includes('://') ? server : 'http://' + server);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(address.hostname), 'Use a disposable local Consul server.');
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-consul-'));
  const prefix = 'tf-ts-test/' + randomUUID() + '/';
  const path = prefix + 'state';
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CONSUL_')));
  Object.assign(env, { CONSUL_HTTP_ADDR: server, CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1' });
  if (token) env.CONSUL_HTTP_TOKEN = token;
  delete env.TF_WORKSPACE;
  delete env.TF_DATA_DIR;
  t.after(async () => {
    try {
      const response = await fetch(new URL('/v1/kv/' + prefix + '?recurse', address), {
        method: 'DELETE', headers: token ? { 'X-Consul-Token': token } : {},
      });
      assert.ok(response.ok, 'Failed to clean up the test prefix.');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const root = join(directory, 'current');
  const native = join(directory, 'reference');
  mkdirSync(root);
  mkdirSync(native);
  const config = `terraform {
  backend "consul" {
    path = "${path}"
    gzip = ${gzip}
  }
}
` + resources;
  writeFileSync(join(root, 'main.tf'), config);
  writeFileSync(join(native, 'main.tf'), config);
  const run = (cwd, args, useReference = false, status = 0) => {
    const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
      cwd, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 5 * 1024 * 1024,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result;
  };
  const location = () => createConsulStateLocation({ address: server, path, gzip, ...(token ? { access_token: token } : {}) }, 'default');
  return { directory, root, native, path, config, env, run, location };
}

test('validates Consul settings and keeps tokens out of state names', async () => {
  const location = createConsulStateLocation({ address: 'https://consul.example:8501', path: 'team/state',
    access_token: 'private-token', gzip: 'TRUE', lock: false }, 'blue');
  assert.equal(location.path, 'team/state-env:blue');
  assert.equal(location.settings.gzip, true);
  assert.doesNotMatch(location.displayName, /private-token/);
  assert.equal(await (await acquireConsulStateLock(location, 'test'))(), undefined);
  assert.throws(() => createConsulStateLocation({ path: '' }, 'default'), /path/);
  assert.throws(() => createConsulStateLocation({ path: '/invalid' }, 'default'), /slash/);
  assert.throws(() => createConsulStateLocation({ path: 'state', scheme: 'ftp' }, 'default'), /scheme/);
  assert.throws(() => createConsulStateLocation({ path: 'state', gzip: 'maybe' }, 'default'), /gzip/);
});

test('stores compressed state and manages workspaces', { skip: !server }, async (t) => {
  const f = await fixture(t, true);
  f.run(f.root, ['init']);
  f.run(f.root, ['apply', '-auto-approve']);
  assert.equal(JSON.parse(f.run(f.root, ['output', '-json']).stdout).value.value, 'one');
  f.run(f.root, ['workspace', 'new', 'blue']);
  f.run(f.root, ['apply', '-auto-approve', '-var=value=blue']);
  assert.match(f.run(f.root, ['workspace', 'list']).stdout, /\* blue/);
  const reader = join(f.directory, 'reader');
  mkdirSync(reader);
  writeFileSync(join(reader, 'main.tf'), `data "terraform_remote_state" "source" {
  backend = "consul"
  config = { path = "${f.path}" }
  workspace = "blue"
}
output "value" { value = data.terraform_remote_state.source.outputs.value }
`);
  f.run(reader, ['init']);
  f.run(reader, ['apply', '-auto-approve']);
  assert.equal(JSON.parse(f.run(reader, ['output', '-json']).stdout).value.value, 'blue');
  f.run(f.root, ['workspace', 'select', 'default']);
  f.run(f.root, ['workspace', 'delete', '-force', 'blue']);
  assert.doesNotMatch(f.run(f.root, ['workspace', 'list']).stdout, /blue/);
});

test('shares compressed state and locks with Terraform', { skip: !server || !reference }, async (t) => {
  const f = await fixture(t, true);
  f.run(f.root, ['init']);
  f.run(f.root, ['apply', '-auto-approve']);
  f.run(f.native, ['init'], true);
  assert.equal(JSON.parse(f.run(f.native, ['output', '-json'], true).stdout).value.value, 'one');
  f.run(f.native, ['plan', '-detailed-exitcode'], true);
  f.run(f.native, ['apply', '-auto-approve', '-var=value=native'], true);
  assert.equal(JSON.parse(f.run(f.root, ['output', '-json']).stdout).value.value, 'native');
  const location = f.location();
  const release = await acquireConsulStateLock(location, 'test');
  try {
    assert.match(f.run(f.native, ['plan', '-lock-timeout=0s'], true, 1).stderr, /lock/i);
    await assert.rejects(acquireConsulStateLock(f.location(), 'test', 50), /locked/);
    await assert.rejects(forceUnlockConsulState(f.location(), randomUUID()), /does not match/);
  } finally {
    await release();
  }
  f.run(f.native, ['workspace', 'new', 'blue'], true);
  f.run(f.native, ['apply', '-auto-approve', '-var=value=blue'], true);
  f.run(f.root, ['workspace', 'select', 'blue']);
  assert.equal(JSON.parse(f.run(f.root, ['output', '-json']).stdout).value.value, 'blue');
});

test('exchanges saved plans with Terraform', { skip: !server || !reference }, async (t) => {
  checkPortableBackendPlans(await fixture(t));
});

test('respects a lock held by Terraform', { skip: !server || !reference || process.platform === 'win32' }, async (t) => {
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
setTimeout(() => clearInterval(timer), 30000).unref();
`);
  const child = spawn(reference, ['apply', '-auto-approve'], { cwd: f.native, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  try {
    const deadline = Date.now() + 25_000;
    while (!existsSync(join(f.native, 'ready')) && child.exitCode === null && Date.now() < deadline) await delay(30);
    assert.ok(existsSync(join(f.native, 'ready')), output);
    assert.match(f.run(f.root, ['plan', '-lock-timeout=0s'], false, 1).stderr, /locked/);
  } finally {
    writeFileSync(join(f.native, 'continue'), '');
    assert.equal(await finished, 0, output);
  }
});

test('chunks large state and rejects stale writes', { skip: !server }, async (t) => {
  const f = await fixture(t);
  const first = f.location();
  const second = f.location();
  const value = randomBytes(800_000).toString('base64');
  const state = JSON.stringify({ version: 4, terraform_version: '1.17.3', serial: 1,
    lineage: randomUUID(), outputs: { blob: { value, type: 'string' } }, resources: [] });
  assert.equal(await readConsulState(first), undefined);
  await writeConsulState(first, state);
  assert.equal(await readConsulState(second), state);
  if (reference) {
    f.run(f.native, ['init'], true);
    assert.equal(f.run(f.native, ['output', '-raw', 'blob'], true).stdout, value);
  }
  await writeConsulState(first, state.replace('"serial":1', '"serial":2'));
  await assert.rejects(writeConsulState(second, state), /changed/);
});

test('migrates state between local and Consul storage', { skip: !server }, async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.root, 'main.tf'), resources);
  f.run(f.root, ['init']);
  f.run(f.root, ['apply', '-auto-approve', '-var=value=migrated']);
  writeFileSync(join(f.root, 'main.tf'), f.config);
  f.run(f.root, ['init', '-migrate-state', '-force-copy']);
  assert.equal(JSON.parse(f.run(f.root, ['output', '-json']).stdout).value.value, 'migrated');
  writeFileSync(join(f.root, 'main.tf'), resources);
  f.run(f.root, ['init', '-migrate-state', '-force-copy']);
  assert.equal(JSON.parse(f.run(f.root, ['output', '-json']).stdout).value.value, 'migrated');
});
