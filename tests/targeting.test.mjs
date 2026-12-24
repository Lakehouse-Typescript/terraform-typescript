import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { createTargetSelection, parseTargetAddress } from '../dist/operations/targeting.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

function run(directory, args, useReference = false, status = 0) {
  const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

function fixture(t, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-targets-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'main.tf'), `
variable "value" { default = "one" }
resource "terraform_data" "a" { input = var.value }
resource "terraform_data" "b" { input = terraform_data.a.output }
resource "terraform_data" "c" { input = terraform_data.b.output }
resource "terraform_data" "many" {
  for_each = toset(["a", "b"])
  input = "\${var.value}-\${each.key}"
}
module "child" {
  source = "./child"
  for_each = toset(["a", "b"])
  value = var.value
}
output "a" { value = terraform_data.a.output }
output "b" { value = terraform_data.b.output }
output "c" { value = terraform_data.c.output }
output "constant" { value = "constant" }
output "child" { value = module.child }
`);
  writeFileSync(join(directory, 'child', 'main.tf'), `
variable "value" {}
resource "terraform_data" "first" { input = var.value }
resource "terraform_data" "second" { input = terraform_data.first.output }
output "first" { value = terraform_data.first.output }
output "second" { value = terraform_data.second.output }
`);
  run(directory, ['init', '-no-color'], useReference);
  return directory;
}

function plan(directory, args, useReference) {
  run(directory, ['plan', '-no-color', '-out=plan', ...args], useReference);
  return JSON.parse(run(directory, ['show', '-json', 'plan'], useReference).stdout);
}

function changedResources(plan) {
  return (plan.resource_changes ?? []).filter((item) => item.change.actions[0] !== 'no-op')
    .map((item) => `${item.address}:${item.change.actions.join(',')}`).sort();
}

test('target addresses parse modules, resources, data and keys', () => {
  for (const address of ['terraform_data.item', 'terraform_data.item[0]', 'data.test_item.example["a.b"]',
    'module.outer["a.b"].module.inner[0].terraform_data.item', 'module.child["x"]']) {
    assert.doesNotThrow(() => parseTargetAddress(address));
  }
  for (const address of ['var.name', 'local.value', 'terraform_data', 'terraform_data.item[var.key]',
    'terraform_data.item[*]', 'terraform_data.item[-1]', 'terraform_data.item[9007199254740992]',
    'module', 'module.child.output.value.extra']) {
    assert.throws(() => parseTargetAddress(address));
  }
});

test('selects resource targets with aliased provider dependencies', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-target-provider-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), `provider "example" { alias = "west" }
resource "example_item" "item" {
  provider = example.west
  name = "one"
}
`);
  const configuration = await loadConfiguration(directory);
  assert.deepEqual(configuration.diagnostics, []);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const root = { address: '', name: 'root', source: '', directory, configuration, children: [] };
  const selection = createTargetSelection(root, [parseTargetAddress('example_item.item')], false, state);
  assert.equal(selection.allowsAddress('example_item.item'), true);
});

function targetCases(t, useReference) {
  const directory = fixture(t, useReference);
  let result = plan(directory, ['-target=terraform_data.b'], useReference);
  assert.deepEqual(changedResources(result), ['terraform_data.a:create', 'terraform_data.b:create']);
  assert.deepEqual(Object.keys(result.output_changes ?? {}).sort(), ['a', 'b']);
  result = plan(directory, ['-target=terraform_data.many["a"]'], useReference);
  assert.deepEqual(changedResources(result), ['terraform_data.many["a"]:create']);
  assert.deepEqual(Object.keys(result.output_changes ?? {}), []);
  result = plan(directory, ['-target=module.child["a"]'], useReference);
  assert.deepEqual(changedResources(result), ['module.child["a"].terraform_data.first:create', 'module.child["a"].terraform_data.second:create']);
  assert.deepEqual(Object.keys(result.output_changes ?? {}), ['child']);
  result = plan(directory, ['-target=module.child["a"].terraform_data.second'], useReference);
  assert.deepEqual(changedResources(result), ['module.child["a"].terraform_data.first:create',
    'module.child["a"].terraform_data.second:create', 'module.child["b"].terraform_data.first:create']);
  assert.deepEqual(Object.keys(result.output_changes ?? {}), ['child']);
  run(directory, ['apply', '-no-color', 'plan'], useReference);
  const partial = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(partial.resources.filter((resource) => resource.module).map((resource) => `${resource.module}.${resource.name}`).sort(),
    ['module.child["a"].first', 'module.child["a"].second', 'module.child["b"].first']);
  assert.deepEqual(partial.outputs.child.value, {
    a: { first: 'one', second: 'one' }, b: { first: 'one', second: null },
  });
  assert.deepEqual(partial.outputs.child.type, ['object', {
    a: ['object', { first: 'string', second: 'string' }],
    b: ['object', { first: 'string', second: 'dynamic' }],
  }]);
  run(directory, ['apply', '-auto-approve', '-no-color'], useReference);
  result = plan(directory, ['-target=terraform_data.many["a"]', '-var=value=two'], useReference);
  assert.deepEqual(changedResources(result), ['terraform_data.many["a"]:update']);
  run(directory, ['apply', '-no-color', 'plan'], useReference);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  const many = state.resources.find((resource) => resource.type === 'terraform_data' && resource.name === 'many');
  assert.equal(many.instances.find((instance) => instance.index_key === 'a').attributes.input.value, 'two-a');
  assert.equal(many.instances.find((instance) => instance.index_key === 'b').attributes.input.value, 'one-b');
  assert.equal(state.outputs.constant.value, 'constant');
  result = plan(directory, ['-destroy', '-target=terraform_data.b'], useReference);
  assert.deepEqual(changedResources(result), ['terraform_data.b:delete', 'terraform_data.c:delete']);
  assert.deepEqual(Object.keys(result.output_changes ?? {}), []);
}

