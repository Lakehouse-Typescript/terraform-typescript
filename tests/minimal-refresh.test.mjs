import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fixtureModule = fileURLToPath(new URL('./fixtures/hcp-api.mjs', import.meta.url));
const provider = process.env.TERRAFORM_TEST_PROVIDER_DIR;
const reference = process.env.TERRAFORM_REFERENCE;
const config = `terraform {
  required_providers { local = { source = "hashicorp/local" } }
}
variable "content" { default = "one" }
resource "local_file" "item" {
  filename = "managed.txt"
  content = var.content
}
`;

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'terraform-minimal-refresh-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function run(path, args, useReference = false, status = 0, extra = {}) {
  const executable = useReference ? reference : process.execPath;
  const prefix = useReference ? [] : [cli];
  const result = spawnSync(executable, [...prefix, ...args], {
    cwd: path, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1', ...extra },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result.stdout + result.stderr;
}

function localFixture(t, useReference) {
  const path = directory(t);
  mkdirSync(join(path, '.terraform'));
  symlinkSync(join(provider, '.terraform/providers'), join(path, '.terraform/providers'), 'dir');
  copyFileSync(join(provider, '.terraform.lock.hcl'), join(path, '.terraform.lock.hcl'));
  writeFileSync(join(path, 'main.tf'), config);
  run(path, ['apply', '-auto-approve'], useReference);
  return path;
}

function plan(path, flags, useReference) {
  run(path, ['plan', '-out=plan', ...flags], useReference);
  return JSON.parse(run(path, ['show', '-json', 'plan'], useReference));
}

function checkMinimalRefresh(t, useReference) {
  const path = localFixture(t, useReference);
  rmSync(join(path, 'managed.txt'));
  const action = (result) => result.resource_changes?.find((entry) => entry.address === 'local_file.item')?.change.actions;
  assert.deepEqual(action(plan(path, [], useReference)), ['create']);
  let result = plan(path, ['-minimal-refresh'], useReference);
  assert.deepEqual(action(result), ['no-op']);
  assert.equal(result.resource_drift?.length ?? 0, 0);
  result = plan(path, ['-minimal-refresh=false'], useReference);
  assert.deepEqual(action(result), ['create']);
  result = plan(path, ['-minimal-refresh', '-var=content=two'], useReference);
  assert.deepEqual(action(result), ['create']);
  result = plan(path, ['-minimal-refresh', '-replace=local_file.item'], useReference);
  assert.deepEqual(action(result), ['create']);
  result = plan(path, ['-minimal-refresh', '-destroy'], useReference);
  assert.deepEqual(action(result), ['delete']);
  assert.equal(result.resource_drift?.length ?? 0, 0);

  writeFileSync(join(path, 'main.tf'), 'terraform {\n  required_providers { local = { source = "hashicorp/local" } }\n}\n');
  result = plan(path, [], useReference);
  assert.equal(action(result), undefined);
  result = plan(path, ['-minimal-refresh'], useReference);
  assert.deepEqual(action(result), ['delete']);
  assert.equal(result.resource_drift?.length ?? 0, 0);

  writeFileSync(join(path, 'main.tf'), config);
  run(path, ['apply', '-auto-approve', '-minimal-refresh', '-var=content=two'], useReference);
  assert.equal(readFileSync(join(path, 'managed.txt'), 'utf8'), 'two');
}

test('minimal refresh plans changes and deletions against provider state', {
  skip: !provider || process.platform === 'win32',
}, (t) => checkMinimalRefresh(t, false));

test('minimal refresh matches Terraform for drift and deletion', {
  skip: !provider || !reference || process.platform === 'win32',
}, (t) => checkMinimalRefresh(t, true));

function checkNestedRefresh(t, useReference) {
  const path = directory(t);
  mkdirSync(join(path, 'child'));
  mkdirSync(join(path, '.terraform'));
  symlinkSync(join(provider, '.terraform/providers'), join(path, '.terraform/providers'), 'dir');
  copyFileSync(join(provider, '.terraform.lock.hcl'), join(path, '.terraform.lock.hcl'));
  writeFileSync(join(path, 'main.tf'), `terraform {
  required_providers { local = { source = "hashicorp/local" } }
}
module "child" { source = "./child" }
data "local_file" "observed" { filename = "observed.txt" }
output "observed" { value = data.local_file.observed.content }
`);
  writeFileSync(join(path, 'child/main.tf'), config);
  writeFileSync(join(path, 'observed.txt'), 'before');
  run(path, ['init', '-input=false', '-plugin-dir=' + join(provider, '.terraform/providers')], useReference);
  run(path, ['apply', '-auto-approve'], useReference);
  rmSync(join(path, 'managed.txt'));
  writeFileSync(join(path, 'observed.txt'), 'after');
  const result = plan(path, ['-minimal-refresh'], useReference);
  assert.deepEqual(result.resource_changes.find((entry) => entry.address === 'module.child.local_file.item').change.actions, ['no-op']);
  assert.equal(result.output_changes.observed.after, 'after');
  assert.equal(result.resource_drift?.length ?? 0, 0);
  writeFileSync(join(path, 'child/main.tf'), 'terraform {\n  required_providers { local = { source = "hashicorp/local" } }\n}\n');
  const removed = plan(path, ['-minimal-refresh'], useReference);
  assert.deepEqual(removed.resource_changes.find((entry) => entry.address === 'module.child.local_file.item').change.actions, ['delete']);
}

test('minimal refresh reaches child modules and still reads data sources', {
  skip: !provider || process.platform === 'win32',
}, (t) => checkNestedRefresh(t, false));

test('child module minimal refresh matches Terraform', {
  skip: !provider || !reference || process.platform === 'win32',
}, (t) => checkNestedRefresh(t, true));

test('validates minimal refresh mode combinations', (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'main.tf'), 'resource "terraform_data" "item" { input = "one" }\n');
  run(path, ['init', '-input=false']);
  for (const args of [
    ['plan', '-minimal-refresh', '-refresh=false'],
    ['plan', '-minimal-refresh', '-refresh-only'],
    ['apply', '-minimal-refresh', '-refresh-only', '-auto-approve'],
    ['refresh', '-minimal-refresh'],
    ['plan', '-minimal-refresh=invalid'],
  ]) assert.match(run(path, args, false, 1), /minimal-refresh/);
  run(path, ['plan', '-minimal-refresh=false', '-detailed-exitcode'], false, 2);
  run(path, ['plan', '-minimal-refresh', '-out=plan']);
  run(path, ['apply', '-minimal-refresh', 'plan']);
});

