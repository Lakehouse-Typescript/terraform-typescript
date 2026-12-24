import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import {
  containsDynamicType,
  convertValueToType,
  parseTypeConstraint,
  unifyTypes,
  unifyTypesWithDynamic,
} from '../dist/runtime/type-constraints.js';
import {
  boolType,
  booleanValue,
  dynamicType,
  listValue,
  mapValue,
  nullValue,
  numberType,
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

function expression(source) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return parsed.expression;
}

function type(source) {
  return parseTypeConstraint(expression(source));
}

const object = (entries) => objectValue(new Map(Object.entries(entries)));

test('parses primitive, collection, tuple, object, and optional type constraints', () => {
  assert.equal(type('"list(number)"').kind, 'list');
  assert.equal(type('any'), dynamicType);
  assert.equal(type('string'), stringType);
  assert.equal(type('number'), numberType);
  assert.equal(type('bool'), boolType);
  assert.equal(type('list').elementType, dynamicType);
  assert.equal(type('map').elementType, dynamicType);
  assert.deepEqual(type('set(string)'), { kind: 'set', elementType: stringType });
  assert.deepEqual(type('map(number)'), { kind: 'map', elementType: numberType });
  assert.deepEqual(type('tuple([string, number])'), { kind: 'tuple', elements: [stringType, numberType] });

  const objectType = type('object({ name = string, optional_value = optional(number), count = optional(number, 3), "display name" = bool })');
  assert.equal(objectType.kind, 'object');
  assert.deepEqual([...objectType.attributes.keys()], ['name', 'optional_value', 'count', 'display name']);
  assert.deepEqual([...objectType.optionalAttributes], ['optional_value', 'count']);
  assert.equal(objectType.optionalDefaults.get('count').value.numerator, 3n);
  assert.equal(type('object({ value = string })').optionalAttributes, undefined);

  assert.throws(() => parseTypeConstraint(expression('"list("')), /Invalid variable type constraint/);
  assert.throws(() => type('future_type'), /Unknown type constraint/);
  assert.throws(() => type('list(string, number)'), /Unsupported variable type constraint/);
  assert.throws(() => type('tuple(string)'), /Unsupported variable type constraint/);
  assert.throws(() => type('object({ 1 = string })'), /literal names/);
  assert.throws(() => type('object({ value = optional() })'), /requires a type/);
  assert.throws(() => type('object({ value = optional(number, 1, 2) })'), /requires a type/);
});

test('converts scalar and marked values, retaining null and unknown state', () => {
  assert.equal(convertValueToType(stringValue('42'), numberType).value.numerator, 42n);
  assert.equal(convertValueToType(numberValue('4.5'), stringType).value, '4.5');
  assert.equal(convertValueToType(booleanValue(false), stringType).value, 'false');
  assert.equal(convertValueToType(stringValue('1'), boolType).value, true);
  assert.equal(convertValueToType(stringValue('true'), boolType).value, true);
  assert.equal(convertValueToType(stringValue('false'), boolType).value, false);
  assert.equal(convertValueToType(stringValue('0'), boolType).value, false);
  assert.equal(convertValueToType(numberValue('3'), numberType).value.numerator, 3n);
  assert.equal(convertValueToType(booleanValue(true), boolType).value, true);
  assert.equal(convertValueToType(nullValue(stringType), numberType).type, numberType);
  assert.equal(convertValueToType(unknownValue(stringType), numberType).state, 'unknown');

  const sensitive = convertValueToType(withSensitive(stringValue('true'), true), boolType);
  assert.equal(sensitive.value, true);
  assert.equal(sensitive.sensitive, true);
  const ephemeral = convertValueToType(withEphemeral(stringValue('7'), true), numberType);
  assert.equal(ephemeral.ephemeral, true);
  assert.equal(convertValueToType(booleanValue(true), dynamicType).type, boolType);
  assert.throws(() => convertValueToType(stringValue('not-a-number'), numberType), /cannot be converted/);
  assert.throws(() => convertValueToType(stringValue('yes'), boolType), /cannot be converted/);
  assert.throws(() => convertValueToType(booleanValue(true), numberType), /cannot be converted/);
  assert.throws(() => convertValueToType(listValue([]), stringType), /cannot be converted/);
  assert.equal(convertValueToType(stringValue('ignored'), { kind: 'null' }).value, 'ignored');
});

