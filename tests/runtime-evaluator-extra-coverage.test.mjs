import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import {
  boolType,
  dynamicType,
  nullValue,
  numberType,
  objectValue,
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

test('handles unknown and null template branches and deferred function types', () => {
  const unknownCondition = evaluate('templatestring(var.template, var.values)', {
    template: stringValue('%{ if enabled }yes%{ else }no%{ endif }'),
    values: objectValue(new Map([['enabled', unknownValue(boolType)]])),
  });
  assert.equal(unknownCondition.state, 'unknown');
  assert.equal(unknownCondition.type.kind, 'string');

  const unknownLoop = evaluate('templatestring(var.template, var.values)', {
    template: stringValue('%{ for item in items }${item}%{ endfor }'),
    values: objectValue(new Map([['items', unknownValue({ kind: 'list', elementType: stringType })]])),
  });
  assert.equal(unknownLoop.state, 'unknown');

  const nullNumber = { ...nullValue(), type: numberType };
  const nullBoolean = { ...nullValue(), type: boolType };
  assert.throws(() => evaluate('abs(var.value)', { value: nullNumber }), /Expected a number, got null/);
  assert.throws(() => evaluate('!var.value', { value: nullBoolean }), /Expected a bool, got null/);
  assert.throws(() => evaluate('lookup(null, "key")'), /Expected a known object value/);
  assert.equal(evaluate('tomap(null)').state, 'null');
  assert.equal(evaluate('distinct(var.value)', {
    value: unknownValue({ kind: 'list', elementType: stringType }),
  }).type.kind, 'dynamic');
});

test('covers sparse numeric, JSON, regex, and collection formatting paths', () => {
  assert.equal(evaluate('format("%e", 0)').value, '0.000000e+00');
  assert.equal(evaluate('format("%g", 0)').value, '0');
  assert.equal(evaluate('format("%.0d", 0)').value, '');
  assert.throws(() => evaluate('format("%Q", "value")'), /unsupported format verb/);
  assert.throws(() => evaluate('format("%s", null)'), /null value cannot be formatted/);
  assert.equal(evaluate('jsonencode(null)').value, 'null');
  assert.equal(evaluate('sort(["same", "same"])').value.length, 2);
  assert.equal(evaluate('regex("(?<letter>a)", "a")').value.get('letter').value, 'a');
  assert.equal(evaluate('regex("(?:a)", "a")').value, 'a');
  assert.equal(evaluate('replace("a", "/(?<letter>a)/", "$letter")').value, 'a');
  assert.equal(evaluate('csvdecode("name,value\\r\\nx,1\\r\\n")').value.length, 1);
  assert.equal(evaluate('setproduct(toset([]), toset([1]))').value.length, 0);
  assert.equal(evaluate('setintersection(["a"], ["b"])').value.length, 0);
  assert.equal(evaluate('length({ answer = 1 })').value.numerator, 1n);
});

test('uses a supplied plan timestamp when evaluating plantimestamp', () => {
  const parsed = parseHclExpression('plantimestamp()');
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.expression);
  assert.equal(evaluateExpression(parsed.expression, { planTimestamp: '2026-12-23T10:00:00Z' }).value,
    '2026-12-23T10:00:00Z');
});

test('covers remaining built-in numeric, JSON, and collection paths', () => {
  assert.throws(() => evaluate('bcrypt("secret", null)'), /cost must not be null/);
  assert.match(evaluate('bcrypt("secret", 3)').value, /^\$2/u);
  assert.equal(evaluate('yamlencode(var.value)', { value: unknownValue(stringType) }).state, 'unknown');
  assert.throws(() => evaluate('jsondecode("not json")'));
  assert.throws(() => evaluate('element([], 0)'), /collection must not be empty/);
  assert.throws(() => evaluate('tomap(1)'), /requires a map or object/);
  assert.equal(evaluate('chunklist([], 2)').type.kind, 'list');
  assert.throws(() => evaluate('setproduct(1, [])'), /requires a set, list, or tuple/);
  assert.equal(evaluate('regex("a", "cat")').value, 'a');
  assert.throws(() => evaluate('log(10, 1)'), /result is not a number/);
  assert.throws(() => evaluate('pow(10, 10000)'), /result is not a number/);
  assert.throws(() => evaluate('regex("(?<", "value")'), /Invalid named capture/);
  assert.throws(() => evaluate('regex("(", "value")'), /Invalid regular expression pattern/);
  assert.equal(evaluate('setintersection(["a"], ["a"])').value.length, 1);
  assert.equal(evaluate('setintersection(["a"])').value.length, 1);
  assert.equal(evaluate('setunion([null], [1])').type.elementType.kind, 'number');
  assert.throws(() => evaluate('setunion(1)'), /Expected a sequence/);
  assert.equal(evaluate('alltrue([true, false])').value, false);
  assert.equal(evaluate('anytrue([false, true])').value, true);

  const timestamp = evaluateExpression(parseHclExpression('plantimestamp()').expression);
  assert.match(timestamp.value, /^\d{4}-\d\d-\d\dT/u);
});

test('covers evaluator error conversion, templates, and formatting boundaries', () => {
  const parse = (source) => {
    const parsed = parseHclExpression(source, 'runtime-boundaries.tf');
    assert.deepEqual(parsed.diagnostics, [], source);
    assert.ok(parsed.expression, source);
    return parsed.expression;
  };
  const throwsString = () => { throw 'custom failure'; };

  assert.throws(() => evaluateExpression(parse('unstable()'), {
    functions: { unstable: throwsString },
  }), /custom failure/u);
  assert.throws(() => evaluateExpression(parse('try(unstable())'), {
    functions: { unstable: throwsString },
  }), /custom failure/u);
  assert.equal(evaluateExpression(parse('can(unstable())'), {
    functions: { unstable: throwsString },
  }).value, false);

  assert.throws(() => evaluate('templatestring(var.template, {})', {
    template: stringValue('${missing.value}'),
  }), /Reference to undeclared value/u);
  assert.throws(() => evaluate('basename(null)'), /Expected a known value that can be converted to string/u);
  assert.equal(evaluate('format("%s", var.value)', {
    value: objectValue(new Map([['name', unknownValue(stringType)]])),
  }).state, 'unknown');

  assert.equal(evaluate('format("%e", 0.000001)').value, '1.000000e-06');
  assert.equal(evaluate('format("%e", 1000000)').value, '1.000000e+06');
  assert.equal(evaluate('format("%g", 12.5)').value, '12.5');
  assert.equal(evaluate('format("%#v", var.value)', {
    value: { type: dynamicType, state: 'known', sensitive: false, value: 'text' },
  }).value, 'null');
  assert.equal(evaluate('regex("a", "cat")').type.kind, 'string');
  assert.deepEqual(evaluate('keys({ b = 2, a = 1 })').value.map((item) => item.value), ['a', 'b']);
  assert.deepEqual(evaluate('values({ b = 2, a = 1 })').value.map((item) => item.value.numerator), [1n, 2n]);
});
