import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl, parseHclExpression } from '../dist/hcl/parser.js';
import { referencesInExpression } from '../dist/hcl/references.js';
import { queryInfrastructureReferences } from '../dist/operations/query-infrastructure.js';

test('follows nested local references to unavailable list values and handles cycles', () => {
  const parsed = parseHcl(`locals {
  first = local.second
  second = list.example.items
  loop = local.loop
}
resource "example_item" "ready" {}
list "example" "items" {}
`);
  assert.deepEqual(parsed.diagnostics, []);
  const localsBlock = parsed.body.items.find((item) => item.kind === 'block' && item.type === 'locals');
  const locals = new Map(localsBlock.body.items
    .filter((item) => item.kind === 'attribute')
    .map((item) => [item.name, item.value]));
  const references = (source) => {
    const expression = parseHclExpression(source).expression;
    assert.ok(expression);
    return referencesInExpression(expression);
  };
  const index = queryInfrastructureReferences(parsed.body.items.filter((item) => item.kind === 'block'), locals);

  assert.equal(index.usesUnavailableList(references('local.first'), new Set()), true);
  assert.equal(index.usesUnavailableList(references('local.loop'), new Set()), false);
  assert.equal(index.usesUnavailableList(references('local.first'), new Set(['example.items'])), false);
  assert.equal(index.targetFor(references('example_item.ready.id')[0]), 'example_item.ready');
});
