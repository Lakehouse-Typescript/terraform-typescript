import assert from 'node:assert/strict';
import test from 'node:test';
import { assertNoWriteOnlyValues, stripWriteOnlyValues } from '../dist/providers/write-only.js';
import {
  dynamicType,
  listValue,
  mapValue,
  nullValue,
  objectValue,
  setValue,
  stringType,
  stringValue,
  unknownValue,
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

function schema(attributes = [], nestedBlocks = []) {
  const attributeMap = new Map(attributes.map((item) => [item.name, item]));
  return {
    version: 0,
    attributes: attributeMap,
    nestedBlocks: new Map(nestedBlocks.map((item) => [item.name, item])),
    valueType: { kind: 'object', attributes: new Map([...attributeMap].map(([name, item]) => [name, item.type])) },
  };
}

function nestedValue(secret = 'hidden') {
  return objectValue(new Map([
    ['secret', stringValue(secret)],
    ['visible', stringValue('visible')],
  ]));
}

const nestedSchema = schema([
  attribute('secret', stringType, { writeOnly: true }),
  attribute('visible'),
]);

test('strips write-only attributes through nested single, list, set, and map values', () => {
  const attributes = [
    attribute('secret', stringType, { writeOnly: true }),
    attribute('plain'),
    attribute('single', dynamicType, { nestedAttributes: nestedSchema.attributes }),
    attribute('list', dynamicType, { nestedMode: 'list', nestedAttributes: nestedSchema.attributes }),
    attribute('set', dynamicType, { nestedMode: 'set', nestedAttributes: nestedSchema.attributes }),
    attribute('map', dynamicType, { nestedMode: 'map', nestedAttributes: nestedSchema.attributes }),
    attribute('fallback', dynamicType, { nestedMode: 'other', nestedAttributes: nestedSchema.attributes }),
  ];
  const root = schema(attributes);
  const source = objectValue(new Map([
    ['secret', stringValue('top-secret')],
    ['plain', stringValue('stored')],
    ['single', nestedValue()],
    ['list', listValue([nestedValue()])],
    ['set', setValue([nestedValue()])],
    ['map', mapValue(new Map([['first', nestedValue()]]))],
    ['fallback', nestedValue()],
  ]));
  const result = stripWriteOnlyValues(source, root);
  const values = result.value;
  assert.equal(values.get('secret').state, 'null');
  assert.equal(values.get('plain').value, 'stored');
  assert.equal(values.get('single').value.get('secret').state, 'null');
  assert.equal(values.get('list').value[0].value.get('secret').state, 'null');
  assert.equal(values.get('set').value[0].value.get('secret').state, 'null');
  assert.equal(values.get('map').value.get('first').value.get('secret').state, 'null');
  assert.equal(values.get('fallback').value.get('secret').state, 'null');
  assert.equal(result.type, root.valueType);
});

test('strips write-only values in nested blocks across all supported modes', () => {
  const nestedBlocks = [
    { name: 'single', mode: 'single', schema: nestedSchema, minItems: 0, maxItems: 0 },
    { name: 'group', mode: 'group', schema: nestedSchema, minItems: 0, maxItems: 0 },
    { name: 'list', mode: 'list', schema: nestedSchema, minItems: 0, maxItems: 0 },
    { name: 'set', mode: 'set', schema: nestedSchema, minItems: 0, maxItems: 0 },
    { name: 'map', mode: 'map', schema: nestedSchema, minItems: 0, maxItems: 0 },
  ];
  const root = schema([], nestedBlocks);
  const source = objectValue(new Map([
    ['single', nestedValue()],
    ['group', nestedValue()],
    ['list', listValue([nestedValue()])],
    ['set', setValue([nestedValue()])],
    ['map', mapValue(new Map([['first', nestedValue()]]))],
  ]));
  const values = stripWriteOnlyValues(source, root).value;
  assert.equal(values.get('single').value.get('secret').state, 'null');
  assert.equal(values.get('group').value.get('secret').state, 'null');
  assert.equal(values.get('list').value[0].value.get('secret').state, 'null');
  assert.equal(values.get('set').value[0].value.get('secret').state, 'null');
  assert.equal(values.get('map').value.get('first').value.get('secret').state, 'null');
});

test('keeps unknown and mismatched value shapes unchanged', () => {
  const root = schema([
    attribute('secret', stringType, { writeOnly: true }),
    attribute('nested', dynamicType, { nestedMode: 'list', nestedAttributes: nestedSchema.attributes }),
  ]);
  const unknown = unknownValue(root.valueType);
  assert.strictEqual(stripWriteOnlyValues(unknown, root), unknown);
  const scalar = stringValue('unchanged');
  assert.strictEqual(stripWriteOnlyValues(scalar, root), scalar);
  const wrongNestedShape = objectValue(new Map([
    ['secret', stringValue('kept')],
    ['nested', mapValue(new Map([['not-list', nestedValue()]]))],
  ]));
  const result = stripWriteOnlyValues(wrongNestedShape, root);
  assert.equal(result.value.get('secret').state, 'null');
  assert.equal(result.value.get('nested').value.get('not-list').value.get('secret').value, 'hidden');
});

test('rejects write-only provider results with precise paths and permits nulls', () => {
  const root = schema([
    attribute('secret', stringType, { writeOnly: true }),
    attribute('single', dynamicType, { nestedAttributes: nestedSchema.attributes }),
    attribute('list', dynamicType, { nestedMode: 'list', nestedAttributes: nestedSchema.attributes }),
    attribute('set', dynamicType, { nestedMode: 'set', nestedAttributes: nestedSchema.attributes }),
    attribute('map', dynamicType, { nestedMode: 'map', nestedAttributes: nestedSchema.attributes }),
  ]);
  const withValue = (name, value) => objectValue(new Map([[name, value]]));
  assert.throws(() => assertNoWriteOnlyValues(withValue('secret', stringValue('returned')), root, 'example.item'), /example\.item\.secret/);
  assert.doesNotThrow(() => assertNoWriteOnlyValues(withValue('secret', nullValue()), root, 'example.item'));
  assert.throws(() => assertNoWriteOnlyValues(withValue('single', nestedValue()), root, 'example.item'), /example\.item\.single\.secret/);
  assert.throws(() => assertNoWriteOnlyValues(withValue('list', listValue([nestedValue()])), root, 'example.item'), /example\.item\.list\[0\]\.secret/);
  assert.throws(() => assertNoWriteOnlyValues(withValue('set', setValue([nestedValue()])), root, 'example.item'), /example\.item\.set\[0\]\.secret/);
  assert.throws(() => assertNoWriteOnlyValues(withValue('map', mapValue(new Map([['first', nestedValue()]]))), root, 'example.item'), /example\.item\.map\.first\.secret/);
  assert.doesNotThrow(() => assertNoWriteOnlyValues(unknownValue(root.valueType), root, 'example.item'));

  const cleared = objectValue(new Map([
    ['secret', nullValue()],
    ['single', objectValue(new Map([['secret', nullValue()], ['visible', stringValue('ok')]]))],
    ['list', listValue([objectValue(new Map([['secret', nullValue()], ['visible', stringValue('ok')]]))])],
    ['map', mapValue(new Map([['first', objectValue(new Map([['secret', nullValue()], ['visible', stringValue('ok')]]))]]))],
  ]));
  assert.doesNotThrow(() => assertNoWriteOnlyValues(cleared, root, 'example.item'));
  const mismatched = objectValue(new Map([
    ['list', stringValue('unexpected scalar')],
    ['map', listValue([nestedValue()])],
  ]));
  assert.doesNotThrow(() => assertNoWriteOnlyValues(mismatched, root, 'example.item'));
  const unknownChild = objectValue(new Map([['list', listValue([unknownValue()])]]));
  assert.doesNotThrow(() => assertNoWriteOnlyValues(unknownChild, root, 'example.item'));
});

test('checks write-only values in nested blocks and ignores unknown nested values', () => {
  for (const [mode, value, path] of [
    ['single', nestedValue(), 'single.secret'],
    ['group', nestedValue(), 'group.secret'],
    ['list', listValue([nestedValue()]), 'list[0].secret'],
    ['set', setValue([nestedValue()]), 'set[0].secret'],
    ['map', mapValue(new Map([['first', nestedValue()]])), 'map.first.secret'],
  ]) {
    const blockSchema = schema([], [{ name: mode, mode, schema: nestedSchema, minItems: 0, maxItems: 0 }]);
    assert.throws(() => assertNoWriteOnlyValues(objectValue(new Map([[mode, value]])), blockSchema, 'example.item'), new RegExp(`example\\.item\\.${path.replaceAll('.', '\\.').replaceAll('[', '\\[').replaceAll(']', '\\]')}`));
  }
  const blockSchema = schema([], [{ name: 'list', mode: 'list', schema: nestedSchema, minItems: 0, maxItems: 0 }]);
  assert.doesNotThrow(() => assertNoWriteOnlyValues(objectValue(new Map([['list', unknownValue()]])), blockSchema, 'example.item'));
  assert.doesNotThrow(() => assertNoWriteOnlyValues(objectValue(new Map([['list', stringValue('unexpected scalar')]])), blockSchema, 'example.item'));
  const mapBlock = schema([], [{ name: 'map', mode: 'map', schema: nestedSchema, minItems: 0, maxItems: 0 }]);
  assert.doesNotThrow(() => assertNoWriteOnlyValues(objectValue(new Map([['map', listValue([nestedValue()])]])), mapBlock, 'example.item'));
});
