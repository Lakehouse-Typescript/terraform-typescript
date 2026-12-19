import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

function run(directory, args, useReference, status = 0) {
  const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result.stdout;
}

function typedNull(t, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-dynamic-null-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = join(directory, 'main.tf');
  writeFileSync(config, `
resource "terraform_data" "example" {
  input = tonumber(null)
  triggers_replace = tostring(null)
}
`);
  run(directory, ['init', '-no-color'], useReference);
  run(directory, ['apply', '-auto-approve', '-no-color'], useReference);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  const attributes = state.resources[0].instances[0].attributes;
  assert.deepEqual(attributes.input, { value: null, type: 'number' });
  assert.deepEqual(attributes.triggers_replace, { value: null, type: 'string' });
  run(directory, ['plan', '-detailed-exitcode', '-no-color'], useReference);
  writeFileSync(config, `
resource "terraform_data" "example" {
  input = tonumber(null)
  triggers_replace = tonumber(null)
}
`);
  run(directory, ['plan', '-out=plan', '-detailed-exitcode', '-no-color'], useReference, 2);
  const plan = JSON.parse(run(directory, ['show', '-json', 'plan'], useReference));
  assert.deepEqual(plan.resource_changes[0].change.actions, ['update']);
  assert.equal(plan.resource_changes[0].change.after_unknown.id, true);
  assert.equal(plan.resource_changes[0].change.replace_paths, undefined);
  run(directory, ['apply', '-no-color', 'plan'], useReference);
  const updated = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'))
    .resources[0].instances[0].attributes;
  assert.notEqual(updated.id, attributes.id);
  assert.deepEqual(updated.triggers_replace, { value: null, type: 'number' });
  run(directory, ['plan', '-detailed-exitcode', '-no-color'], useReference);
}

test('preserves dynamic null types in state and replacement checks', (t) => typedNull(t, false));
test('preserves dynamic null types in state and replacement checks with Terraform', { skip: !reference }, (t) => typedNull(t, true));

function inputChanges(t, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-input-marks-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = join(directory, 'main.tf');
  const writeConfig = (updated) => writeFileSync(config, `
resource "terraform_data" "typed" { input = { a = ${updated ? 'tonumber(null)' : 'tostring(null)'} } }
resource "terraform_data" "marked" { input = ${updated ? 'sensitive("a")' : '"a"'} }
resource "terraform_data" "unmarked" { input = ${updated ? '"a"' : 'sensitive("a")'} }
resource "terraform_data" "null" { input = ${updated ? 'tonumber(null)' : 'tostring(null)'} }
`);
  writeConfig(false);
  run(directory, ['init', '-no-color'], useReference);
  run(directory, ['apply', '-auto-approve', '-no-color'], useReference);
  writeConfig(true);
  run(directory, ['plan', '-out=plan', '-detailed-exitcode', '-no-color'], useReference, 2);
  const plan = JSON.parse(run(directory, ['show', '-json', 'plan'], useReference));
  const changes = new Map(plan.resource_changes.map(({ name, change }) => [name, change]));
  for (const change of changes.values()) assert.deepEqual(change.actions, ['update']);
  assert.equal(changes.get('typed').after_unknown.output, true);
  for (const name of ['marked', 'unmarked', 'null']) {
    assert.equal(changes.get(name).after_unknown.output, undefined, name);
  }
  assert.equal(changes.get('marked').after_sensitive.input, true);
  assert.equal(changes.get('unmarked').before_sensitive.input, true);
  run(directory, ['apply', '-no-color', 'plan'], useReference);
  run(directory, ['plan', '-detailed-exitcode', '-no-color'], useReference);
}

test('plans output changes for typed inputs and preserves sensitivity', (t) => inputChanges(t, false));
test('plans output changes for typed inputs and preserves sensitivity with Terraform', { skip: !reference }, (t) => inputChanges(t, true));
