import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parse } from 'yaml';
import { acquireKubernetesStateLock, createKubernetesStateLocation, deleteKubernetesLease,
  deleteKubernetesState, forceUnlockKubernetesState, readKubernetesState, writeKubernetesState } from '../dist/state/kubernetes-backend.js';
import { checkPortableBackendPlans } from './fixtures/portable-backend-plans.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const kubeconfig = process.env.TERRAFORM_TEST_KUBECONFIG;
const reference = process.env.TERRAFORM_REFERENCE;
const resources = `variable "value" { default = "one" }
resource "terraform_data" "example" { input = var.value }
output "value" { value = terraform_data.example.output }
`;

function checkLocalConfig(filename) {
  const config = parse(readFileSync(filename, 'utf8'));
  const context = config.contexts?.find((entry) => entry.name === config['current-context']);
  const cluster = config.clusters?.find((entry) => entry.name === context?.context.cluster);
  const address = new URL(cluster?.cluster.server);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(address.hostname), 'Use a disposable local Kubernetes API.');
}

function fixture(t) {
  checkLocalConfig(kubeconfig);
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-kubernetes-'));
  const suffix = 'test-' + randomUUID();
  const options = { secret_suffix: suffix, config_path: kubeconfig };
  const location = (workspace = 'default') => createKubernetesStateLocation(options, workspace, directory);
  t.after(async () => {
    try {
      for (const workspace of ['default', 'blue', 'native']) {
        await deleteKubernetesState(location(workspace));
        await deleteKubernetesLease(location(workspace));
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('KUBE_')));
  Object.assign(env, { CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1' });
  delete env.TF_WORKSPACE;
  delete env.TF_DATA_DIR;
  const root = join(directory, 'current');
  const native = join(directory, 'reference');
  mkdirSync(root);
  mkdirSync(native);
  const config = `terraform {
  backend "kubernetes" {
    secret_suffix = "${suffix}"
    config_path = "${kubeconfig}"
  }
}
`;
  writeFileSync(join(root, 'main.tf'), config + resources);
  writeFileSync(join(native, 'main.tf'), config + resources);
  const run = (cwd, args, useReference = false, status = 0) => {
    const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
      cwd, env, encoding: 'utf8', timeout: 90_000, maxBuffer: 5 * 1024 * 1024,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result;
  };
  return { directory, root, native, config, env, run, location };
}

test('validates Kubernetes names and keeps credentials out of state names', () => {
  const location = createKubernetesStateLocation({ secret_suffix: 'team', token: 'private-token' }, 'blue');
  assert.equal(location.name, 'tfstate-blue-team');
  assert.doesNotMatch(location.displayName, /private-token/);
  assert.throws(() => createKubernetesStateLocation({}, 'default'), /secret_suffix/);
  assert.throws(() => createKubernetesStateLocation({ secret_suffix: 'team-123' }, 'default'), /numeric/);
  assert.throws(() => createKubernetesStateLocation({ secret_suffix: 'Team' }, 'default'), /DNS/);
  assert.throws(() => createKubernetesStateLocation({ secret_suffix: 'team', namespace: 'BAD' }, 'default'), /namespace/);
  assert.throws(() => createKubernetesStateLocation({ secret_suffix: 'team', labels: { a: 1 } }, 'default'), /labels/);
});

test('loads kubeconfig paths, rotates token files, and supplies exec credential context', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-kube-auth-'));
  const seen = [];
  const server = createServer((request, response) => {
    seen.push(request.headers.authorization);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ items: [] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  const address = 'http://127.0.0.1:' + server.address().port;
  const file = join(directory, 'config.json');
  const tokenFile = join(directory, 'token');
  const plugin = join(directory, 'credential.mjs');
  const infoFile = join(directory, 'info.json');
  writeFileSync(tokenFile, 'first');
  writeFileSync(plugin, `import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], process.env.KUBERNETES_EXEC_INFO);
process.stdout.write(JSON.stringify({ apiVersion: 'client.authentication.k8s.io/v1', kind: 'ExecCredential',
  status: { token: 'plugin-token' } }));`);
  const config = {
    apiVersion: 'v1', kind: 'Config', 'current-context': 'chosen',
    clusters: [{ name: 'cluster', cluster: { server: address } }],
    users: [
      { name: 'file', user: { 'token-file': 'token' } },
      { name: 'exec', user: { exec: { apiVersion: 'client.authentication.k8s.io/v1', command: process.execPath,
        args: [plugin, infoFile], interactiveMode: 'Never', provideClusterInfo: true } } },
    ],
    contexts: [
      { name: 'chosen', context: { cluster: 'cluster', user: 'file' } },
      { name: 'plugin', context: { cluster: 'cluster', user: 'exec' } },
    ],
  };
  writeFileSync(file, JSON.stringify(config));
  const first = createKubernetesStateLocation({ secret_suffix: 'test', config_path: file }, 'default');
  assert.equal(await readKubernetesState(first), undefined);
  writeFileSync(tokenFile, 'second');
  assert.equal(await readKubernetesState(first), undefined);
  const second = createKubernetesStateLocation({ secret_suffix: 'test', config_path: file, config_context: 'plugin' }, 'default');
  assert.equal(await readKubernetesState(second), undefined);
  const info = JSON.parse(readFileSync(infoFile, 'utf8'));
  assert.equal(info.apiVersion, 'client.authentication.k8s.io/v1');
  assert.equal(info.spec.interactive, false);
  assert.equal(info.spec.cluster.server, address);
  const override = createKubernetesStateLocation({ secret_suffix: 'test', config_path: file,
    exec: { command: process.execPath, api_version: 'client.authentication.k8s.io/v1', args: [plugin, infoFile] } }, 'default');
  assert.equal(await readKubernetesState(override), undefined);
  assert.deepEqual(seen, ['Bearer first', 'Bearer second', 'Bearer plugin-token', 'Bearer plugin-token']);
});

test('stores state, manages workspaces, and reads remote state', { skip: !kubeconfig }, async (t) => {
  const f = fixture(t);
  f.run(f.root, ['init']);
  f.run(f.root, ['apply', '-auto-approve']);
  assert.equal(JSON.parse(f.run(f.root, ['output', '-json']).stdout).value.value, 'one');
  f.run(f.root, ['workspace', 'new', 'blue']);
  f.run(f.root, ['apply', '-auto-approve', '-var=value=blue']);
  assert.match(f.run(f.root, ['workspace', 'list']).stdout, /\* blue/);
  const reader = join(f.directory, 'reader');
  mkdirSync(reader);
  writeFileSync(join(reader, 'main.tf'), `data "terraform_remote_state" "source" {
  backend = "kubernetes"
  config = { secret_suffix = "${f.location().settings.suffix}", config_path = "${kubeconfig}" }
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

test('exchanges saved plans with Terraform', { skip: !kubeconfig || !reference }, async (t) => {
  checkPortableBackendPlans(fixture(t));
});

test('shares state and locks with Terraform', { skip: !kubeconfig || !reference }, async (t) => {
  const f = fixture(t);
  f.run(f.root, ['init']);
  f.run(f.root, ['apply', '-auto-approve']);
  f.run(f.native, ['init'], true);
  assert.equal(f.run(f.native, ['output', '-raw', 'value'], true).stdout, 'one');
  f.run(f.native, ['plan', '-detailed-exitcode'], true);
  f.run(f.native, ['apply', '-auto-approve', '-var=value=native'], true);
  assert.equal(f.run(f.root, ['output', '-raw', 'value']).stdout, 'native');
  const location = f.location();
  const release = await acquireKubernetesStateLock(location, 'test');
  try {
    await assert.rejects(forceUnlockKubernetesState(f.location(), randomUUID()), /does not match/);
    await assert.rejects(acquireKubernetesStateLock(f.location(), 'test', 20), /locked/);
    assert.match(f.run(f.native, ['plan', '-lock-timeout=0s'], true, 1).stderr, /lock/i);
  } finally {
    await release();
  }
  f.run(f.native, ['workspace', 'new', 'native'], true);
  f.run(f.native, ['apply', '-auto-approve', '-var=value=workspace'], true);
  f.run(f.root, ['workspace', 'select', 'native'], false);
  assert.equal(f.run(f.root, ['output', '-raw', 'value']).stdout, 'workspace');
});

test('respects a lock held by Terraform', { skip: !kubeconfig || !reference || process.platform === 'win32' }, async (t) => {
  const f = fixture(t);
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
    assert.match(f.run(f.root, ['plan', '-lock-timeout=0s'], false, 1).stderr, /locked/i);
  } finally {
    writeFileSync(join(f.native, 'continue'), '');
    assert.equal(await finished, 0, output);
  }
});

test('splits and removes large state secrets', { skip: !kubeconfig }, async (t) => {
  const f = fixture(t);
  const location = f.location();
  const value = randomBytes(1_100_000).toString('base64');
  const state = JSON.stringify({ version: 4, terraform_version: '1.17.3', serial: 1,
    lineage: randomUUID(), outputs: { blob: { value, type: 'string' } }, resources: [] });
  assert.equal(await readKubernetesState(location), undefined);
  await writeKubernetesState(location, state);
  assert.equal(await readKubernetesState(location), state);
  if (reference) {
    f.run(f.native, ['init'], true);
    assert.equal(f.run(f.native, ['output', '-raw', 'blob'], true).stdout, value);
  }
  await writeKubernetesState(location, state.replace(value, 'small'));
  assert.equal(await readKubernetesState(location), state.replace(value, 'small'));
});
