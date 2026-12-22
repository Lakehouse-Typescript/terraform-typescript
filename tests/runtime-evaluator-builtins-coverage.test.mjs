import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';

function evaluate(source) {
  const parsed = parseHclExpression(source, 'evaluator-builtins.tf');
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return evaluateExpression(parsed.expression);
}

test('evaluates the remaining YAML, collection, conversion, and scalar built-ins', () => {
  assert.equal(evaluate('yamldecode("value: ready")').type.kind, 'object');
  assert.equal(evaluate('yamlencode({ value = "ready" })').type.kind, 'string');
  assert.equal(evaluate('cidrsubnet("10.0.0.0/16", 8, 1)').value, '10.0.1.0/24');
  assert.deepEqual(evaluate('compact(["", "ready", ""])').value.map((item) => item.value), ['ready']);
  assert.deepEqual(evaluate('distinct([1, 1, 2])').value.map((item) => item.value.numerator), [1n, 2n]);
  assert.deepEqual(evaluate('ephemeralasnull(1)').value.numerator, 1n);
  assert.deepEqual(evaluate('flatten([[1], [2]])').value.map((item) => item.value.numerator), [1n, 2n]);
  assert.equal(evaluate('jsonencode({ answer = 42 })').value, '{"answer":42}');
  assert.equal(evaluate('length("👨‍👩‍👧‍👦")').value.numerator, 1n);
  assert.equal(evaluate('log(8, 2)').value.numerator, 3n);
  assert.equal(evaluate('lower("TERRAFORM")').value, 'terraform');
  assert.equal(evaluate('pow(2, 3)').value.numerator, 8n);
  assert.deepEqual(evaluate('reverse([1, 2])').value.map((item) => item.value.numerator), [2n, 1n]);
  assert.equal(evaluate('signum(-42)').value.numerator, -1n);
  assert.deepEqual(evaluate('split(",", "a,b")').value.map((item) => item.value), ['a', 'b']);
  assert.equal(evaluate('tonumber("42")').value.numerator, 42n);
  assert.equal(evaluate('upper("terraform")').value, 'TERRAFORM');
  assert.equal(evaluate('nonsensitive(sensitive("value"))').sensitive, false);
});
