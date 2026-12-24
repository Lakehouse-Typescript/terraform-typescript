import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareStateResourceAddresses,
  isInstanceMove,
  moveStateAddress,
  moveStateAddressWithTransform,
  normalizeStateAddress,
  stateAddressDetails,
  stateAddressExists,
  stateMoveSourceExists,
  stateMoveSourceMatches,
} from '../dist/state/move.js';
import { parseStateFile } from '../dist/state/statefile.js';
import { moveStateModuleAddress } from '../dist/state/module-move.js';

const provider = 'provider["registry.terraform.io/example/test"]';

function instance(indexKey, overrides = {}) {
  return {
    schema_version: 0,
    attributes: { id: 'one' },
    private: '',
    dependencies: [],
    ...(indexKey === undefined ? {} : { index_key: indexKey }),
    ...overrides,
  };
}

function resource(name, overrides = {}) {
  return {
    mode: 'managed',
    type: 'test_item',
    name,
    provider,
    instances: [instance(undefined)],
    ...overrides,
  };
}

function state(resources = [], lineage = 'lineage') {
  const parsed = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.9.0',
    serial: 3,
    lineage,
    outputs: {},
    resources,
  }));
  assert.ok(parsed.state, parsed.diagnostics.map((diagnostic) => diagnostic.summary).join('\n'));
  return parsed.state;
}

test('normalizes resource addresses and checks source membership', () => {
  const current = state([resource('old')]);
  assert.equal(normalizeStateAddress('module.child.test_item.old[0]'), 'module.child.test_item.old[0]');
  assert.deepEqual(stateAddressDetails('module.child.data.test_lookup.value["west"]'), {
    module: 'module.child', mode: 'data', type: 'test_lookup', name: 'value',
    indexKey: { kind: 'string', value: 'west' },
  });
  assert.equal(compareStateResourceAddresses('test_item.old[1]', 'test_item.old[2]'), -1);
  assert.equal(stateAddressExists(current, 'test_item.old'), true);
  assert.equal(stateAddressExists(current, 'test_item.missing'), false);
  assert.equal(isInstanceMove('test_item.old', 'test_item.new[0]'), true);
  assert.equal(isInstanceMove('test_item.old', 'test_item.new'), false);
  assert.equal(stateMoveSourceMatches('test_item.old[0]', 'test_item.new[0]', 'test_item.old[0]'), true);
  assert.equal(stateMoveSourceMatches('test_item.old[0]', 'test_item.new[0]', 'test_item.old[1]'), false);
  assert.equal(stateMoveSourceExists(current, 'test_item.old', 'test_item.new'), true);
  assert.equal(stateMoveSourceExists(current, 'test_item.missing', 'test_item.new'), false);
  assert.throws(() => stateAddressDetails('module.!bad.test_item.old'), /Invalid module address/);
  assert.throws(() => stateAddressDetails('!bad.old'), /Invalid resource address/);
  assert.throws(() => stateAddressDetails('test_item.'), /Invalid resource address/);
  assert.throws(() => stateAddressDetails('test_item.!bad'), /Invalid resource address/);
  assert.throws(() => stateAddressDetails('test_item.old[not-json]'), /Invalid string instance key/);
});

test('moves state instances while checking address and destination conflicts', () => {
  const current = state([resource('old')], '');
  const moved = moveStateAddress(current, 'test_item.old', 'test_item.new');
  const parsed = parseStateFile(moved.source);
  assert.ok(parsed.state);
  assert.equal(parsed.state.resources[0].name, 'new');
  assert.ok(parsed.state.lineage);
  assert.throws(() => moveStateAddress(current, 'test_item.old', 'data.test_item.new'), /same resource mode/);
  assert.throws(() => moveStateAddress(current, 'test_item.old', 'test_other.new'), /same resource type/);
  assert.throws(() => moveStateAddress(current, 'test_item.old', 'test_item.old'), /different/);
  assert.throws(() => moveStateAddress(state(), 'test_item.old', 'test_item.new'), /No resource instances/);
  assert.throws(() => moveStateAddress(state([resource('old'), resource('old')]), 'test_item.old', 'test_item.new'), /more than one state resource/);
  assert.throws(() => moveStateAddress(state([resource('old'), resource('new')]), 'test_item.old', 'test_item.new'), /already present in state/);

  const indexed = state([resource('old', { each: 'list', instances: [instance(0), instance(1)] })]);
  assert.throws(() => moveStateAddress(indexed, 'test_item.old', 'test_item.new[0]'), /maps multiple source instances/);
  assert.throws(() => moveStateAddress(state([resource('old', {
    module: 'module.child',
    provider: 'module.child.provider["registry.terraform.io/example/test"]',
  })]), 'module.child.test_item.old', 'test_item.new'), /different module/);
});

