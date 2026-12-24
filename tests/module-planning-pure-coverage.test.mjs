import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import {
  moduleInstanceOperationAddress,
  moduleInstanceReferenceSuffix,
  moduleScopeValues,
  withProviderDataValues,
  withProviderResourceValues,
  withUnknownResourceValues,
} from '../dist/modules/planning.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import {
  booleanValue,
  dynamicType,
  mapValue,
  numberValue,
  objectValue,
  stringValue,
  unknownValue,
} from '../dist/runtime/value.js';

function parsedItems(source) {
  const parsed = parseHcl(source, 'module-pure-coverage.tf');
  assert.deepEqual(parsed.diagnostics, [], source);
  return parsed.body.items;
}

function moduleReference(expression) {
  return parsedItems(`output "value" { value = ${expression} }`)[0].body.items[0].value;
}

function encoded(value) {
  return Buffer.from(encodeDynamicValue(value, dynamicType).msgpack).toString('base64');
}

test('module references retain valid literal and evaluated instance suffixes', () => {
  assert.equal(moduleInstanceReferenceSuffix(moduleReference('module.child.output')), undefined);
  assert.equal(moduleInstanceReferenceSuffix(moduleReference('module.child["east"].output')), '["east"]');
  assert.equal(moduleInstanceReferenceSuffix(moduleReference('module.child[2].output')), '[2]');
  assert.equal(moduleInstanceReferenceSuffix(moduleReference('module.child[-1].output')), undefined);
  assert.equal(moduleInstanceReferenceSuffix(moduleReference('module.child[9007199254740992].output')), undefined);
  assert.equal(moduleInstanceReferenceSuffix(moduleReference('module.child[var.key].output')), undefined);
  assert.equal(moduleInstanceReferenceSuffix(moduleReference('module.child[var.key].output'), {
    var: objectValue(new Map([['key', stringValue('east')]])),
  }), '["east"]');
  assert.equal(moduleInstanceReferenceSuffix(moduleReference('module.child[var.key].output'), {
    var: objectValue(new Map([['key', numberValue('3')]])),
  }), '[3]');
  assert.equal(moduleInstanceReferenceSuffix(moduleReference('module.child[var.key].output'), {
    var: objectValue(new Map([['key', numberValue('-1')]])),
  }), undefined);
  assert.equal(moduleInstanceReferenceSuffix(moduleReference('module.child[var.key].output'), {
    var: objectValue(new Map([['key', booleanValue(true)]])),
  }), undefined);
  assert.equal(moduleInstanceReferenceSuffix(moduleReference('module.child[var.key].output'), {
    var: objectValue(new Map([['key', unknownValue()]])),
  }), undefined);
  assert.equal(moduleInstanceReferenceSuffix(moduleReference('module.child[var.key].output'), {}), undefined);
});

test('module operation addresses and encoded scopes handle valid and invalid inputs', () => {
  assert.equal(moduleInstanceOperationAddress('module.child.example_item.item'), 'module.child.example_item.item');
  assert.equal(moduleInstanceOperationAddress('example_item.item', { kind: 'number', value: 2 }), 'example_item.item[2]');
  assert.equal(moduleInstanceOperationAddress('example_item.item', { kind: 'string', value: 'east' }), 'example_item.item["east"]');

  assert.equal(moduleScopeValues(undefined), undefined);
  assert.equal(moduleScopeValues('!!!'), undefined);
  assert.equal(moduleScopeValues(encoded(stringValue('not an object'))), undefined);
  assert.equal(moduleScopeValues(encoded(unknownValue())), undefined);
  const restored = moduleScopeValues(encoded(objectValue(new Map([['name', stringValue('child')]]))));
  assert.equal(restored.name.value, 'child');
});

