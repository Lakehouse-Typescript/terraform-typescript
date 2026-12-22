import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parseHcl, parseHclExpression } from '../dist/hcl/parser.js';
import { resourceScopeReferences, selectResourceScope } from '../dist/operations/resource-scope.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import { numberValue, objectValue, tupleValue } from '../dist/runtime/value.js';

function scope() {
  const instances = [0, 1, 2].map((value) => objectValue(new Map([['output', numberValue(BigInt(value))]])));
  return {
    count: objectValue(new Map([['index', numberValue(2n)]])),
    terraform_data: objectValue(new Map([['r', tupleValue(instances)]])),
  };
}

function references(source) {
  const parsed = parseHcl(`resource "terraform_data" "d" { input = ${source} }`, 'scope.tf');
  assert.deepEqual(parsed.diagnostics, []);
  return resourceScopeReferences(parsed.body.items[0]);
}

test('saves the selected count instance and retains full collections when referenced', () => {
  const original = scope();
  const expression = 'terraform_data.r[count.index].output';
  const selected = selectResourceScope(original, references(expression));
  const parsed = parseHclExpression(expression);
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(evaluateExpression(parsed.expression, { scope: selected }), evaluateExpression(parsed.expression, { scope: original }));
  const instances = selected.terraform_data.value.get('r');
  assert.equal(instances.type.kind, 'object');
  assert.deepEqual([...instances.value.keys()], ['2']);
  const full = selectResourceScope(original, references(`[${expression}, length(terraform_data.r)]`));
  assert.equal(full.terraform_data.value.get('r').type.kind, 'tuple');
  const dynamic = selectResourceScope(original, references('terraform_data.r[count.index - 1].output'));
  assert.equal(dynamic.terraform_data.value.get('r').type.kind, 'tuple');
  const root = selectResourceScope(original, references(`[${expression}, values(terraform_data)]`));
  assert.equal(root.terraform_data.value.get('r').type.kind, 'tuple');
});

test('applies a saved plan with indexed dependencies', () => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-indexed-scope-'));
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const run = (args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: directory, encoding: 'utf8', timeout: 60_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  try {
    writeFileSync(join(directory, 'main.tf'), `
resource "terraform_data" "r" {
  count = 3
  input = count.index
}
resource "terraform_data" "d" {
  count = 3
  input = terraform_data.r[count.index].output + 1
}
output "values" { value = [for item in terraform_data.d : item.output] }
`);
    run(['plan', '-no-color', '-out=plan']);
    run(['apply', '-no-color', 'plan']);
    const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
    assert.deepEqual(state.resources.find((resource) => resource.name === 'd').instances
      .sort((a, b) => a.index_key - b.index_key).map((instance) => instance.attributes.output.value), [1, 2, 3]);
    assert.deepEqual(state.outputs.values.value, [1, 2, 3]);
    const configuration = readFileSync(join(directory, 'main.tf'), 'utf8').replace('input = count.index\n', 'input = count.index + 10\n');
    writeFileSync(join(directory, 'main.tf'), configuration);
    run(['plan', '-no-color', '-out=updated']);
    run(['apply', '-no-color', 'updated']);
    const updated = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
    assert.deepEqual(updated.resources.find((resource) => resource.name === 'd').instances
      .sort((a, b) => a.index_key - b.index_key).map((instance) => instance.attributes.output.value), [11, 12, 13]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