test('resolves dynamic collection and object element types during conversion', () => {
  const mixedSequence = convertValueToType(listValue([numberValue('2'), stringValue('three')]), {
    kind: 'list', elementType: dynamicType,
  });
  assert.equal(mixedSequence.type.elementType.kind, 'string');
  assert.deepEqual(mixedSequence.value.map((value) => value.value), ['2', 'three']);

  const mixedMap = convertValueToType(mapValue(new Map([
    ['first', numberValue('1')], ['second', stringValue('two')],
  ])), { kind: 'map', elementType: dynamicType });
  assert.equal(mixedMap.type.elementType.kind, 'string');
  assert.equal(mixedMap.value.get('first').value, '1');
  assert.equal(convertValueToType(mapValue(new Map()), { kind: 'map', elementType: dynamicType }).type.elementType, dynamicType);
  const mixedSet = convertValueToType(setValue([numberValue('1'), stringValue('two')]), {
    kind: 'set', elementType: dynamicType,
  });
  assert.equal(mixedSet.type.elementType.kind, 'string');

  const dynamicObject = convertValueToType(object({ name: numberValue('1'), enabled: stringValue('true') }), {
    kind: 'object', attributes: new Map([['name', dynamicType], ['enabled', dynamicType]]),
  });
  assert.equal(dynamicObject.value.get('name').type.kind, 'number');
  assert.equal(dynamicObject.value.get('enabled').type.kind, 'string');
  const unknownObject = convertValueToType(unknownValue({ kind: 'object', attributes: new Map([['name', numberType]]) }), {
    kind: 'object', attributes: new Map([['name', dynamicType]]),
  });
  assert.equal(unknownObject.state, 'unknown');
  assert.equal(unknownObject.type.attributes.get('name'), numberType);
  assert.equal(convertValueToType(unknownValue({ kind: 'list', elementType: stringType }), {
    kind: 'list', elementType: dynamicType,
  }).type.elementType, stringType);
  assert.equal(convertValueToType(nullValue({ kind: 'list', elementType: stringType }), {
    kind: 'list', elementType: dynamicType,
  }).type.elementType, dynamicType);
  assert.equal(convertValueToType(listValue([
    unknownValue(dynamicType), nullValue(dynamicType),
  ]), { kind: 'list', elementType: dynamicType }).type.elementType, dynamicType);
  assert.throws(() => convertValueToType(stringValue('not a collection'), {
    kind: 'list', elementType: dynamicType,
  }), /cannot be converted/);
  assert.throws(() => convertValueToType(stringValue('not a map'), {
    kind: 'map', elementType: dynamicType,
  }), /cannot be converted/);
  assert.throws(() => convertValueToType(listValue([
    numberValue('1'), listValue([stringValue('nested')]), unknownValue(dynamicType),
  ]), { kind: 'list', elementType: dynamicType }), /Cannot convert to list of any single type/);
  assert.throws(() => convertValueToType(mapValue(new Map([
    ['number', numberValue('1')], ['nested', listValue([stringValue('nested')])], ['dynamic', unknownValue(dynamicType)],
  ])), { kind: 'map', elementType: dynamicType }), /Cannot convert to map of any single type/);
  const unknownMap = convertValueToType(unknownValue({ kind: 'map', elementType: stringType }), {
    kind: 'map', elementType: dynamicType,
  });
  assert.equal(unknownMap.type.elementType, stringType);
  const unknownObjectAsMap = convertValueToType(unknownValue({
    kind: 'object', attributes: new Map([['name', numberType]]),
  }), { kind: 'map', elementType: dynamicType });
  assert.equal(unknownObjectAsMap.type.elementType, numberType);
  const homogeneousLists = convertValueToType(mapValue(new Map([
    ['first', listValue([numberValue('1')])],
    ['second', listValue([numberValue('2')])],
    ['unknown', unknownValue(dynamicType)],
  ])), { kind: 'map', elementType: dynamicType });
  assert.equal(homogeneousLists.type.elementType.kind, 'list');

  const optional = type('object({ name = string, count = optional(number, 4), note = optional(string) })');
  const converted = convertValueToType(object({ name: stringValue('test'), count: nullValue(numberType) }), optional);
  assert.equal(converted.value.get('count').value.numerator, 4n);
  assert.equal(converted.value.get('note').state, 'null');
  const omittedDefault = convertValueToType(object({ name: stringValue('test') }), optional);
  assert.equal(omittedDefault.value.get('count').value.numerator, 4n);
  const dynamicOptional = convertValueToType(object({ name: stringValue('test'), note: nullValue(stringType) }), {
    kind: 'object', attributes: new Map([['name', stringType], ['note', dynamicType]]),
    optionalAttributes: new Set(['note']),
  });
  assert.equal(dynamicOptional.value.get('note').state, 'null');
  assert.throws(() => convertValueToType(object({}), optional), /missing required attribute "name"/);

  const tuple = convertValueToType(tupleValue([stringValue('2'), booleanValue(true)]), {
    kind: 'tuple', elements: [numberType, boolType],
  });
  assert.deepEqual(tuple.value.map((value) => value.type.kind), ['number', 'bool']);
  assert.equal(convertValueToType(tupleValue([stringValue('2')]), {
    kind: 'tuple', elements: [dynamicType],
  }).type.elements[0].kind, 'string');
  assert.equal(convertValueToType(unknownValue({ kind: 'tuple', elements: [numberType, stringType] }), {
    kind: 'tuple', elements: [dynamicType, dynamicType],
  }).type.elements[1], stringType);
  assert.throws(() => convertValueToType(tupleValue([stringValue('one')]), {
    kind: 'tuple', elements: [stringType, numberType],
  }), /cannot be converted/);
  assert.throws(() => convertValueToType(stringValue('not a sequence'), { kind: 'list', elementType: stringType }), /cannot be converted/);
  assert.throws(() => convertValueToType(listValue([stringValue('not a map')]), { kind: 'map', elementType: stringType }), /cannot be converted/);
  assert.throws(() => convertValueToType(object({ a: object({ x: stringValue('x') }), b: tupleValue([stringValue('x')]) }), {
    kind: 'map', elementType: dynamicType,
  }), /single compatible type/);
  assert.throws(() => convertValueToType(listValue([
    object({ x: stringValue('x') }), tupleValue([stringValue('x')]),
  ]), { kind: 'list', elementType: dynamicType }), /single compatible type/);

  const nullList = convertValueToType(nullValue({ kind: 'list', elementType: dynamicType }), {
    kind: 'list', elementType: dynamicType,
  });
  const nullMap = convertValueToType(nullValue({ kind: 'map', elementType: dynamicType }), {
    kind: 'map', elementType: dynamicType,
  });
  assert.equal(nullList.state, 'null');
  assert.equal(nullMap.state, 'null');
});

