import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { referenceProviderVersion } from './reference-provider-versions.mjs';
import { planBytes, readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';

const reference = process.env.TERRAFORM_REFERENCE;
const providers = process.env.TERRAFORM_TEST_PROVIDER_DIR;
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function fixture(t, configuration) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-native-target-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), configuration);
  const run = (args, native = false, expected = 0) => {
    const result = spawnSync(native ? reference : process.execPath, native ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };
  const state = () => JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  return { directory, run, state };
}

const configuration = `
variable "value" { default = "old" }
resource "terraform_data" "base" {
  input = var.value
  lifecycle {
    precondition {
      condition = length(var.value) > 0
      error_message = "A value is required."
    }
  }
}
resource "terraform_data" "target" { input = terraform_data.base.output }
resource "terraform_data" "other" { input = var.value }
check "other" {
  assert {
    condition = terraform_data.other.output != ""
    error_message = "A value is required."
  }
}
output "target" { value = terraform_data.target.output }
output "other" { value = terraform_data.other.output }
output "both" { value = [terraform_data.target.output, terraform_data.other.output] }
output "constant" { value = var.value }
`;

test('applies native targeted plans with dependencies, checks and preserved outputs', { skip: !reference }, (t) => {
  const { run, state } = fixture(t, configuration);
  run(['init'], true);
  run(['apply', '-auto-approve'], true);
  const before = state();
  run(['plan', '-var=value=new', '-target=terraform_data.target', '-out=saved'], true);
  run(['apply', 'saved']);
  const after = state();
  const values = Object.fromEntries(after.resources.map((resource) => [resource.name, resource.instances[0].attributes.input.value]));
  assert.deepEqual(values, { base: 'new', other: 'old', target: 'new' });
  assert.deepEqual(after.outputs.both.value, before.outputs.both.value);
  assert.equal(after.outputs.other.value, 'old');
  assert.equal(after.outputs.constant.value, 'old');
  assert.equal(after.outputs.target.value, 'new');
  assert.match(run(['apply', 'saved'], false, 1), /stale|serial|lineage/i);
});

test('applies TypeScript targeted archives with Terraform', { skip: !reference }, async (t) => {
  const { directory, run, state } = fixture(t, `
variable "value" { default = "old" }
resource "terraform_data" "base" { input = var.value }
resource "terraform_data" "target" { input = terraform_data.base.output }
resource "terraform_data" "other" { input = var.value }
output "target" { value = terraform_data.target.output }
output "other" { value = terraform_data.other.output }
output "both" { value = [terraform_data.target.output, terraform_data.other.output] }
`);
  run(['init'], true);
  run(['apply', '-auto-approve'], true);
  run(['plan', '-var=value=new', '-target=terraform_data.target', '-out=saved']);
  const archive = await readTerraformPlanArchive(readFileSync(join(directory, 'saved')));
  assert.deepEqual(planBytes(archive.message, 5).map((value) => value.toString()), ['terraform_data.target']);
  run(['apply', 'saved'], true);
  const after = state();
  const values = Object.fromEntries(after.resources.map((resource) => [resource.name, resource.instances[0].attributes.input.value]));
  assert.deepEqual(values, { base: 'new', other: 'old', target: 'new' });
  assert.equal(after.outputs.target.value, 'new');
  assert.equal(after.outputs.other.value, 'old');
  assert.deepEqual(after.outputs.both.value, ['old', 'old']);
});

