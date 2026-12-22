import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { expandDynamicProviderBlock } from '../dist/providers/dynamic-blocks.js';
import {
  listValue,
  mapValue,
  numberValue,
  objectValue,
  setValue,
  stringType,
  stringValue,
  tupleValue,
  unknownValue,
  withEphemeral,
  withSensitive,
} from '../dist/runtime/value.js';

const contentSchema = {
  version: 0,
  attributes: new Map(),
  nestedBlocks: new Map(),
  valueType: { kind: 'object', attributes: new Map() },
};
const schemas = new Map([
  ['item', { name: 'item', mode: 'list', schema: contentSchema, minItems: 0, maxItems: 0 }],
  ['named', { name: 'named', mode: 'map', schema: contentSchema, minItems: 0, maxItems: 0 }],
]);

function dynamic(source) {
  const formatted = source.replace(/^(\s*dynamic\s+"[^"]+"\s*)\{/, '$1{\n').replace(/\s*}\s*$/, '\n}');
  const parsed = parseHcl(`resource "example_item" "test" {\n${formatted}\n}`);
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.body.items[0].body.items.find((item) => item.kind === 'block' && item.type === 'dynamic');
}

function scope(values = {}) {
  return Object.fromEntries(Object.entries(values));
}

test('dynamic blocks cover omitted, duplicate, misplaced, and schema-mismatched arguments', () => {
  assert.throws(() => expandDynamicProviderBlock(dynamic('dynamic "missing" { for_each = []\n content {} }'), schemas, {}, {}), /not defined in the provider schema/);
  assert.throws(() => expandDynamicProviderBlock(dynamic('dynamic "item" { content {} }'), schemas, {}, {}), /requires a for_each/);
  assert.throws(() => expandDynamicProviderBlock(dynamic('dynamic "item" { for_each = [] }'), schemas, {}, {}), /exactly one content block/);
  assert.throws(() => expandDynamicProviderBlock(dynamic('dynamic "item" { for_each = []\n content {}\n content {} }'), schemas, {}, {}), /exactly one content block/);
  const item = dynamic('dynamic "item" { for_each = []\n content {} }');
  const forEach = item.body.items.find((entry) => entry.kind === 'attribute' && entry.name === 'for_each');
  const duplicate = { ...item, body: { ...item.body, items: [forEach, forEach, ...item.body.items.filter((entry) => entry !== forEach)] } };
  assert.throws(() => expandDynamicProviderBlock(duplicate, schemas, {}, {}), /specified more than once/);
  const noLabel = dynamic('dynamic "item" { for_each = []\n content {} }');
  assert.throws(() => expandDynamicProviderBlock({ ...noLabel, labels: [] }, schemas, {}, {}), /not defined in the provider schema/);
  assert.throws(() => expandDynamicProviderBlock(dynamic('dynamic "item" { for_each = []\n iterator = entry.key\n content {} }'), schemas, {}, {}), /single variable name/);
  assert.throws(() => expandDynamicProviderBlock(dynamic('dynamic "item" { for_each = null\n content {} }'), schemas, {}, {}), /cannot be null/);
  assert.throws(() => expandDynamicProviderBlock(dynamic('dynamic "item" { for_each = []\n unknown = true\n content {} }'), schemas, {}, {}), /accepts for_each/);
  assert.throws(() => expandDynamicProviderBlock(dynamic('dynamic "item" { for_each = []\n labels = ["x"]\n content {} }'), schemas, {}, {}), /require 0 dynamic label/);
  assert.throws(() => expandDynamicProviderBlock(dynamic('dynamic "named" { for_each = {}\n labels = []\n content {} }'), schemas, {}, {}), /require 1 dynamic label/);
});

test('dynamic blocks handle empty and all iterable collections with marks', () => {
  const empty = expandDynamicProviderBlock(dynamic('dynamic "item" { for_each = var.items\n content {} }'), schemas,
    scope({ var: objectValue(new Map([['items', mapValue(new Map())]])) }), {});
  assert.deepEqual(empty, []);

  const block = dynamic('dynamic "item" { for_each = var.items\n iterator = entry\n content {} }');
  const expand = (items, marks = {}) => expandDynamicProviderBlock(block, schemas,
    scope({ var: objectValue(new Map([['items', items]])) }), marks);
  assert.equal(expand(mapValue(new Map([['b', stringValue('two')], ['a', stringValue('one')]]))).length, 2);
  assert.equal(expand(listValue([stringValue('one')])).length, 1);
  assert.equal(expand(tupleValue([stringValue('one')])).length, 1);
  assert.equal(expand(setValue([stringValue('one')])).length, 1);
  assert.equal(expand(unknownValue({ kind: 'list', elementType: stringType }))[0].unknown, true);
  assert.equal(expand(withSensitive(tupleValue([stringValue('secret')]), true))[0].sensitive, true);
  assert.equal(expand(tupleValue([stringValue('one')]), { sensitive: true })[0].sensitive, true);
  assert.equal(expand(withEphemeral(tupleValue([stringValue('temporary')]), true))[0].ephemeral, true);
  assert.equal(expand(tupleValue([stringValue('one')]), { ephemeral: true })[0].ephemeral, true);
  assert.throws(() => expand(numberValue(1)), /requires an iterable collection/);
  assert.throws(() => expand(unknownValue({ kind: 'number' })), /requires an iterable collection/);
});

test('dynamic labels must evaluate to known unmarked strings', () => {
  const named = dynamic('dynamic "named" { for_each = var.items\n labels = [entry.value]\n iterator = entry\n content {} }');
  const expand = (value) => expandDynamicProviderBlock(named, schemas,
    scope({ var: objectValue(new Map([['items', mapValue(new Map([['key', value]]))]])) }), {});
  assert.equal(expand(stringValue('label'))[0].block.labels[0], 'label');
  assert.throws(() => expand(withSensitive(stringValue('secret'), true)), /known, unmarked string/);
  assert.throws(() => expand(withEphemeral(stringValue('temporary'), true)), /known, unmarked string/);
  assert.throws(() => expand(unknownValue(stringType)), /known, unmarked string/);
});
