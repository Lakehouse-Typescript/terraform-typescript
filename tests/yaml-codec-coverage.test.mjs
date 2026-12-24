import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeTerraformYaml, encodeTerraformYaml } from '../dist/runtime/yaml-functions.js';
import {
  booleanValue,
  listValue,
  mapValue,
  nullValue,
  numberValue,
  objectValue,
  stringValue,
  tupleValue,
  unknownValue,
  toJsonText,
} from '../dist/runtime/value.js';

test('decodes anchors, aliases, timestamp forms, infinity, and mapping-key errors', () => {
  assert.equal(toJsonText(decodeTerraformYaml('defaults: &defaults {name: demo}\ncopy: *defaults')), '{"defaults":{"name":"demo"},"copy":{"name":"demo"}}');
  assert.throws(() => decodeTerraformYaml('value: *missing'), /undefined anchor/);
  assert.throws(() => decodeTerraformYaml('value: &loop [*loop]'), /own definition|cyclic YAML/);

  assert.equal(toJsonText(decodeTerraformYaml('2024-2-29')), '"2024-02-29T00:00:00Z"');
  assert.equal(toJsonText(decodeTerraformYaml('!!timestamp 2024-01-02T03:04:05+05:30')), '"2024-01-02T03:04:05+05:30"');
  assert.equal(toJsonText(decodeTerraformYaml('!!timestamp 2024-01-02T03:04:05+00:00')), '"2024-01-02T03:04:05Z"');
  assert.throws(() => decodeTerraformYaml('!!timestamp 2023-02-29'), /cannot parse/);
  assert.throws(() => decodeTerraformYaml('!!timestamp 2024-01-02T03:04:05+25:00'), /cannot parse/);
  assert.throws(() => decodeTerraformYaml('!!timestamp 2024-01-02T03:04:05+00:61'), /cannot parse/);
  assert.equal(decodeTerraformYaml('!!float -.Inf').type.kind, 'number');
  assert.equal(toJsonText(decodeTerraformYaml('.ordinary')), '".ordinary"');
  assert.throws(() => decodeTerraformYaml('? [one, two]\n: value'), /mapping keys/);
});

