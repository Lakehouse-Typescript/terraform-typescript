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
const fixture = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));

function project(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-drift-plans-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = { ...process.env, CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1' };
  delete env.TF_WORKSPACE; delete env.TF_DATA_DIR;
  const run = (args, native = false) => {
    const result = spawnSync(native ? reference : process.execPath, native ? args : [cli, ...args], {
      cwd: directory, env, encoding: 'utf8', timeout: 120000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const archive = (name) => assert.equal(isTerraformPlanArchive(readFileSync(join(directory, name))), true);
  const state = () => JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  const show = (name) => JSON.parse(run(['show', '-json', name], true));
  return { directory, env, run, archive, state, show };
}

test('exchanges regular plans with provider drift and no-op refreshes', {
  skip: !reference || process.platform === 'win32',
}, (t) => {
  const { directory, env, run, archive, state, show } = project(t);
  const remote = join(directory, 'remote-value');
  env.TERRAFORM_TEST_REFRESH_VALUE_FILE = remote;
  writeFileSync(remote, 'original');
  const mirror = join(directory, 'mirror');
  const bin = join(mirror, 'registry.terraform.io/example/example/0.1.0',
    process.platform + '_' + (process.arch === 'x64' ? 'amd64' : process.arch));
  mkdirSync(bin, { recursive: true });
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(join(bin, 'terraform-provider-example_v0.1.0'),
    '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(fixture) + ' "$@"\n', { mode: 0o755 });
  const config = (name, sensitive = false) => writeFileSync(join(directory, 'main.tf'), `
terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
resource "example_item" "item" { name = ${sensitive ? `sensitive("${name}")` : `"${name}"`} }
`);
  const name = () => state().resources.find((item) => item.type === 'example_item').instances[0].attributes.name;
  config('original');
  run(['init', '-plugin-dir=' + mirror], true);
  run(['apply', '-auto-approve'], true);
  writeFileSync(remote, 'drifted');
  run(['plan', '-out=typescript.plan']);
  archive('typescript.plan');
  run(['plan', '-out=native.plan'], true);
  assert.deepEqual(show('typescript.plan').resource_drift, show('native.plan').resource_drift);
  assert.deepEqual(show('typescript.plan').resource_changes, show('native.plan').resource_changes);
  writeFileSync(remote, 'later');
  run(['apply', 'typescript.plan'], true);
  assert.equal(name(), 'original');
  run(['plan', '-out=reverse.plan'], true);
  writeFileSync(remote, 'latest');
  run(['apply', 'reverse.plan']);
  assert.equal(name(), 'original');
  config('latest');
  run(['plan', '-detailed-exitcode', '-out=noop.plan']);
  archive('noop.plan');
  run(['plan', '-out=native-noop-comparison.plan'], true);
  assert.equal(show('noop.plan').applyable, show('native-noop-comparison.plan').applyable);
  assert.deepEqual(show('noop.plan').resource_drift[0].change.actions, ['update']);
  assert.deepEqual(show('noop.plan').resource_changes[0].change.actions, ['no-op']);
  run(['apply', 'noop.plan']);
  assert.equal(name(), 'latest');
  writeFileSync(remote, 'final');
  config('final');
  run(['plan', '-out=native-noop.plan'], true);
  run(['apply', 'native-noop.plan']);
  assert.equal(name(), 'final');
  writeFileSync(remote, 'secret-base');
  config('secret-base', true);
  run(['apply', '-auto-approve'], true);
  writeFileSync(remote, 'secret-drift');
  for (const mode of [[], ['-refresh-only']]) {
    run(['plan', ...mode, '-out=sensitive-ts.plan']);
    run(['plan', ...mode, '-out=sensitive-native.plan'], true);
    const actual = show('sensitive-ts.plan');
    const expected = show('sensitive-native.plan');
    assert.deepEqual(actual.resource_drift, expected.resource_drift);
    assert.deepEqual(actual.resource_changes, expected.resource_changes);
    assert.equal(actual.resource_drift[0].change.after_sensitive.name, true);
  }
});

test('exchanges regular plans that recreate resources removed during refresh', {
  skip: !reference || !providers || process.platform === 'win32',
}, (t) => {
  const { directory, run, archive, show } = project(t);
  const item = join(directory, 'item.txt');
  writeFileSync(join(directory, 'main.tf'), `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
resource "local_file" "item" {
  filename = "item.txt"
  content = "planned"
}
`);
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['apply', '-auto-approve'], true);
  rmSync(item);
  run(['plan', '-out=typescript.plan']);
  archive('typescript.plan');
  assert.deepEqual(show('typescript.plan').resource_drift[0].change.actions, ['delete']);
  assert.deepEqual(show('typescript.plan').resource_changes[0].change.actions, ['create']);
  run(['apply', 'typescript.plan'], true);
  assert.equal(readFileSync(item, 'utf8'), 'planned');
  rmSync(item);
  run(['plan', '-out=native.plan'], true);
  run(['apply', 'native.plan']);
  assert.equal(existsSync(item), true);
  assert.equal(readFileSync(item, 'utf8'), 'planned');
});
