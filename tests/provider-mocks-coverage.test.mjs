import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyProviderMockValues,
  providerMockKey,
  providerMockOperation,
} from '../dist/operations/provider-mocks.js';
import {
  boolType,
  dynamicType,
  listValue,
  mapValue,
  nullValue,
  numberType,
  objectValue,
  setValue,
  stringType,
  stringValue,
  unknownValue,
} from '../dist/runtime/value.js';

const attribute = (name, type, overrides = {}) => ({
  name,
  type,
  required: false,
  optional: true,
  computed: false,
  sensitive: false,
  writeOnly: false,
  ...overrides,
});

const block = (attributes = [], nestedBlocks = []) => ({
  version: 1,
  attributes: new Map(attributes.map((item) => [item.name, item])),
  nestedBlocks: new Map(nestedBlocks),
  valueType: { kind: 'object', attributes: new Map(attributes.map((item) => [item.name, item.type])) },
});

const object = (values) => objectValue(new Map(Object.entries(values)));
const typedNull = (type, sensitive = false) => ({ ...nullValue(sensitive), type });

test('selects provider mock defaults by resource and data source type', () => {
  const schema = block([attribute('id', stringType)]);
  const resourceDefaults = new Map([['id', stringValue('resource-default')]]);
  const provider = {
    overrideDuring: 'plan',
    resources: new Map([['example_item', { defaults: resourceDefaults, overrideDuring: 'apply' }]]),
    dataSources: new Map([['example_lookup', { defaults: new Map() }]]),
  };

  assert.equal(providerMockKey('aws'), 'aws|');
  assert.equal(providerMockKey('aws', 'west'), 'aws|west');
  assert.equal(providerMockOperation(provider, schema, 'resource', 'example_item').defaults, resourceDefaults);
  assert.equal(providerMockOperation(provider, schema, 'resource', 'example_item').overrideDuring, 'apply');
  assert.equal(providerMockOperation(provider, schema, 'resource', 'missing').overrideDuring, 'plan');
  assert.equal(providerMockOperation(provider, schema, 'data', 'example_lookup').overrideDuring, 'plan');
});

test('returns non-object values unchanged and preserves unmodeled object values', () => {
  const schema = block([attribute('id', stringType, { computed: true })]);
  const unknown = unknownValue(dynamicType);
  assert.equal(applyProviderMockValues(unknown, schema, new Map(), true), unknown);
  assert.equal(applyProviderMockValues(stringValue('value'), schema, new Map(), true).value, 'value');

  const configured = object({ id: typedNull(stringType), extra: stringValue('keep') });
  const result = applyProviderMockValues(configured, schema, new Map(), false);
  assert.equal(result.value.get('id').state, 'unknown');
  assert.equal(result.value.get('extra').value, 'keep');
});

