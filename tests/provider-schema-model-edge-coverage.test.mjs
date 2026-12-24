import assert from 'node:assert/strict';
import test from 'node:test';
import {
  markProviderSensitiveValues,
  normalizeProviderStateValue,
  parseProviderProtocolSchema,
  providerTypeFromAttribute,
} from '../dist/providers/schema-model.js';
import {
  listValue,
  mapValue,
  nullValue,
  numberValue,
  objectValue,
  setValue,
  stringValue,
  tupleValue,
  unknownValue,
} from '../dist/runtime/value.js';

const type = (name) => Buffer.from(JSON.stringify(name));
const emptyBlock = { version: 0, block: {} };

test('parses protocol schema collection modes and rejects malformed nested schemas', () => {
  const response = {
    provider: { block: { attributes: [
      { name: 'single', nested_type: { nesting: 'SINGLE', attributes: [
        { name: 'token', type: type('string'), sensitive: true },
      ] } },
      { name: 'list', nested_type: { nesting: 'LIST', attributes: [] } },
      { name: 'set', nested_type: { nesting: 'SET', attributes: [] } },
      { name: 'map', nested_type: { nesting: 'MAP', attributes: [] } },
      { name: 'fallback', nested_type: { nesting: 'unknown', attributes: [] } },
      { name: 'bytes', type: new Uint8Array(type('string')) },
    ], block_types: ['SINGLE', 'GROUP', 'LIST', 'SET', 'MAP'].map((nesting) => ({
      type_name: nesting.toLowerCase(), nesting, block: { attributes: [] },
    })) } },
    resource_schemas: { item: emptyBlock },
    data_source_schemas: { lookup: emptyBlock },
    ephemeral_resource_schemas: { session: emptyBlock },
    action_schemas: { invoke: { schema: emptyBlock } },
    list_resource_schemas: { items: emptyBlock },
  };
  const schema = parseProviderProtocolSchema(response);
  assert.deepEqual([...schema.provider.attributes].map(([name, attribute]) => [name, attribute.nestedMode]), [
    ['single', 'single'], ['list', 'list'], ['set', 'set'], ['map', 'map'], ['fallback', 'single'], ['bytes', undefined],
  ]);
  assert.deepEqual([...schema.provider.nestedBlocks.values()].map(({ mode }) => mode), ['single', 'group', 'list', 'set', 'map']);
  assert.deepEqual([...schema.resources.keys()], ['item']);
  assert.deepEqual([...schema.dataSources.keys()], ['lookup']);
  assert.deepEqual([...schema.ephemeralResources.keys()], ['session']);
  assert.deepEqual([...schema.actions.keys()], ['invoke']);
  assert.deepEqual([...schema.listResources.keys()], ['items']);
  const identities = parseProviderProtocolSchema({ provider: { block: {} } }, { identity_schemas: {
    item: { version: 4, identity_attributes: [
      { name: 'id', type: new Uint8Array(type('string')), required_for_import: true },
      { name: 'region', type: type('string'), optional_for_import: true },
    ] },
  } }).resourceIdentities.get('item');
  assert.equal(identities.version, 4);
  assert.deepEqual([...identities.valueType.attributes.keys()], ['id', 'region']);
  assert.deepEqual([...identities.importType.optionalAttributes], ['region']);
  assert.deepEqual(providerTypeFromAttribute({ name: 'extra', type: type('number') }), { kind: 'number' });

  assert.throws(() => parseProviderProtocolSchema({}), /no provider configuration schema/);
  assert.throws(() => parseProviderProtocolSchema({ provider: { block: { attributes: [
    { name: 'bad', nested_type: [] },
  ] } } }), /invalid nested attribute schema/);
  assert.throws(() => parseProviderProtocolSchema({ provider: { block: { attributes: [
    { name: 'bad', nested_type: { attributes: [null] } },
  ] } } }), /invalid nested attribute/);
  assert.throws(() => parseProviderProtocolSchema({ provider: { block: { attributes: [
    { name: 'bad', type: type('{') },
  ] } } }), /invalid attribute type constraint/);
  assert.throws(() => parseProviderProtocolSchema({ provider: { block: { attributes: [
    { name: 'bad', type: null },
  ] } } }), /no type constraint/);
  assert.throws(() => parseProviderProtocolSchema({ provider: { block: { block_types: [
    { type_name: 'bad', nesting: 'UNKNOWN', block: {} },
  ] } } }), /unsupported block nesting mode/);
  assert.throws(() => parseProviderProtocolSchema({ provider: { block: {} }, resource_schemas: { bad: null } }), /schema for "bad" is invalid/);
  assert.throws(() => parseProviderProtocolSchema({ provider: { block: {} } }, { identity_schemas: {
    bad: { identity_attributes: [{ name: 'id', type: type('{') }] },
  } }), /identity attribute "id" has an invalid type/);
});

