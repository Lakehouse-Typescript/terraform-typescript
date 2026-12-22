import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { referenceProviderVersion } from './reference-provider-versions.mjs';
import { isTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';

const reference = process.env.TERRAFORM_REFERENCE;
const providers = process.env.TERRAFORM_TEST_PROVIDER_DIR;
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fixtureProvider = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));

function project(t, extraEnv = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-refresh-plans-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = { ...process.env, CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1', ...extraEnv };
  delete env.TF_WORKSPACE; delete env.TF_DATA_DIR;
  const run = (args, native = false) => {
    const result = spawnSync(native ? reference : process.execPath, native ? args : [cli, ...args], {
      cwd: directory, env, encoding: 'utf8', timeout: 90000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const archive = (name) => assert.equal(isTerraformPlanArchive(readFileSync(join(directory, name))), true);
  const state = () => JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  return { directory, env, run, archive, state };
}

test('exchanges refresh-only plans with changed provider state', {
  skip: !reference || process.platform === 'win32',
}, (t) => {
  const { directory, env, run, archive, state } = project(t);
  const driftFile = join(directory, 'remote-value');
  env.TERRAFORM_TEST_REFRESH_VALUE_FILE = driftFile;
  writeFileSync(driftFile, 'original');
  const mirror = join(directory, 'mirror');
  const bin = join(mirror, 'registry.terraform.io/example/example/0.1.0',
    process.platform + '_' + (process.arch === 'x64' ? 'amd64' : process.arch));
  mkdirSync(bin, { recursive: true });
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(join(bin, 'terraform-provider-example_v0.1.0'),
    '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(fixtureProvider) + ' "$@"\n', { mode: 0o755 });
  writeFileSync(join(directory, 'main.tf'), `
terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
resource "example_item" "item" { name = "original" }
resource "terraform_data" "unchanged" { input = "kept" }
output "name" { value = example_item.item.name }
`);
  run(['init', '-plugin-dir=' + mirror], true);
  run(['apply', '-auto-approve'], true);
  writeFileSync(driftFile, 'drifted');
  run(['plan', '-refresh-only', '-out=typescript.plan']);
  archive('typescript.plan');
  const shown = JSON.parse(run(['show', '-json', 'typescript.plan'], true));
  assert.deepEqual(shown.resource_drift.find((item) => item.address === 'example_item.item').change.actions, ['update']);
  writeFileSync(driftFile, 'later');
  run(['apply', 'typescript.plan'], true);
  const name = () => state().resources.find((item) => item.type === 'example_item').instances[0].attributes.name;
  assert.equal(name(), 'drifted');
  assert.equal(state().outputs.name.value, 'drifted');
  run(['plan', '-refresh-only', '-out=native.plan'], true);
  writeFileSync(driftFile, 'latest');
  run(['apply', 'native.plan']);
  assert.equal(name(), 'later');
  assert.equal(state().outputs.name.value, 'later');
  writeFileSync(driftFile, 'later');
  run(['plan', '-refresh-only', '-out=noop.plan']);
  archive('noop.plan');
  run(['apply', 'noop.plan'], true);
  assert.equal(name(), 'later');
});

test('exchanges refresh-only deletions and data snapshots', {
  skip: !reference || !providers || process.platform === 'win32',
}, (t) => {
  const { directory, run, archive, state } = project(t);
  const input = join(directory, 'input.txt'), item = join(directory, 'item.txt');
  writeFileSync(input, 'first');
  writeFileSync(join(directory, 'main.tf'), `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
resource "local_file" "item" {
  filename = "item.txt"
  content = "planned"
}
data "local_file" "input" { filename = "input.txt" }
output "resource" { value = local_file.item.content }
output "data" { value = data.local_file.input.content }
`);
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['apply', '-auto-approve'], true);
  rmSync(item);
  writeFileSync(input, 'second');
  run(['plan', '-refresh-only', '-out=typescript.plan']);
  archive('typescript.plan');
  const shown = JSON.parse(run(['show', '-json', 'typescript.plan'], true));
  assert.deepEqual(shown.resource_drift.find((change) => change.address === 'local_file.item').change.actions, ['delete']);
  writeFileSync(input, 'third');
  run(['apply', 'typescript.plan'], true);
  assert.equal(state().outputs.data.value, 'second');
  assert.equal(state().outputs.resource.value, null);
  assert.equal(existsSync(item), false);
  run(['plan', '-refresh-only', '-out=native.plan'], true);
  writeFileSync(input, 'fourth');
  run(['apply', 'native.plan']);
  assert.equal(state().outputs.data.value, 'third');
  assert.equal(existsSync(item), false);
});
