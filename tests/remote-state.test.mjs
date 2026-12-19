import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const execute = promisify(execFile);

function run(directory, args, reference, status = 0) {
  const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath, reference ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-remote-state-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const state = (name, value) => writeFileSync(join(directory, name), JSON.stringify({
    version: 4, terraform_version: '1.17.3', serial: 1, lineage: 'remote-test',
    outputs: {
      name: { value, type: 'string' },
      names: { value: ['one', 'two'], type: ['list', 'string'] },
      secret: { value: 'visible', type: 'string', sensitive: true },
    },
    resources: [],
  }));
  state('remote.json', 'default');
  mkdirSync(join(directory, 'workspaces/blue'), { recursive: true });
  state('workspaces/blue/terraform.tfstate', 'blue');
  return { directory, state };
}

function checkLocal(t, reference) {
  const { directory, state } = fixture(t);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'main.tf'), `
data "terraform_remote_state" "items" {
  for_each = toset(["default", "blue"])
  backend = "local"
  config = { path = "remote.json", workspace_dir = "workspaces" }
  workspace = each.key
  defaults = { name = "fallback", extra = ["fallback"] }
}
module "child" { source = "./child" }
output "names" { value = { for key, item in data.terraform_remote_state.items : key => item.outputs.name } }
output "extra" { value = data.terraform_remote_state.items["blue"].outputs.extra }
output "secret_mark" { value = issensitive(data.terraform_remote_state.items["default"].outputs.secret) }
output "child" { value = module.child.name }
`);
  writeFileSync(join(directory, 'child/main.tf'), `
data "terraform_remote_state" "child" {
  backend = "local"
  config = { path = "remote.json" }
}
output "name" { value = data.terraform_remote_state.child.outputs.name }
`);
  run(directory, ['init'], reference);
  run(directory, ['validate'], reference);
  run(directory, ['plan', '-out=plan'], reference);
  const plan = JSON.parse(run(directory, ['show', '-json', 'plan'], reference).stdout);
  assert.deepEqual(plan.resource_changes ?? [], []);
  assert.deepEqual(plan.planned_values.root_module.resources ?? [], []);
  assert.equal(plan.configuration.root_module.resources[0].provider_config_key, 'terraform');
  assert.equal(plan.configuration.provider_config.terraform.full_name, 'terraform.io/builtin/terraform');
  assert.equal(plan.prior_state.values.root_module.resources[0].provider_name, 'terraform.io/builtin/terraform');
  assert.deepEqual(plan.planned_values.outputs.names.value, { blue: 'blue', default: 'default' });
  assert.equal(plan.planned_values.outputs.child.value, 'default');
  assert.equal(plan.planned_values.outputs.secret_mark.value, false);
  state('remote.json', 'changed after planning');
  run(directory, ['apply', 'plan'], reference);
  const saved = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(saved.outputs.child.value, 'default');
  assert.deepEqual(saved.outputs.extra.value, ['fallback']);
  const resource = saved.resources.find((item) => item.type === 'terraform_remote_state' && !item.module);
  assert.deepEqual(resource.instances[0].attributes.outputs.type[0], 'object');
  assert.deepEqual(resource.instances[0].attributes.outputs.type[1].names, ['list', 'string']);
  const shown = JSON.parse(run(directory, ['show', '-json'], reference).stdout);
  assert.equal(shown.values.root_module.resources[0].values.outputs.secret, 'visible');
  const address = 'data.terraform_remote_state.items["blue"]';
  const detail = JSON.parse(run(directory, ['state', 'show', '-json', address], reference).stdout);
  assert.equal(detail.resource.values.outputs.name, 'blue');
  run(directory, ['plan', '-out=next'], reference);
}

function checkRefresh(t, reference) {
  const { directory, state } = fixture(t);
  writeFileSync(join(directory, 'main.tf'), `
data "terraform_remote_state" "read" {
  backend = "local"
  config = { path = "remote.json" }
}
`);
  run(directory, ['init'], reference);
  run(directory, ['plan', '-detailed-exitcode'], reference);
  run(directory, ['apply', '-auto-approve'], reference);
  const statePath = join(directory, 'terraform.tfstate');
  const first = JSON.parse(readFileSync(statePath, 'utf8'));
  run(directory, ['apply', '-auto-approve'], reference);
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).serial, first.serial);
  state('remote.json', 'updated');
  run(directory, ['plan', '-detailed-exitcode'], reference);
  run(directory, ['apply', '-auto-approve'], reference);
  const updated = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(updated.resources[0].instances[0].attributes.outputs.value.name, 'updated');
  assert.equal(updated.serial, first.serial + 1);
}