test('detects dynamic types recursively and unifies Terraform type shapes', () => {
  const objectType = { kind: 'object', attributes: new Map([['value', stringType]]) };
  assert.equal(containsDynamicType(dynamicType), true);
  assert.equal(containsDynamicType({ kind: 'list', elementType: dynamicType }), true);
  assert.equal(containsDynamicType({ kind: 'map', elementType: dynamicType }), true);
  assert.equal(containsDynamicType({ kind: 'object', attributes: new Map() }), false);
  assert.equal(containsDynamicType({ kind: 'set', elementType: stringType }), false);
  assert.equal(containsDynamicType({ kind: 'tuple', elements: [stringType, dynamicType] }), true);
  assert.equal(containsDynamicType({ kind: 'object', attributes: new Map([['value', dynamicType]]) }), true);
  assert.equal(unifyTypes([]), dynamicType);
  assert.equal(unifyTypes([dynamicType, { kind: 'null' }]), dynamicType);
  assert.equal(unifyTypes([numberType, numberType]), numberType);
  assert.equal(unifyTypes([numberType, stringType]).kind, 'string');
  assert.equal(unifyTypes([{ kind: 'map', elementType: numberType }, {
    kind: 'object', attributes: new Map([['value', stringType]]),
  }]).kind, 'map');
  assert.equal(unifyTypes([
    { kind: 'object', attributes: new Map([['value', numberType]]) },
    { kind: 'object', attributes: new Map([['value', stringType]]) },
  ]).kind, 'object');
  assert.equal(unifyTypes([
    { kind: 'object', attributes: new Map([['value', numberType]]) },
    { kind: 'object', attributes: new Map([['other', stringType]]) },
  ]).kind, 'map');
  assert.equal(unifyTypes([
    { kind: 'tuple', elements: [numberType] },
    { kind: 'tuple', elements: [stringType] },
  ]).kind, 'tuple');
  assert.throws(() => unifyTypes([
    { kind: 'object', attributes: new Map([['value', numberType]]) },
    { kind: 'object', attributes: new Map([['value', boolType]]) },
  ]), /single compatible type/);
  assert.equal(unifyTypes([
    { kind: 'set', elementType: numberType },
    { kind: 'list', elementType: stringType },
  ]).kind, 'list');
  assert.equal(unifyTypes([
    { kind: 'set', elementType: numberType },
    { kind: 'tuple', elements: [numberType] },
  ]).kind, 'set');
  assert.throws(() => unifyTypes([
    { kind: 'set', elementType: numberType },
    { kind: 'list', elementType: objectType },
  ]), /single compatible type/);
  assert.throws(() => unifyTypes([
    { kind: 'set', elementType: numberType },
    { kind: 'list', elementType: numberType },
    { kind: 'list', elementType: objectType },
  ]), /single compatible type/);
  assert.throws(() => unifyTypes([numberType, { kind: 'object', attributes: new Map() }]), /single compatible type/);
  assert.equal(unifyTypes([
    { kind: 'tuple', elements: [numberType] },
    { kind: 'tuple', elements: [numberType, stringType] },
  ]).kind, 'list');
});