test('targets select dependencies, instances, modules and destroy dependents', (t) => targetCases(t, false));
test('Terraform targeting behavior', { skip: !reference }, (t) => targetCases(t, true));

function targetingWarnings(t, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-target-warning-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'resource "terraform_data" "item" { input = "value" }\n');
  run(directory, ['init', '-no-color'], useReference);
  const human = run(directory, ['plan', '-no-color', '-target=terraform_data.item', '-out=plan'], useReference);
  assert.match(human.stdout, /Resource targeting is in effect/);
  const messages = run(directory, ['plan', '-json', '-target=terraform_data.item'], useReference).stdout
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(messages.some((message) => message.type === 'diagnostic'
    && message.diagnostic.summary === 'Resource targeting is in effect' && message.diagnostic.severity === 'warning'));
  const applied = run(directory, ['apply', '-no-color', 'plan'], useReference);
  assert.doesNotMatch(applied.stdout + applied.stderr, /Resource targeting is in effect/);
}

test('targeting warns in human and JSON plans', (t) => targetingWarnings(t, false));
test('Terraform targeting warnings', { skip: !reference }, (t) => targetingWarnings(t, true));

function orphanedDependents(t, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-target-orphans-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const configuration = join(directory, 'main.tf');
  writeFileSync(configuration, `
resource "terraform_data" "a" { input = "a" }
resource "terraform_data" "b" { input = terraform_data.a.output }
resource "terraform_data" "c" { input = terraform_data.b.output }
`);
  run(directory, ['init', '-no-color'], useReference);
  run(directory, ['apply', '-auto-approve', '-no-color'], useReference);
  writeFileSync(configuration, 'resource "terraform_data" "a" { input = "a" }\n');
  const result = plan(directory, ['-destroy', '-target=terraform_data.b'], useReference);
  assert.deepEqual(changedResources(result), ['terraform_data.b:delete', 'terraform_data.c:delete']);
}

test('destroy targeting follows dependencies recorded in state', (t) => orphanedDependents(t, false));
test('Terraform targets orphaned dependents', { skip: !reference }, (t) => orphanedDependents(t, true));

function destroyOutputDependencies(t, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-target-output-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), `
resource "terraform_data" "a" { input = "a" }
resource "terraform_data" "b" { input = "b" }
output "both" { value = [terraform_data.a.output, terraform_data.b.output] }
`);
  run(directory, ['init', '-no-color'], useReference);
  run(directory, ['apply', '-auto-approve', '-no-color'], useReference);
  const result = plan(directory, ['-destroy', '-target=terraform_data.b'], useReference);
  assert.deepEqual(changedResources(result), ['terraform_data.b:delete']);
}

test('destroy targets do not include unrelated output inputs', (t) => destroyOutputDependencies(t, false));
test('Terraform destroy output dependencies', { skip: !reference }, (t) => destroyOutputDependencies(t, true));