test('checks provider and instance modes when moving into existing resource groups', () => {
  const source = resource('old');
  const wrongProvider = resource('new', { instances: [], provider: 'provider["registry.terraform.io/other/test"]' });
  assert.throws(() => moveStateAddress(state([source, wrongProvider]), 'test_item.old', 'test_item.new'), /different provider configuration/);

  const indexedSource = resource('old', { each: 'list', instances: [instance(0)] });
  const mapDestination = resource('new', { each: 'map', instances: [] });
  assert.throws(() => moveStateAddress(state([indexedSource, mapDestination]), 'test_item.old[0]', 'test_item.new[1]'), /different instance mode/);

  const listDestination = resource('new', { each: 'list', instances: [] });
  assert.throws(() => moveStateAddress(state([source, listDestination]), 'test_item.old', 'test_item.new'), /requires an instance key/);

  const existingUnkeyed = resource('new');
  assert.throws(() => moveStateAddress(state([indexedSource, existingUnkeyed]), 'test_item.old[0]', 'test_item.new[0]'), /single unkeyed instance/);
});

test('retains remaining source instances and unrelated resource groups', () => {
  const current = state([
    resource('old', { each: 'list', instances: [instance(0), instance(1)] }),
    resource('untouched'),
  ]);
  const moved = moveStateAddress(current, 'test_item.old[0]', 'test_item.new[0]');
  const parsed = parseStateFile(moved.source);
  assert.ok(parsed.state);
  assert.deepEqual(moved.moves, [{ from: 'test_item.old[0]', to: 'test_item.new[0]' }]);
  assert.deepEqual(parsed.state.resources.map(({ name, instances }) => [name, instances.map((item) =>
    item.indexKey?.kind === 'number' ? Number(item.indexKey.raw) : item.indexKey?.value)]), [
    ['old', [1]], ['untouched', [undefined]], ['new', [0]],
  ]);

  assert.throws(() => moveStateAddress(
    state([resource('old', { each: 'list', instances: [instance(0), instance(1)] })]),
    'test_item.old',
    'test_item.new[0]',
  ), /maps multiple source instances/);
});

test('validates provider state transformation modes and destination conflicts', () => {
  const current = state([resource('old')]);
  assert.throws(() => moveStateAddressWithTransform(current, 'data.test_item.old', 'test_other.new', provider, (item) => item.raw), /only managed resources/);
  assert.throws(() => moveStateAddressWithTransform(current, 'test_item.old', 'test_item.new', provider, (item) => item.raw), /different source and destination resource types/);
  assert.throws(() => moveStateAddressWithTransform(current, 'test_item.old', 'test_item.old', provider, (item) => item.raw), /different/);
  assert.throws(() => moveStateAddressWithTransform(state([resource('old'), resource('old')]), 'test_item.old', 'test_new.new', provider,
    (item) => item.raw), /more than one state resource/);
  assert.throws(() => moveStateAddressWithTransform(state([resource('old'), resource('new', { type: 'test_new' })]), 'test_item.old', 'test_new.new', provider,
    (item) => item.raw), /already present in state/);
});

test('moves transformed state into an existing compatible resource group', () => {
  const current = state([
    resource('old'),
    resource('new', { type: 'test_new', instances: [] }),
  ]);
  const moved = moveStateAddressWithTransform(
    current,
    'test_item.old',
    'test_new.new',
    provider,
    (item) => item.raw,
  );
  const parsed = parseStateFile(moved.source);
  assert.ok(parsed.state);
  assert.equal(parsed.state.resources.length, 1);
  assert.equal(parsed.state.resources[0].type, 'test_new');
  assert.equal(parsed.state.resources[0].instances.length, 1);
  assert.deepEqual(moved.moves, [{ from: 'test_item.old', to: 'test_new.new' }]);
});

