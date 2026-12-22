import assert from 'node:assert/strict';
import { encode } from '@msgpack/msgpack';
import test from 'node:test';
import {
  decodeDynamicValue,
  encodeDynamicValue,
  terraformTypeFromConstraintJson,
} from '../dist/providers/dynamic-value.js';
import {
  booleanValue,
  dynamicType,
  listValue,
  mapValue,
  nullValue,
  numberValue,
  objectValue,
  setValue,
  stringType,
  stringValue,
  tupleValue,
  unknownValue,
} from '../dist/runtime/value.js';

test('parses supported type constraints and rejects malformed constraints', () => {
  assert.equal(terraformTypeFromConstraintJson('bool').kind, 'bool');
  assert.throws(() => terraformTypeFromConstraintJson('unsupported'), /Unsupported Terraform type constraint/);
  assert.throws(() => terraformTypeFromConstraintJson(null), /Invalid Terraform type constraint/);
  assert.throws(() => terraformTypeFromConstraintJson(['list']), /Invalid list type constraint/);
  assert.throws(() => terraformTypeFromConstraintJson(['map', 'string', 'extra']), /Invalid map type constraint/);
  assert.throws(() => terraformTypeFromConstraintJson(['tuple', 'string']), /Invalid tuple type constraint/);
  assert.throws(() => terraformTypeFromConstraintJson(['object', []]), /Invalid object type constraint/);
  assert.throws(() => terraformTypeFromConstraintJson(['future', []]), /Unsupported Terraform type constraint kind/);
  assert.deepEqual(terraformTypeFromConstraintJson(['object', { enabled: 'bool', values: ['list', 'string'] }]), {
    kind: 'object',
    attributes: new Map([
      ['enabled', { kind: 'bool' }],
      ['values', { kind: 'list', elementType: { kind: 'string' } }],
    ]),
  });
  assert.deepEqual(terraformTypeFromConstraintJson(['tuple', ['string', 'number']]), {
    kind: 'tuple', elements: [stringType, { kind: 'number' }],
  });
});

test('round-trips known, null, unknown, collection, and dynamic values', () => {
  const schema = { kind: 'object', attributes: new Map([['name', stringType]]) };
  const encoded = encodeDynamicValue(objectValue(new Map([['name', stringValue('item')]])), schema);
  const decoded = decodeDynamicValue(encoded, schema);
  assert.equal(decoded.value.get('name').value, 'item');

  for (const [value, type] of [
    [listValue([stringValue('one'), stringValue('two')]), { kind: 'list', elementType: stringType }],
    [setValue([stringValue('one'), stringValue('two')]), { kind: 'set', elementType: stringType }],
    [tupleValue([numberValue('1'), booleanValue(true)]), { kind: 'tuple', elements: [{ kind: 'number' }, { kind: 'bool' }] }],
    [mapValue(new Map([['name', stringValue('item')]])), { kind: 'map', elementType: stringType }],
    [nullValue(), { kind: 'string' }],
    [unknownValue(stringType), dynamicType],
    [unknownValue(dynamicType), dynamicType],
    [stringValue('dynamic'), dynamicType],
  ]) {
    assert.equal(decodeDynamicValue(encodeDynamicValue(value, type), type).state, value.state);
  }

  const partialSchema = { kind: 'object', attributes: new Map([['name', stringType], ['enabled', { kind: 'bool' }]]) };
  const partial = decodeDynamicValue({ json: Buffer.from('{"name":"item"}') }, partialSchema);
  assert.equal(partial.value.get('enabled').state, 'null');
  assert.equal(decodeDynamicValue({ json: Buffer.from('"from-json"') }, stringType).value, 'from-json');

  assert.throws(() => decodeDynamicValue({}, stringType), /empty dynamic value/);
  assert.throws(() => decodeDynamicValue({ json: Buffer.from('{') }, stringType), /invalid JSON dynamic value/);
});

test('rejects malformed provider dynamic values and attributes', () => {
  const decode = (value, type) => decodeDynamicValue({ msgpack: encode(value) }, type);
  assert.throws(() => decode('wrong', dynamicType), /invalid dynamic value/);
  assert.throws(() => decode(['string', 'value'], dynamicType), /no encoded type/);
  assert.throws(() => decode(1, stringType), /non-string value/);
  assert.throws(() => decode({}, { kind: 'number' }), /invalid number attribute/);
  assert.throws(() => decode('true', { kind: 'bool' }), /non-boolean value/);
  assert.throws(() => decode('wrong', { kind: 'list', elementType: stringType }), /non-array value/);
  assert.throws(() => decode([], { kind: 'object', attributes: new Map() }), /non-object value/);
});