test('applies defaults and generates computed primitive and nested attributes', () => {
  const nestedAttributes = new Map([
    ['id', attribute('id', stringType, { computed: true })],
    ['name', attribute('name', stringType, { required: true, optional: false })],
    ['note', attribute('note', stringType)],
  ]);
  const nestedType = { kind: 'object', attributes: new Map([...nestedAttributes].map(([name, item]) => [name, item.type])) };
  const schema = block([
    attribute('id', stringType, { computed: true, sensitive: true }),
    attribute('count', numberType, { computed: true }),
    attribute('enabled', boolType, { computed: true }),
    attribute('settings', nestedType, { computed: true, nestedAttributes }),
    attribute('generated_settings', nestedType, { computed: true, nestedAttributes }),
    attribute('labels', { kind: 'list', elementType: nestedType }, {
      computed: true, nestedMode: 'list', nestedAttributes,
    }),
    attribute('tags', { kind: 'set', elementType: nestedType }, {
      computed: true, nestedMode: 'set', nestedAttributes,
    }),
    attribute('entries', { kind: 'map', elementType: nestedType }, {
      computed: true, nestedMode: 'map', nestedAttributes,
    }),
    attribute('tuple_value', { kind: 'tuple', elements: [stringType, numberType] }, { computed: true }),
    attribute('list_value', { kind: 'list', elementType: stringType }, { computed: true }),
    attribute('set_value', { kind: 'set', elementType: stringType }, { computed: true }),
    attribute('map_value', { kind: 'map', elementType: stringType }, { computed: true }),
    attribute('object_value', { kind: 'object', attributes: new Map([['value', stringType]]) }, { computed: true }),
    attribute('null_value', { kind: 'null' }, { computed: true }),
    attribute('dynamic_value', dynamicType, { computed: true }),
  ]);
  const defaults = new Map([
    ['id', stringValue('saved-id')],
    ['settings', object({
      id: stringValue('nested-id'),
      name: stringValue('default-name'),
      note: typedNull(stringType),
    })],
  ]);
  const configured = object({
    id: typedNull(stringType),
    count: unknownValue(numberType),
    enabled: typedNull(boolType),
    settings: typedNull(nestedType),
    generated_settings: typedNull(nestedType),
    labels: typedNull({ kind: 'list', elementType: nestedType }),
    tags: typedNull({ kind: 'set', elementType: nestedType }),
    entries: typedNull({ kind: 'map', elementType: nestedType }),
    tuple_value: typedNull({ kind: 'tuple', elements: [stringType, numberType] }),
    list_value: typedNull({ kind: 'list', elementType: stringType }),
    set_value: typedNull({ kind: 'set', elementType: stringType }),
    map_value: typedNull({ kind: 'map', elementType: stringType }),
    object_value: typedNull({ kind: 'object', attributes: new Map([['value', stringType]]) }),
    null_value: typedNull({ kind: 'null' }),
    dynamic_value: typedNull(dynamicType),
  });

  const planned = applyProviderMockValues(configured, schema, defaults, false);
  assert.equal(planned.value.get('id').state, 'unknown');
  assert.equal(planned.value.get('id').sensitive, true);
  assert.equal(planned.value.get('settings').state, 'unknown');

  const applied = applyProviderMockValues(configured, schema, defaults, true);
  assert.equal(applied.value.get('id').value, 'saved-id');
  assert.equal(applied.value.get('count').value.numerator, 0n);
  assert.equal(applied.value.get('enabled').value, false);
  assert.equal(applied.value.get('settings').value.get('id').value, 'nested-id');
  assert.equal(applied.value.get('settings').value.get('name').value, 'default-name');
  assert.equal(applied.value.get('settings').value.get('note').state, 'null');
  assert.equal(applied.value.get('generated_settings').value.get('name').type.kind, 'string');
  assert.equal(applied.value.get('generated_settings').value.get('id').state, 'null');
  assert.deepEqual(applied.value.get('labels').value, []);
  assert.deepEqual(applied.value.get('tags').value, []);
  assert.deepEqual([...applied.value.get('entries').value], []);
  assert.equal(applied.value.get('tuple_value').type.kind, 'tuple');
  assert.deepEqual(applied.value.get('list_value').value, []);
  assert.deepEqual(applied.value.get('set_value').value, []);
  assert.deepEqual([...applied.value.get('map_value').value], []);
  assert.equal(applied.value.get('object_value').value.get('value').type.kind, 'string');
  assert.equal(applied.value.get('null_value').state, 'null');
  assert.equal(applied.value.get('dynamic_value').state, 'unknown');
});

