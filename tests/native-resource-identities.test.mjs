import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const reference = process.env.TERRAFORM_REFERENCE;
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));

function project(t, config) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-identities-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const mirror = join(directory, 'mirror');
  const platform = `${process.platform}_${process.arch === 'x64' ? 'amd64' : process.arch}`;
  const bin = join(mirror, 'registry.terraform.io/example/example/0.1.0', platform);
  mkdirSync(bin, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  writeFileSync(join(bin, 'terraform-provider-example_v0.1.0'),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(fixture)}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(directory, 'main.tf'), `
terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
${config}`);
  const trace = join(directory, 'trace.jsonl');
  const run = (args, native = false, extraEnv = {}) => {
    const result = spawnSync(native ? reference : process.execPath, native ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1', TF_IDENTITY_FIXTURE_TRACE: trace, ...extraEnv },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  run(['init', '-plugin-dir=' + mirror], true);
  const state = () => JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  const calls = () => readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
  return { directory, run, state, calls };
}

test('upgrades stored identities when the provider schema changes',
  { skip: !reference || process.platform === 'win32' }, (t) => {
    const { run, state, calls } = project(t, 'resource "example_item" "item" { name = "one" }');
    run(['apply', '-auto-approve']);
    run(['apply', '-auto-approve'], false, { TF_IDENTITY_FIXTURE_VERSION: '1' });
    const instance = state().resources[0].instances[0];
    assert.equal(instance.identity_schema_version, 1);
    assert.deepEqual(instance.identity, { id: 'id-one' });
    assert.ok(calls().some((call) => call.event === 'upgrade_identity'));
    run(['plan'], true, { TF_IDENTITY_FIXTURE_VERSION: '1' });
  });

for (const native of [false, true]) {
  test(`preserves resource identities through ${native ? 'Terraform' : 'TypeScript'} lifecycle`,
    { skip: !reference || process.platform === 'win32' }, (t) => {
      const { run, state, calls } = project(t, `
variable "name" { default = "one" }
resource "example_item" "item" { name = var.name }
`);
      run(['apply', '-auto-approve'], native);
      const instance = () => state().resources[0].instances[0];
      assert.deepEqual(instance().identity, { id: 'id-one' });
      run(['plan', '-out=noop'], !native);
      run(['apply', 'noop'], !native);
      run(['plan', '-out=update', '-var=name=two'], native);
      const update = JSON.parse(run(['show', '-json', 'update'], true)).resource_changes[0].change;
      assert.deepEqual(update.before_identity, { id: 'id-one' });
      assert.deepEqual(update.after_identity, { id: 'id-one' });
      const rendered = JSON.parse(run(['show', '-json', 'update'])).resource_changes[0].change;
      assert.deepEqual(rendered.before_identity, update.before_identity);
      assert.deepEqual(rendered.after_identity, update.after_identity);
      run(['apply', 'update'], !native);
      assert.deepEqual(instance().identity, { id: 'id-one' });
      run(['plan', '-destroy', '-out=destroy', '-var=name=two'], native);
      run(['apply', 'destroy'], !native);
      assert.equal(state().resources.length, 0);
      assert.ok(calls().some((call) => call.event === 'read' && call.identity?.id === 'id-one'));
      assert.ok(calls().some((call) => call.event === 'plan' && call.identity?.id === 'id-one'));
    });
}

for (const native of [false, true]) {
  test(`applies an imported resource update from a ${native ? 'Terraform' : 'TypeScript'} identity plan`,
    { skip: !reference || process.platform === 'win32' }, (t) => {
      const { run, state } = project(t, `
resource "example_item" "item" { name = "two" }
import {
  to = example_item.item
  identity = { id = "id-one" }
}
`);
      run(['plan', '-out=import'], native);
      const change = JSON.parse(run(['show', '-json', 'import'], true)).resource_changes[0].change;
      assert.deepEqual(change.actions, ['update']);
      assert.deepEqual(change.importing, { identity: { id: 'id-one' } });
      run(['apply', 'import'], !native);
      const instance = state().resources[0].instances[0];
      assert.deepEqual(instance.identity, { id: 'id-one' });
      assert.equal(instance.attributes.name, 'two');
    });
}

for (const native of [false, true]) {
  test(`imports an identity through a ${native ? 'Terraform' : 'TypeScript'} saved plan`,
    { skip: !reference || process.platform === 'win32' }, (t) => {
      const { run, state, calls } = project(t, `
resource "example_item" "item" { name = "one" }
import {
  to = example_item.item
  identity = { id = "id-one" }
}
`);
      run(['plan', '-out=import'], native);
      const change = JSON.parse(run(['show', '-json', 'import'], true)).resource_changes[0].change;
      assert.deepEqual(change.importing, { identity: { id: 'id-one' } });
      assert.deepEqual(JSON.parse(run(['show', '-json', 'import'])).resource_changes[0].change.importing, change.importing);
      run(['apply', 'import'], !native);
      assert.deepEqual(state().resources[0].instances[0].identity, { id: 'id-one' });
      assert.ok(calls().some((call) => call.event === 'import' && call.identity?.id === 'id-one'));
    });
}
