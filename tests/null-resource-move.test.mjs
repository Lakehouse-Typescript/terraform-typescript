import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const provider = process.env.TERRAFORM_TEST_NULL_PROVIDER_DIR;

function run(directory, args, reference = false, status = 0) {
  const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath,
    reference ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result.stdout + (status ? result.stderr : '');
}

function state(directory) {
  return JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
}

function ids(directory) {
  return [...state(directory).resources[0].instances]
    .sort((left, right) => (left.index_key ?? 0) - (right.index_key ?? 0))
    .map((instance) => instance.attributes.id);
}

function synthetic(t, source = 'registry.terraform.io/hashicorp/null', type = 'null_resource') {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-null-state-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'),
    'resource "terraform_data" "new" { triggers_replace = { name = "value" } }\n'
    + 'moved {\n  from = ' + type + '.old\n  to = terraform_data.new\n}\n');
  run(directory, ['init']);
  writeFileSync(join(directory, 'terraform.tfstate'), JSON.stringify({
    version: 4, terraform_version: '1.17.3', serial: 1, lineage: '12345678-1234-1234-1234-123456789abc',
    outputs: {}, resources: [{
      mode: 'managed', type, name: 'old', provider: 'provider[' + JSON.stringify(source) + ']',
      instances: [{
        schema_version: 0, identity_schema_version: 0, sensitive_attributes: [],
        attributes: { id: '123', triggers: { name: 'value' } },
      }],
    }],
  }));
  return directory;
}

test('migrates stored null_resource state after the source provider is removed', (t) => {
  const directory = synthetic(t);
  run(directory, ['plan', '-out=plan', '-detailed-exitcode'], false, 2);
  const plan = JSON.parse(run(directory, ['show', '-json', 'plan']));
  const change = plan.resource_changes[0];
  assert.equal(change.previous_address, 'null_resource.old');
  assert.deepEqual(change.change.actions, ['no-op']);
  assert.equal(change.change.before.id, '123');
  assert.deepEqual(change.change.before.triggers_replace, { name: 'value' });
  assert.equal(plan.prior_state.values.root_module.resources[0].address, 'terraform_data.new');
  run(directory, ['apply', 'plan']);
  const resource = state(directory).resources[0];
  assert.equal(resource.provider, 'provider["terraform.io/builtin/terraform"]');
  assert.equal(resource.instances[0].attributes.id, '123');
  assert.deepEqual(resource.instances[0].attributes.triggers_replace, {
    value: { name: 'value' }, type: ['object', { name: 'string' }],
  });
  run(directory, ['plan', '-detailed-exitcode']);
});

test('rejects other providers and resource types when migrating to terraform_data', (t) => {
  const otherProvider = synthetic(t, 'registry.terraform.io/acme/null');
  assert.match(run(otherProvider, ['plan'], false, 1), /hashicorp\/null/);
  const otherType = synthetic(t, 'registry.terraform.io/hashicorp/null', 'null_other');
  assert.match(run(otherType, ['plan'], false, 1), /null_resource/);
  assert.equal(state(otherProvider).resources[0].type, 'null_resource');
  assert.equal(state(otherType).resources[0].type, 'null_other');
});

function official(t, reference, scenario, nested) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-null-provider-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, '.terraform'));
  symlinkSync(join(provider, '.terraform', 'providers'), join(directory, '.terraform', 'providers'), 'dir');
  copyFileSync(join(provider, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  if (nested) {
    mkdirSync(join(directory, 'child'));
    writeFileSync(join(directory, 'main.tf'), 'module "child" { source = "./child" }\n');
  }
  const config = join(directory, nested ? 'child' : '', 'main.tf');
  const initial = scenario === 'null' ? 'null' : scenario === 'nullable' ? '{ name = "value", optional = null }' : '{ name = "value" }';
  const next = scenario === 'changed' ? '{ name = "changed" }' : initial;
  const repetition = scenario === 'count' ? '  count = 2\n' : '';
  const required = 'terraform {\n  required_providers { null = { source = "hashicorp/null", version = "3.2.4" } }\n}\n';
  writeFileSync(config, required + 'resource "null_resource" "old" {\n' + repetition + '  triggers = ' + initial + '\n}\n');
  run(directory, ['init'], reference);
  run(directory, ['apply', '-auto-approve'], reference);
  const before = ids(directory);
  writeFileSync(config, 'resource "terraform_data" "new" {\n' + repetition + '  triggers_replace = ' + next + '\n}\n'
    + 'moved {\n  from = null_resource.old\n  to = terraform_data.new\n}\n');
  run(directory, ['plan', '-out=plan', '-detailed-exitcode'], reference, 2);
  const plan = JSON.parse(run(directory, ['show', '-json', 'plan'], reference));
  assert.equal(plan.resource_changes.length, before.length);
  for (const [index, change] of plan.resource_changes.entries()) {
    const prefix = nested ? 'module.child.' : '';
    const key = scenario === 'count' ? '[' + index + ']' : '';
    assert.equal(change.previous_address, prefix + 'null_resource.old' + key);
    assert.equal(change.address, prefix + 'terraform_data.new' + key);
    assert.equal(change.change.before.id, before[index]);
    assert.deepEqual(change.change.actions, scenario === 'changed' || scenario === 'nullable' ? ['delete', 'create'] : ['no-op']);
    if (scenario === 'changed' || scenario === 'nullable') {
      assert.deepEqual(change.change.replace_paths, [['triggers_replace']]);
      assert.equal(change.action_reason, 'replace_because_cannot_update');
    }
  }
  run(directory, ['apply', 'plan'], reference);
  const after = ids(directory);
  if (scenario === 'changed' || scenario === 'nullable') assert.notDeepEqual(after, before);
  else assert.deepEqual(after, before);
  run(directory, ['plan', '-detailed-exitcode'], reference);
}

for (const reference of [false, true]) {
  const options = { skip: !provider || process.platform === 'win32' || reference && !process.env.TERRAFORM_REFERENCE };
  for (const scenario of ['map', 'null', 'changed', 'nullable', 'count']) {
    test('migrates ' + scenario + ' null_resource state' + (reference ? ' against Terraform' : ''),
      options, (t) => official(t, reference, scenario, scenario === 'count'));
  }
}