test('fills nested attributes across objects and lists', () => {
  const nestedAttributes = new Map([
    ['id', attribute('id', stringType, { computed: true })],
    ['name', attribute('name', stringType)],
  ]);
  const type = { kind: 'object', attributes: new Map([['id', stringType], ['name', stringType]]) };
  const nestedSchema = attribute('settings', type, {
    optional: true,
    nestedMode: 'single',
    nestedAttributes,
  });
  const listSchema = attribute('list_settings', { kind: 'list', elementType: type }, {
    optional: true,
    nestedMode: 'list',
    nestedAttributes,
  });
  const schema = block([nestedSchema, listSchema]);
  const configured = object({
    settings: object({ name: stringValue('single') }),
    list_settings: listValue([object({ name: stringValue('list') })]),
  });
  const defaults = new Map([
    ['settings', object({ id: stringValue('single-id') })],
    ['list_settings', listValue([object({ id: stringValue('list-id') })])],
  ]);

  const result = applyProviderMockValues(configured, schema, defaults, true);
  assert.equal(result.value.get('settings').value.get('id').value, 'single-id');
  assert.equal(result.value.get('list_settings').value[0].value.get('id').value, 'list-id');
  assert.equal(result.value.get('settings').value.get('name').value, 'single');

  const unknownSettings = applyProviderMockValues(object({
    settings: unknownValue(type),
  }), schema, new Map(), true);
  assert.equal(unknownSettings.value.get('settings').state, 'unknown');
});

test('ignores malformed defaults for map-shaped nested attributes', () => {
  const nestedAttributes = new Map([
    ['id', attribute('id', stringType, { computed: true })],
  ]);
  const nestedType = { kind: 'object', attributes: new Map([['id', stringType]]) };
  const schema = block([attribute('entries', { kind: 'map', elementType: nestedType }, {
    nestedMode: 'map', nestedAttributes,
  })]);
  const configured = object({ entries: mapValue(new Map([['first', object({ id: typedNull(stringType) })]])) });
  const result = applyProviderMockValues(configured, schema, new Map([['entries', stringValue('invalid defaults')]]), false);

  assert.equal(result.value.get('entries').value.get('first').value.get('id').state, 'unknown');
});

test('applies nested MAP defaults to matching entries and preserves unmodeled fields', () => {
  const nestedAttributes = new Map([
    ['id', attribute('id', stringType, { computed: true })],
    ['name', attribute('name', stringType)],
  ]);
  const elementType = { kind: 'object', attributes: new Map([['id', stringType], ['name', stringType]]) };
  const mapType = { kind: 'map', elementType };
  const schema = block([attribute('settings', mapType, {
    nestedMode: 'map',
    nestedAttributes,
  })]);
  const configured = object({
    settings: mapValue(new Map([
      ['north', object({ id: typedNull(stringType), name: stringValue('North'), extra: stringValue('keep north') })],
      ['south', object({ id: typedNull(stringType), name: stringValue('South'), extra: stringValue('keep south') })],
    ])),
  });
  const defaults = new Map([
    ['settings', mapValue(new Map([
      ['north', object({ id: stringValue('north-id') })],
      ['south', object({ id: stringValue('south-id') })],
    ]))],
  ]);

  const result = applyProviderMockValues(configured, schema, defaults, true).value.get('settings').value;
  assert.equal(result.get('north').value.get('id').value, 'north-id');
  assert.equal(result.get('south').value.get('id').value, 'south-id');
  assert.equal(result.get('north').value.get('name').value, 'North');
  assert.equal(result.get('south').value.get('extra').value, 'keep south');
});

test('maps nested blocks and leaves unknown or scalar blocks intact', () => {
  const nestedSchema = block([
    attribute('id', stringType, { computed: true }),
    attribute('name', stringType, { required: true, optional: false }),
  ]);
  const nested = (mode) => [mode, { name: mode, mode, schema: nestedSchema, minItems: 0, maxItems: 0 }];
  const schema = block([], [nested('list'), nested('set'), nested('map'), nested('single')]);
  const configured = object({
    list: listValue([object({ name: stringValue('list') })]),
    set: setValue([object({ name: stringValue('set') })]),
    map: mapValue(new Map([['key', object({ name: stringValue('map') })]])),
    single: object({ name: stringValue('single') }),
  });
  const defaults = new Map([
    ['list', listValue([object({ id: stringValue('list-id') })])],
    ['set', setValue([object({ id: stringValue('set-id') })])],
    ['map', mapValue(new Map([['key', object({ id: stringValue('map-id') })]]))],
    ['single', object({ id: stringValue('single-id') })],
  ]);

  const result = applyProviderMockValues(configured, schema, defaults, true);
  assert.equal(result.value.get('list').value[0].value.get('id').value, 'list-id');
  assert.equal(result.value.get('set').value[0].value.get('id').value, 'set-id');
  assert.equal(result.value.get('map').value.get('key').value.get('id').value, 'map-id');
  assert.equal(result.value.get('single').value.get('id').value, 'single-id');
  assert.equal(applyProviderMockValues(object({ list: unknownValue(dynamicType) }), schema, defaults, true)
    .value.get('list').state, 'unknown');
  assert.equal(applyProviderMockValues(object({ single: stringValue('unchanged') }), schema, defaults, true)
    .value.get('single').value, 'unchanged');
  const generatedWithoutDefaults = applyProviderMockValues(configured, schema, new Map(), true)
    .value.get('list').value[0].value.get('id');
  assert.equal(generatedWithoutDefaults.state, 'known');
  assert.equal(typeof generatedWithoutDefaults.value, 'string');
});

