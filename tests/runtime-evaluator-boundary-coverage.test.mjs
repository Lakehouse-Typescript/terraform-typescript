import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import {
  booleanValue,
  numberType,
  objectValue,
  setValue,
  stringType,
  stringValue,
  unknownValue,
} from '../dist/runtime/value.js';

function evaluate(source, variables = {}) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return evaluateExpression(parsed.expression, {
    scope: { var: objectValue(new Map(Object.entries(variables))) },
  });
}

test('covers both conditional arm orders, logical nulls, and comparison operators', () => {
  assert.equal(evaluate('true ? 1 : "two"').value, '1');
  assert.equal(evaluate('false ? 1 : "two"').value, 'two');
  assert.equal(evaluate('1 == 1').value, true);
  assert.equal(evaluate('1 != 2').value, true);
  assert.equal(evaluate('1 < 2').value, true);
  assert.equal(evaluate('1 <= 1').value, true);
  assert.equal(evaluate('2 > 1').value, true);
  assert.equal(evaluate('2 >= 2').value, true);
  assert.equal(evaluate('2 * 3').value.numerator, 6n);
  assert.equal(evaluate('7 % 4').value.numerator, 3n);
  assert.equal(evaluate('null && true').value, false);
  assert.throws(() => evaluate('null || false'), /Logical operands must be non-null bool values/);
});

test('unifies mixed collection and map shapes in conditional expressions', () => {
  assert.equal(evaluate('true ? toset(["east"]) : toset(["west"])').type.kind, 'set');
  assert.equal(evaluate('true ? toset(["east"]) : ["west"]').type.kind, 'set');
  assert.equal(evaluate('true ? ["east"] : toset(["west"])').type.kind, 'set');
  assert.equal(evaluate('true ? ["east"] : ["west", "north"]').type.kind, 'list');
  assert.equal(evaluate('true ? { east = "one" } : { west = "two" }').type.kind, 'map');
  assert.equal(evaluate('true ? { east = "one" } : tomap({ west = "two" })').type.kind, 'map');
  assert.equal(evaluate('true ? tomap({ east = "one" }) : tomap({ west = "two" })').type.kind, 'map');
  assert.throws(() => evaluate('true ? { east = "one" } : 42'), /do not have a common type/);
  assert.throws(() => evaluate('true ? tomap({ east = "one" }) : ["west"]'), /do not have a common type/);
});

test('covers alternate collection, string replacement, and formatting paths', () => {
  assert.deepEqual(evaluate('split("", "ab")').value.map((value) => value.value), ['a', 'b']);
  assert.equal(evaluate('replace("aba", "b", "x")').value, 'axa');
  assert.equal(evaluate('replace("aba", "", "-")').value, '-a-b-a-');
  assert.equal(evaluate('replace("aba", "/(b)/", "<$1>")').value, 'a<b>a');
  assert.deepEqual(evaluate('values(tomap({ west = "two", east = "one" }))').value.map((value) => value.value), ['one', 'two']);
  assert.equal(evaluate('slice([1, 2], 0, 1)').value[0].value.numerator, 1n);
  assert.equal(evaluate('substr("abcd", -2, 1)').value, 'c');
  assert.equal(evaluate('substr("abcd", -8, 1)').value, 'a');
  assert.equal(evaluate('substr("abcd", 8, 1)').value, '');
  assert.equal(evaluate('min(3, 1, 2)').value.numerator, 1n);
  assert.throws(() => evaluate('max()'), /Expected 1 to .* arguments/);
  assert.throws(() => evaluate('length()'), /Expected 1 arguments/);
  assert.equal(evaluate('trimprefix("abc", "x")').value, 'abc');
  assert.equal(evaluate('trimprefix("abc", "a")').value, 'bc');
  assert.equal(evaluate('trimsuffix("abc", "x")').value, 'abc');
  assert.equal(evaluate('trimsuffix("abc", "c")').value, 'ab');
  assert.equal(evaluate('format("%v", true)').value, 'true');
  assert.equal(evaluate('format("%#v", { answer = 42 })').value, '{"answer":42}');
  assert.equal(evaluate('format("%X", 255)').value, 'FF');
  assert.equal(evaluate('title("ǆuro")').value, 'ǅuro');

  const maybeValues = unknownValue({ kind: 'list', elementType: stringType });
  assert.equal(evaluate('sort(var.values)', { values: maybeValues }).state, 'unknown');
  assert.equal(evaluate('setintersection(var.left, ["east"])', {
    left: setValue([unknownValue(stringType)]),
  }).state, 'unknown');
  assert.equal(evaluate('setsubtract(var.left, ["east"])', {
    left: setValue([unknownValue(stringType)]),
  }).state, 'unknown');
  assert.equal(evaluate('tostring(var.value)', { value: unknownValue(numberType) }).state, 'unknown');
});

test('covers numeric format modes, explicit indexing, and coercion failures', () => {
  assert.equal(evaluate('format("%b", 5)').value, '101');
  assert.equal(evaluate('format("%#o", 8)').value, '010');
  assert.equal(evaluate('format("%#x", 10)').value, '0xa');
  assert.equal(evaluate('format("%#X", 10)').value, '0XA');
  assert.equal(evaluate('format("%+08.2f", 1.5)').value, '+0001.50');
  assert.equal(evaluate('format("%-8.2f", 1.5)').value, '1.50    ');
  assert.equal(evaluate('format("%.0f", 1.5)').value, '2');
  assert.equal(evaluate('format("%.3g", 0.000012345)').value, '1.23e-05');
  assert.equal(evaluate('format("%.3G", 12345)').value, '1.23E+04');
  assert.equal(evaluate('format("%[2]s-%[1]s", "first", "second")').value, 'second-first');
  assert.equal(evaluate('format("%t", true)').value, 'true');
  assert.equal(evaluate('format("%.0d", 0)').value, '');

  assert.throws(() => evaluate('var.value + 1', { value: objectValue(new Map()) }), /Expected a number, got object/u);
  assert.throws(() => evaluate('null + 1'), /Expected a number, got null/u);
  assert.throws(() => evaluate('var.value && true', { value: objectValue(new Map()) }), /Expected a bool, got object/u);
  assert.throws(() => evaluate('!null'), /Expected a bool, got null/u);
  assert.equal(evaluate('join("-", [var.value])', { value: unknownValue(stringType) }).state, 'unknown');
});

test('preserves unknown template iteration and formats list and set products', () => {
  assert.equal(evaluate('"%{ if var.flag }${var.value}%{ else }fallback%{ endif }"', {
    flag: booleanValue(true),
    value: unknownValue(stringType),
  }).state, 'unknown');
  assert.equal(evaluate('"%{ for item in var.items }${item}%{ endfor }"', {
    items: unknownValue({ kind: 'list', elementType: stringType }),
  }).state, 'unknown');

  assert.equal(evaluate('setproduct(["east"], [1])').type.kind, 'list');
  assert.equal(evaluate('setproduct(toset(["east"]), toset([1]))').type.kind, 'set');
  assert.deepEqual(evaluate('sort(["same", "same"])').value.map((item) => item.value), ['same', 'same']);
  assert.deepEqual(evaluate('regexall("a", "aba")').value.map((item) => item.value), ['a', 'a']);
});
