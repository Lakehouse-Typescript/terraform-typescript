import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dependencyMatchesAddress, stateDependencyAddress, stateDependencyAddresses } from '../dist/state/dependencies.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

function run(directory, args, executable) {
  const result = spawnSync(executable ?? process.execPath, executable ? args : [cli, ...args], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-collection-shapes-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'main.tf'), `
variable "value" { default = "one" }
resource "terraform_data" "x" {
  count = 2
  input = sensitive(var.value)
}
resource "terraform_data" "y" {
  for_each = toset(["a", "b"])
  input = terraform_data.x[0].output
}
module "child" {
  source = "./child"
  for_each = toset(["a", "b"])
  value = terraform_data.x[0].output
}
resource "terraform_data" "z" { input = module.child["a"].value }
output "all" {
  value = terraform_data.x
  sensitive = true
}
output "ys" { value = terraform_data.y }
output "children" { value = module.child }
output "plain" { value = terraform_data.x[0].output }
`);
  writeFileSync(join(directory, 'child', 'main.tf'), `
variable "value" {}
resource "terraform_data" "inner" { input = var.value }
output "value" { value = terraform_data.inner.output }
`);
  return directory;
}

test('state dependencies use configuration addresses', () => {
  assert.equal(stateDependencyAddress('module.child[true].example_item.item'), undefined);
  assert.equal(stateDependencyAddress('module.child["bad\\q"].example_item.item'), undefined);
  assert.deepEqual(stateDependencyAddresses([
    'module.parent["a"].module.child[0].data.example.item["key"]',
    'module.parent["b"].module.child[1].data.example.item[2]',
    'terraform_data.x[0]', 'terraform_data.x[1]', 'module.child["a"]',
  ]), ['module.parent.module.child.data.example.item', 'terraform_data.x']);
  assert.equal(dependencyMatchesAddress('module.parent.module.child.data.example.item',
    'module.parent["a"].module.child[0].data.example.item["key"]'), true);
  assert.equal(dependencyMatchesAddress('terraform_data.x', 'terraform_data.xy[0]'), false);
});

test('resource and module collections retain Terraform types after apply', (t) => {
  const directory = fixture(t);
  run(directory, ['init']);
  run(directory, ['apply', '-auto-approve']);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.outputs.all.type[0], 'tuple');
  assert.equal(state.outputs.ys.type[0], 'object');
  assert.equal(state.outputs.children.type[0], 'object');
  assert.equal(state.outputs.plain.sensitive, false);
  assert.equal(state.outputs.all.type[1][0][1].store[0], 'object');
  for (const resource of state.resources) {
    for (const instance of resource.instances) {
      for (const dependency of instance.dependencies ?? []) assert.doesNotMatch(dependency, /\[/);
    }
  }
  run(directory, ['plan', '-detailed-exitcode']);
  if (reference) {
    run(directory, ['plan', '-detailed-exitcode'], reference);
    run(directory, ['show', '-json'], reference);
  }
});

test('planned collection output types and sensitivity match Terraform', { skip: !reference }, (t) => {
  const directory = fixture(t);
  run(directory, ['init']);
  run(directory, ['apply', '-auto-approve']);
  const plans = [undefined, reference].map((executable) => {
    run(directory, ['plan', '-out=plan', '-var=value=two'], executable);
    return JSON.parse(run(directory, ['show', '-json', 'plan'], executable));
  });
  for (const name of ['all', 'ys', 'children', 'plain']) {
    assert.deepEqual(plans[0].output_changes[name], plans[1].output_changes[name], name);
    assert.deepEqual(plans[0].planned_values.outputs?.[name], plans[1].planned_values.outputs?.[name], name);
  }
});
