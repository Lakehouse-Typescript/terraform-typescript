import assert from 'node:assert/strict';
import test from 'node:test';
import { parseStateFile } from '../dist/state/statefile.js';

const state = (resources) => JSON.stringify({
  version: 4,
  terraform_version: '1.17.3',
  serial: 0,
  lineage: 'statefile-validation',
  outputs: {},
  resources,
});

test('reports invalid state roots, resources, instances, and schema versions', () => {
  assert.match(parseStateFile('[]').diagnostics[0].summary, /must be a JSON object/u);

  assert.match(parseStateFile(state([true])).diagnostics[0].summary, /State resource 0 must be a JSON object/u);
  assert.match(parseStateFile(state([{ mode: 'managed', type: 'example_item', name: 'item' }]))
    .diagnostics[0].summary, /missing a string mode, type, name, or provider/u);
  assert.match(parseStateFile(state([{
    mode: 'managed', type: 'example_item', name: 'item', provider: 'provider["registry.terraform.io/example/example"]', instances: {},
  }])).diagnostics[0].summary, /must be an array/u);
  assert.match(parseStateFile(state([{
    mode: 'managed', type: 'example_item', name: 'item', provider: 'provider["registry.terraform.io/example/example"]', instances: [false],
  }])).diagnostics[0].summary, /must be a JSON object/u);
  assert.match(parseStateFile(state([{
    mode: 'managed', type: 'example_item', name: 'item', provider: 'provider["registry.terraform.io/example/example"]',
    instances: [{ schema_version: 'invalid' }],
  }])).diagnostics[0].summary, /invalid schema version/u);
});