function destroyModuleDependencies(t, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-target-module-destroy-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'main.tf'), `
module "child" { source = "./child" }
resource "terraform_data" "downstream" { input = module.child.result }
resource "terraform_data" "independent" { input = "other" }
output "both" { value = [module.child.result, terraform_data.independent.output] }
`);
  writeFileSync(join(directory, 'child', 'main.tf'), `
resource "terraform_data" "item" { input = "value" }
output "result" { value = terraform_data.item.output }
`);
  run(directory, ['init', '-no-color'], useReference);
  run(directory, ['apply', '-auto-approve', '-no-color'], useReference);
  const result = plan(directory, ['-destroy', '-target=module.child.terraform_data.item'], useReference);
  assert.deepEqual(changedResources(result), ['module.child.terraform_data.item:delete', 'terraform_data.downstream:delete']);
}

test('destroy targeting follows dependent resources across module outputs', (t) => destroyModuleDependencies(t, false));
test('Terraform destroy targeting across module outputs', { skip: !reference }, (t) => destroyModuleDependencies(t, true));

function destroyModuleInstance(t, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-target-module-instance-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'main.tf'), `
module "child" {
  source = "./child"
  for_each = toset(["a", "b"])
}
`);
  writeFileSync(join(directory, 'child', 'main.tf'), `
resource "terraform_data" "first" { input = "value" }
resource "terraform_data" "second" { input = terraform_data.first.output }
`);
  run(directory, ['init', '-no-color'], useReference);
  run(directory, ['apply', '-auto-approve', '-no-color'], useReference);
  const result = plan(directory, ['-destroy', '-target=module.child["a"].terraform_data.first'], useReference);
  assert.deepEqual(changedResources(result), ['module.child["a"].terraform_data.first:delete', 'module.child["a"].terraform_data.second:delete']);
}

test('destroy targeting preserves the selected module instance', (t) => destroyModuleInstance(t, false));
test('Terraform destroys dependents in the selected module instance', { skip: !reference }, (t) => destroyModuleInstance(t, true));

function targetedImports(t, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-target-import-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), `
resource "terraform_data" "a" { input = "a" }
resource "terraform_data" "b" {}
resource "terraform_data" "consumer" { input = terraform_data.b.output }
import {
  to = terraform_data.b
  id = "11111111-1111-4111-8111-111111111111"
}
`);
  run(directory, ['init', '-no-color'], useReference);
  let result = plan(directory, ['-target=terraform_data.a'], useReference);
  assert.deepEqual(changedResources(result), ['terraform_data.a:create']);
  run(directory, ['apply', '-no-color', 'plan'], useReference);
  let state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(state.resources.map((resource) => resource.name), ['a']);
  result = plan(directory, ['-target=terraform_data.b'], useReference);
  assert.ok(result.resource_changes.some((change) => change.address === 'terraform_data.b' && change.change.importing));
  result = plan(directory, ['-target=terraform_data.consumer'], useReference);
  assert.ok(result.resource_changes.some((change) => change.address === 'terraform_data.b' && change.change.importing));
  assert.ok(result.resource_changes.some((change) => change.address === 'terraform_data.consumer' && change.change.actions[0] === 'create'));
}

test('targeting imports only selected resources', (t) => targetedImports(t, false));
test('Terraform targets import blocks', { skip: !reference }, (t) => targetedImports(t, true));

function targetedRemovals(t, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-target-removed-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const configuration = join(directory, 'main.tf');
  writeFileSync(configuration, `
resource "terraform_data" "a" { input = "a" }
resource "terraform_data" "b" { input = "b" }
`);
  run(directory, ['init', '-no-color'], useReference);
  run(directory, ['apply', '-auto-approve', '-no-color'], useReference);
  writeFileSync(configuration, `
resource "terraform_data" "a" { input = "a" }
removed {
  from = terraform_data.b
  lifecycle { destroy = false }
}
`);
  let result = plan(directory, ['-target=terraform_data.a'], useReference);
  assert.deepEqual(changedResources(result), []);
  run(directory, ['apply', '-no-color', 'plan'], useReference);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(state.resources.map((resource) => resource.name).sort(), ['a', 'b']);
  result = plan(directory, ['-target=terraform_data.b'], useReference);
  assert.deepEqual(changedResources(result), ['terraform_data.b:forget']);
  writeFileSync(configuration, readFileSync(configuration, 'utf8').replace('destroy = false', 'destroy = true'));
  result = plan(directory, ['-target=terraform_data.a'], useReference);
  assert.deepEqual(changedResources(result), []);
  result = plan(directory, ['-target=terraform_data.b'], useReference);
  assert.deepEqual(changedResources(result), ['terraform_data.b:delete']);
}

