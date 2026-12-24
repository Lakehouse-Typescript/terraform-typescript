import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addressSegments, assertNoWriteOnlyValues, parseInstanceSegment, parseScopedAddress, removeProviderDataState,
  updateIndexedValue, updateProviderDataState, updateProviderResourceState,
} from '../dist/operations/provider-apply.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';
import {
  listValue,
  mapValue,
  nullValue,
  objectValue,
  setValue,
  stringType,
  stringValue,
  tupleValue,
  unknownValue,
} from '../dist/runtime/value.js';

function attribute(name, options = {}) {
  return {
    name,
    type: options.type ?? stringType,
    required: false,
    optional: false,
    computed: false,
    sensitive: false,
    writeOnly: options.writeOnly ?? false,
    ...(options.nestedMode ? { nestedMode: options.nestedMode } : {}),
    ...(options.nestedAttributes ? { nestedAttributes: options.nestedAttributes } : {}),
  };
}

function schema(attributes = new Map(), nestedBlocks = new Map()) {
  return { version: 0, attributes, nestedBlocks, valueType: { kind: 'dynamic' } };
}

function known(entries) {
  return objectValue(new Map(entries));
}

function secretObject(value = stringValue('secret')) {
  return known([['secret', value]]);
}

function parsedState(source = emptyStateSource()) {
  const parsed = parseStateFile(source, 'provider-apply-state.json');
  assert.ok(parsed.state, parsed.diagnostics.map((item) => item.summary).join('\n'));
  return parsed.state;
}

const secret = attribute('secret', { writeOnly: true });
const nestedAttributes = new Map([['secret', secret]]);
const rootAttribute = (mode) => attribute('nested', { nestedMode: mode, nestedAttributes });

test('provider apply ignores unknown, null, malformed, absent, and safe write-only shapes', () => {
  const root = schema(new Map([['secret', secret]]));
  assert.doesNotThrow(() => assertNoWriteOnlyValues(unknownValue(), root, 'example.item'));
  assert.doesNotThrow(() => assertNoWriteOnlyValues(nullValue(), root, 'example.item'));
  assert.doesNotThrow(() => assertNoWriteOnlyValues(stringValue('wrong root shape'), root, 'example.item'));
  assert.doesNotThrow(() => assertNoWriteOnlyValues(known([]), root, 'example.item'));
  assert.doesNotThrow(() => assertNoWriteOnlyValues(known([['secret', nullValue()]]), root, 'example.item'));
  assert.throws(() => assertNoWriteOnlyValues(known([['secret', unknownValue()]]), root, 'example.item'), /example\.item\.secret/u);
  assert.doesNotThrow(() => assertNoWriteOnlyValues(known([['secret', stringValue('safe')]]), schema(new Map([
    ['secret', attribute('secret')],
  ])), 'example.item'));
});

test('provider apply checks nested attribute values in map, object, and sequence forms', () => {
  const cases = [
    ['single', secretObject(), 'example.item.nested.secret'],
    ['list', listValue([secretObject()]), 'example.item.nested[0].secret'],
    ['set', setValue([secretObject()]), 'example.item.nested[0].secret'],
    ['tuple', tupleValue([secretObject()]), 'example.item.nested[0].secret'],
    ['map', mapValue(new Map([['east', secretObject()]])), 'example.item.nested.east.secret'],
  ];
  for (const [mode, value, path] of cases) {
    const root = schema(new Map([['nested', rootAttribute(mode)]]));
    assert.throws(() => assertNoWriteOnlyValues(known([['nested', value]]), root, 'example.item'),
      new RegExp(path.replaceAll('.', '\\.').replaceAll('[', '\\[').replaceAll(']', '\\]')));
  }

  const mappedAttributes = schema(new Map([['nested', rootAttribute('map')]]));
  assert.doesNotThrow(() => assertNoWriteOnlyValues(known([['nested', mapValue(new Map([['east', stringValue('safe')]]))]]),
    mappedAttributes, 'example.item'));
  assert.doesNotThrow(() => assertNoWriteOnlyValues(known([['nested', unknownValue()]]), mappedAttributes, 'example.item'));
  assert.doesNotThrow(() => assertNoWriteOnlyValues(known([['nested', stringValue('unexpected scalar')]]), mappedAttributes, 'example.item'));
  assert.doesNotThrow(() => assertNoWriteOnlyValues(known([['nested', listValue([stringValue('unexpected item')])]]),
    schema(new Map([['nested', rootAttribute('single')]])), 'example.item'));
  const nestedListAttribute = attribute('nested', { nestedMode: 'list', nestedAttributes });
  assert.doesNotThrow(() => assertNoWriteOnlyValues(known([['nested', listValue([unknownValue()])]]),
    schema(new Map([['nested', nestedListAttribute]])), 'example.item'));
});

