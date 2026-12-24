import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deposeStateInstance,
  removeDeposedStateInstance,
  updateStateInstanceDependencies,
  updateStateInstanceLifecycles,
} from '../dist/state/instance-lifecycle.js';
import { parseStateFile } from '../dist/state/statefile.js';

function state({ lineage = 'instance-lifecycle-coverage', onlyDeposed = false } = {}) {
  const parsed = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 3,
    ...(lineage !== undefined ? { lineage } : {}),
    outputs: {},
    resources: [{
      mode: 'managed',
      type: 'example_item',
      name: 'item',
      provider: 'provider["registry.terraform.io/example/example"]',
      instances: onlyDeposed ? [
        { schema_version: 0, index_key: 'east', deposed: 'old-object', attributes: { id: 'old' }, dependencies: [] },
      ] : [
        { schema_version: 0, create_before_destroy: true, attributes: { id: 'current' }, dependencies: ['terraform_data.seed'] },
        { schema_version: 0, index_key: 'east', deposed: 'old-object', attributes: { id: 'old' }, dependencies: [] },
      ],
    }],
  }));
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.state);
  return parsed.state;
}

test('deposes and removes only current or selected deposed instances', () => {
  const initial = state();
  const absent = 'example_item.missing';
  assert.throws(() => deposeStateInstance(initial, absent), /Current state instance/u);
  assert.throws(() => removeDeposedStateInstance(initial, 'example_item.item', 'missing'), /Deposed state instance/u);

  const deposed = deposeStateInstance(initial, 'example_item.item');
  assert.match(deposed.key, /^[0-9a-f]{8}$/u);
  const withDeposed = parseStateFile(deposed.source).state;
  assert.ok(withDeposed);
  assert.ok(withDeposed.resources[0]?.instances.some((instance) => instance.deposed === deposed.key));

  const removed = parseStateFile(removeDeposedStateInstance(withDeposed, 'example_item.item', deposed.key)).state;
  assert.ok(removed);
  assert.equal(removed.resources[0]?.instances.some((instance) => instance.deposed === deposed.key), false);

  const onlyDeposed = state({ onlyDeposed: true });
  const removedResource = parseStateFile(removeDeposedStateInstance(onlyDeposed, 'example_item.item["east"]', 'old-object')).state;
  assert.ok(removedResource);
  assert.deepEqual(removedResource.resources, []);
});

test('updates lifecycle flags and dependencies only when desired values differ', () => {
  const initial = state();
  const address = 'example_item.item';
  const deposedAddress = 'example_item.item["east"]';
  const noChange = { address, create_before_destroy: true };
  assert.equal(updateStateInstanceLifecycles(initial, [noChange]), undefined);
  assert.equal(updateStateInstanceLifecycles(initial, [{ address: 'example_item.missing', create_before_destroy: false }]), undefined);
  assert.equal(updateStateInstanceLifecycles(initial, [{ address: deposedAddress, create_before_destroy: true }]), undefined);

  const disabled = updateStateInstanceLifecycles(initial, [{ address, create_before_destroy: false }]);
  assert.ok(disabled);
  const disabledState = parseStateFile(disabled).state;
  assert.ok(disabledState);
  assert.equal(disabledState.resources[0]?.instances[0]?.createBeforeDestroy, undefined);
  const enabled = updateStateInstanceLifecycles(disabledState, [{ address, create_before_destroy: true }]);
  assert.ok(enabled);
  assert.equal(parseStateFile(enabled).state?.resources[0]?.instances[0]?.createBeforeDestroy, true);

  const unchangedDependencies = [{ address, dependencies: ['terraform_data.seed'] }];
  assert.equal(updateStateInstanceDependencies(initial, unchangedDependencies), undefined);
  assert.equal(updateStateInstanceDependencies(initial, [{ address: 'example_item.missing', dependencies: [] }]), undefined);
  assert.equal(updateStateInstanceDependencies(initial, [{ address: deposedAddress, dependencies: ['terraform_data.seed'] }]), undefined);

  const cleared = updateStateInstanceDependencies(initial, [{ address, dependencies: [] }]);
  assert.ok(cleared);
  const clearedState = parseStateFile(cleared).state;
  assert.ok(clearedState);
  assert.deepEqual(clearedState.resources[0]?.instances[0]?.dependencies, []);
  const replaced = updateStateInstanceDependencies(clearedState, [{ address, dependencies: ['terraform_data.next'] }]);
  assert.ok(replaced);
  assert.deepEqual(parseStateFile(replaced).state?.resources[0]?.instances[0]?.dependencies, ['terraform_data.next']);

  const emptyLineage = state({ lineage: '' });
  const generatedLineage = updateStateInstanceDependencies(emptyLineage, [{ address, dependencies: [] }]);
  assert.ok(generatedLineage);
  assert.match(parseStateFile(generatedLineage).state?.lineage ?? '', /^[0-9a-f-]{36}$/u);
});
