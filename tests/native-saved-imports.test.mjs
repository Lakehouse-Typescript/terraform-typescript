import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { referenceProviderVersion } from './reference-provider-versions.mjs';

const reference = process.env.TERRAFORM_REFERENCE;
const providers = process.env.TERRAFORM_TEST_PROVIDER_DIR;
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function fixture(t, configuration) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-native-import-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const configure = (source) => writeFileSync(join(directory, 'main.tf'), source);
  configure(configuration);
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
  return { directory, configure, run, state };
}

test('replays built-in imports with updates and saves their state', { skip: !reference }, (t) => {
  const { configure, run, state } = fixture(t, `
resource "terraform_data" "unchanged" {}
resource "terraform_data" "updated" { input = "ready" }
import {
  to = terraform_data.unchanged
  id = "unchanged-id"
}
import {
  to = terraform_data.updated
  id = "updated-id"
}
`);
  run(['init'], true);
  run(['plan', '-out=saved'], true);
  configure('invalid {');
  run(['apply', 'saved']);
  const result = state();
  const resources = Object.fromEntries(result.resources.map((resource) => [resource.name, resource.instances[0].attributes]));
  assert.equal(resources.unchanged.id, 'unchanged-id');
  assert.equal(resources.updated.id, 'updated-id');
  assert.deepEqual(resources.updated.output, { value: 'ready', type: 'string' });
  assert.ok(result.lineage && result.serial > 0);
  assert.match(run(['apply', 'saved'], false, 1), /stale|serial|lineage/i);
});

test('persists a native import with no resource changes', { skip: !reference }, (t) => {
  const { run, state } = fixture(t, `
resource "terraform_data" "item" {}
import {
  to = terraform_data.item
  id = "existing-id"
}
`);
  run(['init'], true);
  run(['plan', '-out=saved'], true);
  run(['apply', 'saved']);
  const result = state();
  assert.equal(result.resources[0].instances[0].attributes.id, 'existing-id');
  assert.ok(result.lineage && result.serial > 0);
  assert.match(run(['apply', 'saved'], false, 1), /stale|serial|lineage/i);
  run(['plan', '-detailed-exitcode'], true);
});

test('preserves existing state while replaying an import', { skip: !reference }, (t) => {
  const { configure, run, state } = fixture(t, 'resource "terraform_data" "existing" { input = "kept" }\n');
  run(['init'], true);
  run(['apply', '-auto-approve'], true);
  const before = state();
  configure(`
resource "terraform_data" "existing" { input = "kept" }
resource "terraform_data" "imported" {}
import {
  to = terraform_data.imported
  id = "imported-id"
}
`);
  run(['plan', '-out=saved'], true);
  run(['apply', 'saved']);
  const after = state();
  assert.equal(after.lineage, before.lineage);
  assert.ok(after.serial > before.serial);
  const ids = Object.fromEntries(after.resources.map((resource) => [resource.name, resource.instances[0].attributes.id]));
  assert.equal(ids.existing, before.resources[0].instances[0].attributes.id);
  assert.equal(ids.imported, 'imported-id');
  run(['plan', '-detailed-exitcode'], true);
});

test('replays provider imports in indexed modules', { skip: !reference || !providers }, (t) => {
  const required = `
terraform {
  required_providers { random = { source = "hashicorp/random", version = "${referenceProviderVersion('random')}" } }
}
`;
  const { directory, configure, run, state } = fixture(t, required + `
module "child" {
  source = "./child"
  for_each = { a = "YQ", b = "Yg" }
  id = each.value
}
resource "random_id" "replace" { byte_length = 2 }
import {
  to = random_id.replace
  id = "YQ"
}
`);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child/main.tf'), required + `
variable "id" { type = string }
resource "random_id" "item" { byte_length = 1 }
import {
  to = random_id.item
  id = var.id
}
`);
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['plan', '-out=saved'], true);
  configure('invalid {');
  run(['apply', 'saved']);
  const resources = state().resources;
  const replaced = resources.find((resource) => resource.name === 'replace').instances[0].attributes;
  assert.equal(replaced.byte_length, 2);
  assert.notEqual(replaced.id, 'YQ');
  assert.deepEqual(resources.filter((resource) => resource.module).map((resource) => [resource.module, resource.instances[0].attributes.id]).sort(), [
    ['module.child["a"]', 'YQ'], ['module.child["b"]', 'Yg'],
  ]);
});
