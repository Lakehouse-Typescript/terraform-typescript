import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { buildExecutionPlanWithOutputs } from '../dist/operations/planning.js';
import { decodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';

function plan(source) {
  const parsed = parseHcl(source, 'main.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  return buildExecutionPlanWithOutputs('/tmp', 'default', '/tmp/terraform.tfstate', {
    directory: '/tmp',
    files: [{ filename: 'main.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  }, state).plan;
}

function scopeOf(operation) {
  return decodeDynamicValue({ msgpack: Buffer.from(operation.resource_scope, 'base64') }, { kind: 'dynamic' }).value;
}

test('plans retain only referenced resource values in saved scopes', () => {
  const result = plan(`
resource "terraform_data" "seed" { input = "seed" }
resource "terraform_data" "other" { input = "other" }
resource "terraform_data" "consumer" { input = resource.terraform_data.seed.output }
`);
  const consumer = result.terraform_data_operations.find((operation) => operation.resource_name === 'consumer');
  const scope = scopeOf(consumer);
  assert.deepEqual([...scope.get('resource').value.get('terraform_data').value.keys()], ['seed']);
  assert.deepEqual([...scope.get('terraform_data').value.keys()], []);
});

test('dynamic resource access retains the complete resource collection', () => {
  const result = plan(`
variable "name" { default = "seed" }
resource "terraform_data" "seed" { input = "seed" }
resource "terraform_data" "other" { input = "other" }
resource "terraform_data" "consumer" { input = terraform_data[var.name].output }
`);
  const consumer = result.terraform_data_operations.find((operation) => operation.resource_name === 'consumer');
  assert.ok(scopeOf(consumer).get('terraform_data').value.has('seed'));
});

test('saved resource scopes retain resources referenced by locals', () => {
  const result = plan(`
resource "terraform_data" "source" { input = "source" }
resource "terraform_data" "unused" { input = "unused" }
locals {
  selected = terraform_data.source.output
  forwarded = local.selected
}
resource "terraform_data" "consumer" { input = local.forwarded }
`);
  const operations = result.terraform_data_operations;
  assert.ok(operations.length > 0);
  for (const operation of operations) {
    const resources = scopeOf(operation).get('terraform_data').value;
    assert.ok(resources.has('source'), `${operation.resource_name} scope retains local source`);
    assert.ok(!resources.has('unused'), `${operation.resource_name} scope omits unrelated resource`);
  }
});

test('independent resources keep saved scope size proportional to the plan', () => {
  const source = Array.from({ length: 1000 }, (_, index) =>
    `resource "terraform_data" "item_${index}" { input = ${index} }`).join('\n');
  const operations = plan(source).terraform_data_operations;
  assert.equal(operations.length, 1000);
  const bytes = operations.reduce((total, operation) => total + operation.resource_scope.length, 0);
  assert.ok(bytes < 2_000_000, `Saved scopes consumed ${bytes} bytes`);
});
