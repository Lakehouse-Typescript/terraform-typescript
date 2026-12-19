import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function run(directory, args, reference) {
  const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath, reference ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

function checkImports(t, reference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-module-import-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  mkdirSync(join(directory, '.terraform'));
  symlinkSync(join(installed, '.terraform/providers'), join(directory, '.terraform/providers'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  mkdirSync(join(directory, 'child'));
  const providers = 'terraform {\n  required_providers { random = { source = "hashicorp/random" } }\n}\n';
  writeFileSync(join(directory, 'main.tf'), providers + `
module "child" {
  source      = "./child"
  for_each    = { a = { blue = "YQ", green = "Yg" }, b = { blue = "Yw" } }
  ids         = each.value
  root_target = each.key == "a"
}
import {
  to = module.child["a"].random_id.from_root[0]
  id = "ZA"
}
`);
  writeFileSync(join(directory, 'child/main.tf'), providers + `
variable "ids" { type = map(string) }
variable "root_target" { type = bool }
resource "random_id" "item" {
  for_each    = var.ids
  byte_length = 1
}
resource "random_id" "from_root" {
  count       = var.root_target ? 1 : 0
  byte_length = 1
}
import {
  for_each = var.ids
  to       = random_id.item[each.key]
  id       = each.value
}
`);
  run(directory, ['init', '-input=false'], reference);
  run(directory, ['plan', '-out=plan'], reference);
  const changes = JSON.parse(run(directory, ['show', '-json', 'plan'], reference)).resource_changes;
  const imports = changes.filter((change) => change.change.importing);
  assert.deepEqual(imports.map((change) => [change.address, change.change.importing.id, change.change.actions]), [
    ['module.child["a"].random_id.from_root[0]', 'ZA', ['no-op']],
    ['module.child["a"].random_id.item["blue"]', 'YQ', ['no-op']],
    ['module.child["a"].random_id.item["green"]', 'Yg', ['no-op']],
    ['module.child["b"].random_id.item["blue"]', 'Yw', ['no-op']],
  ]);
  run(directory, ['apply', 'plan'], reference);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  const ids = state.resources.flatMap((resource) => resource.instances.map((instance) => instance.attributes.id));
  for (const id of ['YQ', 'Yg', 'Yw', 'ZA']) assert.ok(ids.includes(id));
  run(directory, ['plan', '-out=next'], reference);
  const next = JSON.parse(run(directory, ['show', '-json', 'next'], reference));
  assert.ok((next.resource_changes ?? []).every((change) => !change.change.importing));
  run(directory, ['plan', '-destroy', '-out=destroy'], reference);
}

test('imports child resources using each module instance scope', { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR }, (t) => checkImports(t, false));
test('child imports match Terraform', { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR || !process.env.TERRAFORM_REFERENCE }, (t) => checkImports(t, true));

function checkBuiltinImports(t, reference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-builtin-import-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'main.tf'), `
resource "terraform_data" "unchanged" {}
resource "terraform_data" "updated" { input = "ready" }
resource "terraform_data" "replaced" { triggers_replace = "ready" }
import {
  to = terraform_data.unchanged
  id = "unchanged-id"
}
import {
  to = terraform_data.updated
  id = "updated-id"
}
import {
  to = terraform_data.replaced
  id = "replaced-id"
}
module "child" {
  source   = "./child"
  for_each = toset(["a", "b"])
  id       = each.key
}
`);
  writeFileSync(join(directory, 'child/main.tf'), `
variable "id" { type = string }
resource "terraform_data" "item" {}
import {
  to = terraform_data.item
  id = var.id
}
`);
  run(directory, ['init', '-input=false'], reference);
  run(directory, ['plan', '-out=plan'], reference);
  const changes = JSON.parse(run(directory, ['show', '-json', 'plan'], reference)).resource_changes;
  const imports = new Map(changes.filter((entry) => entry.change.importing).map((entry) =>
    [entry.address, [entry.change.importing.id, entry.change.actions, entry.change.before.id]]));
  assert.deepEqual(imports.get('terraform_data.unchanged'), ['unchanged-id', ['no-op'], 'unchanged-id']);
  assert.deepEqual(imports.get('terraform_data.updated'), ['updated-id', ['update'], 'updated-id']);
  assert.deepEqual(imports.get('terraform_data.replaced'), ['replaced-id', ['delete', 'create'], 'replaced-id']);
  for (const key of ['a', 'b']) {
    assert.deepEqual(imports.get(`module.child["${key}"].terraform_data.item`), [key, ['no-op'], key]);
  }
  run(directory, ['apply', 'plan'], reference);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  const resources = state.resources.filter((resource) => resource.type === 'terraform_data');
  assert.equal(resources.find((resource) => resource.name === 'updated').instances[0].attributes.id, 'updated-id');
  assert.notEqual(resources.find((resource) => resource.name === 'replaced').instances[0].attributes.id, 'replaced-id');
  run(directory, ['plan', '-out=next'], reference);
  assert.ok(!(JSON.parse(run(directory, ['show', '-json', 'next'], reference)).resource_changes ?? [])
    .some((entry) => entry.change.importing));
}

test('imports built-in resources across module instances', (t) => checkBuiltinImports(t, false));
test('built-in imports match Terraform', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => checkBuiltinImports(t, true));