test('unifies mixed dynamic types and rejects incompatible dynamic shapes', () => {
  assert.equal(unifyTypesWithDynamic([]), dynamicType);
  assert.equal(unifyTypesWithDynamic([dynamicType, { kind: 'null' }]), dynamicType);
  assert.equal(unifyTypesWithDynamic([numberType, numberType]), numberType);
  assert.equal(unifyTypesWithDynamic([dynamicType, numberType, numberType]), numberType);
  assert.equal(unifyTypesWithDynamic([dynamicType, numberType, stringType]).kind, 'string');
  assert.equal(unifyTypesWithDynamic([dynamicType, stringType, numberType]).kind, 'string');
  assert.equal(unifyTypesWithDynamic([dynamicType, { kind: 'list', elementType: numberType }]), dynamicType);
  assert.equal(unifyTypesWithDynamic([dynamicType,
    { kind: 'list', elementType: numberType }, { kind: 'set', elementType: stringType },
  ]).kind, 'list');
  assert.equal(unifyTypesWithDynamic([dynamicType,
    { kind: 'map', elementType: numberType }, { kind: 'object', attributes: new Map([['value', stringType]]) },
  ]).kind, 'map');
  assert.equal(unifyTypesWithDynamic([dynamicType,
    { kind: 'object', attributes: new Map([['value', stringType]]) },
    { kind: 'list', elementType: numberType },
  ]), dynamicType);
  assert.throws(() => unifyTypesWithDynamic([
    dynamicType,
    { kind: 'object', attributes: new Map([['value', stringType]]) },
    { kind: 'tuple', elements: [stringType] },
  ]), /same type/);
  assert.equal(unifyTypesWithDynamic([
    dynamicType,
    { kind: 'list', elementType: numberType },
    { kind: 'object', attributes: new Map([['value', stringType]]) },
  ]), dynamicType);
});

