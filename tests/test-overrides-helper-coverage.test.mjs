import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { overrideTarget } from '../dist/operations/test-overrides.js';

function expression(source) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.expression);
  return parsed.expression;
}

test('normalizes constant resource instance keys in override targets', () => {
  assert.equal(overrideTarget(expression('aws_instance.web[1]')).address, 'aws_instance.web[1]');
  assert.equal(overrideTarget(expression('aws_instance.web["blue"]')).address, 'aws_instance.web["blue"]');
});

test('rejects override targets that are not constant traversals', () => {
  assert.throws(() => overrideTarget(expression('"aws_instance.web"')), /override target must be a resource/);
  assert.throws(() => overrideTarget(expression('aws_instance.web[var.key]')), /constant instance keys/);
});
