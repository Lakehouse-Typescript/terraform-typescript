import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl, parseHclExpression } from '../dist/hcl/parser.js';
import {
  applyIgnoreChanges,
  ignoreChangesFor,
  parseIgnoreChanges,
  replacementPaths,
  requiredReplacements,
} from '../dist/operations/ignore-changes.js';
import {
  listValue,
  mapValue,
  nullValue,
  objectValue,
  setValue,
  stringType,
  stringValue,
  unknownValue,
} from '../dist/runtime/value.js';

function expression(source, filename = 'main.tf') {
  const parsed = parseHclExpression(source, filename);
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.expression);
  return parsed.expression;
}

function resource(expressionSource) {
  const parsed = parseHcl(`resource "example_item" "test" {
  lifecycle {
    ignore_changes = ${expressionSource}
  }
}
`);
  assert.deepEqual(parsed.diagnostics, []);
  const block = parsed.body.items[0];
  assert.equal(block?.kind, 'block');
  return block;
}

function attribute(name, options = {}) {
  return {
    name,
    type: stringType,
    required: false,
    optional: false,
    computed: false,
    sensitive: false,
    writeOnly: false,
    ...options,
  };
}

function blockSchema(attributes = [], nestedBlocks = []) {
  return {
    version: 0,
    attributes: new Map(attributes.map((item) => [item.name, item])),
    nestedBlocks: new Map(nestedBlocks.map((item) => [item.name, item])),
    valueType: objectValue(new Map()).type,
  };
}

function values(value) {
  return value.value;
}

function typedNull(type) {
  return { type, state: 'null', sensitive: false };
}

test('parses all forms and rejects dynamic or malformed ignore paths', () => {
  assert.deepEqual(parseIgnoreChanges(expression('all')), { all: true, paths: [] });
  assert.deepEqual(parseIgnoreChanges(expression('"all"', 'main.tf.json')), { all: true, paths: [] });
  assert.deepEqual(parseIgnoreChanges(expression('[input, settings["primary"].name, items[2].value]')), {
    all: false,
    paths: [
      [{ kind: 'attribute', name: 'input' }],
      [{ kind: 'attribute', name: 'settings' }, { kind: 'key', name: 'primary' }, { kind: 'attribute', name: 'name' }],
      [{ kind: 'attribute', name: 'items' }, { kind: 'index', index: 2 }, { kind: 'attribute', name: 'value' }],
    ],
  });
  assert.deepEqual(parseIgnoreChanges(expression('["settings.primary"]')).paths, [
    [{ kind: 'attribute', name: 'settings' }, { kind: 'attribute', name: 'primary' }],
  ]);

  for (const source of ['1', '[42]', '["input["]', '["${var.path}"]', '[input[var.key]]', '[input[-1]]',
    '[input[9007199254740992]]']) {
    assert.throws(() => parseIgnoreChanges(expression(source)), /ignore_changes|Invalid/);
  }
  assert.equal(ignoreChangesFor(resource('[input]'))?.all, false);
  const withoutLifecycle = parseHcl('resource "example_item" "test" {}').body.items[0];
  assert.equal(ignoreChangesFor(withoutLifecycle), undefined);
});