test('normalizes provider states into scalar and collection schema types', () => {
  assert.equal(normalizeProviderStateValue(unknownValue(), { kind: 'string' }).type.kind, 'string');
  const dynamic = unknownValue();
  assert.deepEqual(normalizeProviderStateValue(dynamic, { kind: 'dynamic' }), dynamic);
  assert.equal(normalizeProviderStateValue(numberValue(12n), { kind: 'string' }).value, '12');
  assert.equal(normalizeProviderStateValue(nullValue(), { kind: 'string' }).type.kind, 'string');

  const list = normalizeProviderStateValue(listValue([stringValue('2')]), { kind: 'list', elementType: { kind: 'number' } });
  assert.equal(list.type.kind, 'list');
  assert.equal(list.value[0].type.kind, 'number');
  const set = normalizeProviderStateValue(setValue([stringValue('3')]), { kind: 'set', elementType: { kind: 'number' } });
  assert.equal(set.type.kind, 'set');
  const tuple = normalizeProviderStateValue(tupleValue([stringValue('4')]), { kind: 'tuple', elements: [{ kind: 'number' }] });
  assert.equal(tuple.value[0].type.kind, 'number');
  assert.throws(() => normalizeProviderStateValue(numberValue(1n), { kind: 'list', elementType: { kind: 'string' } }), /non-collection/);
  assert.throws(() => normalizeProviderStateValue(tupleValue([]), { kind: 'tuple', elements: [{ kind: 'string' }] }), /tuple length/);

  const map = normalizeProviderStateValue(mapValue(new Map([['count', stringValue('5')]])), {
    kind: 'map', elementType: { kind: 'number' },
  });
  assert.equal(map.value.get('count').type.kind, 'number');
  const object = normalizeProviderStateValue(objectValue(new Map([['name', stringValue('west')]])), {
    kind: 'object', attributes: new Map([['name', { kind: 'string' }], ['region', { kind: 'string' }]]),
  });
  assert.equal(object.value.get('region').state, 'null');
  assert.throws(() => normalizeProviderStateValue(stringValue('wrong'), {
    kind: 'object', attributes: new Map(),
  }), /non-object/);
});

test('marks sensitive attributes throughout nested provider values', () => {
  const schema = parseProviderProtocolSchema({ provider: { block: {
    attributes: [
      { name: 'token', type: type('string'), sensitive: true },
      { name: 'single', nested_type: { nesting: 'SINGLE', attributes: [
        { name: 'password', type: type('string'), sensitive: true },
      ] } },
      { name: 'single_invalid', nested_type: { nesting: 'SINGLE', attributes: [
        { name: 'password', type: type('string'), sensitive: true },
      ] } },
      { name: 'settings', nested_type: { nesting: 'LIST', attributes: [
        { name: 'password', type: type('string'), sensitive: true },
      ] } },
      { name: 'by_name', nested_type: { nesting: 'MAP', attributes: [
        { name: 'password', type: type('string'), sensitive: true },
      ] } },
    ],
    block_types: ['SINGLE', 'GROUP', 'LIST', 'SET', 'MAP'].map((nesting) => ({
      type_name: `children_${nesting.toLowerCase()}`,
      nesting,
      block: { attributes: [{ name: 'secret', type: type('string'), sensitive: true }] },
    })).concat([
      { type_name: 'wrong_collection', nesting: 'LIST', block: { attributes: [] } },
      { type_name: 'unknown_collection', nesting: 'SET', block: { attributes: [] } },
    ]),
  } } });
  const input = objectValue(new Map([
    ['token', stringValue('top-secret')],
    ['single', objectValue(new Map([['password', stringValue('single-secret')]]))],
    ['single_invalid', stringValue('unexpected')],
    ['settings', listValue([objectValue(new Map([['password', stringValue('nested-secret')]]))])],
    ['by_name', mapValue(new Map([['west', objectValue(new Map([['password', stringValue('map-secret')]]))]]))],
    ['children_single', objectValue(new Map([['secret', stringValue('single-block')]]))],
    ['children_group', objectValue(new Map([['secret', stringValue('group-block')]]))],
    ['children_list', listValue([objectValue(new Map([['secret', stringValue('list-block')]]))])],
    ['children_set', tupleValue([objectValue(new Map([['secret', stringValue('set-block')]]))])],
    ['children_map', mapValue(new Map([['one', objectValue(new Map([['secret', stringValue('map-block')]]))]]))],
    ['wrong_collection', stringValue('unchanged')],
    ['unknown_collection', unknownValue()],
    ['unknown', stringValue('public')],
  ]));
  const result = markProviderSensitiveValues(input, schema.provider);
  assert.equal(result.value.get('token').sensitive, true);
  assert.equal(result.value.get('single').value.get('password').sensitive, true);
  assert.equal(result.value.get('single_invalid').sensitive, false);
  assert.equal(result.value.get('settings').value[0].value.get('password').sensitive, true);
  assert.equal(result.value.get('by_name').value.get('west').value.get('password').sensitive, true);
  assert.equal(result.value.get('children_single').value.get('secret').sensitive, true);
  assert.equal(result.value.get('children_group').value.get('secret').sensitive, true);
  assert.equal(result.value.get('children_list').value[0].value.get('secret').sensitive, true);
  assert.equal(result.value.get('children_set').value[0].value.get('secret').sensitive, true);
  assert.equal(result.value.get('children_map').value.get('one').value.get('secret').sensitive, true);
  assert.equal(result.value.get('wrong_collection').sensitive, false);
  assert.equal(result.value.get('unknown').sensitive, false);
  assert.equal(markProviderSensitiveValues(unknownValue(), schema.provider).state, 'unknown');
});
