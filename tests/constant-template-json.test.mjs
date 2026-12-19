import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;
const values = [
  '"\\u0024{literal}"',
  '"$${literal}"',
  '"${1 + 2}"',
  '"${upper("a")}"',
  '"\\u0025{literal}"',
  '"foo"',
  '"${terraform.workspace}"',
];

function check(t, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-constant-template-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), values.map((value, index) =>
    'resource "terraform_data" "x' + index + '" { input = ' + value + ' }').join('\n'));
  const run = (args) => {
    const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  run(['init', '-no-color']);
  run(['plan', '-out=plan', '-no-color']);
  const resources = JSON.parse(run(['show', '-json', 'plan'])).configuration.root_module.resources;
  assert.deepEqual(resources.map((resource) => resource.expressions.input), [
    { constant_value: '${literal}' },
    { constant_value: '${literal}' },
    { constant_value: 3 },
    {},
    { constant_value: '%{literal}' },
    { constant_value: 'foo' },
    { references: ['terraform.workspace'] },
  ]);
}

test('reports constant template expressions in plan JSON', (t) => check(t, false));
test('constant template JSON matches Terraform', { skip: !reference }, (t) => check(t, true));
