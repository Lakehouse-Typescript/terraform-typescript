import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import {
  listValue,
  mapValue,
  numberValue,
  objectValue,
  stringValue,
  stringType,
  unknownValue,
} from '../dist/runtime/value.js';

function parse(source) {
  const result = parseHclExpression(source);
  assert.deepEqual(result.diagnostics, [], source);
  assert.ok(result.expression, source);
  return result.expression;
}

function evaluate(source, variables = {}) {
  return evaluateExpression(parse(source), {
    scope: { var: objectValue(new Map(Object.entries(variables))) },
  });
}

test('evaluates concrete list, set, and map collection branches', () => {
  const chunked = evaluate('chunklist(tolist([1, 2, 3]), 2)');
  assert.deepEqual(chunked.value.map((chunk) => chunk.value.map((item) => item.value.numerator)), [[1n, 2n], [3n]]);

  const zeroSize = evaluate('chunklist(tolist(["a", "b"]), 0)');
  assert.deepEqual(zeroSize.value.map((chunk) => chunk.value.map((item) => item.value)), [['a', 'b']]);
  assert.deepEqual(evaluate('chunklist(tolist([]), 0)').value, []);

  assert.equal(evaluate('element(tolist(["a", "b"]), -1)').value, 'b');
  assert.equal(evaluate('length(tolist(["a", "b"]))').value.numerator, 2n);
  assert.equal(evaluate('length(toset(["a", "b"]))').value.numerator, 2n);
  assert.deepEqual(evaluate('reverse(tolist(["a", "b"]))').value.map((item) => item.value), ['b', 'a']);

  const mergedMaps = evaluate('merge(tomap({ first = 1 }), tomap({ second = 2 }))');
  assert.equal(mergedMaps.type.kind, 'map');
  assert.deepEqual([...mergedMaps.value.keys()], ['first', 'second']);
  assert.equal(evaluate('merge(tomap({ first = 1 }), null)').type.kind, 'object');
});

test('covers mixed collection and unknown-result boundaries', () => {
  const transposed = evaluate('transpose({ z = ["last"], a = ["first"] })');
  assert.deepEqual([...transposed.value.keys()], ['first', 'last']);

  const csv = evaluate('csvdecode("name,value\\r\\nAda,1\\r\\n")');
  assert.equal(csv.value.length, 1);

  const dynamicProduct = evaluate('setproduct(var.value, [1])', { value: unknownValue({ kind: 'dynamic' }) });
  const setProduct = evaluate('setproduct(var.value, toset([1]))', { value: unknownValue({ kind: 'dynamic' }) });
  assert.equal(dynamicProduct.type.kind, 'dynamic');
  assert.equal(setProduct.type.kind, 'set');

  assert.equal(evaluate('format("value=%s", var.value)', { value: unknownValue(stringType) }).state, 'unknown');
  assert.equal(evaluate('formatlist("%v", null)').value[0].value, 'null');

  const mixedConcat = evaluate('concat(tolist([1]), [2, 3])');
  assert.equal(mixedConcat.type.kind, 'tuple');
  assert.deepEqual(mixedConcat.value.map((item) => item.value.numerator), [1n, 2n, 3n]);

  assert.throws(() => evaluate('chunklist(tolist([1]), -1)'), /non-negative safe integer/);
  assert.throws(() => evaluate('chunklist(tolist([1]), 9007199254740992)'), /non-negative safe integer/);
});

test('propagates indexed marks and catches failed can and try expressions', () => {
  const sensitiveMap = mapValue(new Map([['secret', stringValue('value')]]));
  const sensitiveKey = stringValue('secret', true);
  assert.equal(evaluate('var.value[var.key]', { value: sensitiveMap, key: sensitiveKey }).sensitive, true);

  const ephemeralList = { ...listValue([stringValue('value')]), ephemeral: true };
  assert.equal(evaluate('var.values[0]', { values: ephemeralList }).ephemeral, true);

  const scopeValue = objectValue(new Map([['present', stringValue('value')]]));
  assert.equal(evaluate('can(var.value.missing)', { value: scopeValue }).value, false);
  assert.equal(evaluate('can(toset([1])[0])').value, false);
  assert.equal(evaluate('try(var.value.missing, "fallback")', { value: scopeValue }).value, 'fallback');
});

test('covers legacy splats and collection evaluation fallbacks', () => {
  const items = listValue([
    objectValue(new Map([['name', stringValue('first')]])),
    objectValue(new Map([['name', stringValue('second')]])),
  ]);
  assert.deepEqual(evaluate('var.items.*.name', { items }).value.map((item) => item.value), ['first', 'second']);

  assert.equal(evaluate('false && var.missing').value, false);
  assert.equal(evaluate('true || var.missing').value, true);
  assert.deepEqual(evaluate('coalescelist([], [1])').value.map((item) => item.value.numerator), [1n]);
  assert.throws(() => evaluate('coalescelist(1, [1])'), /coalescelist arguments must be lists/);
  assert.deepEqual(evaluate('concat([1], [2])').value.map((item) => item.value.numerator), [1n, 2n]);
  assert.equal(evaluate('sort([var.value])', { value: unknownValue(stringType) }).state, 'unknown');
  assert.equal(evaluate('replace("a", "/(?<word>a)/", "$word")').value, 'a');
  assert.throws(() => evaluate('setunion([1, {}])'), /single compatible type/);
});

test('handles expanded Unicode casing and scientific numeric formats', () => {
  assert.equal(evaluate('upper("ß")').value, 'ß');
  assert.equal(evaluate('lower("İ")').value, 'i');
  assert.equal(evaluate('signum(0)').value.numerator, 0n);
  assert.equal(evaluate('signum(4)').value.numerator, 1n);
  assert.equal(evaluate('format("%.2e", 0.001)').value, '1.00e-03');
  assert.equal(evaluate('format("%.2e", 1234)').value, '1.23e+03');
  assert.equal(evaluate('format("%f", 0.0009)').value, '0.000900');
  assert.equal(evaluate('format("%.2f", var.value)', {
    value: numberValue({ numerator: 1n, denominator: 3n }),
  }).value, '0.33');
  assert.equal(evaluate('replace("a", "/(?<word>a)/", "$1")').value, 'a');
  assert.equal(evaluate('replace("a", "/(?<word>a)/", "$missing")').value, '');
});
