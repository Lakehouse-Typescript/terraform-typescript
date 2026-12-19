import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function checkOutputs(t, reference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-output-json-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const run = (args) => {
    const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath, reference ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const main = join(directory, 'main.tf');
  writeFileSync(main, `
output "updated" { value = "old" }
output "removed" {
  value = "secret"
  sensitive = true
}
output "unchanged" { value = tolist(["one", "two"]) }
`);
  run(['init']);
  run(['apply', '-auto-approve']);
  writeFileSync(main, `
output "updated" {
  value = "new"
  sensitive = true
}
output "unchanged" { value = tolist(["one", "two"]) }
resource "terraform_data" "new" { input = "ready" }
output "pending" { value = terraform_data.new.output }
`);
  run(['plan', '-out=plan']);
  const plan = JSON.parse(run(['show', '-json', 'plan']));
  assert.deepEqual(plan.output_changes.updated, {
    actions: ['update'], before: 'old', after: 'new', after_unknown: false, before_sensitive: true, after_sensitive: true,
  });
  assert.deepEqual(plan.output_changes.removed, {
    actions: ['delete'], before: 'secret', after: null, after_unknown: false, before_sensitive: true, after_sensitive: true,
  });
  assert.deepEqual(plan.output_changes.unchanged.actions, ['no-op']);
  assert.deepEqual(plan.output_changes.pending, {
    actions: ['create'], before: null, after_unknown: true, before_sensitive: false, after_sensitive: false,
  });
}

test('plan JSON includes unchanged, deleted, and unknown outputs', (t) => checkOutputs(t, false));
test('plan output changes match Terraform', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => checkOutputs(t, true));

function checkDataReads(t, reference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-data-json-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, '.terraform'));
  symlinkSync(join(process.env.TERRAFORM_TEST_PROVIDER_DIR, '.terraform', 'providers'), join(directory, '.terraform', 'providers'), 'dir');
  copyFileSync(join(process.env.TERRAFORM_TEST_PROVIDER_DIR, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  writeFileSync(join(directory, 'value.txt'), 'ready');
  writeFileSync(join(directory, 'main.tf'), `terraform {
  required_providers { local = { source = "hashicorp/local" } }
}
data "local_file" "known" { filename = "value.txt" }
resource "terraform_data" "source" { input = "value.txt" }
data "local_file" "deferred" { filename = terraform_data.source.output }
`);
  const run = (args) => {
    const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath, reference ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  run(['plan', '-out=plan']);
  const plan = JSON.parse(run(['show', '-json', 'plan']));
  assert.ok(!plan.resource_changes.some((change) => change.address === 'data.local_file.known'));
  assert.deepEqual(plan.resource_changes.find((change) => change.address === 'data.local_file.deferred')?.change.actions, ['read']);
  assert.equal(plan.prior_state.values.root_module.resources.find((resource) => resource.address === 'data.local_file.known')?.values.content, 'ready');
  assert.ok(!plan.planned_values.root_module.resources.some((resource) => resource.address === 'data.local_file.known'));
}

test('plan JSON reports only deferred data reads', { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR || process.platform === 'win32' },
  (t) => checkDataReads(t, false));
test('data read changes match Terraform', { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR || !process.env.TERRAFORM_REFERENCE || process.platform === 'win32' },
  (t) => checkDataReads(t, true));

function checkManagedChanges(t, reference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-managed-json-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const run = (args) => {
    const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath, reference ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const config = join(directory, 'main.tf');
  const configure = (name, trigger) =>
    'resource "terraform_data" "x" {\n  input = { name = "' + name + '", list = [1, 2] }\n'
    + '  triggers_replace = { version = "' + trigger + '" }\n}\n'
    + 'resource "terraform_data" "y" { input = "other" }\n';
  const plan = (...args) => {
    run(['plan', '-out=plan', ...args]);
    return JSON.parse(run(['show', '-json', 'plan']));
  };
  writeFileSync(config, configure('first', 'one'));
  run(['init']);
  let change = plan().resource_changes.find((entry) => entry.address === 'terraform_data.x').change;
  assert.deepEqual(change.actions, ['create']);
  assert.equal(change.before, null);
  assert.equal(change.before_sensitive, false);
  assert.deepEqual(change.after_unknown, { id: true, input: { list: [false, false] }, output: true, triggers_replace: {} });
  assert.deepEqual(change.after_sensitive, { input: { list: [false, false] }, output: {}, triggers_replace: {} });
  run(['apply', '-auto-approve']);
  let changes = plan().resource_changes;
  assert.deepEqual(changes.map((entry) => [entry.address, entry.change.actions]), [
    ['terraform_data.x', ['no-op']], ['terraform_data.y', ['no-op']],
  ]);
  assert.deepEqual(changes[0].change.before_sensitive, { input: { list: [false, false] }, output: { list: [false, false] }, triggers_replace: {} });
  assert.deepEqual(plan('-target=terraform_data.x').resource_changes.map((entry) => entry.address), ['terraform_data.x']);
  assert.deepEqual(plan('-refresh-only').resource_changes ?? [], []);
  writeFileSync(config, configure('second', 'one'));
  change = plan().resource_changes.find((entry) => entry.address === 'terraform_data.x').change;
  assert.deepEqual(change.actions, ['update']);
  assert.equal(change.after_unknown.output, true);
  writeFileSync(config, configure('second', 'two'));
  const replacement = plan().resource_changes.find((entry) => entry.address === 'terraform_data.x');
  assert.deepEqual(replacement.change.actions, ['delete', 'create']);
  assert.deepEqual(replacement.change.replace_paths, [['triggers_replace']]);
  assert.equal(replacement.action_reason, 'replace_because_cannot_update');
  writeFileSync(config, 'resource "terraform_data" "y" { input = "other" }\n');
  changes = plan().resource_changes;
  change = changes.find((entry) => entry.address === 'terraform_data.x').change;
  assert.deepEqual(change.actions, ['delete']);
  assert.equal(change.after, null);
  assert.deepEqual(change.after_unknown, {});
  assert.equal(change.after_sensitive, false);
}

test('plan JSON describes managed no-ops, replacements and deletions', (t) => checkManagedChanges(t, false));
test('managed plan JSON matches Terraform', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => checkManagedChanges(t, true));
