import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl, parseHclExpression } from '../dist/hcl/parser.js';
import {
  moduleInstanceOperationAddress,
  moduleInstanceReferenceSuffix,
  moduleScopeValues,
  withProviderDataValues,
  withProviderResourceValues,
  withUnknownResourceValues,
} from '../dist/modules/planning.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { dynamicType, objectValue, stringValue, unknownValue } from '../dist/runtime/value.js';

function expression(source) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return parsed.expression;
}

test('resolves module reference suffixes from literal and evaluated indexes', () => {
  assert.equal(moduleInstanceReferenceSuffix(expression('module.child.name')), undefined);
  assert.equal(moduleInstanceReferenceSuffix(expression('module.child["east"].name')), '["east"]');
  assert.equal(moduleInstanceReferenceSuffix(expression('module.child[2].name')), '[2]');
  assert.equal(moduleInstanceReferenceSuffix(expression('module.child[var.key].name'), {
    var: objectValue(new Map([['key', stringValue('west')]])),
  }), '["west"]');
  assert.equal(moduleInstanceReferenceSuffix(expression('module.child[var.key].name'), {
    var: objectValue(new Map([['key', unknownValue({ kind: 'string' })]])),
  }), undefined);
  assert.equal(moduleInstanceReferenceSuffix(expression('module.child[var.key].name'), {
    var: objectValue(new Map([['key', stringValue('secret', true)]])),
  }), '["secret"]');
  assert.equal(moduleInstanceReferenceSuffix(expression('module.child[var.missing].name'), {
    var: objectValue(new Map()),
  }), undefined);
  assert.equal(moduleInstanceReferenceSuffix(expression('module.child[true].name'), {}), undefined);
  assert.equal(moduleInstanceReferenceSuffix(expression('module.child[-1].name'), {}), undefined);
});

test('decodes module scope payloads and ignores absent, invalid, and non-object values', () => {
  const values = objectValue(new Map([['answer', stringValue('forty-two')]]));
  const encoded = Buffer.from(encodeDynamicValue(values, dynamicType).msgpack).toString('base64');
  const scalar = Buffer.from(encodeDynamicValue(stringValue('scalar'), dynamicType).msgpack).toString('base64');

  assert.equal(moduleScopeValues(undefined), undefined);
  assert.equal(moduleScopeValues('not a dynamic value'), undefined);
  assert.equal(moduleScopeValues(scalar), undefined);
  assert.equal(moduleScopeValues(encoded).answer.value, 'forty-two');
});

test('merges provider resource, data, and unknown values with malformed scopes', () => {
  const existing = objectValue(new Map([['saved', stringValue('keep')]]));
  const scope = {
    example_item: existing,
    resource: objectValue(new Map([['prior_type', existing]])),
    data: objectValue(new Map([
      ['example_lookup', objectValue(new Map([['saved', stringValue('data')]]))],
      ['wrong_shape', stringValue('ignored')],
    ])),
  };
  const resourceValues = withProviderResourceValues(scope, new Map([
    ['example_item.created', stringValue('new')],
    ['malformed', stringValue('ignored')],
    ['too.many.parts', stringValue('ignored')],
  ]));
  assert.equal(resourceValues.example_item.value.get('saved').value, 'keep');
  assert.equal(resourceValues.example_item.value.get('created').value, 'new');
  assert.equal(resourceValues.resource.value.get('prior_type'), existing);
  assert.equal(resourceValues.resource.value.get('example_item').value.get('created').value, 'new');

  const dataValues = withProviderDataValues(scope, new Map([
    ['data.example_lookup.created', stringValue('new-data')],
    ['example_lookup.invalid', stringValue('ignored')],
    ['data.too.many.parts', stringValue('ignored')],
  ]));
  assert.equal(dataValues.data.value.get('example_lookup').value.get('saved').value, 'data');
  assert.equal(dataValues.data.value.get('example_lookup').value.get('created').value, 'new-data');
  const malformed = withProviderResourceValues({ example_item: stringValue('wrong'), resource: stringValue('wrong') },
    new Map([['example_item.created', stringValue('new')]]));
  assert.equal(malformed.example_item.value.get('created').value, 'new');
  const malformedData = withProviderDataValues({ data: stringValue('wrong') }, new Map());
  assert.equal(malformedData.data.value.size, 0);

  const parsed = parseHcl('resource "example_item" "created" {}\ndata "example_lookup" "created" {}', 'scope.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const filled = withUnknownResourceValues(scope, parsed.body.items);
  assert.equal(filled.example_item.value.get('created').state, 'unknown');
  assert.equal(filled.data.value.get('example_lookup').value.get('created').state, 'unknown');
  assert.equal(filled.resource.value.get('example_item').value.get('created').state, 'unknown');
  const wrongShapes = withUnknownResourceValues({ example_item: stringValue('wrong'), data: stringValue('wrong') }, parsed.body.items);
  assert.equal(wrongShapes.example_item.value.get('created').state, 'unknown');
  assert.equal(wrongShapes.data.value.get('example_lookup').value.get('created').state, 'unknown');
});

test('formats module instance operation addresses', () => {
  assert.equal(moduleInstanceOperationAddress('module.child.item'), 'module.child.item');
  assert.equal(moduleInstanceOperationAddress('module.child.item', { kind: 'number', value: 2 }), 'module.child.item[2]');
  assert.equal(moduleInstanceOperationAddress('module.child.item', { kind: 'string', value: 'east' }), 'module.child.item["east"]');
});