test('targeting preserves unrelated removed blocks', (t) => targetedRemovals(t, false));
test('Terraform targets removed blocks', { skip: !reference }, (t) => targetedRemovals(t, true));

function targetedMoves(t, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-target-moved-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const configuration = join(directory, 'main.tf');
  writeFileSync(configuration, `
resource "terraform_data" "a" { input = "a" }
resource "terraform_data" "b" { input = "b" }
`);
  run(directory, ['init', '-no-color'], useReference);
  run(directory, ['apply', '-auto-approve', '-no-color'], useReference);
  writeFileSync(configuration, `
resource "terraform_data" "a" { input = "a" }
resource "terraform_data" "c" { input = "b" }
moved {
  from = terraform_data.b
  to = terraform_data.c
}
`);
  const failed = run(directory, ['plan', '-no-color', '-target=terraform_data.a'], useReference, 1);
  assert.match(failed.stdout + failed.stderr, /Moved resource instances excluded by targeting/);
  run(directory, ['plan', '-no-color', '-target=terraform_data.b'], useReference, 1);
  const result = plan(directory, ['-target=terraform_data.b', '-target=terraform_data.c'], useReference);
  assert.ok(result.resource_changes.some((change) => change.address === 'terraform_data.c' && change.previous_address === 'terraform_data.b'));
}

test('targeting requires both addresses of a moved resource', (t) => targetedMoves(t, false));
test('Terraform validates targeted moves', { skip: !reference }, (t) => targetedMoves(t, true));

function targetedChildMoves(t, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-target-child-moved-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'main.tf'), `
resource "terraform_data" "outside" { input = "outside" }
module "child" { source = "./child" }
`);
  const child = join(directory, 'child', 'main.tf');
  writeFileSync(child, 'resource "terraform_data" "old" { input = "value" }\n');
  run(directory, ['init', '-no-color'], useReference);
  run(directory, ['apply', '-auto-approve', '-no-color'], useReference);
  writeFileSync(child, `
resource "terraform_data" "new" { input = "value" }
moved {
  from = terraform_data.old
  to = terraform_data.new
}
`);
  const failed = run(directory, ['plan', '-no-color', '-target=terraform_data.outside'], useReference, 1);
  assert.match(failed.stdout + failed.stderr, /Moved resource instances excluded by targeting/);
  const result = plan(directory, ['-target=module.child'], useReference);
  assert.ok(result.resource_changes.some((change) => change.address === 'module.child.terraform_data.new'
    && change.previous_address === 'module.child.terraform_data.old'));
}

test('targeting validates moves in unselected child modules', (t) => targetedChildMoves(t, false));
test('Terraform validates targeted child moves', { skip: !reference }, (t) => targetedChildMoves(t, true));

function unrelatedData(t, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-target-data-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), `
resource "terraform_data" "wanted" { input = "ok" }
data "terraform_remote_state" "unrelated" {
  backend = "local"
  config = { path = "./missing.tfstate" }
}
`);
  const result = plan(directory, ['-target=terraform_data.wanted'], useReference);
  assert.deepEqual(changedResources(result), ['terraform_data.wanted:create']);
}

test('targeting skips unrelated data reads', (t) => unrelatedData(t, false));
test('Terraform skips unrelated data reads', { skip: !reference }, (t) => unrelatedData(t, true));

function providerTargets(t, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-target-provider-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  symlinkSync(join(installed, '.terraform'), join(directory, '.terraform'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  writeFileSync(join(directory, 'main.tf'), `
terraform {
  required_providers {
    random = { source = "hashicorp/random", version = "~> 3.7" }
    local = { source = "hashicorp/local", version = "~> 2.5" }
  }
}
resource "random_id" "first" { byte_length = 4 }
resource "random_id" "second" {
  byte_length = 4
  keepers = { first = random_id.first.hex }
}
resource "random_id" "unrelated" { byte_length = 4 }
data "local_file" "missing" { filename = "./missing.txt" }
`);
  const result = plan(directory, ['-target=random_id.second'], useReference);
  assert.deepEqual(changedResources(result), ['random_id.first:create', 'random_id.second:create']);
  run(directory, ['apply', '-no-color', 'plan'], useReference);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(state.resources.map((resource) => resource.name).sort(), ['first', 'second']);
}

test('targeting follows provider dependencies and skips unrelated reads',
  { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR }, (t) => providerTargets(t, false));
test('Terraform provider targeting behavior',
  { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR || !reference }, (t) => providerTargets(t, true));