test('resolves null collections and compares structurally compatible candidates', () => {
  const nullableList = convertValueToType(
    nullValue({ kind: 'list', elementType: dynamicType }),
    { kind: 'list', elementType: dynamicType },
  );
  assert.equal(nullableList.state, 'null');
  assert.equal(nullableList.type.kind, 'list');

  const nullableMap = convertValueToType(
    nullValue({ kind: 'map', elementType: dynamicType }),
    { kind: 'map', elementType: dynamicType },
  );
  assert.equal(nullableMap.state, 'null');
  assert.equal(nullableMap.type.kind, 'map');
  assert.equal(convertValueToType(nullableList, { kind: 'list', elementType: dynamicType }).state, 'null');
  assert.equal(convertValueToType(nullableMap, { kind: 'map', elementType: dynamicType }).state, 'null');

  const preferredTuple = unifyTypesWithDynamic([
    dynamicType,
    { kind: 'list', elementType: { kind: 'tuple', elements: [stringType, numberType] } },
    { kind: 'set', elementType: { kind: 'tuple', elements: [numberType, stringType] } },
  ]);
  assert.equal(preferredTuple.kind, 'list');
  assert.equal(preferredTuple.elementType.kind, 'tuple');

  const preferredObject = unifyTypesWithDynamic([
    dynamicType,
    { kind: 'list', elementType: { kind: 'object', attributes: new Map([['first', stringType], ['second', numberType]]) } },
    { kind: 'set', elementType: { kind: 'object', attributes: new Map([['first', numberType], ['second', stringType]]) } },
  ]);
  assert.equal(preferredObject.kind, 'list');
  assert.equal(preferredObject.elementType.kind, 'object');
});

test('resolves nested concrete constraints from mapped and unknown object values', () => {
  const nestedList = convertValueToType(listValue([listValue([stringValue('one')])]), {
    kind: 'list', elementType: { kind: 'list', elementType: dynamicType },
  });
  assert.equal(nestedList.type.elementType.elementType, stringType);

  const nestedMap = convertValueToType(mapValue(new Map([
    ['one', mapValue(new Map([['value', numberValue('1')]]))],
  ])), { kind: 'map', elementType: { kind: 'map', elementType: numberType } });
  assert.equal(nestedMap.type.elementType.elementType, numberType);

  const objectConstraint = { kind: 'object', attributes: new Map([['name', dynamicType]]) };
  const fromMap = convertValueToType(mapValue(new Map([['name', stringValue('mapped')]])), objectConstraint);
  assert.equal(fromMap.value.get('name').value, 'mapped');

  const unknownWithoutName = convertValueToType(unknownValue({
    kind: 'object', attributes: new Map([['other', numberType]]),
  }), objectConstraint);
  assert.equal(unknownWithoutName.type.attributes.get('name'), dynamicType);
});

