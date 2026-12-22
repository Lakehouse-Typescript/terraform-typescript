import assert from 'node:assert/strict';
import { encode } from '@msgpack/msgpack';
import test from 'node:test';
import { planPathValues, planValuePath } from '../dist/operations/terraform-plan-path.js';
import {
  listValue,
  mapValue,
  numberValue,
  objectValue,
  setValue,
  stringValue,
  tupleValue,
  unknownValue,
} from '../dist/runtime/value.js';

function varint(input) {
  let value = BigInt(input);
  const bytes = [];
  while (value >= 0x80n) {
    bytes.push(Number(value & 0x7fn) | 0x80);
    value >>= 7n;
  }
  bytes.push(Number(value));
  return Buffer.from(bytes);
}

function bytesField(field, value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([varint((field << 3) | 2), varint(bytes.length), bytes]);
}

function path(step) {
  return new Map([[1, [step]]]);
}

function stringStep(value) {
  return bytesField(1, Buffer.from(value));
}

function encodeBigInt(value) {
  const bytes = Buffer.alloc(9);
  bytes[0] = value < 0n ? 0xd3 : 0xcf;
  if (value < 0n) bytes.writeBigInt64BE(value, 1);
  else bytes.writeBigUInt64BE(value, 1);
  return bytes;
}

function keyStep(value) {
  const encoded = typeof value === 'bigint' ? encodeBigInt(value) : Buffer.from(encode(value));
  return bytesField(2, bytesField(1, encoded));
}

test('decodes Terraform attribute and instance path keys', () => {
  assert.deepEqual(planPathValues(path(stringStep('name'))), ['name']);
  assert.deepEqual(planPathValues(path(keyStep('east'))), ['east']);
  assert.deepEqual(planPathValues(path(keyStep(2))), [2]);
  assert.deepEqual(planPathValues(path(keyStep(7n))), [7]);
});

test('rejects missing, unsafe, and unsupported Terraform plan path keys', () => {
  assert.throws(() => planPathValues(path(Buffer.alloc(0))), /invalid attribute path/);
  assert.throws(() => planPathValues(path(bytesField(2, Buffer.alloc(0)))), /invalid attribute path/);
  assert.throws(() => planPathValues(path(keyStep(Number.MAX_SAFE_INTEGER + 1))), /unsupported attribute path key/);
  assert.throws(() => planPathValues(path(keyStep(-1n))), /unsupported attribute path key/);
  assert.throws(() => planPathValues(path(keyStep(BigInt(Number.MAX_SAFE_INTEGER) + 1n))), /unsupported attribute path key/);
  assert.throws(() => planPathValues(path(keyStep(true))), /unsupported attribute path key/);
});

test('builds Terraform value paths for objects and collection indexes', () => {
  const nested = objectValue(new Map([['name', stringValue('one')]]));
  const object = objectValue(new Map([['nested', nested]]));
  assert.deepEqual(planValuePath(object, ['nested', 'name', 'leaf']), [
    { kind: 'attribute', name: 'nested' },
    { kind: 'attribute', name: 'name' },
    { kind: 'index', key: stringValue('leaf') },
  ]);

  const map = mapValue(new Map([['east', nested]]));
  assert.deepEqual(planValuePath(map, ['east', 'name']), [
    { kind: 'index', key: stringValue('east') },
    { kind: 'attribute', name: 'name' },
  ]);
  assert.deepEqual(planValuePath(map, ['missing', 'east']), [
    { kind: 'index', key: stringValue('missing') },
    { kind: 'index', key: stringValue('east') },
  ]);

  const list = listValue([stringValue('first')]);
  assert.deepEqual(planValuePath(list, [0, 'length']), [
    { kind: 'index', key: numberValue(0n) },
    { kind: 'index', key: stringValue('length') },
  ]);
  assert.deepEqual(planValuePath(list, [2, 0]), [
    { kind: 'index', key: numberValue(2n) },
    { kind: 'index', key: numberValue(0n) },
  ]);
  assert.deepEqual(planValuePath(setValue([stringValue('first')]), [0]), [{ kind: 'index', key: numberValue(0n) }]);
  assert.deepEqual(planValuePath(tupleValue([stringValue('first')]), [0]), [{ kind: 'index', key: numberValue(0n) }]);
  assert.deepEqual(planValuePath(unknownValue({ kind: 'list', elementType: { kind: 'string' } }), ['first', 0]), [
    { kind: 'index', key: stringValue('first') },
  ]);
});
