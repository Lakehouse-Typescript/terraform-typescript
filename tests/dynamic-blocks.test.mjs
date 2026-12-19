import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { parseHclJson } from '../dist/hcl/json.js';
import { referencesInBody } from '../dist/hcl/references.js';
import { decodeJsonConfiguration } from '../dist/config/json-model.js';
import { evaluateProviderBlock } from '../dist/providers/configuration.js';
import { isSensitiveMark, objectValue, setValue, stringType, stringValue, tupleValue, unknownValue, withEphemeral, withSensitive } from '../dist/runtime/value.js';

function schema(attributes = [], nested = []) {
  const fields = new Map(attributes.map((name) => [name, {
    name, type: stringType, required: true, optional: false, computed: false, sensitive: false, writeOnly: false,
  }]));
  const blocks = new Map(nested.map(([name, mode, child]) => [name, {
    name, mode, schema: child, minItems: 0, maxItems: 0,
  }]));
  const types = new Map([...fields].map(([name, field]) => [name, field.type]));
  for (const [name, mode, child] of nested) {
    types.set(name, mode === 'single' || mode === 'group' ? child.valueType : { kind: mode, elementType: child.valueType });
  }
  return { version: 0, attributes: fields, nestedBlocks: blocks, valueType: { kind: 'object', attributes: types } };
}

const part = schema(['value']);
const rule = schema(['value'], [['part', 'list', part]]);
const root = schema(['name'], [['replica', 'list', part], ['rule', 'map', rule]]);
const object = (entries) => objectValue(new Map(Object.entries(entries)));
const string = stringValue;
const field = (value, name) => value.value.get(name);

function block(source) {
  const parsed = parseHcl(`resource "example_item" "test" {\n${source}\n}`);
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.body.items[0];
}

test('expands nested blocks with scoped iterators and labels', () => {
  const resource = block(`
name = "test"
replica { value = "static" }
dynamic "replica" {
  for_each = toset(["b", "a"])
  content { value = replica.key }
}
dynamic "rule" {
  for_each = var.groups
  iterator = var
  labels = [var.key]
  content {
    value = var.value.name
    dynamic "part" {
      for_each = var.value.parts
      iterator = entry
      content { value = format("%s:%s", var.key, entry.value) }
    }
  }
}`);
  const groups = object({
    second: object({ name: string('two'), parts: tupleValue([string('y')]) }),
    first: object({ name: string('one'), parts: tupleValue([string('x'), string('z')]) }),
  });
  const result = evaluateProviderBlock(resource, root, { var: object({ groups }) }, { role: 'resource' });
  assert.deepEqual(field(result, 'replica').value.map((item) => field(item, 'value').value), ['static', 'a', 'b']);
  const rules = field(result, 'rule').value;
  assert.deepEqual([...rules.keys()], ['first', 'second']);
  assert.deepEqual(field(rules.get('first'), 'part').value.map((item) => field(item, 'value').value), ['first:x', 'first:z']);
  assert.deepEqual(referencesInBody(resource).map((reference) => reference.root), ['var']);
});

test('preserves unknown and sensitive dynamic collections', () => {
  const resource = block(`
name = "test"
dynamic "replica" {
  for_each = var.items
  iterator = item
  content { value = item.value }
}`);
  const evaluate = (items) => evaluateProviderBlock(resource, root, { var: object({ items }) }, { role: 'resource' });
  const unknown = field(evaluate(unknownValue({ kind: 'list', elementType: stringType })), 'replica');
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.type.kind, 'list');
  const marked = field(evaluate(withSensitive(tupleValue([string('secret')]), true)), 'replica');
  assert.equal(isSensitiveMark(field(marked.value[0], 'value')), true);
  assert.throws(() => evaluate(withEphemeral(tupleValue([string('temporary')]), true)), /Ephemeral values/);
});

test('validates dynamic block syntax and collection types', () => {
  const invalid = [
    'dynamic "missing" { for_each = []\n content {} }',
    'dynamic "replica" { content {} }',
    'dynamic "replica" { for_each = null\n content {} }',
    'dynamic "replica" { for_each = "text"\n content {} }',
    'dynamic "replica" { for_each = []\n iterator = var.item\n content {} }',
    'dynamic "replica" { for_each = []\n labels = ["x"]\n content {} }',
    'dynamic "replica" { for_each = []\n content {}\n content {} }',
    'dynamic "rule" { for_each = ["x"]\n content { value = "x" } }',
  ];
  for (const source of invalid) {
    assert.throws(() => evaluateProviderBlock(block(`name = "test"\n${source}`), root, {}, { role: 'resource' }));
  }
});

test('expands dynamic blocks in JSON configuration', () => {
  const json = parseHclJson(JSON.stringify({ resource: { example_item: { test: {
    name: 'test', dynamic: { replica: {
      for_each: '${var.items}', iterator: 'entry', content: { value: '${entry.value}' },
    } },
  } } } }));
  const decoded = decodeJsonConfiguration(json.value, 'main.tf.json');
  assert.deepEqual(decoded.diagnostics, []);
  const result = evaluateProviderBlock(decoded.body.items[0], root,
    { var: object({ items: tupleValue([string('one'), string('two')]) }) }, { role: 'resource' });
  assert.deepEqual(field(result, 'replica').value.map((item) => field(item, 'value').value), ['one', 'two']);
});

test('decodes schema-defined JSON blocks, labels, and nested dynamic blocks', () => {
  const json = parseHclJson(JSON.stringify({ resource: { example_item: { test: {
    name: 'test', replica: [{ value: 'first' }], rule: { a: {
      value: 'rule', part: [{ value: 'static' }], dynamic: { part: {
        for_each: '${var.items}', iterator: 'entry', content: { value: '${entry.value}' },
      } },
    } },
  } } } }));
  const decoded = decodeJsonConfiguration(json.value, 'main.tf.json');
  assert.deepEqual(decoded.diagnostics, []);
  const result = evaluateProviderBlock(decoded.body.items[0], root,
    { var: object({ items: tupleValue([string('dynamic')]) }) }, { role: 'resource' });
  assert.equal(field(result, 'replica').value.length, 1);
  const parts = field(field(result, 'rule').value.get('a'), 'part').value;
  assert.deepEqual(parts.map((item) => field(item, 'value').value), ['static', 'dynamic']);

  const namedStore = parseHclJson('{"resource":{"example_item":{"test":{"store":"value"}}}}');
  const storeBlock = decodeJsonConfiguration(namedStore.value, 'main.tf.json').body.items[0];
  assert.equal(field(evaluateProviderBlock(storeBlock, schema(['store']), {}, { role: 'resource' }), 'store').value, 'value');
});
