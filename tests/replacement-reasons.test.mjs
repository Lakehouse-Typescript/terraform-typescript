import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { replacementPaths } from '../dist/operations/ignore-changes.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

function fixture(t, configuration) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-replacement-reasons-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), configuration);
  return directory;
}

function run(directory, args, executable) {
  const command = executable ? [executable] : [process.execPath, cli];
  const result = spawnSync(command[0], [...command.slice(1), ...args], {
    cwd: directory, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

function plan(directory, args, executable) {
  const name = executable ? 'reference-plan' : 'local-plan';
  run(directory, ['plan', `-out=${name}`, ...args], executable);
  const result = JSON.parse(run(directory, ['show', '-json', name], executable));
  return new Map(result.resource_changes.map((change) => [change.address, change]));
}

function uiReasons(directory, args, executable) {
  return new Map(run(directory, ['plan', '-json', ...args], executable).trim().split('\n')
    .map((line) => JSON.parse(line))
    .filter((event) => event.type === 'planned_change')
    .map((event) => [event.change.resource.addr, event.change.reason]));
}

test('replacement paths retain string keys and numeric indexes', () => {
  const path = { steps: [{ attribute_name: 'settings' }, { element_key_string: 'primary' }, { element_key_int: '2' }] };
  assert.deepEqual(replacementPaths([path, path]), [['settings', 'primary', 2]]);
  assert.throws(() => replacementPaths([{ steps: [{ element_key_int: 'invalid' }] }]), /invalid replacement path step/);
});

test('replacement reasons and paths follow trigger and taint precedence', (t) => {
  const directory = fixture(t, `variable "value" { default = "a" }
resource "terraform_data" "source" { input = var.value }
resource "terraform_data" "target" {
  triggers_replace = var.value
  lifecycle { replace_triggered_by = [terraform_data.source] }
}
`);
  run(directory, ['apply', '-auto-approve']);
  const args = ['-var=value=b', '-replace=terraform_data.target'];
  const target = plan(directory, args).get('terraform_data.target');
  assert.equal(target.action_reason, 'replace_by_triggers');
  assert.deepEqual(target.change.replace_paths, [['triggers_replace']]);
  assert.equal(uiReasons(directory, args).get('terraform_data.target'), 'replace_triggered_by');
  if (reference) {
    const expected = plan(directory, args, reference).get('terraform_data.target');
    assert.equal(target.action_reason, expected.action_reason);
    assert.deepEqual(target.change.replace_paths, expected.change.replace_paths);
    assert.equal(uiReasons(directory, args).get('terraform_data.target'), uiReasons(directory, args, reference).get('terraform_data.target'));
  }
  run(directory, ['taint', 'terraform_data.target']);
  for (const options of [[], ['-var=value=b']]) {
    const actual = plan(directory, options).get('terraform_data.target');
    assert.equal(actual.action_reason, options.length ? 'replace_by_triggers' : 'replace_because_tainted');
    assert.equal(actual.change.replace_paths, undefined);
    if (reference) {
      const expected = plan(directory, options, reference).get('terraform_data.target');
      assert.equal(actual.action_reason, expected.action_reason);
      assert.equal(actual.change.replace_paths, expected.change.replace_paths);
    }
  }
});

test('provider replacement reasons and paths appear in both JSON formats', { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR }, (t) => {
  const directory = fixture(t, `terraform {
  required_providers { random = { source = "hashicorp/random", version = "~> 3.7" } }
}
variable "size" { default = 4 }
variable "value" { default = "a" }
resource "random_id" "example" {
  byte_length = var.size
  keepers = { key = var.value }
}
`);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  symlinkSync(join(installed, '.terraform'), join(directory, '.terraform'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  run(directory, ['apply', '-auto-approve']);
  for (const [args, reason, paths, uiReason] of [
    [['-var=size=8'], 'replace_because_cannot_update', [['byte_length']], 'cannot_update'],
    [['-var=value=b'], 'replace_because_cannot_update', [['keepers']], 'cannot_update'],
    [['-replace=random_id.example'], 'replace_by_request', undefined, 'requested'],
    [['-replace=random_id.example', '-var=size=8'], 'replace_by_request', [['byte_length']], 'requested'],
  ]) {
    const actual = plan(directory, args).get('random_id.example');
    assert.equal(actual.action_reason, reason);
    assert.deepEqual(actual.change.replace_paths, paths);
    assert.equal(uiReasons(directory, args).get('random_id.example'), uiReason);
    if (reference) {
      const expected = plan(directory, args, reference).get('random_id.example');
      assert.equal(actual.action_reason, expected.action_reason);
      assert.deepEqual(actual.change.replace_paths, expected.change.replace_paths);
      assert.equal(uiReasons(directory, args, reference).get('random_id.example'), uiReason);
    }
  }
});

test('provider data state can be read by Terraform after apply', { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR || !reference }, (t) => {
  const directory = fixture(t, `terraform {
  required_providers { local = { source = "hashicorp/local", version = "~> 2.5" } }
}
data "local_file" "example" { filename = "value.txt" }
output "content" { value = data.local_file.example.content }
`);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  symlinkSync(join(installed, '.terraform'), join(directory, '.terraform'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  writeFileSync(join(directory, 'value.txt'), 'example');
  run(directory, ['apply', '-auto-approve']);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.resources[0].instances[0].status, undefined);
  assert.equal(JSON.parse(run(directory, ['show', '-json'], reference)).values.outputs.content.value, 'example');
  run(directory, ['plan', '-detailed-exitcode'], reference);
});