test('retains nested attributes, map entries, and list indexes from prior values', () => {
  const schema = blockSchema([
    attribute('settings'),
    attribute('labels'),
    attribute('items'),
    attribute('ids'),
  ]);
  const prior = objectValue(new Map([
    ['settings', mapValue(new Map([['primary', objectValue(new Map([['name', stringValue('old')]]))]]))],
    ['labels', mapValue(new Map([['keep', stringValue('old')], ['removed', stringValue('old')]]))],
    ['items', listValue([objectValue(new Map([['name', stringValue('old')]]))])],
    ['ids', listValue([stringValue('old-id')])],
  ]));
  const config = objectValue(new Map([
    ['settings', mapValue(new Map([['primary', objectValue(new Map([['name', stringValue('new')]]))]]))],
    ['labels', mapValue(new Map([['keep', stringValue('new')], ['added', stringValue('new')]]))],
    ['items', listValue([objectValue(new Map([['name', stringValue('new')]]))])],
    ['ids', listValue([stringValue('new-id')])],
  ]));

  const nested = applyIgnoreChanges(resource('[settings["primary"].name]'), prior, config, schema);
  assert.equal(values(values(values(nested).get('settings')).get('primary')).get('name').value, 'old');
  const map = applyIgnoreChanges(resource('[labels["keep"], labels["removed"]]'), prior, config, schema);
  assert.equal(values(map).get('labels').value.get('keep').value, 'old');
  assert.equal(values(map).get('labels').value.get('removed').value, 'old');
  assert.equal(values(map).get('labels').value.has('added'), true);
  const list = applyIgnoreChanges(resource('[items[0].name]'), prior, config, schema);
  assert.equal(values(values(list).get('items'))[0].value.get('name').value, 'old');
  const removed = applyIgnoreChanges(resource('[labels["added"]]'), prior, config, schema);
  assert.equal(values(removed).get('labels').value.has('added'), false);
  assert.deepEqual(applyIgnoreChanges(resource('[items[2].name]'), prior, config, schema), config);
  const objectIndex = applyIgnoreChanges(resource('[settings["primary"]]'), prior, config, schema);
  assert.equal(values(objectIndex).get('settings').value.get('primary').value.get('name').value, 'old');
  const objectKey = applyIgnoreChanges(resource('[labels["keep"]]'), prior, config, schema);
  assert.equal(values(objectKey).get('labels').value.get('keep').value, 'old');
  const objectSettingsPrior = objectValue(new Map([['settings', objectValue(new Map([['primary', stringValue('old')]]))]]));
  const objectSettingsConfig = objectValue(new Map([['settings', objectValue(new Map([['primary', stringValue('new')]]))]]));
  const objectSettingKey = applyIgnoreChanges(resource('[settings["primary"]]'), objectSettingsPrior,
    objectSettingsConfig, schema);
  assert.equal(objectSettingKey.value.get('settings').value.get('primary').value, 'old');
  assert.deepEqual(applyIgnoreChanges(resource('[settings.missing]'), prior, config, schema), config);
  const mismatched = objectValue(new Map([
    ['settings', stringValue('not-an-object')],
    ['labels', mapValue(new Map())],
    ['items', stringValue('not-a-list')],
  ]));
  assert.deepEqual(applyIgnoreChanges(resource('[items[0]]'), prior, mismatched, schema), mismatched);
  const scalarPrior = objectValue(new Map([['settings', stringValue('prior')]]));
  assert.deepEqual(applyIgnoreChanges(resource('[settings.name]'), scalarPrior, config, schema), config);
  const scalarConfig = objectValue(new Map([['settings', stringValue('configured')]]));
  assert.deepEqual(applyIgnoreChanges(resource('[settings.name]'), prior, scalarConfig, schema), scalarConfig);
  const emptyMapState = objectValue(new Map([['labels', mapValue(new Map())]]));
  const nullMapConfig = objectValue(new Map([['labels', typedNull({ kind: 'map', elementType: stringType })]]));
  assert.equal(applyIgnoreChanges(resource('[labels["absent"]]'), emptyMapState, nullMapConfig, schema)
    .value.get('labels').state, 'null');
  const priorMapState = objectValue(new Map([['labels', mapValue(new Map([['keep', stringValue('old')]]))]]));
  const nullMapWithPrior = objectValue(new Map([['labels', typedNull({ kind: 'map', elementType: stringType })]]));
  assert.equal(applyIgnoreChanges(resource('[labels["keep"]]'), priorMapState, nullMapWithPrior, schema)
    .value.get('labels').value.get('keep').value, 'old');
  assert.equal(applyIgnoreChanges(resource('[settings.name]'), prior, unknownValue(), schema).state, 'unknown');
  const plainBlock = parseHcl('resource "example_item" "plain" {}').body.items[0];
  assert.equal(applyIgnoreChanges(plainBlock, prior, config, schema), config);
});