test('covers nested map defaults, mixed collection elements, and inherited sensitivity marks', () => {
  const nestedAttributes = new Map([
    ['id', attribute('id', stringType, { computed: true })],
    ['name', attribute('name', stringType)],
  ]);
  const nestedType = { kind: 'object', attributes: new Map([['id', stringType], ['name', stringType]]) };
  const schema = block([
    attribute('settings', nestedType, { nestedAttributes, nestedMode: 'single' }),
    attribute('items', { kind: 'list', elementType: nestedType }, { nestedAttributes, nestedMode: 'list' }),
  ]);
  const currentSettings = {
    ...object({ id: typedNull(stringType), name: stringValue('current'), extra: stringValue('kept') }),
    sensitiveMark: undefined,
  };
  const configured = {
    ...object({
      settings: currentSettings,
      items: listValue([
        stringValue('scalar'),
        {
          ...object({ id: typedNull(stringType), name: stringValue('item'), extra: stringValue('kept') }),
          sensitiveMark: undefined,
        },
      ]),
      root_extra: stringValue('kept'),
    }),
    sensitiveMark: undefined,
  };
  const defaults = new Map([
    ['settings', mapValue(new Map([['id', stringValue('map-default')]]))],
    ['items', stringValue('not a collection default')],
  ]);

  const result = applyProviderMockValues(configured, schema, defaults, true);
  assert.equal(result.value.get('settings').value.get('id').value, 'map-default');
  assert.equal(result.value.get('settings').value.get('extra').value, 'kept');
  assert.equal(result.value.get('items').value[0].value, 'scalar');
  assert.equal(result.value.get('items').value[1].value.get('id').state, 'known');
  assert.equal(result.value.get('items').value[1].value.get('extra').value, 'kept');
  assert.equal(result.value.get('root_extra').value, 'kept');
});

test('maps block defaults with object and map values across repeated block modes', () => {
  const nestedSchema = block([attribute('id', stringType, { computed: true })]);
  const nested = (mode) => [mode, { name: mode, mode, schema: nestedSchema, minItems: 0, maxItems: 0 }];
  const schema = block([], [nested('list'), nested('map')]);
  const configured = object({
    list: listValue([object({}), object({})]),
    map: mapValue(new Map([['one', object({})]])),
  });
  const defaults = new Map([
    ['list', listValue([mapValue(new Map([['id', stringValue('list-map-default')]])), object({ id: stringValue('list-object-default') })])],
    ['map', mapValue(new Map([['one', mapValue(new Map([['id', stringValue('map-map-default')]]))]]))],
  ]);

  const result = applyProviderMockValues(configured, schema, defaults, true);
  assert.equal(result.value.get('list').value[0].value.get('id').value, 'list-map-default');
  assert.equal(result.value.get('list').value[1].value.get('id').value, 'list-object-default');
  assert.equal(result.value.get('map').value.get('one').value.get('id').value, 'map-map-default');
  const objectDefaults = applyProviderMockValues(configured, schema, new Map([
    ['map', object({ one: object({ id: stringValue('map-object-default') }) })],
  ]), true);
  assert.equal(objectDefaults.value.get('map').value.get('one').value.get('id').value, 'map-object-default');
});