function checkSensitive(t, reference) {
  const { directory } = fixture(t);
  writeFileSync(join(directory, 'main.tf'), `
data "terraform_remote_state" "read" {
  backend = "local"
  config = sensitive({ path = "remote.json" })
  defaults = { extra = sensitive("fallback") }
}
output "marks" {
  value = [
    issensitive(data.terraform_remote_state.read.config),
    issensitive(data.terraform_remote_state.read.defaults.extra),
    issensitive(data.terraform_remote_state.read.outputs.extra),
    issensitive(data.terraform_remote_state.read.outputs.secret),
  ]
}
`);
  run(directory, ['init'], reference);
  run(directory, ['plan', '-out=plan'], reference);
  run(directory, ['apply', 'plan'], reference);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(state.outputs.marks.value, [true, true, false, false]);
  assert.ok(state.resources[0].instances[0].sensitive_attributes.length >= 2);
}

function checkScopedFailure(t, reference) {
  const { directory } = fixture(t);
  writeFileSync(join(directory, 'main.tf'), `
check "ready" {
  data "terraform_remote_state" "read" {
    backend = "local"
    config = { path = "missing.json" }
  }
  assert {
    condition = data.terraform_remote_state.read.outputs.name == "default"
    error_message = "Remote state is not ready."
  }
}
`);
  run(directory, ['init'], reference);
  const result = run(directory, ['plan', '-out=plan'], reference);
  assert.match(result.stdout + result.stderr, /Unable to find remote state/);
  const plan = JSON.parse(run(directory, ['show', '-json', 'plan'], reference).stdout);
  assert.equal(plan.checks[0].status, 'fail');
  assert.equal(plan.resource_changes[0].action_reason, 'read_because_check_nested');
  assert.equal(plan.resource_changes[0].change.after_unknown.outputs, true);
  const applied = run(directory, ['apply', 'plan'], reference);
  assert.match(applied.stdout + applied.stderr, /Unable to find remote state/);
}

async function checkHttp(t, reference) {
  const { directory } = fixture(t);
  const source = readFileSync(join(directory, 'remote.json'), 'utf8');
  const requests = [];
  const server = createServer((request, response) => {
    requests.push([request.method, request.headers.authorization]);
    if (request.headers.authorization !== `Basic ${Buffer.from('reader:password').toString('base64')}`) {
      response.writeHead(401).end();
    } else {
      response.writeHead(200, { 'content-type': 'application/json' }).end(source);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = `http://127.0.0.1:${server.address().port}/state`;
  writeFileSync(join(directory, 'main.tf'), `
data "terraform_remote_state" "http" {
  backend = "http"
  config = { address = "${address}", username = "reader", password = "password", retry_max = 0 }
}
output "name" { value = data.terraform_remote_state.http.outputs.name }
`);
  const command = reference ? process.env.TERRAFORM_REFERENCE : process.execPath;
  const prefix = reference ? [] : [cli];
  const options = { cwd: directory, env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' }, timeout: 90_000 };
  for (const args of [['init'], ['plan', '-out=plan'], ['apply', 'plan']]) {
    await execute(command, [...prefix, ...args], options);
  }
  assert.equal(JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8')).outputs.name.value, 'default');
  assert.ok(requests.length > 0);
  assert.ok(requests.every(([method, authorization]) => method === 'GET' && authorization === `Basic ${Buffer.from('reader:password').toString('base64')}`));
}

function checkDeferred(t, reference) {
  const { directory } = fixture(t);
  writeFileSync(join(directory, 'main.tf'), `
resource "terraform_data" "path" { input = "remote.json" }
data "terraform_remote_state" "deferred" {
  backend = "local"
  config = { path = terraform_data.path.output }
}
output "name" { value = data.terraform_remote_state.deferred.outputs.name }
`);
  run(directory, ['init'], reference);
  run(directory, ['plan', '-out=plan'], reference);
  const plan = JSON.parse(run(directory, ['show', '-json', 'plan'], reference).stdout);
  const change = plan.resource_changes.find((item) => item.address === 'data.terraform_remote_state.deferred');
  assert.deepEqual(change.change.actions, ['read']);
  run(directory, ['apply', 'plan'], reference);
  assert.equal(JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8')).outputs.name.value, 'default');
}

function checkMissing(t, reference) {
  const { directory } = fixture(t);
  writeFileSync(join(directory, 'main.tf'), `
data "terraform_remote_state" "missing" {
  backend = "local"
  config = { path = "missing.json" }
  defaults = { name = "fallback" }
}
output "name" { value = data.terraform_remote_state.missing.outputs.name }
`);
  run(directory, ['init'], reference);
  const result = run(directory, ['plan'], reference, 1);
  assert.match(result.stdout + result.stderr, /Unable to find remote state/);
}

for (const [name, check] of [
  ['local state and workspaces', checkLocal], ['deferred reads', checkDeferred], ['missing state', checkMissing],
  ['state refresh without changes', checkRefresh], ['sensitive values', checkSensitive], ['scoped failures', checkScopedFailure],
]) {
  test(`remote state ${name}`, (t) => check(t, false));
  test(`remote state ${name} matches Terraform`, { skip: !process.env.TERRAFORM_REFERENCE }, (t) => check(t, true));
}

test('remote state reads authenticated HTTP backends', (t) => checkHttp(t, false));
test('HTTP remote state matches Terraform', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => checkHttp(t, true));
