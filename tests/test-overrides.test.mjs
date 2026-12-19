import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;
const moveProvider = process.env.TERRAFORM_TEST_MOVE_PROVIDER;

function fixture(t, files) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-test-overrides-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const path = join(directory, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
  }
  return directory;
}

function run(directory, args, useReference, env = {}) {
  const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1', ...env },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result;
}

function builtin(t, useReference) {
  const directory = fixture(t, {
    'main.tf': `
variable "input" { default = "first" }
resource "terraform_data" "example" { input = var.input }
output "id" { value = terraform_data.example.id }
output "value" { value = terraform_data.example.output }
`,
    'override.tftest.hcl': `
override_resource {
  target = terraform_data.example
  values = { id = "fake-id", output = "fake-output" }
}
run "apply" {
  assert {
    condition = output.id == "fake-id" && output.value == "fake-output"
    error_message = "the resource should use the override"
  }
}
run "update" {
  variables { input = "second" }
  assert {
    condition = output.id == "fake-id" && output.value == "fake-output"
    error_message = "the override should survive an update"
  }
}
run "plan" {
  command = plan
  state_key = "plan"
  override_resource {
    target = terraform_data.example
    override_during = plan
    values = { id = "run-id", output = "run-output" }
  }
  variables { input = "third" }
  assert {
    condition = output.id == "run-id" && output.value == "run-output"
    error_message = "the run override should take precedence"
  }
}
`,
  });
  run(directory, ['init', '-no-color'], useReference);
  assert.match(run(directory, ['test', '-no-color'], useReference).stdout, /3 passed, 0 failed/u);
}

function remoteState(t, useReference) {
  const directory = fixture(t, {
    'main.tf': `
data "terraform_remote_state" "example" {
  backend = "local"
  config = { path = "missing.tfstate" }
}
output "value" { value = data.terraform_remote_state.example.outputs.value }
`,
    'override.tftest.hcl': `
override_data {
  target = data.terraform_remote_state.example
  values = { outputs = { value = "fake" } }
}
run "plan" {
  command = plan
  assert {
    condition = output.value == "fake"
    error_message = "the data source should use the override"
  }
}
`,
  });
  run(directory, ['init', '-no-color'], useReference);
  assert.match(run(directory, ['test', '-no-color'], useReference).stdout, /1 passed, 0 failed/u);
}

function modules(t, useReference) {
  const directory = fixture(t, {
    'main.tf': `
module "child" {
  source = "./child"
  count = 2
  index = count.index
}
output "values" { value = [for child in module.child : child.value] }
`,
    'child/main.tf': `
variable "index" {}
resource "terraform_data" "example" {
  input = var.index == 0 ? "real" : "unused"
  provisioner "local-exec" { command = "touch created-\${var.index}" }
}
output "value" { value = terraform_data.example.output }
output "other" { value = "original" }
`,
    'override.tftest.hcl': `
override_module {
  target = module.child[1]
  outputs = { value = "fake" }
}
run "apply" {
  assert {
    condition = output.values == ["real", "fake"]
    error_message = "the module outputs should include the override"
  }
  assert {
    condition = module.child[1].other == null
    error_message = "unspecified module outputs should be null"
  }
}
`,
  });
  run(directory, ['init', '-no-color'], useReference);
  assert.match(run(directory, ['test', '-no-color'], useReference).stdout, /1 passed, 0 failed/u);
  assert.equal(existsSync(join(directory, 'created-0')), true);
  assert.equal(existsSync(join(directory, 'created-1')), false);
}

function provider(t, useReference) {
  const directory = fixture(t, {
    'main.tf': `
terraform {
  required_providers { example = { source = "acme/example" } }
}
resource "example_item" "fake" { name = "fake" }
resource "example_item" "real" { name = "real" }
data "example_lookup" "fake" { name = "lookup" }
output "fake" { value = example_item.fake.id }
output "real" { value = example_item.real.id }
output "lookup" { value = data.example_lookup.fake.id }
`,
    'override.tftest.hcl': `
override_resource {
  target = example_item.fake
  override_during = plan
  values = { id = "fake-id" }
}
override_data {
  target = data.example_lookup.fake
  values = { id = "fake-lookup" }
}
run "plan" {
  command = plan
  assert {
    condition = output.fake == "fake-id" && output.lookup == "fake-lookup"
    error_message = "overrides should be available during plan"
  }
}
run "apply" {
  assert {
    condition = output.fake == "fake-id" && output.real == "id-real" && output.lookup == "fake-lookup"
    error_message = "only the selected objects should be overridden"
  }
}
`,
  });
  const mirror = join(directory, 'mirror');
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'ia32' ? '386' : process.arch;
  const platform = join(mirror, 'registry.terraform.io', 'acme', 'example', '1.0.0', `${process.platform}_${arch}`);
  mkdirSync(platform, { recursive: true });
  const fixturePath = fileURLToPath(new URL('./fixtures/concurrent-provider.mjs', import.meta.url));
  const executable = moveProvider ? `"${moveProvider}"` : `"${process.execPath}" "${fixturePath}"`;
  writeFileSync(join(platform, 'terraform-provider-example_v1.0.0'), `#!/bin/sh
exec ${executable} "$@"
`, { mode: 0o755 });
  const config = join(directory, 'cli.tfrc');
  writeFileSync(config, `provider_installation {\n  filesystem_mirror { path = ${JSON.stringify(mirror)} }\n}\n`);
  const eventsPath = join(directory, 'events');
  const env = { TF_CLI_CONFIG_FILE: config, TERRAFORM_CONCURRENCY_LOG: eventsPath };
  run(directory, ['init', '-no-color'], useReference, env);
  assert.match(run(directory, ['test', '-no-color'], useReference, env).stdout, /2 passed, 0 failed/u);
  if (!moveProvider) {
    const events = readFileSync(eventsPath, 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(events.some((event) => event.method === 'apply' && event.name === 'real'));
    assert.ok(!events.some((event) => ['plan', 'apply', 'read'].includes(event.method) && event.name !== 'real'));
  }
}

function json(t, useReference) {
  const directory = fixture(t, {
    'main.tf': 'resource "terraform_data" "example" { input = "real" }\noutput "id" { value = terraform_data.example.id }\n',
    'override.tftest.json': JSON.stringify({
      override_resource: [{ target: 'terraform_data.example', override_during: 'plan', values: { id: 'fake' } }],
      run: { plan: { command: 'plan', assert: [{ condition: '${output.id == "fake"}', error_message: 'wrong ID' }] } },
    }),
  });
  run(directory, ['init', '-no-color'], useReference);
  assert.match(run(directory, ['test', '-no-color'], useReference).stdout, /1 passed, 0 failed/u);
}


for (const useReference of [false, true]) {
  const suffix = useReference ? ' with Terraform' : '';
  const skip = useReference && !reference;
  test('overrides built-in resources across runs' + suffix, { skip }, (t) => builtin(t, useReference));
  test('overrides built-in data sources' + suffix, { skip }, (t) => remoteState(t, useReference));
  test('overrides indexed module outputs' + suffix,
    { skip: skip || process.platform === 'win32' }, (t) => modules(t, useReference));
  test('overrides selected provider resources and data sources' + suffix,
    { skip: skip || process.platform === 'win32' || useReference && !moveProvider }, (t) => provider(t, useReference));
  test('supports JSON overrides' + suffix, { skip }, (t) => json(t, useReference));
}
