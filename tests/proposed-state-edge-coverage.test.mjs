import assert from 'node:assert/strict';
import test from 'node:test';
import { proposeProviderState } from '../dist/providers/proposed-state.js';
import { dynamicType, listValue, mapValue, nullValue, objectValue, setValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';

const attribute = (name, options = {}) => ({
  name,
  type: stringType,
  required: false,
  optional: false,
  computed: false,
  sensitive: false,
  writeOnly: false,
  ...options,
});
const schema = (attributes, nestedBlocks = []) => ({
  attributes: new Map(attributes.map((item) => [item.name, item])),
  nestedBlocks: new Map(nestedBlocks),
});
const object = (values) => objectValue(new Map(Object.entries(values)));
const text = stringValue;
const nullString = () => ({ ...nullValue(), type: stringType });
const field = (value, name) => value.value.get(name);

test('proposed state preserves non-object configuration and skips invalid nested collection shapes', () => {
  const config = text('unchanged');
  assert.equal(proposeProviderState(schema([]), nullValue(), config), config);

  const collectionSchema = schema([], [
    ['map_block', { name: 'map_block', mode: 'map', schema: schema([attribute('id', { computed: true })]) }],
    ['list_block', { name: 'list_block', mode: 'list', schema: schema([attribute('id', { computed: true })]) }],
  ]);
  const malformed = object({ map_block: text('map'), list_block: text('list') });
  const proposed = proposeProviderState(collectionSchema, nullValue(), malformed);
  assert.equal(field(proposed, 'map_block').value, 'map');
  assert.equal(field(proposed, 'list_block').value, 'list');
});

test('set matching retains computed map children while distinguishing different nested input', () => {
  const nestedAttributes = new Map([
    ['name', attribute('name', { optional: true })],
    ['id', attribute('id', { computed: true })],
  ]);
  const settings = attribute('settings', {
    type: dynamicType,
    optional: true,
    nestedMode: 'map',
    nestedAttributes,
  });
  const itemSchema = schema([attribute('name', { required: true }), settings]);
  const root = schema([], [['items', { name: 'items', mode: 'set', schema: itemSchema }]]);
  const priorItem = object({
    name: text('same'),
    settings: mapValue(new Map([['primary', object({ name: text('configured'), id: text('generated') })]])),
  });
  const configuredItem = object({
    name: text('same'),
    settings: mapValue(new Map([['primary', object({ name: text('configured'), id: nullString() })]])),
  });
  const prior = object({ items: setValue([priorItem]) });
  const config = object({ items: setValue([configuredItem]) });
  const result = proposeProviderState(root, prior, config);
  const settingsResult = field(result, 'items').value[0].value.get('settings');
  assert.equal(settingsResult.value.get('primary').value.get('id').value, 'generated');

  const changedItem = object({
    name: text('different'),
    settings: mapValue(new Map([['primary', object({ name: text('configured'), id: nullString() })]])),
  });
  const changed = proposeProviderState(root, prior, object({ items: setValue([changedItem]) }));
  assert.equal(field(field(changed, 'items').value[0], 'settings').value.get('primary').value.get('id').state, 'null');
});

test('nested configured values retain or reject prior state through list, block, and map recursion', () => {
  const leafAttributes = new Map([
    ['name', attribute('name', { optional: true })],
    ['id', attribute('id', { computed: true })],
  ]);
  const listAttribute = attribute('settings', {
    type: dynamicType,
    optional: true,
    nestedMode: 'list',
    nestedAttributes: leafAttributes,
  });
  const childSchema = schema([attribute('id', { computed: true })]);
  const itemSchema = schema([attribute('name', { required: true }), listAttribute], [
    ['connection', { name: 'connection', mode: 'single', schema: childSchema }],
  ]);
  const root = schema([], [['items', { name: 'items', mode: 'set', schema: itemSchema }]]);
  const oldItem = object({
    name: text('same'),
    settings: listValue([object({ name: text('list'), id: text('list-id') })]),
    connection: object({ id: text('block-id') }),
  });
  const newItem = object({
    name: text('same'),
    settings: listValue([object({ name: text('list'), id: nullString() })]),
    connection: object({ id: nullString() }),
  });
  const result = proposeProviderState(root, object({ items: setValue([oldItem]) }), object({ items: setValue([newItem]) }));
  const item = field(result, 'items').value[0];
  assert.equal(field(item, 'settings').value[0].value.get('id').value, 'list-id');
  assert.equal(field(item, 'connection').value.get('id').value, 'block-id');

  const nested = attribute('group', {
    type: dynamicType,
    optional: true,
    computed: true,
    nestedMode: 'map',
    nestedAttributes: new Map([['profile', attribute('profile', {
      type: dynamicType,
      nestedAttributes: new Map([['name', attribute('name', { optional: true })]]),
    })]]),
  });
  const preserved = proposeProviderState(schema([nested]), object({
    group: mapValue(new Map([['one', object({ profile: object({ name: text('configured') }) })]])),
  }), object({ group: nullString() }));
  assert.equal(field(preserved, 'group').state, 'null');
});

test('retains unknown computed values and fills omitted computed attributes from prior state', () => {
  const computed = attribute('id', { computed: true });
  const providerSchema = schema([computed]);
  const unknownPrior = unknownValue({ kind: 'object', attributes: new Map([['id', stringType]]) }, true);
  const unknownPlan = proposeProviderState(providerSchema, unknownPrior, object({ id: nullString() }));
  assert.equal(field(unknownPlan, 'id').state, 'unknown');
  assert.equal(field(unknownPlan, 'id').sensitive, true);

  const previous = object({ id: text('generated-before'), extra: text('unchanged') });
  const omitted = proposeProviderState(providerSchema, previous, object({}));
  assert.equal(field(omitted, 'id').value, 'generated-before');
  assert.equal(field(omitted, 'extra'), undefined);
});

test('covers missing, unknown, and prior nested provider collection values', () => {
  const itemSchema = schema([
    attribute('name', { optional: true }),
    attribute('id', { computed: true }),
  ]);
  const root = schema([], [['items', { name: 'items', mode: 'list', schema: itemSchema }]]);
  const omitted = proposeProviderState(root, nullValue(), object({}));
  assert.equal(field(omitted, 'items'), undefined);

  const unknownItems = unknownValue({ kind: 'list', elementType: itemSchema.valueType });
  const unknown = proposeProviderState(root, nullValue(), object({ items: unknownItems }));
  assert.equal(field(unknown, 'items'), unknownItems);

  const configured = object({ items: listValue([object({ name: text('new'), id: nullString() })]) });
  const fresh = proposeProviderState(root, nullValue(), configured);
  assert.equal(field(fresh, 'items').value[0].value.get('name').value, 'new');

  const computedSettings = attribute('settings', {
    type: dynamicType,
    optional: true,
    computed: true,
    nestedMode: 'list',
    nestedAttributes: itemSchema.attributes,
  });
  const settingsSchema = schema([computedSettings]);
  const withConfiguredChild = proposeProviderState(settingsSchema,
    object({ settings: listValue([object({ name: text('kept'), id: text('generated') })]) }),
    object({ settings: nullString() }));
  assert.equal(field(withConfiguredChild, 'settings').state, 'null');
  const withComputedOnlyChild = proposeProviderState(settingsSchema,
    object({ settings: listValue([object({ id: text('generated') })]) }),
    object({ settings: nullString() }));
  assert.equal(field(withComputedOnlyChild, 'settings').value[0].value.get('id').value, 'generated');
});