test('validates schema paths and applies ignore all across computed nested values', () => {
  const nestedAttributeSchema = attribute('nested', {
    nestedMode: 'single',
    nestedAttributes: new Map([
      ['id', attribute('id', { computed: true })],
      ['name', attribute('name', { optional: true })],
    ]),
  });
  const nestedObjectType = objectValue(new Map([['id', stringValue('')], ['name', stringValue('')]])).type;
  const nestedMapSchema = attribute('nested_map', {
    type: { kind: 'map', elementType: nestedObjectType },
    nestedMode: 'map',
    nestedAttributes: new Map([
      ['id', attribute('id', { computed: true })],
      ['name', attribute('name', { optional: true })],
    ]),
  });
  const nestedUnknownSchema = attribute('nested_unknown', {
    type: { kind: 'map', elementType: nestedObjectType },
    nestedMode: 'map',
    nestedAttributes: new Map([['id', attribute('id', { computed: true })]]),
  });
  const nestedScalarSchema = attribute('nested_scalar', {
    nestedMode: 'single',
    nestedAttributes: new Map([['id', attribute('id', { computed: true })]]),
  });
  const nestedSetSchema = attribute('nested_set', {
    type: { kind: 'set', elementType: nestedObjectType },
    nestedMode: 'set',
    nestedAttributes: new Map([['id', attribute('id', { computed: true })]]),
  });
  const nestedListSchema = attribute('nested_list_unknown', {
    type: { kind: 'list', elementType: nestedObjectType },
    nestedMode: 'list',
    nestedAttributes: new Map([['id', attribute('id', { computed: true })]]),
  });
  const childBlockSchema = blockSchema([
    attribute('id', { computed: true }),
    attribute('value', { optional: true }),
  ]);
  const schema = blockSchema([
    attribute('id', { computed: true }),
    attribute('value', { optional: true, computed: true }),
    nestedAttributeSchema,
    nestedMapSchema,
    nestedUnknownSchema,
    nestedScalarSchema,
    nestedSetSchema,
    nestedListSchema,
  ], [
    { name: 'items', mode: 'list', schema: childBlockSchema, minItems: 0, maxItems: 0 },
    { name: 'map_items', mode: 'map', schema: childBlockSchema, minItems: 0, maxItems: 0 },
  ]);
  const prior = objectValue(new Map([
    ['id', stringValue('resource-id')],
    ['value', stringValue('prior-value')],
    ['nested', objectValue(new Map([['id', stringValue('nested-id')], ['name', stringValue('prior-name')]]))],
    ['nested_map', mapValue(new Map([['primary', objectValue(new Map([['id', stringValue('map-id')], ['name', stringValue('map-name')]]))]]))],
    ['nested_unknown', unknownValue({ kind: 'map', elementType: nestedObjectType })],
    ['nested_scalar', stringValue('scalar')],
    ['nested_set', setValue([objectValue(new Map([['id', stringValue('set-id')]]))])],
    ['nested_list_unknown', listValue([unknownValue(nestedObjectType)])],
    ['items', listValue([objectValue(new Map([['id', stringValue('block-id')], ['value', stringValue('prior-block')]]))])],
    ['map_items', mapValue(new Map([['primary', objectValue(new Map([['id', stringValue('map-block-id')], ['value', stringValue('map-block')]]))]]))],
  ]));
  const config = objectValue(new Map([
    ['id', nullValue()],
    ['value', stringValue('configured-value')],
    ['nested', objectValue(new Map([['id', nullValue()], ['name', stringValue('configured-name')]]))],
    ['nested_map', mapValue(new Map([['primary', objectValue(new Map([['id', nullValue()], ['name', stringValue('configured-map')]]))]]))],
    ['nested_unknown', unknownValue({ kind: 'map', elementType: nestedObjectType })],
    ['nested_scalar', stringValue('configured-scalar')],
    ['nested_set', setValue([objectValue(new Map([['id', nullValue()]]))])],
    ['nested_list_unknown', listValue([unknownValue(nestedObjectType)])],
    ['items', listValue([objectValue(new Map([['id', nullValue()], ['value', stringValue('configured-block')]]))])],
    ['map_items', mapValue(new Map([['primary', objectValue(new Map([['id', nullValue()], ['value', stringValue('configured-map-block')]]))]]))],
  ]));
  const all = resource('all');

  assert.equal(applyIgnoreChanges(all, prior, config, schema).value.get('id').state, 'null');
  assert.equal(applyIgnoreChanges(all, prior, config, schema).value.get('value').value, 'prior-value');
  assert.equal(applyIgnoreChanges(all, prior, config, schema).value.get('nested').value.get('id').state, 'null');
  assert.equal(applyIgnoreChanges(all, prior, config, schema).value.get('nested_map').value.get('primary').value.get('id').state, 'null');
  assert.equal(applyIgnoreChanges(all, prior, config, schema).value.get('nested_set').value[0].value.get('id').state, 'null');
  assert.equal(applyIgnoreChanges(all, unknownValue(nestedObjectType), config, schema).state, 'unknown');
  const scalarPrior = stringValue('scalar');
  assert.equal(applyIgnoreChanges(all, scalarPrior, config, schema).value, 'scalar');
  assert.equal(applyIgnoreChanges(all, prior, config, schema).value.get('items').value[0].value.get('id').state, 'null');
  assert.equal(applyIgnoreChanges(all, prior, config, schema).value.get('map_items').value.get('primary').value.get('id').state, 'null');
  assert.equal(applyIgnoreChanges(all, prior, config, schema, true), prior);
  assert.equal(applyIgnoreChanges(all, prior, config, new Set(['id'])), prior);
  assert.equal(applyIgnoreChanges(resource('[id]'), nullValue(), config, schema), config);
  assert.equal(applyIgnoreChanges(resource('[id]'), prior, nullValue(), schema).state, 'null');
  assert.equal(applyIgnoreChanges(resource('[id]'), prior, config, new Set(['id'])).value.get('id').value, 'resource-id');
  assert.throws(() => applyIgnoreChanges(resource('[missing]'), prior, config, schema), /not defined/);
  assert.throws(() => applyIgnoreChanges(resource('[missing]'), prior, config, new Set(['id'])), /not defined/);
  assert.equal(applyIgnoreChanges(resource('[items]'), prior, config, schema).value.get('items').value[0].value.get('value').value,
    'prior-block');
});