test('resolves concrete nested collections, optional object fallbacks, and mixed preferences', () => {
  const nestedMap = convertValueToType(mapValue(new Map([['item', object({
    name: stringValue('item'), values: listValue([stringValue('ready')]),
  })]])), {
    kind: 'map',
    elementType: { kind: 'object', attributes: new Map([
      ['name', stringType], ['values', { kind: 'list', elementType: dynamicType }],
    ]) },
  });
  assert.equal(nestedMap.type.elementType.attributes.get('values').elementType, stringType);
  assert.equal(convertValueToType(nullValue({ kind: 'list', elementType: stringType }), {
    kind: 'list', elementType: dynamicType,
  }).type.elementType, dynamicType);
  assert.equal(convertValueToType(nullValue({ kind: 'map', elementType: stringType }), {
    kind: 'map', elementType: dynamicType,
  }).type.elementType, dynamicType);

  const nestedDynamic = convertValueToType(listValue([object({
    name: stringValue('item'), values: listValue([stringValue('ready')]),
  })]), {
    kind: 'list',
    elementType: { kind: 'object', attributes: new Map([
      ['name', stringType], ['values', { kind: 'list', elementType: dynamicType }],
    ]) },
  });
  assert.equal(nestedDynamic.type.elementType.attributes.get('values').elementType, stringType);

  const concrete = convertValueToType(listValue([listValue([stringValue('ready')])]), {
    kind: 'list', elementType: { kind: 'list', elementType: stringType },
  });
  assert.equal(concrete.type.elementType.elementType, stringType);

  const optional = {
    kind: 'object',
    attributes: new Map([['name', stringType], ['count', numberType], ['note', stringType]]),
    optionalAttributes: new Set(['count', 'note']),
    optionalDefaults: new Map([['count', numberValue(5n)]]),
  };
  const converted = convertValueToType(object({ name: stringValue('item'), count: nullValue(numberType) }), optional);
  assert.equal(converted.value.get('count').value.numerator, 5n);
  assert.equal(converted.value.get('note').state, 'null');
  assert.equal(convertValueToType(object({ name: stringValue('item'), count: numberValue(3n) }), optional)
    .value.get('count').value.numerator, 3n);
  const noDefault = convertValueToType(object({ name: stringValue('item') }), {
    kind: 'object',
    attributes: new Map([['name', dynamicType], ['note', dynamicType]]),
    optionalAttributes: new Set(['note']),
    optionalDefaults: new Map(),
  });
  assert.equal(noDefault.value.get('note').state, 'null');
  assert.equal(convertValueToType(noDefault, {
    kind: 'object',
    attributes: new Map([['name', dynamicType], ['note', dynamicType]]),
    optionalAttributes: new Set(['note']),
    optionalDefaults: new Map(),
  }).value.get('note').state, 'null');

  const left = { kind: 'object', attributes: new Map([['first', stringType], ['second', numberType]]) };
  const right = { kind: 'object', attributes: new Map([['first', numberType], ['second', stringType]]) };
  assert.equal(unifyTypesWithDynamic([dynamicType, left, right, { kind: 'map', elementType: stringType }]).kind, 'map');
  const source = { kind: 'object', attributes: new Map([['name', stringType]]) };
  const optionalTarget = {
    kind: 'object',
    attributes: new Map([['name', stringType], ['note', stringType]]),
    optionalAttributes: new Set(['note']),
  };
  assert.equal(unifyTypesWithDynamic([dynamicType, source, optionalTarget, { kind: 'map', elementType: stringType }]).kind, 'map');
  assert.equal(unifyTypesWithDynamic([dynamicType, source, { kind: 'list', elementType: stringType }]), dynamicType);
  assert.equal(unifyTypesWithDynamic([dynamicType,
    { kind: 'map', elementType: stringType },
    { kind: 'object', attributes: new Map([['value', dynamicType]]) },
  ]).kind, 'map');

  const astConstraint = parseTypeConstraint({
    kind: 'call',
    name: 'object',
    arguments: [{ expression: {
      kind: 'object',
      items: [{
        key: { kind: 'variable', name: 'value' },
        value: { kind: 'variable', name: 'string' },
      }],
    } }],
  });
  assert.equal(astConstraint.attributes.has('value'), true);
});
