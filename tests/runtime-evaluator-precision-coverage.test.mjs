import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import { numberFromFloat64 } from '../dist/runtime/number.js';
import {
  dynamicType,
  numberValue,
  numberType,
  objectValue,
  stringType,
  unknownValue,
} from '../dist/runtime/value.js';

function evaluate(source, variables = {}, functions = {}) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return evaluateExpression(parsed.expression, {
    scope: { var: objectValue(new Map(Object.entries(variables))) },
    functions,
  });
}

test('covers typed unknown collection refinements and fallbacks', () => {
  const unknownTuple = unknownValue({ kind: 'tuple', elements: [stringType, numberType] });
  const unknownObject = unknownValue({ kind: 'object', attributes: new Map([['answer', numberType], ['name', stringType]]) });
  const unknownMap = unknownValue({ kind: 'map', elementType: stringType });

  assert.equal(evaluate('length(var.value)', { value: unknownTuple }).value.numerator, 2n);
  assert.equal(evaluate('length(var.value)', { value: unknownObject }).value.numerator, 2n);
  assert.equal(evaluate('length(var.value)', { value: unknownMap }).state, 'unknown');
  assert.deepEqual(evaluate('keys(var.value)', { value: unknownObject }).value.map((value) => value.value), ['answer', 'name']);
  assert.equal(evaluate('keys(var.value)', { value: unknownMap }).type.kind, 'list');
  assert.equal(evaluate('keys(var.value)', { value: unknownValue(numberType) }).type.kind, 'list');
  assert.deepEqual(evaluate('values(var.value)', { value: unknownObject }).value.map((value) => value.state), ['unknown', 'unknown']);
  assert.equal(evaluate('values(var.value)', { value: unknownMap }).type.kind, 'list');
  assert.equal(evaluate('values(var.value)', { value: unknownValue(numberType) }).type.kind, 'list');

  assert.deepEqual(evaluate('chunklist(var.value, 2)', { value: unknownTuple }).type, {
    kind: 'list', elementType: { kind: 'list', elementType: stringType },
  });
  assert.equal(evaluate('slice(var.value, 0, 1)', { value: unknownTuple }).type.kind, 'list');
  assert.throws(() => evaluate('slice(var.value, 0, 1)', { value: unknownValue(stringType) }), /requires a list/);
  assert.equal(evaluate('tolist(var.value)', { value: unknownValue(dynamicType) }).type.kind, 'list');
  assert.equal(evaluate('toset(var.value)', { value: unknownTuple }).type.kind, 'set');
  assert.equal(evaluate('tomap(var.value)', { value: unknownValue(dynamicType) }).type.kind, 'map');
  assert.equal(evaluate('parseint(var.text, 10)', { text: unknownValue(stringType) }).state, 'unknown');
  assert.equal(evaluate('timecmp(var.left, "2020-01-01T00:00:00Z")', {
    left: unknownValue(stringType),
  }).state, 'unknown');
  assert.throws(() => evaluate('timestamp(var.value)', { value: unknownValue(stringType) }), /requires exactly zero arguments/);
  assert.equal(evaluate('transpose(var.value)', { value: unknownValue({ kind: 'map', elementType: { kind: 'list', elementType: stringType } }) }).state, 'unknown');
  assert.throws(() => evaluate('transpose(var.value)', { value: unknownValue(stringType) }), /requires a map of lists/);
});

test('preserves conditional and try behavior when custom functions throw values', () => {
  const functions = { fail: () => { throw 'opaque failure'; } };
  const errorFunctions = { fail: () => { throw new Error('typed failure'); } };

  assert.equal(evaluate('true ? "kept" : fail()', {}, functions).value, 'kept');
  assert.throws(() => evaluate('fail()', {}, functions), /opaque failure/);
  assert.throws(() => evaluate('fail()', {}, errorFunctions), /typed failure/);
  assert.equal(evaluate('try(fail(), "fallback")', {}, functions).value, 'fallback');
});

test('covers CSV CRLF, quoted records, and malformed record edges', () => {
  const csv = 'name,note\r\nAda,"first line\r\nsecond line"\r\nGrace,compiler';
  const rows = evaluate(`csvdecode(${JSON.stringify(csv)})`).value;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].value.get('note').value, 'first line\nsecond line');
  assert.equal(rows[1].value.get('name').value, 'Grace');
  assert.throws(() => evaluate(`csvdecode(${JSON.stringify('name,value\n"unterminated')})`), /unterminated quoted field/);
  assert.throws(() => evaluate(`csvdecode(${JSON.stringify('name,value\na,"b"x')})`), /unexpected character after a quoted field/);
});

test('covers nested unknown templates, comment trimming, and format branches', () => {
  assert.equal(evaluate('"left%{#~ ignored ~#}right"').value, 'leftright');
  assert.equal(evaluate('"${var.value}"', { value: unknownValue(stringType) }).state, 'unknown');
  assert.equal(evaluate('format("%#v", "text")').value, '"text"');
  assert.equal(evaluate('format("%#v", true)').value, 'true');
  assert.equal(evaluate('format("%.0g", 0)').value, '0');
  assert.equal(evaluate('format("%g", 0.000001)').value, '1e-06');
  assert.equal(evaluate('format("%g", 1200)').value, '1200');
  assert.equal(evaluate('format("%E", 0.001)').value, '1.000000E-03');
  assert.equal(evaluate('format("%#v", { value = var.value })', { value: unknownValue(stringType) }).state, 'unknown');
});

test('covers format widths, precision boundaries, indexed arguments, and infinities', () => {
  assert.equal(evaluate('format("%05d", 7)').value, '00007');
  assert.equal(evaluate('format("%-5s", "cat")').value, 'cat  ');
  assert.equal(evaluate('format("%.3s", "terraform")').value, 'ter');
  assert.equal(evaluate('format("%[2]s/%[1]s", "first", "second")').value, 'second/first');
  assert.equal(evaluate('format("%+08.2f", -1.25)').value, '-0001.25');
  assert.equal(evaluate('format("%#x", 15)').value, '0xf');
  assert.equal(evaluate('format("%.3g", 999.9)').value, '1e+03');
  assert.equal(evaluate('format("%.3g", 0.00123)').value, '0.00123');
  assert.equal(evaluate('format("%.3g", 0.0000123)').value, '1.23e-05');
  assert.equal(evaluate('format("%#v", { b = 2, a = 1 })').value, '{"a":1,"b":2}');
  assert.equal(evaluate('format("%q", "a\\nb")').value, '"a\\nb"');
  assert.throws(() => evaluate('format("%100001s", "x")'), /format width must be no greater than 100000/u);
  assert.throws(() => evaluate('format("%[0]s", "x")'), /invalid format string/u);
  assert.throws(() => evaluate('format("%d", 1.5)'), /an integer is required/u);
  assert.throws(() => evaluate('format("%#v", var.value)', { value: numberValue(numberFromFloat64(Infinity)) }), /Cannot encode infinity as JSON/u);
  assert.equal(evaluate('format("%+f", var.value)', { value: numberValue(numberFromFloat64(Infinity)) }).value, '+Inf');
  assert.equal(evaluate('format("% f", var.value)', { value: numberValue(numberFromFloat64(Infinity)) }).value, ' Inf');
  assert.equal(evaluate('format("%f", var.value)', { value: numberValue(numberFromFloat64(-Infinity)) }).value, '-Inf');
});