test('validates provider and instance modes for transformed destination groups', () => {
  const source = resource('old');
  const otherProvider = resource('new', {
    type: 'test_new',
    provider: 'provider["registry.terraform.io/other/test"]',
    instances: [],
  });
  assert.throws(() => moveStateAddressWithTransform(
    state([source, otherProvider]), 'test_item.old', 'test_new.new', provider, (item) => item.raw,
  ), /different provider configuration/);

  const indexedSource = resource('old', { each: 'list', instances: [instance(0)] });
  const mapDestination = resource('new', { type: 'test_new', each: 'map', instances: [] });
  assert.throws(() => moveStateAddressWithTransform(
    state([indexedSource, mapDestination]), 'test_item.old[0]', 'test_new.new[0]', provider, (item) => item.raw,
  ), /different instance mode/);

  const listDestination = resource('new', { type: 'test_new', each: 'list', instances: [instance(0)] });
  assert.throws(() => moveStateAddressWithTransform(
    state([source, listDestination]), 'test_item.old', 'test_new.new', provider, (item) => item.raw,
  ), /requires an instance key/);
});

test('rejects moving a module into one of its own descendants', () => {
  assert.throws(() => moveStateModuleAddress(state(), 'module.parent', 'module.parent.module.child'), /cannot be moved into itself/);
});

test('covers address parsing, ordering, and indexed membership boundaries', () => {
  const current = state([resource('old')]);

  assert.equal(stateAddressExists(current, 'test_item.old[0]'), false);
  assert.throws(() => stateAddressDetails('test_item.old[0'), /Invalid resource address/);
  assert.throws(() => stateAddressDetails('test_item.old[9007199254740992]'), /too large/);
  assert.throws(() => stateAddressDetails('test_item.old[1]tail'), /Invalid resource instance address/);
  assert.throws(() => stateAddressDetails('test_item.old[true]'), /must be a string or a whole number/);
  assert.throws(() => stateAddressDetails('test_item.old]'), /Invalid resource address/);
  assert.throws(() => stateAddressDetails('test_item..old'), /Invalid resource address/);
  assert.equal(normalizeStateAddress('test_item.old["say \\\"hi\\\""]'), 'test_item.old["say \\\"hi\\\""]');

  assert.ok(compareStateResourceAddresses('data.test_item.item', 'test_item.item') < 0);
  assert.ok(compareStateResourceAddresses('test_item.item', 'data.test_item.item') > 0);
  assert.ok(compareStateResourceAddresses('test_item.item[0]', 'test_item.item["0"]') < 0);
  assert.ok(compareStateResourceAddresses('test_item.item["0"]', 'test_item.item[0]') > 0);
});

test('moves string-keyed resources and rejects mixed or mismatched instance modes', () => {
  const mapState = state([resource('old', { each: 'map', instances: [instance('west'), instance('east')] })]);
  const moved = moveStateAddress(mapState, 'test_item.old', 'test_item.new');
  const parsed = parseStateFile(moved.source);
  assert.ok(parsed.state);
  assert.equal(parsed.state.resources[0].eachMode, 'map');
  assert.deepEqual(parsed.state.resources[0].instances.map((item) => item.indexKey?.value).sort(), ['east', 'west']);

  assert.throws(() => moveStateAddress(
    state([resource('old', { each: 'list', instances: [instance(0), instance(1)] })]),
    'test_item.old',
    'test_item.new[2]',
  ), /maps multiple source instances/);
  assert.throws(() => moveStateAddress(
    state([resource('old', { each: 'map', instances: [instance('west'), instance(0)] })]),
    'test_item.old',
    'test_item.new',
  ), /incompatible numeric and string keys/);
  assert.throws(() => moveStateAddress(
    state([resource('old', { each: 'list', instances: [instance(0)] })]),
    'test_item.old',
    'test_item.new["west"]',
  ), /do not match the source instance mode/);

  const unindexedRepeated = moveStateAddress(
    state([resource('old', { each: 'list', instances: [instance(undefined)] })]),
    'test_item.old',
    'test_item.new',
  );
  assert.deepEqual(unindexedRepeated.moves, [{ from: 'test_item.old', to: 'test_item.new' }]);

});