test('forwards minimal refresh only to supported HCP servers', (t) => {
  const path = directory(t);
  const api = join(path, 'api.json');
  const cliConfig = join(path, 'cli.tfrc');
  writeFileSync(cliConfig, '');
  writeFileSync(join(path, 'main.tf'), `terraform {
  cloud {
    hostname = "example.test"
    organization = "org"
    workspaces { name = "production" }
  }
}
resource "terraform_data" "item" { input = "one" }
`);
  const state = { workspaces: { production: { name: 'production', mode: 'remote' } }, events: [], apiVersion: '2.6' };
  writeFileSync(api, JSON.stringify(state));
  const invoke = (args, status = 0) => {
    const result = spawnSync(process.execPath, ['--import', fixtureModule, cli, ...args], {
      cwd: path, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, TF_CLI_CONFIG_FILE: cliConfig, TF_TOKEN_example_test: 'fixture-token',
        TERRAFORM_HCP_FIXTURE: api, TF_IN_AUTOMATION: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };
  invoke(['init']);
  assert.match(invoke(['plan', '-minimal-refresh'], 1), /does not support -minimal-refresh/);
  let data = JSON.parse(readFileSync(api, 'utf8'));
  assert.equal(Object.keys(data.configurationVersions ?? {}).length, 0);
  data.apiVersion = '2.7';
  writeFileSync(api, JSON.stringify(data));
  invoke(['plan', '-minimal-refresh']);
  data = JSON.parse(readFileSync(api, 'utf8'));
  assert.equal(data.runs['run-1'].attributes['minimal-refresh'], true);
  assert.equal(data.events.filter((event) => event.path === '/api/v2/ping').length, 2);
});
