import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function fixture(t, configuration, filename = 'main.tf') {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-triggers-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, filename), configuration);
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

function changes(directory, args = [], reference = false) {
  const filename = reference ? 'reference-plan' : 'plan';
  run(directory, ['plan', `-out=${filename}`, ...args], reference);
  const plan = JSON.parse(run(directory, ['show', '-json', filename], reference));
  return new Map(plan.resource_changes.filter((entry) => !entry.change.actions.every((action) => action === 'no-op'))
    .map((entry) => [entry.address, entry]));
}

const configuration = `variable "value" { default = "old" }
resource "terraform_data" "source" {
  input = { stable = "same", changed = var.value }
}
resource "terraform_data" "whole" {
  input = "whole"
  lifecycle { replace_triggered_by = [terraform_data.source] }
}
resource "terraform_data" "stable" {
  input = "stable"
  lifecycle { replace_triggered_by = [terraform_data.source.input.stable] }
}
resource "terraform_data" "changed" {
  input = "changed"
  lifecycle { replace_triggered_by = [terraform_data.source.input.changed] }
}
`;

test('replacement triggers follow resource and attribute changes', (t) => {
  const directory = fixture(t, configuration);
  run(directory, ['apply', '-auto-approve']);
  const plan = changes(directory, ['-var=value=new']);
  assert.deepEqual(plan.get('terraform_data.source').change.actions, ['update']);
  assert.deepEqual(plan.get('terraform_data.whole').change.actions, ['delete', 'create']);
  assert.deepEqual(plan.get('terraform_data.changed').change.actions, ['delete', 'create']);
  assert.equal(plan.get('terraform_data.changed').action_reason, 'replace_by_triggers');
  assert.equal(plan.has('terraform_data.stable'), false);
  run(directory, ['apply', 'plan']);
  run(directory, ['plan', '-var=value=new', '-detailed-exitcode']);
});

test('replacement triggers resolve each.key and count.index per instance', (t) => {
  const directory = fixture(t, `variable "value" { default = "old" }
resource "terraform_data" "keyed" {
  for_each = toset(["a", "b"])
  input = each.key == "a" ? var.value : "same"
}
resource "terraform_data" "keyed_target" {
  for_each = toset(["a", "b"])
  input = each.key
  lifecycle { replace_triggered_by = [terraform_data.keyed[each.key].input] }
}
resource "terraform_data" "numbered" {
  count = 2
  input = count.index == 0 ? var.value : "same"
}
resource "terraform_data" "numbered_target" {
  count = 2
  input = count.index
  lifecycle { replace_triggered_by = [terraform_data.numbered[count.index].input] }
}`);
  run(directory, ['apply', '-auto-approve']);
  const plan = changes(directory, ['-var=value=new']);
  assert.deepEqual(plan.get('terraform_data.keyed_target["a"]').change.actions, ['delete', 'create']);
  assert.deepEqual(plan.get('terraform_data.numbered_target[0]').change.actions, ['delete', 'create']);
  assert.equal(plan.has('terraform_data.keyed_target["b"]'), false);
  assert.equal(plan.has('terraform_data.numbered_target[1]'), false);
  run(directory, ['apply', 'plan']);
  run(directory, ['plan', '-var=value=new', '-detailed-exitcode']);
});

test('creation and deletion alone do not trigger replacement', (t) => {
  const directory = fixture(t, `variable "size" { default = 1 }
resource "terraform_data" "source" {
  count = var.size
  input = "same"
}
resource "terraform_data" "target" {
  lifecycle { replace_triggered_by = [terraform_data.source] }
}`);
  run(directory, ['apply', '-auto-approve']);
  const plan = changes(directory, ['-var=size=2']);
  assert.equal(plan.has('terraform_data.target'), false);
  run(directory, ['apply', 'plan']);
  assert.equal(changes(directory, ['-var=size=1']).has('terraform_data.target'), false);
});

test('JSON references and invalid trigger expressions are validated', (t) => {
  const directory = fixture(t, JSON.stringify({
    variable: { value: { default: 'old' } },
    resource: { terraform_data: {
      source: { input: '${var.value}' },
      target: { lifecycle: { replace_triggered_by: ['terraform_data.source.input'] } },
    } },
  }), 'main.tf.json');
  run(directory, ['apply', '-auto-approve']);
  assert.deepEqual(changes(directory, ['-var=value=new']).get('terraform_data.target').change.actions, ['delete', 'create']);
  writeFileSync(join(directory, 'main.tf.json'), JSON.stringify({
    variable: { value: { default: 'old' } },
    resource: { terraform_data: { target: { lifecycle: { replace_triggered_by: ['var.value'] } } } },
  }));
  assert.match(run(directory, ['validate'], false, 1), /managed resource references/);
});

test('provider and built-in resources can trigger each other', { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR }, (t) => {
  const directory = fixture(t, `terraform {
  required_providers {
    random = { source = "hashicorp/random", version = "~> 3.7" }
  }
}
variable "value" { default = "old" }
resource "terraform_data" "source" { input = var.value }
resource "random_id" "middle" {
  byte_length = 4
  lifecycle { replace_triggered_by = [terraform_data.source.input] }
}
resource "terraform_data" "last" {
  lifecycle { replace_triggered_by = [random_id.middle.hex] }
}`);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  symlinkSync(join(installed, '.terraform'), join(directory, '.terraform'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  run(directory, ['apply', '-auto-approve']);
  const plan = changes(directory, ['-var=value=new']);
  assert.deepEqual(plan.get('random_id.middle').change.actions, ['delete', 'create']);
  assert.deepEqual(plan.get('terraform_data.last').change.actions, ['delete', 'create']);
  run(directory, ['apply', 'plan']);
  run(directory, ['plan', '-var=value=new', '-detailed-exitcode']);
});

test('replacement triggers propagate through alternating resource types', { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR }, (t) => {
  const directory = fixture(t, `terraform {
  required_providers {
    random = { source = "hashicorp/random", version = "~> 3.7" }
  }
}
variable "value" { default = "old" }
resource "random_id" "last" {
  byte_length = 4
  lifecycle { replace_triggered_by = [terraform_data.middle.id] }
}
resource "terraform_data" "middle" {
  lifecycle { replace_triggered_by = [random_id.first.hex] }
}
resource "random_id" "first" {
  byte_length = 4
  keepers = { value = var.value }
}`);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  symlinkSync(join(installed, '.terraform'), join(directory, '.terraform'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  run(directory, ['apply', '-auto-approve']);
  const plan = changes(directory, ['-var=value=new']);
  for (const address of ['random_id.first', 'terraform_data.middle', 'random_id.last']) {
    assert.deepEqual(plan.get(address)?.change.actions, ['delete', 'create'], address);
  }
  run(directory, ['apply', 'plan']);
  run(directory, ['plan', '-var=value=new', '-detailed-exitcode']);
});

test('Terraform agrees on triggered replacement actions', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => {
  const directory = fixture(t, configuration);
  run(directory, ['init', '-input=false'], true);
  run(directory, ['apply', '-auto-approve']);
  const actual = changes(directory, ['-var=value=new']);
  const expected = changes(directory, ['-var=value=new'], true);
  for (const [address, change] of actual) {
    assert.deepEqual(change.change.actions, expected.get(address)?.change.actions, address);
    assert.equal(change.action_reason, expected.get(address)?.action_reason, address);
  }
  assert.deepEqual([...actual.keys()].sort(), [...expected.keys()].sort());
});