test('encodes nested YAML collections and scalar edge cases', () => {
  const nested = objectValue(new Map([
    ['records', listValue([
      objectValue(new Map([['name', stringValue('one')], ['enabled', booleanValue(true)]])),
      objectValue(new Map([['name', stringValue('two')], ['count', numberValue(2n)]])),
    ])],
    ['matrix', tupleValue([listValue([numberValue(1n), numberValue(2n)]), listValue([numberValue(3n)])])],
    ['lookup', mapValue(new Map([['west', stringValue('ready')]]))],
  ]));
  const encoded = encodeTerraformYaml(nested);
  assert.deepEqual(JSON.parse(toJsonText(decodeTerraformYaml(encoded))), JSON.parse(toJsonText(nested)));

  const longString = `${'a'.repeat(84)}  tail`;
  const wrapped = encodeTerraformYaml(stringValue(longString));
  assert.ok(wrapped.includes('\n  \\ '));
  assert.equal(decodeTerraformYaml(wrapped).value, longString);

  const explicitKeys = objectValue(new Map([
    ['first\nline', stringValue('block key')],
    ['trailing \nkey', listValue([stringValue('quoted key')])],
    ['x'.repeat(129), stringValue('long key')],
  ]));
  const explicitKeyYaml = encodeTerraformYaml(explicitKeys);
  assert.match(explicitKeyYaml, /\? \|-\n/);
  assert.match(explicitKeyYaml, /\? "trailing /);
  assert.match(explicitKeyYaml, /\? "x{100,}/);
  assert.equal(toJsonText(decodeTerraformYaml(explicitKeyYaml)), toJsonText(explicitKeys));

  assert.equal(encodeTerraformYaml(nullValue()), 'null\n...\n');
  assert.equal(encodeTerraformYaml(numberValue(7n)), '7\n...\n');
  assert.equal(encodeTerraformYaml(booleanValue(false)), 'false\n...\n');
  assert.throws(() => encodeTerraformYaml(unknownValue()), /unknown value/);
  assert.throws(() => encodeTerraformYaml({ type: { kind: 'dynamic' }, state: 'known', value: 'x', sensitive: false }), /can't marshal dynamic/);
});

test('encodes block strings and escapes values that cannot use block syntax', () => {
  const cases = [
    ['first\nsecond', '|-\n  first\n  second\n'],
    ['first\n', '|\n  first\n'],
    ['first\n\n', '|+\n  first\n\n'],
    [' leading', '" leading"\n'],
    ['\nleading', '|2-\n\n  leading\n'],
    ['one\u2028two\nend', '|-\n  one\u2028  two\n  end\n'],
    ['control\u0001\ntext', '"control\\x01\\ntext"\n'],
    ['trailing \nline', '"trailing \\nline"\n'],
    ['emoji 🧭', '"emoji \\U0001F9ED"\n'],
    ['\uFEFFmarked', '"\\uFEFF\\x6D\\x61\\x72\\x6B\\x65\\x64"\n'],
  ];
  for (const [value, expected] of cases) {
    const encoded = encodeTerraformYaml(stringValue(value));
    assert.equal(encoded, expected, JSON.stringify(value));
    assert.equal(decodeTerraformYaml(encoded).value, value, JSON.stringify(value));
  }
});

test('covers YAML document, tag, numeric, boolean, and mapping-key boundaries', () => {
  assert.equal(decodeTerraformYaml('---\n').state, 'null');
  assert.throws(() => decodeTerraformYaml('# comment-only document\n'), /expecting value/);
  assert.throws(() => decodeTerraformYaml(''), /expecting value/);
  assert.throws(() => decodeTerraformYaml('---\none\n---\ntwo'), /only a single document/u);
  assert.equal(decodeTerraformYaml('value\n...\n').value, 'value');
  assert.throws(() => decodeTerraformYaml('items: [one'), /unexpected end|flow sequence|expected/i);
  assert.throws(() => decodeTerraformYaml('!!map [one]'), /can.t interpret sequence/);
  assert.throws(() => decodeTerraformYaml('!!seq {one: two}'), /can.t interpret mapping/);
  assert.equal(toJsonText(decodeTerraformYaml('empty:\n')), '{"empty":null}');
  assert.throws(() => decodeTerraformYaml('null: value'), /mapping key cannot be null/);
  assert.throws(() => decodeTerraformYaml('.NaN'), /NaN is not supported/);

  const scalars = decodeTerraformYaml('yes: on\nno: off\ninteger: !!int 0xFFFFFFFFFFFFFFFF\nnegative: !!int -0x8000000000000000\n');
  assert.equal(toJsonText(scalars), '{"true":true,"false":false,"integer":18446744073709551615,"negative":-9223372036854775808}');
  assert.equal(decodeTerraformYaml('.inf').value.numerator, 1n);
  assert.equal(decodeTerraformYaml('!!float +.Inf').value.numerator, 1n);
  assert.equal(toJsonText(decodeTerraformYaml('!!str 12')), '"12"');
  assert.equal(toJsonText(decodeTerraformYaml('!!binary SGk=')), '"SGk="');
  assert.equal(decodeTerraformYaml('!!null null').state, 'null');
  assert.equal(decodeTerraformYaml('!!null explicit-null').state, 'null');
  assert.equal(decodeTerraformYaml("'true'").value, 'true');
  assert.equal(decodeTerraformYaml('"12"').value, '12');
  assert.equal(decodeTerraformYaml('-.Inf').value.numerator, -1n);
  assert.equal(toJsonText(decodeTerraformYaml('2024-01-02 03:04:05')), '"2024-01-02T03:04:05Z"');
  assert.equal(decodeTerraformYaml('|-').value, '');
  assert.equal(decodeTerraformYaml('2024-01-02T03:04:05').type.kind, 'string');
  assert.throws(() => decodeTerraformYaml('!!int 0x10000000000000000'), /cannot parse/);
  assert.throws(() => decodeTerraformYaml('!!int invalid'), /cannot parse/);
});

test('decodes YAML merge keys and scalar mapping keys', () => {
  const merged = decodeTerraformYaml('base: &base {name: one}\ncopy: {<<: *base, extra: two}\n');
  assert.equal(toJsonText(merged), '{"base":{"name":"one"},"copy":{"name":"one","extra":"two"}}');
  assert.throws(() => decodeTerraformYaml('value: {<<: [one, two]}'), /cannot merge tuple into mapping/);
  assert.equal(toJsonText(decodeTerraformYaml('1: one\ntrue: yes\n')), '{"1":"one","true":true}');
});

test('keeps timestamps with out-of-range time components as strings', () => {
  for (const value of [
    '2024-01-02T24:00:00Z',
    '2024-01-02T03:60:00Z',
    '2024-01-02T03:04:60Z',
  ]) {
    assert.equal(decodeTerraformYaml(value).type.kind, 'string');
  }
});

test('covers explicit YAML tags, empty collections, and omitted mapping values', () => {
  assert.equal(decodeTerraformYaml('!!bool yes').value, true);
  assert.equal(decodeTerraformYaml('!!bool off').value, false);
  assert.equal(decodeTerraformYaml('|-\ntext').value, 'text');
  assert.equal(decodeTerraformYaml('|\n').value, '');
  assert.equal(toJsonText(decodeTerraformYaml('? key\n:\n')), '{"key":null}');
  assert.throws(() => decodeTerraformYaml('value: {<<: }'), /cannot merge unknown value/u);
  assert.throws(() => decodeTerraformYaml('value: {<<: null}'), /cannot merge unknown value/u);
  assert.throws(() => decodeTerraformYaml('!custom value'), /unsupported tag/u);
  assert.throws(() => decodeTerraformYaml('!!bool maybe'), /cannot parse/u);
  assert.throws(() => decodeTerraformYaml('!!float not-a-number'), /cannot parse/u);
  assert.throws(() => decodeTerraformYaml('!!binary not-base64'), /not valid base64/u);
  assert.equal(decodeTerraformYaml('folded: >-\n  first\n  second\n').value.get('folded').value, 'first second');

  assert.equal(encodeTerraformYaml(listValue([])), '[]\n');
  assert.equal(encodeTerraformYaml(objectValue(new Map())), '{}\n');
  assert.equal(encodeTerraformYaml(mapValue(new Map())), '{}\n');
});