test('provider values are added to direct and namespaced module scopes', () => {
  const oldResource = objectValue(new Map([['saved', stringValue('old')]]));
  const scope = {
    example_item: oldResource,
    resource: objectValue(new Map([['legacy_type', oldResource]])),
    data: objectValue(new Map([
      ['example_lookup', oldResource],
      ['scalar_lookup', stringValue('skip')],
      ['unknown_lookup', unknownValue()],
    ])),
  };
  const resourceValues = new Map([
    ['example_item.current', stringValue('current')],
    ['example_item.saved', stringValue('replacement')],
    ['module.child.example_item.ignored', stringValue('nested')],
    ['malformed', stringValue('ignored')],
  ]);
  const resources = withProviderResourceValues(scope, resourceValues);
  assert.equal(resources.example_item.value.get('saved').value, 'replacement');
  assert.equal(resources.example_item.value.get('current').value, 'current');
  assert.ok(resources.resource.value.has('legacy_type'));
  assert.ok(resources.resource.value.has('example_item'));
  assert.equal(scope.example_item.value.get('saved').value, 'old');
  const malformedExisting = withProviderResourceValues({
    ...scope,
    example_item: booleanValue(false),
    resource: booleanValue(false),
  }, new Map([['example_item.current', stringValue('current')]]));
  assert.equal(malformedExisting.example_item.value.get('current').value, 'current');

  const data = withProviderDataValues(scope, new Map([
    ['data.example_lookup.current', stringValue('data')],
    ['example_lookup.invalid', stringValue('ignored')],
    ['data.too.many.parts', stringValue('ignored')],
  ]));
  assert.equal(data.data.value.get('example_lookup').value.get('current').value, 'data');
  assert.ok(!data.data.value.has('too'));

  const replacedNamespace = withProviderResourceValues({ ...scope, resource: unknownValue() }, new Map([
    ['other_item.one', stringValue('one')],
  ]));
  assert.equal(replacedNamespace.resource.value.get('other_item').value.get('one').value, 'one');
  const replacedData = withProviderDataValues({ ...scope, data: booleanValue(false) }, new Map([
    ['data.other_lookup.one', stringValue('one')],
  ]));
  assert.equal(replacedData.data.value.get('other_lookup').value.get('one').value, 'one');
});

test('unknown module resource scopes preserve known data groups and add declared blocks', () => {
  const existingData = objectValue(new Map([
    ['example_lookup', objectValue(new Map([['saved', stringValue('saved')]]))],
    ['mapped_lookup', mapValue(new Map([['saved', stringValue('mapped')]]))],
    ['unknown_lookup', unknownValue()],
    ['scalar_lookup', stringValue('skip')],
  ]));
  const items = parsedItems(`
resource "example_item" "current" {}
resource "example_item" "saved" {}
resource "unlabeled" {}
data "example_lookup" "current" {}
data "example_lookup" "saved" {}
data "mapped_lookup" "current" {}
variable "ignored" { default = "x" }
`);
  const nonBlock = parsedItems('locals { ignored = "x" }')[0].body.items[0];
  const result = withUnknownResourceValues({ data: existingData, example_item: objectValue(new Map([['kept', stringValue('old')]])) },
    [...items, nonBlock]);
  const currentResourceType = result.resource.value.get('example_item');
  assert.equal(currentResourceType.value.get('current').state, 'unknown');
  assert.equal(currentResourceType.value.get('saved').state, 'unknown');
  assert.equal(result.example_item.value.get('current').state, 'unknown');
  const dataTypes = result.data.value;
  assert.equal(dataTypes.get('example_lookup').value.get('current').state, 'unknown');
  assert.equal(dataTypes.get('example_lookup').value.get('saved').value, 'saved');
  assert.equal(dataTypes.get('mapped_lookup').value.get('saved').value, 'mapped');
  assert.equal(dataTypes.has('unknown_lookup'), false);
  assert.equal(dataTypes.has('scalar_lookup'), false);

  const noGroups = withUnknownResourceValues({ data: unknownValue() }, parsedItems('data "example_lookup" "current" {}'));
  assert.equal(noGroups.data.value.get('example_lookup').value.get('current').state, 'unknown');
  assert.equal(noGroups.resource.type.kind, 'object');
  const malformedData = withUnknownResourceValues({ data: stringValue('wrong shape') }, parsedItems('data "example_lookup" "current" {}'));
  assert.equal(malformedData.data.value.get('example_lookup').value.get('current').state, 'unknown');
  const malformedResource = withUnknownResourceValues({ example_item: stringValue('wrong shape') },
    parsedItems('resource "example_item" "current" {}'));
  assert.equal(malformedResource.example_item.value.get('current').state, 'unknown');
});
