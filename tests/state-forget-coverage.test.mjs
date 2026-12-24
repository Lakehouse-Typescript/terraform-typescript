import assert from 'node:assert/strict';
import test from 'node:test';
import { forgetStateAddresses } from '../dist/state/forget.js';
import { parseStateFile } from '../dist/state/statefile.js';

function state(lineage = 'state-forget-coverage') {
  const parsed = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 2,
    lineage,
    outputs: {},
    resources: [{
      mode: 'managed',
      type: 'example_item',
      name: 'items',
      each: 'list',
      provider: 'provider["registry.terraform.io/example/example"]',
      instances: [
        { index_key: 0, schema_version: 0, attributes: { id: 'zero' }, dependencies: [] },
        { index_key: 1, schema_version: 0, attributes: { id: 'one' }, dependencies: [] },
      ],
    }],
  }));
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.state);
  return parsed.state;
}

test('forgets selected state instances and retains unrelated instances', () => {
  const initial = state();
  const untouched = forgetStateAddresses(initial, ['example_item.other']);
  assert.deepEqual(untouched.addresses, []);
  const untouchedState = parseStateFile(untouched.source).state;
  assert.ok(untouchedState);
  assert.equal(untouchedState.serial, initial.serial);
  assert.equal(untouchedState.resources[0]?.instances.length, 2);

  const partial = forgetStateAddresses(initial, ['example_item.items[0]']);
  assert.deepEqual(partial.addresses, ['example_item.items[0]']);
  const partialState = parseStateFile(partial.source).state;
  assert.ok(partialState);
  assert.deepEqual(partialState.resources[0]?.instances.map((instance) => instance.attributes?.kind), ['object']);
  assert.deepEqual(partialState.resources[0]?.instances.map((instance) => instance.indexKey?.raw), ['1']);

  const all = forgetStateAddresses(initial, ['example_item.items[0]', 'example_item.items[1]']);
  assert.deepEqual(all.addresses, ['example_item.items[0]', 'example_item.items[1]']);
  assert.deepEqual(parseStateFile(all.source).state?.resources, []);
});

test('creates a lineage when forgetting state with an empty lineage', () => {
  const result = forgetStateAddresses(state(''), ['example_item.items[0]']);
  const updated = parseStateFile(result.source).state;
  assert.ok(updated);
  assert.match(updated.lineage, /^[0-9a-f-]{36}$/u);
});
