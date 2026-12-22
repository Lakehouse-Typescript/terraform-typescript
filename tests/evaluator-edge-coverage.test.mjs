import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import { numberValue, stringType, toJsonText, unknownValue } from '../dist/runtime/value.js';

function evaluate(source, scope = {}) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return evaluateExpression(parsed.expression, { scope });
}

test('preserves unknown result types for collection and numeric functions', () => {
  const scope = {
    text: unknownValue(stringType),
    items: unknownValue({ kind: 'list', elementType: stringType }),
    fixed: unknownValue({ kind: 'tuple', elements: [stringType, { kind: 'number' }] }),
    object: unknownValue({ kind: 'object', attributes: new Map([['name', stringType], ['count', { kind: 'number' }]]) }),
    mapping: unknownValue({ kind: 'map', elementType: stringType }),
  };

  assert.deepEqual(evaluate('length(fixed)', scope), numberValue(2n));
  assert.deepEqual(evaluate('length(object)', scope), numberValue(2n));
  assert.equal(evaluate('length(items)', scope).state, 'unknown');
  assert.equal(evaluate('keys(mapping)', scope).state, 'unknown');
  assert.deepEqual(toJsonText(evaluate('keys(object)', scope)), '["count","name"]');
  assert.deepEqual(evaluate('values(mapping)', scope).type, { kind: 'list', elementType: stringType });
  assert.equal(evaluate('values(mapping)', scope).state, 'unknown');
  assert.deepEqual(evaluate('values(object)', scope).type, { kind: 'tuple', elements: [stringType, { kind: 'number' }] });
  assert.equal(evaluate('format(text, "value")', scope).state, 'unknown');
  assert.equal(evaluate('pow(text, 2)', scope).state, 'unknown');
  assert.equal(evaluate('transpose(mapping)', scope).state, 'unknown');
  assert.equal(evaluate('matchkeys(items, ["a"], ["a"])', scope).state, 'unknown');
});

test('unifies primitive, object, map, tuple, and set conditional types', () => {
  assert.equal(toJsonText(evaluate('true ? 1 : "false"')), '"1"');
  assert.equal(toJsonText(evaluate('true ? toset([1]) : toset([2])')), '[1]');
  assert.equal(toJsonText(evaluate('false ? toset([1]) : [2]')), '[2]');
  assert.equal(toJsonText(evaluate('true ? [1] : [1, 2]')), '[1]');
  assert.equal(toJsonText(evaluate('true ? {a = 1} : {a = 2}')), '{"a":1}');
  assert.equal(toJsonText(evaluate('true ? {a = 1} : {b = 2}')), '{"a":1}');
  assert.equal(toJsonText(evaluate('false ? tomap({a = 1}) : {b = 2}')), '{"b":2}');
  assert.equal(toJsonText(evaluate('false ? toset([1]) : tolist([2])')), '[2]');
  assert.equal(toJsonText(evaluate('true ? null : null')), 'null');
});

test('handles empty, unknown, and invalid set operations', () => {
  assert.equal(toJsonText(evaluate('alltrue([])')), 'true');
  assert.equal(toJsonText(evaluate('anytrue([])')), 'false');
  assert.equal(toJsonText(evaluate('transpose({})')), '{}');
  assert.equal(toJsonText(evaluate('transpose({a = ["x", "y"], b = ["x"]})')), '{"x":["a","b"],"y":["a"]}');
  assert.equal(toJsonText(evaluate('setproduct([], ["x"])')), '[]');
  assert.equal(toJsonText(evaluate('setintersection([1, 2], [2, 3])')), '[2]');
  assert.equal(toJsonText(evaluate('setsubtract([1, 2], [2])')), '[1]');
  assert.equal(toJsonText(evaluate('setunion([1], [2])')), '[1,2]');
  assert.throws(() => evaluate('transpose({a = [null]})'), /null strings/u);
  assert.throws(() => evaluate('transpose({a = 1})'), /map of lists/u);
  assert.throws(() => evaluate('sum([])'), /must not be empty/u);
  assert.throws(() => evaluate('range(0, 4, -1)'), /step must move/u);
});

test('parses template branches, loops, comments, and malformed directives', () => {
  assert.equal(evaluate('"%{ if false }no%{ else }yes%{ endif }"').value, 'yes');
  assert.equal(evaluate('"%{ if false }no%{ elseif true }yes%{ endif }"').value, 'yes');
  assert.equal(evaluate('"%{ for item in [\"a\", \"b\"] }${item}%{ endfor }"').value, 'ab');
  assert.equal(evaluate('"before%{~# ignored #~}%{~ if true ~}after%{~ endif ~}"').value, 'beforeafter');
  assert.throws(() => evaluate('"%{ if true }open"'), /Unterminated template/u);
  assert.throws(() => evaluate('"%{ else }unexpected"'), /Invalid template directive.*else/u);
  assert.throws(() => evaluate('"%{ if true }%{ else }no%{ elseif false }later%{ endif }"'), /else directive must be followed/u);
  assert.throws(() => evaluate('"%{ for item in [] }open"'), /Unterminated template/u);
});
