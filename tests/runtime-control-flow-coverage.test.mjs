import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import {
  boolType,
  booleanValue,
  listValue,
  numberValue,
  objectValue,
  stringType,
  stringValue,
  toJsonText,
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

test('conditionals convert common result types and recover when the unused branch fails', () => {
  assert.equal(evaluate('var.flag ? 1 : "2"', { flag: booleanValue(true) }).value, '1');
  assert.equal(evaluate('var.flag ? "selected" : tobool("invalid")', {
    flag: booleanValue(true),
  }).value, 'selected');
  assert.throws(() => evaluate('var.flag ? "selected" : tobool("invalid")', {
    flag: booleanValue(false),
  }), /cannot be converted to bool/);
  assert.throws(() => evaluate('var.flag ? "text" : []', { flag: booleanValue(true) }), /do not have a common type/);
  assert.throws(() => evaluate('var.flag ? 1 : 2', { flag: numberValue(1n) }), /Conditional expression requires a bool condition/);
  assert.throws(() => evaluate('var.flag ? 1 : 2', { flag: stringValue('invalid') }), /Expected a bool/);
});

test('unknown conditionals preserve equal results and marks, otherwise retain the common type', () => {
  const equal = evaluate('var.condition ? "same" : "same"', {
    condition: unknownValue(boolType),
  });
  assert.equal(equal.state, 'known');
  assert.equal(equal.value, 'same');

  const unknown = evaluate('var.condition ? 1 : "other"', {
    condition: unknownValue(boolType, true),
  });
  assert.equal(unknown.state, 'unknown');
  assert.deepEqual(unknown.type, stringType);
  assert.equal(unknown.sensitive, true);

  const ephemeralCondition = { ...unknownValue(boolType), ephemeral: true };
  const ephemeral = evaluate('var.condition ? "left" : "right"', { condition: ephemeralCondition });
  assert.equal(ephemeral.state, 'unknown');
  assert.equal(ephemeral.ephemeral, true);
});

test('list and object comprehensions filter, group, and validate entries', () => {
  const items = listValue(['a', 'skip', 'bee'].map((item) => stringValue(item)));
  const list = evaluate('[for key, value in var.items : "${key}:${value}" if value != "skip"]', { items });
  assert.equal(toJsonText(list), '["0:a","2:bee"]');

  const grouped = evaluate('{for value in var.items : substr(value, 0, 1) => value...}', { items });
  assert.equal(toJsonText(grouped), '{"a":["a"],"s":["skip"],"b":["bee"]}');

  const empty = evaluate('[for value in var.items : value if false]', { items });
  assert.equal(empty.state, 'known');
  assert.deepEqual(empty.value, []);

  assert.throws(() => evaluate('{for value in var.items : "same" => value}', { items }), /Duplicate object key/);
  assert.throws(() => evaluate('[for value in 1 : value]'), /Cannot iterate over a number value/);
  assert.throws(() => evaluate('[for value in [1] : value if 1]'), /Expected a bool/);
});

test('comprehensions propagate unknown, sensitive, and ephemeral values', () => {
  const unknownCollection = evaluate('[for value in var.items : value]', {
    items: unknownValue({ kind: 'list', elementType: stringType }),
  });
  assert.equal(unknownCollection.state, 'unknown');
  assert.deepEqual(unknownCollection.type, { kind: 'dynamic' });

  const unknownCondition = evaluate('[for value in ["a"] : value if var.condition]', {
    condition: unknownValue(boolType),
  });
  assert.equal(unknownCondition.state, 'unknown');

  const sensitiveCondition = evaluate('[for value in ["a"] : value if sensitive(true)]');
  assert.equal(sensitiveCondition.sensitive, true);

  const ephemeralCollection = {
    ...listValue([stringValue('temporary')]),
    ephemeral: true,
  };
  const ephemeral = evaluate('[for value in var.items : value]', { items: ephemeralCollection });
  assert.equal(ephemeral.ephemeral, true);
});
