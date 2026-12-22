import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { evaluateProviderBlock } from '../dist/providers/configuration.js';
import {
  isSensitiveMark,
  listValue,
  mapValue,
  objectValue,
  setValue,
  stringType,
  stringValue,
  unknownValue,
  withEphemeral,
  withSensitive,
} from '../dist/runtime/value.js';

function attribute(name, type = stringType, overrides = {}) {
  return {
    name,
    type,
    required: false,
    optional: true,
    computed: false,
    sensitive: false,
    writeOnly: false,
    ...overrides,
  };
}

function schema(attributes = [], nested = []) {
  const fields = new Map(attributes.map((item) => [item.name, item]));
  const blocks = new Map(nested.map((item) => [item.name, {
    name: item.name,
    mode: item.mode,
    schema: item.schema,
    minItems: item.minItems ?? 0,
    maxItems: item.maxItems ?? 0,
  }]));
  const valueAttributes = new Map([...fields].map(([name, item]) => [name, item.type]));
  for (const item of nested) {
    valueAttributes.set(item.name, item.mode === 'single' || item.mode === 'group'
      ? item.schema.valueType
      : { kind: item.mode, elementType: item.schema.valueType });
  }
  return {
    version: 1,
    attributes: fields,
    nestedBlocks: blocks,
    valueType: { kind: 'object', attributes: valueAttributes },
  };
}

function block(source, prefix = 'resource "example_item" "item"') {
  const parsed = parseHcl(`${prefix} {\n${source}\n}`);
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.body.items[0];
}

function object(entries) {
  return objectValue(new Map(Object.entries(entries)));
}

function field(value, name) {
  return value.value.get(name);
}

test('normalizes required, computed, sensitive, and write-only attributes', () => {
  const providerSchema = schema([
    attribute('name', stringType, { required: true, optional: false }),
    attribute('optional'),
    attribute('id', stringType, { computed: true, optional: false }),
    attribute('secret', stringType, { sensitive: true }),
    attribute('password', stringType, { writeOnly: true }),
  ]);
  assert.throws(() => evaluateProviderBlock(block(''), providerSchema, {}, { role: 'resource' }), /Required argument "name" is missing/);
  assert.throws(() => evaluateProviderBlock(block('name = null'), providerSchema, {}, { role: 'resource' }), /cannot be null/);
  const duplicate = parseHcl('resource "example_item" "item" {\nname = "one"\nname = "two"\n}').body.items[0];
  assert.throws(() => evaluateProviderBlock(duplicate, providerSchema, {}, { role: 'resource' }), /specified more than once/);
  assert.throws(() => evaluateProviderBlock(block('name = "one"\nextra = "two"'), providerSchema, {}, { role: 'resource' }), /is not defined/);

  const result = evaluateProviderBlock(block('name = "one"\nsecret = "private"\npassword = "temporary"'), providerSchema, {}, {
    role: 'resource',
    computedAsUnknown: true,
  });
  assert.equal(field(result, 'name').value, 'one');
  assert.equal(field(result, 'optional').state, 'null');
  assert.equal(field(result, 'id').state, 'unknown');
  assert.equal(isSensitiveMark(field(result, 'secret')), true);
  assert.equal(field(result, 'password').ephemeral, true);
  assert.throws(() => evaluateProviderBlock(block('name = "one"\npassword = "temporary"'), providerSchema, {}, { role: 'data' }), /only valid for managed resources/);
  assert.throws(() => evaluateProviderBlock(block('name = "one"\noptional = var.temporary'), providerSchema, {
    var: object({ temporary: withEphemeral(stringValue('temporary'), true) }),
  }, { role: 'data' }), /Ephemeral values cannot be used in data source/);
  assert.throws(() => evaluateProviderBlock(block('name = missing'), providerSchema, {}, { role: 'resource' }), /undeclared value/);
});

test('applies provider, resource, data, action, and list role rules', () => {
  const providerSchema = schema([attribute('region', stringType, { required: true, optional: false })]);
  const provider = evaluateProviderBlock(block('alias = "west"\nversion = "~> 1.0"\nregion = "west"', 'provider "example"'), providerSchema, {}, {
    role: 'provider',
  });
  assert.equal(field(provider, 'region').value, 'west');

  const resource = evaluateProviderBlock(block(`
region = "west"
provider = example.west
depends_on = [example_item.other]
count = 1
for_each = {}
lifecycle { ignore_changes = all }
provisioner "local-exec" { command = "true" }
connection { host = "localhost" }
`), providerSchema, {}, { role: 'resource' });
  assert.equal(field(resource, 'region').value, 'west');

  for (const role of ['action', 'list']) {
    assert.throws(() => evaluateProviderBlock(block('region = "west"\nprovider = example.west'), providerSchema, {}, { role }), /not defined/);
  }
  assert.throws(() => evaluateProviderBlock(block('region = "west"\nunrecognized {}'), providerSchema, {}, { role: 'resource' }), /not defined in the provider schema/);
  const failedScope = new Proxy({}, { get() { throw new TypeError('scope failed'); } });
  assert.throws(() => evaluateProviderBlock(block('region = var.region'), providerSchema, failedScope, { role: 'resource' }), /scope failed/);
  const data = evaluateProviderBlock(block('region = "west"\ncount = 2'), providerSchema, {}, { role: 'data' });
  assert.equal(field(data, 'region').value, 'west');
  assert.throws(() => evaluateProviderBlock(block('region = "west"\nlifecycle {}'), providerSchema, {}, { role: 'provider' }), /lifecycle support/);
});

