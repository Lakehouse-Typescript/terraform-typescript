import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { containsUnknown, deferredDataPlan } from '../dist/operations/provider-data-plan.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import {
  dynamicType,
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

function parsedBlock(source) {
  const parsed = parseHcl(source, 'provider-data-plan.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const block = parsed.body.items.find((item) => item.kind === 'block');
  assert.ok(block);
  return block;
}

function providerSchema(valueType = { kind: 'object', attributes: new Map([['name', stringType]]) }) {
  return {
    version: 0,
    attributes: new Map([['name', {
      name: 'name',
      type: stringType,
      required: false,
      optional: true,
      computed: false,
      sensitive: false,
      writeOnly: false,
    }]]),
    nestedBlocks: new Map(),
    valueType,
  };
}

function nestedSchema() {
  const childSchema = providerSchema();
  return {
    version: 0,
    attributes: new Map(),
    nestedBlocks: new Map([['setting', {
      name: 'setting',
      mode: 'list',
      schema: childSchema,
      minItems: 0,
      maxItems: 0,
    }]]),
    valueType: {
      kind: 'object',
      attributes: new Map([['setting', { kind: 'list', elementType: childSchema.valueType }]]),
    },
  };
}

function scope(nameValue = stringValue('one')) {
  return objectValue(new Map([
    ['var', objectValue(new Map([['name', nameValue]]))],
  ]));
}

function operation(block, currentScope = scope(), dependencies = [], conditionScopePaths) {
  return {
    data_block: block,
    data_scope: encodeDynamicValue(currentScope, dynamicType).msgpack.toString('base64'),
    condition_scope_paths: conditionScopePaths,
    dependencies,
  };
}

test('classifies deferred data values from configuration and pending dependencies', () => {
  const block = parsedBlock('data "example_lookup" "item" { name = var.name }');
  const normal = deferredDataPlan(operation(block), providerSchema(), { changes: [] });
  assert.ok(normal);
  assert.equal(normal.reason, undefined);

  const completedDependency = deferredDataPlan(
    operation(block, scope(), ['example_item.complete']),
    providerSchema(),
    { changes: [] },
  );
  assert.equal(completedDependency?.reason, undefined);

  const unknownConfiguration = deferredDataPlan(
    operation(block, scope(unknownValue(stringType))), providerSchema(), { changes: [], data_reads: [] },
  );
  assert.equal(unknownConfiguration?.reason, 'config_unknown');

  const exactDependency = deferredDataPlan(
    operation(block, scope(), ['example_item.parent']),
    providerSchema(),
    { changes: [{ address: 'example_item.parent', action: 'create' }] },
  );
  assert.equal(exactDependency?.reason, 'dependency_pending');

  const indexedDependency = deferredDataPlan(
    operation(block, scope(), ['example_item.parent']),
    providerSchema(),
    { changes: [{ address: 'example_item.parent[0]', action: 'create' }] },
  );
  assert.equal(indexedDependency?.reason, 'dependency_pending');

  const pendingDataRead = deferredDataPlan(
    operation(block, scope(), ['data.example_lookup.parent']),
    providerSchema(),
    { changes: [], data_reads: ['data.example_lookup.parent["east"]'] },
  );
  assert.equal(pendingDataRead?.reason, 'dependency_pending');

  const nestedUnknownConfiguration = deferredDataPlan(
    operation(parsedBlock(`data "example_lookup" "item" {
  setting { name = var.name }
}`), scope(unknownValue(stringType))),
    nestedSchema(),
    { changes: [] },
  );
  assert.equal(nestedUnknownConfiguration?.reason, 'config_unknown');
});

test('skips data blocks that cannot be classified safely', () => {
  const ordinarySchema = providerSchema();
  const plan = { changes: [], data_reads: [] };
  assert.equal(deferredDataPlan(
    operation(parsedBlock('data "example_lookup" "item" { name = upper("one") }')),
    ordinarySchema,
    plan,
  ), undefined);
  assert.equal(deferredDataPlan(
    operation(parsedBlock(`data "example_lookup" "item" {
  dynamic "setting" {
    for_each = []
    content { name = "one" }
  }
}`)),
    ordinarySchema,
    plan,
  ), undefined);
  assert.equal(deferredDataPlan(
    operation(parsedBlock(`data "example_lookup" "item" {
  setting { name = upper("one") }
}`)),
    nestedSchema(),
    plan,
  ), undefined);
  assert.equal(deferredDataPlan({ ...operation(parsedBlock('data "example_lookup" "item" {}')), data_scope: '' }, ordinarySchema, plan), undefined);
  assert.equal(deferredDataPlan(
    operation(parsedBlock('data "example_lookup" "item" {}'), unknownValue(dynamicType)),
    ordinarySchema,
    plan,
  ), undefined);
  assert.equal(deferredDataPlan(
    operation(parsedBlock('data "example_lookup" "item" {}'), stringValue('not an object')),
    ordinarySchema,
    plan,
  ), undefined);
  assert.equal(deferredDataPlan(
    operation(parsedBlock(`data "example_lookup" "item" {
  name = "one"
  extra = "invalid"
}`)),
    ordinarySchema,
    plan,
  ), undefined);
  assert.equal(deferredDataPlan(
    operation(parsedBlock('data "example_lookup" "item" { name = "one" }'), scope(), [], '{invalid'),
    ordinarySchema,
    plan,
  ), undefined);
  assert.equal(deferredDataPlan(
    operation(parsedBlock('data "example_lookup" "item" { name = "one" }')),
    providerSchema(stringType),
    plan,
  ), undefined);
});

test('detects unknown values through Terraform collection shapes', () => {
  assert.equal(containsUnknown(unknownValue(stringType)), true);
  assert.equal(containsUnknown(nullValue()), false);
  assert.equal(containsUnknown(stringValue('known')), false);
  assert.equal(containsUnknown(objectValue(new Map([['nested', unknownValue(stringType)]]))), true);
  assert.equal(containsUnknown(mapValue(new Map([['nested', stringValue('known')]]))), false);
  assert.equal(containsUnknown(listValue([unknownValue(stringType)])), true);
  assert.equal(containsUnknown(setValue([stringValue('known')])), false);
  assert.equal(containsUnknown(tupleValue([stringValue('known'), unknownValue(stringType)])), true);
});
