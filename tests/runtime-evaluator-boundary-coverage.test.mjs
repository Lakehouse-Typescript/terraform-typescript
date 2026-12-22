import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import {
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