test('applies native indexed module targets with provider resources', { skip: !reference || !providers || process.platform === 'win32' }, (t) => {
  const required = `terraform {\n  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }\n}\n`;
  const { directory, run, state } = fixture(t, required + `
variable "value" { default = "old" }
module "child" {
  source = "./child"
  for_each = toset(["a", "b"])
  name = each.key
  value = var.value
}
output "children" { value = { for key, child in module.child : key => child.value } }
`);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child/main.tf'), required + `
variable "name" { type = string }
variable "value" { type = string }
resource "local_file" "item" {
  filename = "\${path.root}/\${var.name}.txt"
  content = var.value
}
output "value" { value = local_file.item.content }
`);
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['apply', '-auto-approve'], true);
  run(['plan', '-var=value=new', '-target=module.child["a"]', '-out=saved'], true);
  run(['apply', 'saved']);
  assert.equal(readFileSync(join(directory, 'a.txt'), 'utf8'), 'new');
  assert.equal(readFileSync(join(directory, 'b.txt'), 'utf8'), 'old');
  assert.equal(state().outputs.children.value.a, 'new');
});

test('applies targeted destroy plans while preserving unrelated state and outputs', { skip: !reference }, (t) => {
  const { run, state } = fixture(t, `
resource "terraform_data" "base" { input = "base" }
resource "terraform_data" "target" { input = terraform_data.base.output }
resource "terraform_data" "dependent" { input = terraform_data.target.output }
resource "terraform_data" "other" { input = "other" }
output "target" { value = terraform_data.target.output }
output "other" { value = terraform_data.other.output }
`);
  run(['init'], true);
  run(['apply', '-auto-approve'], true);
  run(['plan', '-destroy', '-target=terraform_data.target', '-out=saved'], true);
  run(['apply', 'saved']);
  const after = state();
  assert.deepEqual(after.resources.map((resource) => resource.name).sort(), ['base', 'other']);
  assert.equal(after.outputs.target.value, 'base');
  assert.equal(after.outputs.other.value, 'other');
});

test('replays targeted provider data reads after their dependencies', { skip: !reference || !providers || process.platform === 'win32' }, (t) => {
  const { directory, run, state } = fixture(t, `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
variable "value" { default = "old" }
resource "local_file" "item" {
  filename = "\${path.root}/item.txt"
  content = var.value
}
data "local_file" "read" { filename = local_file.item.filename }
resource "terraform_data" "other" { input = var.value }
output "read" { value = data.local_file.read.content }
`);
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['apply', '-auto-approve'], true);
  run(['plan', '-var=value=new', '-target=data.local_file.read', '-out=saved'], true);
  run(['apply', 'saved']);
  assert.equal(readFileSync(join(directory, 'item.txt'), 'utf8'), 'new');
  assert.equal(state().outputs.read.value, 'new');
  assert.equal(state().resources.find((resource) => resource.name === 'other').instances[0].attributes.input.value, 'old');
});

test('writes indexed module target archives that Terraform can apply', { skip: !reference }, async (t) => {
  const { directory, run, state } = fixture(t, `
variable "value" { default = "old" }
module "child" {
  source = "./child"
  for_each = toset(["a", "b"])
  value = var.value
}
output "children" { value = { for key, child in module.child : key => child.value } }
`);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child/main.tf'), `
variable "value" { type = string }
resource "terraform_data" "item" { input = var.value }
output "value" { value = terraform_data.item.output }
`);
  run(['init'], true);
  run(['apply', '-auto-approve'], true);
  run(['plan', '-var=value=new', '-target=module.child["a"]', '-out=saved']);
  const archive = await readTerraformPlanArchive(readFileSync(join(directory, 'saved')));
  assert.deepEqual(planBytes(archive.message, 5).map((value) => value.toString()), ['module.child["a"]']);
  run(['apply', 'saved'], true);
  assert.deepEqual(state().outputs.children.value, { a: 'new', b: 'old' });
});

test('writes targeted archives with deferred check results', { skip: !reference }, async (t) => {
  const { directory, run, state } = fixture(t, `
variable "value" { default = "old" }
resource "terraform_data" "selected" { input = var.value }
resource "terraform_data" "other" { input = var.value }
check "selected" {
  assert {
    condition = terraform_data.selected.output != ""
    error_message = "A value is required."
  }
}
output "selected" { value = terraform_data.selected.output }
`);
  run(['init'], true);
  run(['apply', '-auto-approve'], true);
  const statePath = join(directory, 'terraform.tfstate');
  const before = readFileSync(statePath, 'utf8');
  run(['plan', '-var=value=new', '-target=terraform_data.selected', '-out=reference'], true);
  const expectedChecks = JSON.parse(run(['show', '-json', 'reference'], true)).checks;
  assert.equal(expectedChecks[0].status, 'unknown');
  run(['apply', 'reference'], true);
  const expected = state().check_results;
  writeFileSync(statePath, before);
  run(['plan', '-var=value=new', '-target=terraform_data.selected', '-out=saved']);
  await readTerraformPlanArchive(readFileSync(join(directory, 'saved')));
  assert.deepEqual(JSON.parse(run(['show', '-json', 'saved'], true)).checks, expectedChecks);
  run(['apply', 'saved'], true);
  assert.equal(state().outputs.selected.value, 'new');
  assert.deepEqual(state().check_results, expected);
});

test('writes multiple target archives with provider replacements', { skip: !reference || !providers || process.platform === 'win32' }, async (t) => {
  const { directory, run, state } = fixture(t, `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
variable "value" { default = "old" }
resource "local_file" "first" {
  filename = "\${path.root}/first.txt"
  content = var.value
}
resource "local_file" "second" {
  filename = "\${path.root}/second.txt"
  content = var.value
}
resource "local_file" "other" {
  filename = "\${path.root}/other.txt"
  content = var.value
}
output "first" { value = local_file.first.content }
output "other" { value = local_file.other.content }
`);
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['apply', '-auto-approve'], true);
  run(['plan', '-var=value=new', '-target=local_file.first', '-target=local_file.second', '-out=saved']);
  const archive = await readTerraformPlanArchive(readFileSync(join(directory, 'saved')));
  assert.deepEqual(planBytes(archive.message, 5).map((value) => value.toString()).sort(), ['local_file.first', 'local_file.second']);
  run(['apply', 'saved'], true);
  assert.equal(readFileSync(join(directory, 'first.txt'), 'utf8'), 'new');
  assert.equal(readFileSync(join(directory, 'second.txt'), 'utf8'), 'new');
  assert.equal(readFileSync(join(directory, 'other.txt'), 'utf8'), 'old');
  assert.equal(state().outputs.first.value, 'new');
  assert.equal(state().outputs.other.value, 'old');
});

test('writes targeted destroy archives with dependent resources', { skip: !reference }, async (t) => {
  const { directory, run, state } = fixture(t, `
resource "terraform_data" "base" { input = "base" }
resource "terraform_data" "target" { input = terraform_data.base.output }
resource "terraform_data" "dependent" { input = terraform_data.target.output }
resource "terraform_data" "other" { input = "other" }
output "target" { value = terraform_data.target.output }
output "other" { value = terraform_data.other.output }
`);
  run(['init'], true);
  run(['apply', '-auto-approve'], true);
  run(['plan', '-destroy', '-target=terraform_data.target', '-out=saved']);
  const archive = await readTerraformPlanArchive(readFileSync(join(directory, 'saved')));
  assert.deepEqual(planBytes(archive.message, 5).map((value) => value.toString()), ['terraform_data.target']);
  run(['apply', 'saved'], true);
  assert.deepEqual(state().resources.map((resource) => resource.name).sort(), ['base', 'other']);
  assert.equal(state().outputs.other.value, 'other');
});

test('writes targeted no-op archives that preserve unrelated state', { skip: !reference }, async (t) => {
  const { directory, run, state } = fixture(t, `
variable "value" { default = "old" }
resource "terraform_data" "selected" { input = "fixed" }
resource "terraform_data" "other" { input = var.value }
output "other" { value = terraform_data.other.output }
`);
  run(['init'], true);
  run(['apply', '-auto-approve'], true);
  run(['plan', '-var=value=new', '-target=terraform_data.selected', '-out=saved']);
  await readTerraformPlanArchive(readFileSync(join(directory, 'saved')));
  run(['apply', 'saved'], true);
  assert.equal(state().outputs.other.value, 'old');
  assert.equal(state().resources.find((resource) => resource.name === 'other').instances[0].attributes.input.value, 'old');
});

test('applies targeted refresh-only provider snapshots', { skip: !reference || !providers || process.platform === 'win32' }, (t) => {
  const { directory, run, state } = fixture(t, `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
resource "local_file" "selected" {
  filename = "\${path.root}/selected.txt"
  content = "original"
}
resource "local_file" "other" {
  filename = "\${path.root}/other.txt"
  content = "original"
}
output "selected" { value = local_file.selected.content }
output "other" { value = local_file.other.content }
`);
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['apply', '-auto-approve'], true);
  writeFileSync(join(directory, 'selected.txt'), 'changed');
  writeFileSync(join(directory, 'other.txt'), 'changed');
  run(['plan', '-refresh-only', '-target=local_file.selected', '-out=saved'], true);
  const statePath = join(directory, 'terraform.tfstate');
  const before = readFileSync(statePath, 'utf8');
  run(['apply', 'saved'], true);
  const expected = state();
  writeFileSync(statePath, before);
  run(['apply', 'saved']);
  const outputs = (snapshot) => Object.fromEntries(Object.entries(snapshot.outputs).map(([name, output]) =>
    [name, { value: output.value, type: output.type, sensitive: !!output.sensitive }]));
  assert.deepEqual(outputs(state()), outputs(expected));
  assert.deepEqual(state().resources, expected.resources);
});