test('filters replacement paths for changed, write-only, and malformed paths', () => {
  const schema = blockSchema([
    attribute('name'),
    attribute('secret', { writeOnly: true }),
  ]);
  const prior = objectValue(new Map([['name', stringValue('same')], ['secret', stringValue('hidden')]]));
  const planned = objectValue(new Map([['name', stringValue('same')], ['secret', stringValue('hidden')]]));
  const path = (name) => ({ steps: [{ attribute_name: name }] });

  assert.deepEqual(requiredReplacements(undefined, prior, planned, schema), []);
  assert.deepEqual(requiredReplacements([path('name')], nullValue(), planned, schema), []);
  assert.deepEqual(requiredReplacements([path('name')], prior, planned, schema), []);
  assert.deepEqual(requiredReplacements([path('secret')], prior, planned, schema), [path('secret')]);
  assert.deepEqual(requiredReplacements([path('missing')], prior, planned, schema), [path('missing')]);
  assert.deepEqual(requiredReplacements([{}], prior, planned, schema), [{}]);
  const listPrior = objectValue(new Map([['ids', listValue([stringValue('old')])]]));
  const listPlan = objectValue(new Map([['ids', listValue([stringValue('new')])]]));
  const listReplacement = { steps: [{ attribute_name: 'ids' }, { element_key_int: '0' }] };
  assert.deepEqual(requiredReplacements([listReplacement], listPrior, listPlan, blockSchema([attribute('ids')])), [listReplacement]);
  const keyPrior = objectValue(new Map([['labels', mapValue(new Map([['primary', stringValue('old')]]))]]));
  const keyPlan = objectValue(new Map([['labels', mapValue(new Map([['primary', stringValue('new')]]))]]));
  const keyReplacement = { steps: [{ attribute_name: 'labels' }, { element_key_string: 'primary' }] };
  assert.deepEqual(requiredReplacements([keyReplacement], keyPrior, keyPlan, blockSchema([attribute('labels')])), [keyReplacement]);
  const unknownObjectType = objectValue(new Map([['child', stringValue('')]])).type;
  const unknownPrior = objectValue(new Map([['nested', unknownValue(unknownObjectType)]]));
  const unknownPlan = objectValue(new Map([['nested', unknownValue(unknownObjectType)]]));
  const unknownReplacement = { steps: [{ attribute_name: 'nested' }, { attribute_name: 'child' }] };
  assert.deepEqual(requiredReplacements([unknownReplacement], unknownPrior, unknownPlan,
    blockSchema([attribute('nested')])), [unknownReplacement]);
  const missingMapKey = { steps: [{ attribute_name: 'labels' }, { element_key_string: 'absent' }, { attribute_name: 'child' }] };
  assert.deepEqual(requiredReplacements([missingMapKey], keyPrior, keyPlan, blockSchema([attribute('labels')])), [missingMapKey]);
  const invalidListKey = { steps: [{ attribute_name: 'labels' }, { element_key_int: '0' }] };
  assert.deepEqual(requiredReplacements([invalidListKey], keyPrior, keyPlan, blockSchema([attribute('labels')])), [invalidListKey]);
  const emptyStep = { steps: [{}] };
  assert.deepEqual(requiredReplacements([emptyStep], prior, planned, schema), [emptyStep]);
  assert.deepEqual(requiredReplacements([path('name')], prior,
    objectValue(new Map([['name', stringValue('changed')]])), schema), [path('name')]);

  assert.deepEqual(replacementPaths(undefined), []);
  const nested = { steps: [
    { attribute_name: 'settings' }, { element_key_string: 'primary' }, { element_key_int: '2' },
  ] };
  assert.deepEqual(replacementPaths([nested, nested]), [['settings', 'primary', 2]]);
  assert.throws(() => replacementPaths([{}]), /invalid replacement path/);
  assert.throws(() => replacementPaths([{ steps: [null] }]), /invalid replacement path step/);
  assert.throws(() => replacementPaths([{ steps: [{ element_key_int: 'invalid' }] }]), /invalid replacement path step/);
});