test('provider apply checks nested blocks across collection and singleton modes', () => {
  const blockSchema = schema(new Map([['secret', secret]]));
  const entries = [
    ['list', listValue([secretObject()]), 'example.item.block[0].secret'],
    ['set', setValue([secretObject()]), 'example.item.block[0].secret'],
    ['map', mapValue(new Map([['east', secretObject()]])), 'example.item.block.east.secret'],
    ['single', secretObject(), 'example.item.block.secret'],
    ['group', secretObject(), 'example.item.block.secret'],
  ];
  for (const [mode, value, path] of entries) {
    const block = { name: 'block', mode, schema: blockSchema, minItems: 0, maxItems: 0 };
    const root = schema(new Map(), new Map([['block', block]]));
    assert.throws(() => assertNoWriteOnlyValues(known([['block', value]]), root, 'example.item'),
      new RegExp(path.replaceAll('.', '\\.').replaceAll('[', '\\[').replaceAll(']', '\\]')));
  }

  const listBlock = { name: 'block', mode: 'list', schema: blockSchema, minItems: 0, maxItems: 0 };
  const mapBlock = { name: 'block', mode: 'map', schema: blockSchema, minItems: 0, maxItems: 0 };
  assert.doesNotThrow(() => assertNoWriteOnlyValues(known([['block', unknownValue()]]),
    schema(new Map(), new Map([['block', listBlock]])), 'example.item'));
  assert.doesNotThrow(() => assertNoWriteOnlyValues(known([['block', stringValue('wrong shape')]]),
    schema(new Map(), new Map([['block', listBlock]])), 'example.item'));
  assert.doesNotThrow(() => assertNoWriteOnlyValues(known([['block', listValue([secretObject()])]]),
    schema(new Map(), new Map([['block', mapBlock]])), 'example.item'));
});

test('provider state writers preserve managed instances, identity metadata, and serial policy', () => {
  const initial = parsedState();
  const operation = {
    source: 'registry.terraform.io/example/example',
    provider_local_name: 'example',
    provider_module_address: 'module.child',
    module_address: 'module.child',
    type_name: 'example_item',
    resource_name: 'item',
    instance_key: { kind: 'string', value: 'east' },
    each_mode: 'map',
    create_before_destroy: true,
    schema_version: 1,
    dependencies: ['terraform_data.seed'],
  };
  const value = known([['name', stringValue('one')]]);
  const identity = { schema: { version: 2 }, value: known([['id', stringValue('id-one')]]) };
  const created = JSON.parse(updateProviderResourceState(
    initial, operation, value, Buffer.from('private-state'), schema(), identity, false,
  ));
  assert.equal(created.resources[0].module, 'module.child');
  assert.equal(created.resources[0].each, 'map');
  assert.equal(created.resources[0].instances[0].private, Buffer.from('private-state').toString('base64'));
  assert.equal(created.resources[0].instances[0].identity_schema_version, 2);
  assert.deepEqual(created.resources[0].instances[0].dependencies, ['terraform_data.seed']);

  const updatedState = parsedState(JSON.stringify(created));
  const removed = JSON.parse(updateProviderResourceState(
    updatedState, operation, null, Buffer.alloc(0), schema(), undefined, false,
  ));
  assert.deepEqual(removed.resources, []);

  const incremented = JSON.parse(updateProviderResourceState(initial, operation, value, Buffer.alloc(0), schema()));
  assert.equal(incremented.serial, Number(initial.serial + 1n));
  assert.ok(incremented.lineage);
  assert.throws(() => updateProviderResourceState(initial, operation, unknownValue(), Buffer.alloc(0), schema()), /unknown state/u);
});

test('provider data state writers add, update, and remove keyed instances', () => {
  const initial = parsedState();
  const operation = {
    source: 'registry.terraform.io/example/example',
    provider_local_name: 'example',
    provider_alias: 'west',
    type_name: 'example_lookup',
    data_name: 'item',
    schema_version: 1,
    dependencies: [],
  };
  const value = known([['id', stringValue('one')]]);
  const created = updateProviderDataState(initial, operation, value, schema(), false);
  const keyedOperation = {
    ...operation,
    instance_key: { kind: 'string', value: 'east' },
    each_mode: 'map',
  };
  const withKeyed = JSON.parse(updateProviderDataState(parsedState(created), keyedOperation, value, schema(), false));
  assert.equal(withKeyed.resources[0].each, 'map');
  assert.equal(withKeyed.resources[0].instances.length, 2);

  const withoutKeyed = JSON.parse(removeProviderDataState(parsedState(JSON.stringify(withKeyed)), keyedOperation, false));
  assert.equal(withoutKeyed.resources[0].instances.length, 1);
  const empty = JSON.parse(removeProviderDataState(parsedState(JSON.stringify(withoutKeyed)), operation, false));
  assert.deepEqual(empty.resources, []);
  assert.throws(() => updateProviderDataState(initial, operation, unknownValue(), schema()), /incomplete value/u);
});

