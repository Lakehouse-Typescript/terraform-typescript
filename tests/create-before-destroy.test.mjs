import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function fixture(t, configuration) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-lifecycle-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), configuration);
  return directory;
}

function run(directory, args, status = 0, reference = false) {
  const command = reference ? process.env.TERRAFORM_REFERENCE : process.execPath;
  const result = spawnSync(command, reference ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result.stdout;
}

function state(directory) {
  return JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
}

function plan(directory, args = [], reference = false) {
  run(directory, ['plan', '-out=plan', ...args], 0, reference);
  return JSON.parse(run(directory, ['show', '-json', 'plan'], 0, reference)).resource_changes;
}

function configuration(enabled) {
  return `variable "revision" { default = "one" }
resource "terraform_data" "base" { triggers_replace = var.revision }
locals { base_id = terraform_data.base.id }
resource "terraform_data" "middle" { triggers_replace = local.base_id }
resource "terraform_data" "top" {
  triggers_replace = terraform_data.middle.id
  lifecycle { create_before_destroy = ${enabled} }
  provisioner "local-exec" {
    when = destroy
    command = "echo destroyed >> destroy.log"
  }
}`;
}

test('create before destroy propagates through dependencies and survives state updates', (t) => {
  const directory = fixture(t, configuration(true));
  run(directory, ['apply', '-auto-approve']);
  for (const resource of state(directory).resources) assert.equal(resource.instances[0].create_before_destroy, true, resource.name);
  const changes = plan(directory, ['-var=revision=two']);
  for (const name of ['base', 'middle', 'top']) {
    assert.deepEqual(changes.find((entry) => entry.address === `terraform_data.${name}`)?.change.actions, ['create', 'delete']);
  }
  run(directory, ['apply', 'plan']);
  assert.equal(state(directory).resources.flatMap((resource) => resource.instances).some((instance) => instance.deposed), false);
  assert.throws(() => readFileSync(join(directory, 'destroy.log')), { code: 'ENOENT' });
  writeFileSync(join(directory, 'main.tf'), configuration(false));
  run(directory, ['plan', '-detailed-exitcode', '-var=revision=two']);
  run(directory, ['apply', '-auto-approve', '-var=revision=two']);
  for (const resource of state(directory).resources) assert.equal(resource.instances[0].create_before_destroy, undefined, resource.name);
  for (const entry of plan(directory, ['-var=revision=three'])) {
    if (entry.change.actions.length === 2) assert.deepEqual(entry.change.actions, ['delete', 'create']);
  }
  writeFileSync(join(directory, 'main.tf'), configuration(true));
  run(directory, ['plan', '-detailed-exitcode', '-var=revision=two']);
  run(directory, ['apply', '-auto-approve', '-var=revision=two']);
  for (const resource of state(directory).resources) assert.equal(resource.instances[0].create_before_destroy, true, resource.name);
});

test('create before destroy propagates across module outputs', (t) => {
  const root = `variable "revision" { default = "one" }
module "child" {
  source = "./child"
  revision = var.revision
}
resource "terraform_data" "top" {
  triggers_replace = module.child.id
  lifecycle { create_before_destroy = true }
}`;
  const directory = fixture(t, root.slice(0, root.indexOf('resource "terraform_data" "top"')));
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child', 'main.tf'), `variable "revision" {}
resource "terraform_data" "inner" { triggers_replace = var.revision }
output "id" { value = terraform_data.inner.id }
`);
  run(directory, ['init']);
  run(directory, ['apply', '-auto-approve']);
  writeFileSync(join(directory, 'main.tf'), root);
  run(directory, ['apply', '-auto-approve']);
  for (const resource of state(directory).resources) assert.equal(resource.instances[0].create_before_destroy, true, resource.name);
  const changes = plan(directory, ['-var=revision=two']);
  for (const address of ['module.child.terraform_data.inner', 'terraform_data.top']) {
    assert.deepEqual(changes.find((entry) => entry.address === address)?.change.actions, ['create', 'delete'], address);
  }
  run(directory, ['apply', 'plan']);
});

test('resource expansion waits for declared module outputs', (t) => {
  const directory = fixture(t, `module "child" { source = "./child" }
resource "terraform_data" "copies" {
  count = length(module.child.names)
  input = count.index
}`);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child', 'main.tf'), 'output "names" { value = ["a", "b"] }\n');
  run(directory, ['init']);
  run(directory, ['apply', '-auto-approve']);
  assert.equal(state(directory).resources.find((resource) => resource.name === 'copies').instances.length, 2);
});

const failingConfiguration = `variable "revision" { default = "one" }
variable "fail" { default = false }
resource "terraform_data" "example" {
  triggers_replace = var.revision
  lifecycle { create_before_destroy = true }
  provisioner "local-exec" { command = var.fail ? "exit 1" : "true" }
}`;

test('failed creation retains the old object and the next apply cleans it up', (t) => {
  const directory = fixture(t, failingConfiguration);
  run(directory, ['apply', '-auto-approve']);
  const original = state(directory).resources[0].instances[0].attributes.id;
  run(directory, ['apply', '-auto-approve', '-var=revision=two', '-var=fail=true'], 1);
  const instances = state(directory).resources[0].instances;
  assert.equal(instances.length, 2);
  assert.equal(instances.find((instance) => instance.deposed)?.attributes.id, original);
  assert.equal(instances.find((instance) => !instance.deposed)?.status, 'tainted');
  const changes = plan(directory, ['-var=revision=two']);
  assert.equal(changes.filter((entry) => entry.deposed).length, 1);
  run(directory, ['apply', 'plan']);
  assert.equal(state(directory).resources[0].instances.length, 1);
  run(directory, ['plan', '-detailed-exitcode', '-var=revision=two']);
});

test('provider replacements retain and recover deposed state', { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR }, (t) => {
  const directory = fixture(t, `terraform {\n  required_providers { random = { source = "hashicorp/random", version = "~> 3.7" } }\n}
variable "revision" { default = "one" }
variable "fail" { default = false }
resource "random_id" "example" {
  byte_length = 4
  keepers = { version = var.revision }
  lifecycle { create_before_destroy = true }
  provisioner "local-exec" { command = var.fail ? "exit 1" : "true" }
}`);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  symlinkSync(join(installed, '.terraform'), join(directory, '.terraform'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  run(directory, ['apply', '-auto-approve']);
  const original = state(directory).resources[0].instances[0].attributes.id;
  assert.deepEqual(plan(directory, ['-var=revision=two']).find((entry) => entry.address === 'random_id.example')?.change.actions, ['create', 'delete']);
  run(directory, ['apply', '-auto-approve', '-var=revision=two', '-var=fail=true'], 1);
  const instances = state(directory).resources[0].instances;
  assert.equal(instances.find((instance) => instance.deposed)?.attributes.id, original);
  assert.equal(instances.find((instance) => !instance.deposed)?.status, 'tainted');
  const changes = plan(directory, ['-var=revision=two']);
  assert.equal(changes.filter((entry) => entry.deposed).length, 1);
  run(directory, ['apply', 'plan']);
  assert.equal(state(directory).resources[0].instances.length, 1);
  run(directory, ['plan', '-detailed-exitcode', '-var=revision=two']);
});

test('provider creation completes while the previous object still exists', { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR }, (t) => {
  const directory = fixture(t, `terraform {
  required_providers {
    local = { source = "hashicorp/local", version = "~> 2.9" }
  }
}
variable "revision" { default = "one" }
resource "local_file" "example" {
  filename = "\${path.module}/\${var.revision}.txt"
  content = var.revision
  lifecycle { create_before_destroy = true }
  provisioner "local-exec" {
    command = var.revision == "two" ? "test -f one.txt && test -f two.txt" : "true"
  }
  provisioner "local-exec" {
    when = destroy
    command = "echo destroyed >> destroy.log"
  }
}`);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  symlinkSync(join(installed, '.terraform'), join(directory, '.terraform'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  run(directory, ['apply', '-auto-approve']);
  run(directory, ['apply', '-auto-approve', '-var=revision=two']);
  assert.equal(existsSync(join(directory, 'one.txt')), false);
  assert.equal(readFileSync(join(directory, 'two.txt'), 'utf8'), 'two');
  assert.equal(existsSync(join(directory, 'destroy.log')), false);
});

test('Terraform agrees on replacement ordering and state flags', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => {
  const directory = fixture(t, configuration(true));
  run(directory, ['init', '-input=false'], 0, true);
  run(directory, ['apply', '-auto-approve'], 0, true);
  const expected = plan(directory, ['-var=revision=two'], true);
  const actual = plan(directory, ['-var=revision=two']);
  for (const entry of expected) {
    assert.deepEqual(actual.find((candidate) => candidate.address === entry.address)?.change.actions, entry.change.actions, entry.address);
  }
  writeFileSync(join(directory, 'main.tf'), configuration(false));
  run(directory, ['apply', '-auto-approve']);
  for (const resource of state(directory).resources) assert.equal(resource.instances[0].create_before_destroy, undefined);
});
