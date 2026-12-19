import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function fixture(t, configuration) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-ignore-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), configuration);
  return directory;
}

function run(directory, args, reference = false, status = 0) {
  const executable = reference ? [process.env.TERRAFORM_REFERENCE] : [process.execPath, cli];
  const result = spawnSync(executable[0], [...executable.slice(1), ...args], {
    cwd: directory, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return status === 0 ? result.stdout : result.stdout + result.stderr;
}

function change(directory, args = [], reference = false) {
  const filename = reference ? 'plan-reference' : 'plan';
  run(directory, ['plan', `-out=${filename}`, ...args], reference);
  const plan = JSON.parse(run(directory, ['show', '-json', filename], reference));
  return plan.resource_changes.find((entry) => entry.address === 'terraform_data.example').change;
}

function state(directory) {
  return JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
}

const configuration = `variable "value" { default = "old" }
variable "trigger" { default = "one" }
resource "terraform_data" "example" {
  input = { keep = var.value, change = var.value }
  triggers_replace = var.trigger
  lifecycle { ignore_changes = [input.keep] }
}
output "result" { value = terraform_data.example.output }
`;

test('ignored attributes survive updates and use the current configuration on replacement', (t) => {
  const directory = fixture(t, configuration);
  run(directory, ['apply', '-auto-approve']);
  let result = change(directory, ['-var=value=new']);
  assert.deepEqual(result.actions, ['update']);
  assert.deepEqual(result.before.input, { keep: 'old', change: 'old' });
  assert.deepEqual(result.after.input, { keep: 'old', change: 'new' });
  run(directory, ['apply', 'plan']);
  run(directory, ['plan', '-var=value=new', '-detailed-exitcode']);
  result = change(directory, ['-var=value=new', '-replace=terraform_data.example']);
  assert.deepEqual(result.actions, ['delete', 'create']);
  assert.deepEqual(result.after.input, { keep: 'new', change: 'new' });
  run(directory, ['apply', 'plan']);
  assert.deepEqual(state(directory).outputs.result.value, { keep: 'new', change: 'new' });
});

test('ignore all and map indexes retain prior values while new instances use configuration', (t) => {
  const directory = fixture(t, `variable "value" { default = "old" }
resource "terraform_data" "example" {
  input = tomap({ keep = var.value, change = var.value })
  lifecycle { ignore_changes = [input["keep"]] }
}
resource "terraform_data" "all" {
  input = var.value
  lifecycle { ignore_changes = all }
}`);
  run(directory, ['apply', '-auto-approve']);
  const result = change(directory, ['-var=value=new']);
  assert.deepEqual(result.after.input, { keep: 'old', change: 'new' });
  run(directory, ['apply', 'plan']);
  run(directory, ['plan', '-var=value=new', '-detailed-exitcode']);
  const all = state(directory).resources.find((resource) => resource.name === 'all');
  assert.equal(all.instances[0].attributes.input.value, 'old');
});

test('ignore_changes validates static paths and supports JSON configuration', (t) => {
  const directory = fixture(t, 'resource "terraform_data" "example" {\n  lifecycle { ignore_changes = [unknown] }\n}\n');
  assert.match(run(directory, ['validate'], false, 1), /not defined for this resource/);
  writeFileSync(join(directory, 'main.tf'), 'resource "terraform_data" "example" {\n  lifecycle { ignore_changes = [input[var.key]] }\n}\n');
  assert.match(run(directory, ['validate'], false, 1), /constant indexes/);
  writeFileSync(join(directory, 'main.tf'), '');
  writeFileSync(join(directory, 'main.tf.json'), JSON.stringify({
    resource: { terraform_data: { example: { input: 'old', lifecycle: { ignore_changes: 'all' } } } },
  }));
  run(directory, ['apply', '-auto-approve']);
  writeFileSync(join(directory, 'main.tf.json'), JSON.stringify({
    resource: { terraform_data: { example: { input: 'new', lifecycle: { ignore_changes: 'all' } } } },
  }));
  run(directory, ['plan', '-detailed-exitcode']);
});

test('built-in state preserves dynamic types and displays unwrapped values', (t) => {
  const directory = fixture(t, `resource "terraform_data" "example" {
  input = tomap({ a = "one", b = "two" })
  triggers_replace = toset(["a", "b"])
}`);
  run(directory, ['apply', '-auto-approve']);
  const attributes = state(directory).resources[0].instances[0].attributes;
  assert.deepEqual(attributes.input.type, ['map', 'string']);
  assert.deepEqual(attributes.triggers_replace.type, ['set', 'string']);
  const shown = JSON.parse(run(directory, ['show', '-json']));
  assert.deepEqual(shown.values.root_module.resources[0].values.input, { a: 'one', b: 'two' });
  run(directory, ['plan', '-detailed-exitcode']);
});

test('Terraform and TypeScript exchange built-in state and agree on ignored changes', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => {
  for (const referenceFirst of [false, true]) {
    const directory = fixture(t, configuration);
    run(directory, ['init', '-input=false'], true);
    run(directory, ['apply', '-auto-approve'], referenceFirst);
    run(directory, ['plan', '-detailed-exitcode'], !referenceFirst);
    const actual = change(directory, ['-var=value=new']);
    const expected = change(directory, ['-var=value=new'], true);
    assert.deepEqual(actual.actions, expected.actions);
    assert.deepEqual(actual.before.input, expected.before.input);
    assert.deepEqual(actual.after.input, expected.after.input);
    run(directory, ['apply', 'plan']);
    run(directory, ['plan', '-var=value=new', '-detailed-exitcode'], true);
  }
});

test('provider plans retain ignored values and recreate from the original configuration', { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR }, (t) => {
  const directory = fixture(t, `terraform {
  required_providers {
    random = { source = "hashicorp/random", version = "~> 3.7" }
  }
}
variable "value" { default = "old" }
resource "random_id" "example" {
  byte_length = 4
  keepers = { keep = var.value, stable = "stable" }
  lifecycle { ignore_changes = [keepers["keep"]] }
}`);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  symlinkSync(join(installed, '.terraform'), join(directory, '.terraform'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  run(directory, ['apply', '-auto-approve']);
  run(directory, ['plan', '-var=value=new', '-detailed-exitcode']);
  run(directory, ['plan', '-var=value=new', '-replace=random_id.example', '-out=plan']);
  const plan = JSON.parse(run(directory, ['show', '-json', 'plan']));
  const result = plan.resource_changes.find((entry) => entry.address === 'random_id.example').change;
  assert.deepEqual(result.actions, ['delete', 'create']);
  assert.equal(result.after.keepers.keep, 'new');
  run(directory, ['apply', 'plan']);
  assert.equal(state(directory).resources[0].instances[0].attributes.keepers.keep, 'new');
});