test('evaluates single, group, list, set, and map nested block modes', () => {
  const child = schema([attribute('value')]);
  const providerSchema = schema([], [
    { name: 'single', mode: 'single', schema: child },
    { name: 'group', mode: 'group', schema: child },
    { name: 'items', mode: 'list', schema: child, maxItems: 2 },
    { name: 'tags', mode: 'set', schema: child },
    { name: 'rules', mode: 'map', schema: child },
  ]);
  const result = evaluateProviderBlock(block(`
single { value = "one" }
group { value = "group" }
items { value = "first" }
items { value = "second" }
tags { value = "a" }
tags { value = "b" }
rules "blue" { value = "blue" }
rules "red" { value = "red" }
`), providerSchema, {}, { role: 'resource' });
  assert.equal(field(result, 'single').value.get('value').value, 'one');
  assert.equal(field(result, 'group').value.get('value').value, 'group');
  assert.deepEqual(field(result, 'items').value.map((item) => field(item, 'value').value), ['first', 'second']);
  assert.equal(field(result, 'tags').type.kind, 'set');
  assert.equal(field(result, 'rules').value.get('blue').value.get('value').value, 'blue');

  const empty = evaluateProviderBlock(block(''), providerSchema, {}, { role: 'resource' });
  assert.equal(field(empty, 'single').state, 'null');
  assert.equal(field(empty, 'group').state, 'known');
  assert.throws(() => evaluateProviderBlock(block('single {}\nsingle {}'), providerSchema, {}, { role: 'resource' }), /at most one block/);
  assert.throws(() => evaluateProviderBlock(block('group {}\ngroup {}'), providerSchema, {}, { role: 'resource' }), /at most one block/);
  assert.throws(() => evaluateProviderBlock(block(''), schema([], [{ name: 'items', mode: 'list', schema: child, minItems: 1 }]), {}, { role: 'resource' }), /at least 1 items/);
  assert.throws(() => evaluateProviderBlock(block('items {}\nitems {}\nitems {}'), providerSchema, {}, { role: 'resource' }), /at most 2 items/);
  assert.throws(() => evaluateProviderBlock(block('rules {}'), providerSchema, {}, { role: 'resource' }), /requires one label/);
  assert.throws(() => evaluateProviderBlock(block('rules "blue" {}\nrules "blue" {}'), providerSchema, {}, { role: 'resource' }), /repeats label/);
});

test('normalizes nested object attributes and preserves marks', () => {
  const nestedAttributes = new Map([
    ['name', attribute('name', stringType, { required: true, optional: false })],
    ['computed', attribute('computed', stringType, { computed: true })],
    ['secret', attribute('secret', stringType, { sensitive: true })],
  ]);
  const objectType = { kind: 'object', attributes: new Map([...nestedAttributes].map(([name, item]) => [name, item.type])) };
  const providerSchema = schema([
    attribute('single', objectType, { nestedAttributes }),
    attribute('items', { kind: 'list', elementType: objectType }, { nestedAttributes, nestedMode: 'list' }),
    attribute('labels', { kind: 'map', elementType: objectType }, { nestedAttributes, nestedMode: 'map' }),
  ]);
  const input = object({
    name: stringValue('one'),
    secret: withSensitive(stringValue('hidden'), true),
  });
  const result = evaluateProviderBlock(block('single = var.input\nitems = var.items\nlabels = var.labels'), providerSchema, {
    var: object({
      input,
      items: listValue([input]),
      labels: mapValue(new Map([['key', input]])),
    }),
  }, { role: 'resource', computedAsUnknown: true });
  assert.equal(field(field(result, 'single'), 'computed').state, 'unknown');
  assert.equal(isSensitiveMark(field(field(result, 'single'), 'secret')), true);
  assert.equal(field(result, 'items').value[0].value.get('name').value, 'one');
  assert.equal(field(result, 'labels').value.get('key').value.get('name').value, 'one');

  assert.throws(() => evaluateProviderBlock(block('single = { extra = "bad" }'), providerSchema, {}, { role: 'resource' }), /not defined/);
  assert.throws(() => evaluateProviderBlock(block('single = {}'), providerSchema, {}, { role: 'resource' }), /Required nested attribute "name" is missing/);
  assert.throws(() => evaluateProviderBlock(block('items = "not-list"'), providerSchema, {}, { role: 'resource' }), /Expected a collection value/);
  assert.throws(() => evaluateProviderBlock(block('labels = []'), providerSchema, {}, { role: 'resource' }), /Expected an object value/);

  const unknown = evaluateProviderBlock(block('single = var.input'), providerSchema, {
    var: object({ input: unknownValue(objectType) }),
  }, { role: 'resource' });
  assert.equal(field(result, 'single').state, 'known');
  assert.equal(field(unknown, 'single').state, 'unknown');
  assert.equal(field(unknown, 'items').state, 'null');
  const unknownNestedItem = evaluateProviderBlock(block('items = var.items'), providerSchema, {
    var: object({ items: listValue([unknownValue(objectType)]) }),
  }, { role: 'resource' });
  assert.equal(field(unknownNestedItem, 'items').value[0].state, 'unknown');
  assert.ok(withEphemeral(stringValue('temporary'), true).ephemeral);
});
