import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { parseHcl, parseHclExpression } from '../dist/hcl/parser.js';
import { referencesInExpression } from '../dist/hcl/references.js';
import { planQueryInfrastructure, queryInfrastructureReferences } from '../dist/operations/query-infrastructure.js';
import { objectValue } from '../dist/runtime/value.js';
import { localStateLocation } from '../dist/state/local-backend.js';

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
  const resourceReference = parseHclExpression('resource.example_item.ready.id').expression;
  assert.equal(index.targetFor(resourceReference), 'example_item.ready');
});

test('plans query infrastructure without an optional data-read callback and reports invalid state', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-query-infrastructure-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'main.tf'), 'output "name" { value = "ready" }\n');
  const configuration = await loadConfiguration(directory);
  const options = {
    configuration, directory, workspace: 'default', variables: new Map(), cliVariableNames: new Set(), targets: [],
    listValues: new Map(), queryListValues: objectValue(new Map()),
  };
  const scope = await planQueryInfrastructure(options);
  assert.equal(typeof scope, 'object');

  const location = localStateLocation(directory, configuration, 'default');
  writeFileSync(location.filename, '{ invalid');
  await assert.rejects(planQueryInfrastructure(options), /Unable to read query state/);
});