test('provider apply parses resource and data addresses with quoted instance keys', () => {
  const key = 'east.zone"west\\tail';
  const encodedKey = JSON.stringify(key);
  const resourceAddress = `module.parent.module.child.example_item.item[${encodedKey}]`;
  assert.deepEqual(addressSegments(`${resourceAddress}.id`), [
    'module', 'parent', 'module', 'child', 'example_item', `item[${encodedKey}]`, 'id',
  ]);
  assert.deepEqual(parseScopedAddress(resourceAddress, false), {
    moduleAddress: 'module.parent.module.child',
    type: 'example_item',
    name: 'item',
    key: { kind: 'string', value: key },
  });
  assert.deepEqual(parseScopedAddress('module.child.data.example_lookup.item[4]', true), {
    moduleAddress: 'module.child',
    type: 'example_lookup',
    name: 'item',
    key: { kind: 'number', value: 4 },
  });
  assert.deepEqual(parseScopedAddress('example_item.item', false), {
    type: 'example_item', name: 'item',
  });
  assert.deepEqual(parseScopedAddress('data.example_lookup.item', true), {
    type: 'example_lookup', name: 'item',
  });
  assert.deepEqual(parseInstanceSegment('item'), { name: 'item' });
  assert.deepEqual(parseInstanceSegment('item[12]'), { name: 'item', key: { kind: 'number', value: 12 } });
  assert.deepEqual(parseInstanceSegment('item["east"]'), { name: 'item', key: { kind: 'string', value: 'east' } });
});

test('provider apply rejects malformed scoped addresses and instance keys', () => {
  assert.equal(parseScopedAddress('data.example_lookup.item', false), undefined);
  assert.equal(parseScopedAddress('example_lookup.item', true), undefined);
  assert.equal(parseScopedAddress('data.example_lookup.item[true]', true), undefined);
  assert.equal(parseScopedAddress('example_item.item[bad]', false), undefined);
  for (const segment of ['', 'item[', 'item[]', '[]', 'item[9007199254740992]', 'item[true]', 'item[1.5]', 'item[not-json]']) {
    assert.equal(parseInstanceSegment(segment), undefined, segment);
  }
});

test('provider apply updates numeric and string indexed values', () => {
  const numberKey = { kind: 'number', value: 0 };
  const stringKey = { kind: 'string', value: 'east' };
  const object = objectValue(new Map([['0', stringValue('old')]]));
  const updatedObject = updateIndexedValue(object, numberKey, stringValue('new'));
  assert.equal(updatedObject.value.get('0').value, 'new');
  assert.equal(updateIndexedValue(object, { kind: 'number', value: 1 }, stringValue('ignored')), object);
  assert.equal(updateIndexedValue(object, numberKey, null).value.size, 0);

  const updatedMap = updateIndexedValue(mapValue(new Map([['west', stringValue('old')]])), stringKey, stringValue('new'));
  assert.equal(updatedMap.value.get('east').value, 'new');
  const deletedMap = updateIndexedValue(updatedMap, stringKey, null);
  assert.deepEqual([...deletedMap.value.keys()], ['west']);
  assert.equal(updateIndexedValue(undefined, stringKey, stringValue('new')).value.get('east').value, 'new');
  assert.equal(updateIndexedValue(stringValue('wrong shape'), stringKey, stringValue('new')).value.get('east').value, 'new');

  const tuple = tupleValue([stringValue('first')]);
  assert.equal(updateIndexedValue(tuple, numberKey, stringValue('updated')).value[0].value, 'updated');
  assert.equal(updateIndexedValue(tuple, numberKey, null).value[0].state, 'null');
  assert.equal(updateIndexedValue(tuple, { kind: 'number', value: 2 }, null).value.length, 1);
  const extended = updateIndexedValue(undefined, { kind: 'number', value: 2 }, stringValue('last'));
  assert.equal(extended.value.length, 3);
  assert.equal(extended.value[0].state, 'null');
  assert.equal(extended.value[2].value, 'last');
});
