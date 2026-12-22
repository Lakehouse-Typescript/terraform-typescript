import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatConsoleType,
  formatConsoleValue,
} from '../dist/runtime/console-format.js';
import {
  boolType,
  booleanValue,
  dynamicType,
  listValue,
  mapValue,
  nullType,
  nullValue,
  numberValue,
  objectValue,
  setValue,
  stringType,
  stringValue,
  tupleValue,
  unknownValue,
  withEphemeral,
} from '../dist/runtime/value.js';

const nullOf = (type) => ({ type, state: 'null', sensitive: false });

test('formats console values across scalar, collection, and marked states', () => {
  assert.equal(formatConsoleValue(unknownValue(stringType)), '(known after apply)');
  assert.equal(formatConsoleValue(stringValue('hidden', true)), '(sensitive value)');
  assert.equal(formatConsoleValue(withEphemeral(stringValue('hidden'), true)), '(ephemeral value)');
  assert.equal(formatConsoleValue(stringValue('hello')), '"hello"');
  assert.equal(formatConsoleValue(stringValue('first\nEOT\nEOT_\nlast'), 2), '<<-EOT__\n  first\n  EOT\n  EOT_\n  last\n  EOT__');
  assert.equal(formatConsoleValue(stringValue('first\nlast')), '<<EOT\nfirst\nlast\nEOT');
  assert.equal(formatConsoleValue(numberValue('123.5')), '123.5');
  assert.equal(formatConsoleValue(booleanValue(false)), 'false');
  assert.equal(formatConsoleValue(nullValue()), 'null');
  assert.equal(formatConsoleValue(nullOf(dynamicType)), 'null');
  assert.equal(formatConsoleValue(nullOf(stringType)), 'tostring(null)');
  assert.equal(formatConsoleValue(nullOf({ kind: 'number' })), 'tonumber(null)');
  assert.equal(formatConsoleValue(nullOf(boolType)), 'tobool(null)');
  assert.equal(formatConsoleValue(nullOf({ kind: 'list', elementType: stringType })), 'tolist(null) /* of string */');
  assert.equal(formatConsoleValue(nullOf({ kind: 'set', elementType: { kind: 'list', elementType: boolType } })), 'toset(null) /* of list of bool */');
  assert.equal(formatConsoleValue(nullOf({ kind: 'map', elementType: dynamicType })), 'tomap(null) /* of dynamic */');
  assert.equal(formatConsoleValue(nullOf({ kind: 'object', attributes: new Map() })), 'null /* object */');
  assert.equal(formatConsoleValue(objectValue(new Map())), '{}');
  assert.equal(formatConsoleValue(mapValue(new Map())), 'tomap({})');
  assert.equal(formatConsoleValue(objectValue(new Map([['z', stringValue('last')], ['a', stringValue('first')]]))), '{\n  "a" = "first"\n  "z" = "last"\n}');
  assert.equal(formatConsoleValue(mapValue(new Map([['a', numberValue(1n)]])), 1), 'tomap({\n   "a" = 1\n })');
  assert.equal(formatConsoleValue(tupleValue([])), '[]');
  assert.equal(formatConsoleValue(listValue([])), 'tolist([])');
  assert.equal(formatConsoleValue(setValue([])), 'toset([])');
  assert.equal(formatConsoleValue(tupleValue([stringValue('x')])), '[\n  "x",\n]');
  assert.equal(formatConsoleValue(listValue([numberValue(2n)])), 'tolist([\n  2,\n])');
  assert.equal(formatConsoleValue(setValue([booleanValue(true)])), 'toset([\n  true,\n])');
  assert.equal(formatConsoleValue({ type: { kind: 'unsupported' }, state: 'known', value: null, sensitive: false }), 'null');
});

test('formats console type constraints including empty, nested, and dynamic types', () => {
  assert.equal(formatConsoleType(stringType), 'string');
  assert.equal(formatConsoleType({ kind: 'null' }), 'dynamic');
  assert.equal(formatConsoleType({ kind: 'object', attributes: new Map() }), 'object({})');
  assert.equal(formatConsoleType({ kind: 'tuple', elements: [] }), 'tuple([])');
  assert.equal(formatConsoleType({ kind: 'object', attributes: new Map([['z', boolType], ['a', stringType]]) }), 'object({\n    a: string,\n    z: bool,\n})');
  assert.equal(formatConsoleType({ kind: 'tuple', elements: [stringType, boolType] }, 1), 'tuple([\n        string,\n        bool,\n    ])');
  assert.equal(formatConsoleType({ kind: 'list', elementType: numberValue(1n).type }), 'list(number)');
  const complex = { kind: 'object', attributes: new Map([['enabled', boolType]]) };
  assert.equal(formatConsoleType({ kind: 'list', elementType: complex }), 'list(\n    object({\n        enabled: bool,\n    }),\n)');
  assert.equal(formatConsoleType({ kind: 'map', elementType: { kind: 'tuple', elements: [stringType] } }, 1), 'map(\n        tuple([\n            string,\n        ]),\n    )');
  assert.equal(formatConsoleType({ kind: 'set', elementType: boolType }), 'set(bool)');
});
