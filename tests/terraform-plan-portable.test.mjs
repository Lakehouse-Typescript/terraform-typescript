import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { writeZipArchive } from '../dist/files/zip-write.js';
import { normalizeProviderLockConstraints } from '../dist/providers/lock-format.js';
import { isTerraformPlanArchive, readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';
import { createPortableTerraformPlan, readEmbeddedTerraformPlan } from '../dist/operations/terraform-plan-write.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'terraform-ts-portable-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function execute(path, args, executable, environment = {}) {
  const result = spawnSync(executable ?? process.execPath, executable ? args : [cli, ...args], {
    cwd: path, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1', ...environment },
  });
  assert.ifError(result.error);
  return result;
}

function run(path, args, executable, environment) {
  const result = execute(path, args, executable, environment);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

function fixture(path) {
  mkdirSync(join(path, 'child'));
  writeFileSync(join(path, 'main.tf'), [
    'variable "value" { default = "one" }',
    'variable "revision" { default = 1 }',
    'variable "secret" {',
    '  default = "private-value"',
    '  sensitive = true',
    '}',
    'module "child" {',
    '  source = "./child"',
    '  for_each = toset(["a", "b"])',
    '  value = var.value',
    '}',
    'resource "terraform_data" "item" {',
    '  input = { public = var.value, secret = var.secret }',
    '  triggers_replace = var.revision',
    '}',
    'resource "terraform_data" "store" {',
    '  store {',
    '    input = var.secret',
    '    sensitive = true',
    '  }',
    '}',
    'output "value" { value = terraform_data.item.output.public }',
    'output "secret" {',
    '  value = terraform_data.store.store.sensitive_output',
    '  sensitive = true',
    '}',
    'output "children" { value = { for k, m in module.child : k => m.result } }',
  ].join('\n'));
  writeFileSync(join(path, 'child', 'main.tf'), [
    'variable "value" { type = string }',
    'resource "terraform_data" "item" { input = var.value }',
    'output "result" { value = terraform_data.item.output }',
  ].join('\n'));
}

test('normalizes provider lock constraints in Terraform order', () => {
  for (const [input, expected] of [
    ['>= 3, >= 3.0.0', '>= 3.0.0'],
    ['~> 3, ~> 3.0, ~> 3.0.0', '~> 3.0.0, ~> 3.0'],
    ['>= 1.2.3, 1.2.3, ~> 1.2, 1.2.3', '~> 1.2, >= 1.2.3, 1.2.3'],
    ['< 1.2.3, <= 1.2.3, != 1.2.3, > 1.2.3, = 1.2.3', '> 1.2.3, 1.2.3, <= 1.2.3, < 1.2.3, != 1.2.3'],
    ['>= 2, >= 1.2, < 1.3', '>= 1.2.0, < 1.3.0, >= 2.0.0'],
  ]) assert.equal(normalizeProviderLockConstraints(input), expected);
  assert.throws(() => normalizeProviderLockConstraints('~> latest'));
});

test('portable plans retain state, sensitivity, and integrity', async (t) => {
  const path = directory(t);
  fixture(path);
  run(path, ['init', '-input=false']);
  writeFileSync(join(path, 'create'), 'previous plan');
  if (process.platform !== 'win32') chmodSync(join(path, 'create'), 0o644);
  run(path, ['plan', '-out=create']);
  const bytes = readFileSync(join(path, 'create'));
  assert.equal(isTerraformPlanArchive(bytes), true);
  if (process.platform !== 'win32') assert.equal(statSync(join(path, 'create')).mode & 0o777, 0o600);
  const archive = await readTerraformPlanArchive(bytes);
  const saved = readEmbeddedTerraformPlan(archive);
  assert.ok(saved);
  const rejectPortablePlan = async (plan, reason) => {
    const result = await createPortableTerraformPlan(plan);
    assert.equal(result.reason, reason);
  };
  await rejectPortablePlan({ ...saved, configuration_snapshot: undefined }, 'the plan lacks a complete snapshot');
  await rejectPortablePlan({ ...saved, targeted: true, target_addresses: undefined }, 'the target addresses are unavailable');
  await rejectPortablePlan({ ...saved, target_addresses: ['invalid[]'] }, 'the target addresses are invalid');
  await rejectPortablePlan({ ...saved, imported_state: '{}' }, 'the resource imports cannot be represented completely');
  await rejectPortablePlan({ ...saved, moved_state: '{}' }, 'the resource moves cannot be represented completely');
  await rejectPortablePlan({ ...saved, forgotten_state: '{}' }, 'the forgotten resources cannot be represented completely');
  await rejectPortablePlan({ ...saved, ephemeral_values_present: true }, 'the plan uses features outside the portable subset');
  await rejectPortablePlan({ ...saved, apply_time_variables: ['missing'] }, 'the plan uses features outside the portable subset');
  await rejectPortablePlan({ ...saved, ephemeral_variables: ['value', 'value'], ephemeral_values_present: true,
    ephemeral_values_scrubbed: true, variable_values: '{}', variable_blocks: [] },
  'the plan uses features outside the portable subset');
  await rejectPortablePlan({ ...saved, ephemeral_variables: ['value'], apply_time_variables: ['value', 'value'],
    ephemeral_values_present: true, ephemeral_values_scrubbed: true, variable_values: '{}', variable_blocks: [] },
  'the plan uses features outside the portable subset');
  await rejectPortablePlan({ ...saved, ephemeral_variables: ['value'], ephemeral_values_present: true,
    ephemeral_values_scrubbed: true, variable_values: undefined, variable_blocks: undefined },
  'the plan uses features outside the portable subset');
  await rejectPortablePlan({ ...saved, planning_mode: 'refresh-only' }, 'the plan uses features outside the portable subset');
  await rejectPortablePlan({ ...saved, lifecycle_state_updates: [{}] }, 'the plan uses features outside the portable subset');
  await rejectPortablePlan({ ...saved, removed_provisioners: [{ address: 'example_item.removed' }] },
    'a removed provisioner has no matching resource deletion');
  await rejectPortablePlan({ ...saved, condition_operations: [{ address: 'example_item.unplanned' }] },
    'a condition operation is outside the portable subset');
  await rejectPortablePlan({ ...saved, planned_condition_results: [{ config_address: 'check.missing', kind: 'check' }] },
    'the condition results are outside the portable subset');
  await rejectPortablePlan({ ...saved, provider_operations: [{ test_mock: true }] },
    'the plan contains provider operations outside the portable subset');
  const unselectedProvider = { source: 'registry.terraform.io/example/missing', provider_version: '1.0.0' };
  await rejectPortablePlan({ ...saved, provider_operations: [unselectedProvider] }, 'a provider is missing from the lock file');
  await rejectPortablePlan({ ...saved, provider_data_operations: [{ ...unselectedProvider, type_name: 'missing_data', data_name: 'item' }] },
    'a data provider is missing from the lock file');
  await rejectPortablePlan({ ...saved, provider_ephemeral_operations: [{ ...unselectedProvider, type_name: 'missing_ephemeral' }] },
    'an ephemeral provider is missing from the lock file');
  await rejectPortablePlan({ ...saved, action_invocations: [{ ...unselectedProvider, type_name: 'missing_action' }] },
    'an action provider is missing from the lock file');
  await rejectPortablePlan({ ...saved, state_file: join(path, 'alternate.tfstate') }, 'the plan uses a configured state location');
  await rejectPortablePlan({ ...saved, configuration_snapshot: {
    ...saved.configuration_snapshot,
    blocks: [...saved.configuration_snapshot.blocks, { type: 'unsupported', labels: [], body: { items: [] } }],
  } }, 'the configuration uses features outside the portable subset');
  await rejectPortablePlan({ ...saved, check_results: [{ address: 'invalid', config_address: 'check.valid' }] },
    'the check results are outside the portable subset');
  await rejectPortablePlan({ ...saved, check_diagnostics: [{}] }, 'the check results are outside the portable subset');
  const configurationPath = join(path, 'main.tf');
  const originalConfiguration = readFileSync(configurationPath, 'utf8');
  writeFileSync(configurationPath, originalConfiguration.replace('default = "one"', 'default = "changed"'));
  try {
    await rejectPortablePlan({ ...saved }, 'the configuration changed or uses provider functions');
  } finally {
    writeFileSync(configurationPath, originalConfiguration);
  }
  const moduleManifestPath = join(path, '.terraform', 'modules', 'modules.json');
  const originalModuleManifest = readFileSync(moduleManifestPath, 'utf8');
  writeFileSync(moduleManifestPath, JSON.stringify({ Modules: {} }));
  try {
    await rejectPortablePlan({ ...saved }, 'the configuration changed or uses provider functions');
  } finally {
    writeFileSync(moduleManifestPath, originalModuleManifest);
  }
  assert.equal(saved.changes.length, 4);
  assert.doesNotMatch(run(path, ['show', 'create']), /private-value/);
  assert.equal(JSON.parse(run(path, ['show', '-json', 'create'])).output_changes.secret.after_sensitive, true);
  const altered = new Map(archive.files);
  altered.set('tfconfig/m-/main.tf', Buffer.from('changed'));
  writeFileSync(join(path, 'altered'), writeZipArchive(altered));
  for (const args of [['show', 'altered'], ['apply', 'altered']]) {
    const result = execute(path, args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /integrity check/);
  }
  run(path, ['apply', 'create']);
  const state = JSON.parse(readFileSync(join(path, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.outputs.secret.value, 'private-value');
  assert.deepEqual(state.outputs.children.value, { a: 'one', b: 'one' });
  assert.match(execute(path, ['apply', 'create']).stderr, /stale/);
  run(path, ['plan', '-target=terraform_data.item', '-out=targeted']);
  const targetedArchive = await readTerraformPlanArchive(readFileSync(join(path, 'targeted')));
  const targeted = readEmbeddedTerraformPlan(targetedArchive);
  assert.equal(targeted.targeted, true);
  run(path, ['show', 'targeted']);
});

test('Terraform can show and apply portable plans across changes', { skip: !reference }, (t) => {
  const path = directory(t);
  fixture(path);
  run(path, ['init', '-input=false']);
  for (const [name, args] of [
    ['create', []],
    ['update', ['-var=value=two']],
    ['replace', ['-var=value=two', '-var=revision=2']],
    ['destroy', ['-destroy']],
  ]) {
    run(path, ['plan', '-out=' + name, ...args]);
    const actual = JSON.parse(run(path, ['show', '-json', name]));
    const expected = JSON.parse(run(path, ['show', '-json', name], reference));
    const changes = (plan) => Object.fromEntries((plan.resource_changes ?? []).map((item) => [item.address, item.change]));
    assert.deepEqual(changes(expected), changes(actual));
    assert.deepEqual(expected.output_changes, actual.output_changes);
    assert.deepEqual(expected.planned_values, actual.planned_values);
    run(path, ['apply', '-no-color', name], reference);
    if (name === 'create') {
      run(path, ['plan', '-out=noop']);
      assert.match(run(path, ['show', '-no-color', 'noop'], reference), /No changes/);
    }
  }
  assert.deepEqual(JSON.parse(readFileSync(join(path, 'terraform.tfstate'), 'utf8')).outputs, {});
});

test('provider plans preserve aliases and normalize module lock constraints', {
  skip: !reference || !process.env.TERRAFORM_TEST_PROVIDER_DIR || process.platform === 'win32',
}, (t) => {
  const path = directory(t);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  mkdirSync(join(path, '.terraform'));
  mkdirSync(join(path, 'child'));
  symlinkSync(join(installed, '.terraform', 'providers'), join(path, '.terraform', 'providers'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(path, '.terraform.lock.hcl'));
  const requirement = [
    'terraform {',
    '  required_providers { random = { source = "hashicorp/random", version = "~> 3.7" } }',
    '}',
  ];
  writeFileSync(join(path, 'main.tf'), [
    ...requirement,
    'provider "random" { alias = "alternate" }',
    'module "child" {',
    '  source = "./child"',
    '  providers = { random = random.alternate }',
    '}',
    'output "id" { value = module.child.id }',
  ].join('\n'));
  writeFileSync(join(path, 'child', 'main.tf'), [
    ...requirement,
    'variable "size" { default = 4 }',
    'resource "random_id" "item" { byte_length = var.size }',
    'output "id" { value = random_id.item.hex }',
  ].join('\n'));
  run(path, ['init', '-input=false']);
  assert.doesNotMatch(readFileSync(join(path, '.terraform.lock.hcl'), 'utf8'), /~> 3\.7, ~> 3\.7/);
  run(path, ['plan', '-out=create']);
  assert.equal(isTerraformPlanArchive(readFileSync(join(path, 'create'))), true);
  run(path, ['show', '-json', 'create'], reference);
  run(path, ['apply', '-no-color', 'create'], reference);
  run(path, ['plan', '-out=noop']);
  assert.match(run(path, ['show', '-no-color', 'noop'], reference), /No changes/);
});

test('portable plans preserve deferred data reads and refreshed data state', {
  skip: !reference || !process.env.TERRAFORM_TEST_PROVIDER_DIR || process.platform === 'win32',
}, (t) => {
  const path = directory(t);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  mkdirSync(join(path, '.terraform'));
  symlinkSync(join(installed, '.terraform', 'providers'), join(path, '.terraform', 'providers'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(path, '.terraform.lock.hcl'));
  writeFileSync(join(path, 'one.txt'), 'one\n');
  writeFileSync(join(path, 'two.txt'), 'two\n');
  writeFileSync(join(path, 'main.tf'), [
    'terraform {',
    '  required_providers { local = { source = "hashicorp/local", version = "~> 2.5" } }',
    '}',
    'variable "revision" { default = "one" }',
    'resource "terraform_data" "trigger" { input = var.revision }',
    'resource "terraform_data" "filename" { input = "${path.module}/two.txt" }',
    'data "local_file" "known" { filename = "${path.module}/one.txt" }',
    'data "local_file" "deferred" { filename = terraform_data.filename.output }',
    'data "local_file" "dependent" {',
    '  filename = "${path.module}/one.txt"',
    '  depends_on = [terraform_data.trigger]',
    '}',
    'data "local_file" "multiple" {',
    '  for_each = toset(["one.txt", "two.txt"])',
    '  filename = "${path.module}/${each.key}"',
    '}',
    'output "known" { value = data.local_file.known.content }',
    'output "deferred" { value = data.local_file.deferred.content }',
    'output "dependent" { value = data.local_file.dependent.content }',
  ].join('\n'));
  run(path, ['init', '-input=false']);
  for (const [name, args] of [
    ['create', []], ['update', ['-var=revision=two']], ['refresh', ['-var=revision=two']],
  ]) {
    if (name === 'update') writeFileSync(join(path, 'one.txt'), 'updated\n');
    if (name === 'refresh') writeFileSync(join(path, 'one.txt'), 'refreshed\n');
    run(path, ['plan', '-out=' + name, ...args]);
    assert.equal(isTerraformPlanArchive(readFileSync(join(path, name))), true);
    const actual = JSON.parse(run(path, ['show', '-json', name]));
    const expected = JSON.parse(run(path, ['show', '-json', name], reference));
    const changes = (plan) => Object.fromEntries((plan.resource_changes ?? []).map((item) => [item.address, item]));
    assert.deepEqual(changes(actual), changes(expected));
    assert.deepEqual(actual.output_changes, expected.output_changes);
    assert.deepEqual(actual.planned_values, expected.planned_values);
    assert.deepEqual(actual.prior_state, expected.prior_state);
    run(path, ['apply', '-no-color', name], reference);
  }
  assert.equal(JSON.parse(readFileSync(join(path, 'terraform.tfstate'), 'utf8')).outputs.known.value, 'refreshed\n');
});

test('portable checks preserve results across modules and destruction', { skip: !reference }, (t) => {
  const path = directory(t);
  mkdirSync(join(path, 'child'));
  writeFileSync(join(path, 'main.tf'), [
    'variable "ok" { default = false }',
    'resource "terraform_data" "item" { input = "hello" }',
    'check "stable" {',
    '  assert {',
    '    condition = var.ok',
    '    error_message = "Not ready"',
    '  }',
    '}',
    'check "deferred" {',
    '  assert {',
    '    condition = terraform_data.item.output == "hello"',
    '    error_message = "Unexpected output"',
    '  }',
    '}',
    'module "child" {',
    '  source = "./child"',
    '  for_each = toset(["a", "b"])',
    '  value = each.key',
    '}',
  ].join('\n'));
  writeFileSync(join(path, 'child', 'main.tf'), [
    'variable "value" { type = string }',
    'resource "terraform_data" "item" { input = var.value }',
    'check "healthy" {',
    '  assert {',
    '    condition = terraform_data.item.output == var.value',
    '    error_message = "Unexpected value"',
    '  }',
    '}',
  ].join('\n'));
  run(path, ['init', '-input=false']);
  for (const [name, args] of [['create', []], ['destroy', ['-destroy']]]) {
    run(path, ['plan', '-out=' + name, ...args]);
    assert.equal(isTerraformPlanArchive(readFileSync(join(path, name))), true);
    const actual = JSON.parse(run(path, ['show', '-json', name]));
    const expected = JSON.parse(run(path, ['show', '-json', name], reference));
    assert.deepEqual(actual.checks, expected.checks);
    assert.deepEqual(actual.planned_values, expected.planned_values);
    assert.deepEqual(actual.prior_state, expected.prior_state);
    run(path, ['apply', '-no-color', name], reference);
  }
});

test('removed data sources disappear from saved plan snapshots', {
  skip: !reference || !process.env.TERRAFORM_TEST_PROVIDER_DIR || process.platform === 'win32',
}, (t) => {
  const path = directory(t);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  mkdirSync(join(path, '.terraform'));
  symlinkSync(join(installed, '.terraform', 'providers'), join(path, '.terraform', 'providers'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(path, '.terraform.lock.hcl'));
  const configuration = [
    'terraform {',
    '  required_providers { local = { source = "hashicorp/local", version = "~> 2.5" } }',
    '}',
  ].join('\n');
  writeFileSync(join(path, 'input.txt'), 'ready\n');
  writeFileSync(join(path, 'main.tf'), configuration + '\ndata "local_file" "item" { filename = "${path.module}/input.txt" }\n');
  run(path, ['init', '-input=false']);
  run(path, ['plan', '-out=create']);
  run(path, ['apply', '-no-color', 'create'], reference);
  writeFileSync(join(path, 'main.tf'), configuration);
  run(path, ['plan', '-out=remove']);
  assert.equal(isTerraformPlanArchive(readFileSync(join(path, 'remove'))), true);
  const actual = JSON.parse(run(path, ['show', '-json', 'remove']));
  const expected = JSON.parse(run(path, ['show', '-json', 'remove'], reference));
  assert.deepEqual(actual.planned_values, expected.planned_values);
  assert.deepEqual(actual.prior_state, expected.prior_state);
  run(path, ['apply', '-no-color', 'remove'], reference);
  assert.equal(run(path, ['state', 'list'], reference).trim(), '');
});

test('provider updates preserve nested sensitive values across CLIs', {
  skip: !reference || process.platform === 'win32',
}, (t) => {
  const path = directory(t);
  const bin = join(path, '.terraform', 'providers', 'registry.terraform.io', 'example', 'example', '0.1.0',
    process.platform + '_' + (process.arch === 'x64' ? 'amd64' : process.arch));
  mkdirSync(bin, { recursive: true });
  const fixture = fileURLToPath(new URL('./fixtures/nested-schema-provider.mjs', import.meta.url));
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(join(bin, 'terraform-provider-example_v0.1.0'),
    '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(fixture) + ' "$@"\n', { mode: 0o755 });
  writeFileSync(join(path, 'cli.tfrc'),
    'provider_installation {\n  dev_overrides { "registry.terraform.io/example/example" = ' + JSON.stringify(bin)
      + ' }\n  direct {}\n}\n');
  writeFileSync(join(path, '.terraform.lock.hcl'),
    'provider "registry.terraform.io/example/example" { version = "0.1.0" }\n');
  lockProviderFixture(path);
  writeFileSync(join(path, 'main.tf'), [
    'terraform {',
    '  required_providers { example = { source = "example/example", version = "0.1.0" } }',
    '}',
    'variable "name" { default = "one" }',
    'variable "secret" {',
    '  default = "private-value"',
    '  sensitive = true',
    '}',
    'provider "example" {',
    '  alias = "alternate"',
    '  settings { value = var.name }',
    '}',
    'resource "example_item" "item" {',
    '  provider = example.alternate',
    '  name = var.name',
    '  single { value = var.secret }',
    '}',
    'output "name" { value = example_item.item.name }',
  ].join('\n'));
  const environment = { TF_CLI_CONFIG_FILE: join(path, 'cli.tfrc') };
  for (const [name, args] of [['create', []], ['update', ['-var=name=two']]]) {
    run(path, ['plan', '-out=' + name, ...args], undefined, environment);
    assert.equal(isTerraformPlanArchive(readFileSync(join(path, name))), true);
    const actual = JSON.parse(run(path, ['show', '-json', name], undefined, environment));
    const expected = JSON.parse(run(path, ['show', '-json', name], reference, environment));
    assert.deepEqual(expected.resource_changes[0].change, actual.resource_changes[0].change);
    assert.doesNotMatch(run(path, ['show', name], undefined, environment), /private-value/);
    run(path, ['apply', '-no-color', name], reference, environment);
  }
  assert.equal(JSON.parse(readFileSync(join(path, 'terraform.tfstate'), 'utf8')).outputs.name.value, 'two');
});

test('provider drift uses a Terraform-compatible plan', {
  skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR || process.platform === 'win32',
}, (t) => {
  const path = directory(t);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  mkdirSync(join(path, '.terraform'));
  symlinkSync(join(installed, '.terraform', 'providers'), join(path, '.terraform', 'providers'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(path, '.terraform.lock.hcl'));
  writeFileSync(join(path, 'main.tf'), [
    'terraform {',
    '  required_providers { local = { source = "hashicorp/local", version = "~> 2.5" } }',
    '}',
    'resource "local_file" "item" {',
    '  filename = "${path.module}/managed.txt"',
    '  content = "expected"',
    '}',
  ].join('\n'));
  run(path, ['plan', '-out=create']);
  run(path, ['apply', 'create']);
  writeFileSync(join(path, 'managed.txt'), 'changed');
  const planned = execute(path, ['plan', '-out=drift']);
  assert.equal(planned.status, 0, planned.stdout + planned.stderr);
  assert.equal(isTerraformPlanArchive(readFileSync(join(path, 'drift'))), true);
  run(path, ['apply', 'drift']);
  assert.equal(readFileSync(join(path, 'managed.txt'), 'utf8'), 'expected');
});