test('allows mixed destination instances when requested and retains the remaining source group', () => {
  const mixed = moveStateAddress(
    state([resource('old'), resource('new', { each: 'list', instances: [instance(0)] })]),
    'test_item.old',
    'test_item.new',
    { allowMixedInstanceModes: true },
  );
  const mixedState = parseStateFile(mixed.source);
  assert.ok(mixedState.state);
  assert.equal(mixedState.state.resources[0].eachMode, undefined);
  assert.deepEqual(mixedState.state.resources[0].instances.map((item) =>
    item.indexKey?.kind === 'number' ? Number(item.indexKey.raw) : item.indexKey?.value).sort(), [0, undefined].sort());

  const partial = moveStateAddress(
    state([resource('old', { each: 'list', instances: [instance(0), instance(1)] })]),
    'test_item.old[0]',
    'test_item.new[0]',
  );
  const partialState = parseStateFile(partial.source);
  assert.ok(partialState.state);
  assert.deepEqual(partialState.state.resources.map((item) => [item.name, item.instances.length]), [['old', 1], ['new', 1]]);

  const dataMove = moveStateAddress(
    state([resource('old', { mode: 'data' }), resource('new', { mode: 'data', instances: [] })]),
    'data.test_item.old',
    'data.test_item.new',
  );
  const dataState = parseStateFile(dataMove.source);
  assert.ok(dataState.state);
  assert.equal(dataState.state.resources[0].mode, 'data');
});

test('covers provider-transformed state move failures and successful edge cases', () => {
  assert.throws(() => moveStateAddressWithTransform(state(), 'test_item.old', 'test_new.old', provider, (item) => item.raw), /No resource instances/);
  assert.throws(() => moveStateAddressWithTransform(
    state([resource('old', { each: 'list', instances: [instance(0), instance(1)] })]),
    'test_item.old',
    'test_new.new[2]',
    provider,
    (item) => item.raw,
  ), /maps multiple source instances/);

  const partial = moveStateAddressWithTransform(
    state([resource('old', { each: 'list', instances: [instance(0), instance(1)] })], ''),
    'test_item.old[0]',
    'test_new.new[0]',
    provider,
    (item) => item.raw,
  );
  const partialState = parseStateFile(partial.source);
  assert.ok(partialState.state);
  assert.deepEqual(partialState.state.resources.map((item) => [item.type, item.instances.length]), [['test_item', 1], ['test_new', 1]]);
  assert.ok(partialState.state.lineage);

  const wholeMap = moveStateAddressWithTransform(
    state([resource('old', { each: 'map', instances: [instance('west')] })]),
    'test_item.old',
    'test_new.new',
    provider,
    (item) => item.raw,
  );
  assert.deepEqual(wholeMap.moves, [{ from: 'test_item.old["west"]', to: 'test_new.new["west"]' }]);

  let transforms = 0;
  const deposed = moveStateAddressWithTransform(
    state([resource('old', { instances: [instance(undefined, { deposed: 'old-instance' })] })]),
    'test_item.old',
    'test_new.new',
    provider,
    (item) => { transforms += 1; return item.raw; },
  );
  const deposedState = parseStateFile(deposed.source);
  assert.ok(deposedState.state);
  assert.equal(transforms, 0);
  assert.equal(deposedState.state.resources[0].instances[0].deposed, 'old-instance');

  assert.throws(() => moveStateAddressWithTransform(
    state([
      resource('old', { each: 'list', instances: [instance(0)] }),
      resource('new', { type: 'test_new', instances: [instance(undefined)] }),
    ]),
    'test_item.old[0]',
    'test_new.new[0]',
    provider,
    (item) => item.raw,
  ), /single unkeyed instance/);
});
