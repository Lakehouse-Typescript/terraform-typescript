import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { builtinTerraformProviderSource } from '../dist/providers/schema.js';
import { evaluateExpression, EvaluationError } from '../dist/runtime/evaluator.js';
import { withProviderFunctionRuntime, withProviderFunctionSources } from '../dist/runtime/provider-functions.js';
import { booleanValue, objectValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';

function expression(source) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return parsed.expression;
}

function evaluate(source, values = {}, options = {}) {
  const scope = Object.keys(values).length
    ? { var: objectValue(new Map(Object.entries(values))) }
    : {};
  return evaluateExpression(expression(source), {
    scope,
    ...options,
  });
}

test('covers logical operand errors and conditional common-type combinations', () => {
  assert.throws(() => evaluate('missing || false'), /undeclared value/);
  assert.throws(() => evaluate('false || missing'), /undeclared value/);
  assert.equal(evaluate('var.left && var.right', {
    left: unknownValue({ kind: 'bool' }),
    right: unknownValue({ kind: 'bool' }),
  }).state, 'unknown');
  assert.throws(() => evaluate('null || false'), /Logical operands must be non-null/);

  const unknownCondition = { choose: unknownValue({ kind: 'bool' }) };
  assert.equal(evaluate('var.choose ? [1] : toset(["two"])', unknownCondition).type.kind, 'set');
  assert.equal(evaluate('var.choose ? { left = 1 } : { right = "two" }', unknownCondition).type.kind, 'map');
  assert.equal(evaluate('var.choose ? { value = 1 } : { value = "two" }', unknownCondition)
    .type.attributes.get('value').kind, 'string');
});

test('covers provider function dispatch and conversion failures', async () => {
  assert.throws(() => evaluate('provider::missing::run("value")'), /There is no function named/);
  await withProviderFunctionRuntime(() => withProviderFunctionSources(
    new Map([['terraform', builtinTerraformProviderSource]]), process.cwd(), () => {
      assert.equal(evaluate('provider::terraform::encode_expr({ answer = 42 })').type.kind, 'string');
      assert.throws(() => evaluate('provider::terraform::missing()'), /provider has no function/i);
    },
  ));
  assert.throws(() => evaluate('convert("bad", number)'), EvaluationError);
  assert.throws(() => evaluate('convert("value", not_a_type)'), EvaluationError);
  assert.throws(() => evaluate('custom()', {}, { functions: { custom: () => { throw 'plain failure'; } } }), /plain failure/);
});

test('covers collection builtin edge cases and type validation', () => {
  assert.throws(() => evaluate('setproduct(var.values)', {
    values: unknownValue({ kind: 'list', elementType: { kind: 'number' } }),
  }), /at least two arguments/);
  assert.throws(() => evaluate('setproduct("one", [2])'), /requires a set, list, or tuple/);
  assert.deepEqual(evaluate('matchkeys(["a"], [1], [])').value, []);
  assert.throws(() => evaluate('matchkeys(["a"], [1], [{ value = 1 }])'), /same type/);
  assert.throws(() => evaluate('transpose(["a"])'), /map of lists of strings/);
  assert.throws(() => evaluate('concat(1, 2)'), /arguments must be lists or tuples/);
  assert.throws(() => evaluate('merge(1)'), /Expected an object/);
  assert.throws(() => evaluate('alltrue(var.values)', {
    values: unknownValue({ kind: 'list', elementType: { kind: 'number' } }),
  }), /collection of bools or strings/);
  assert.throws(() => evaluate('sum(["one"])'), /cannot be converted to number/);
  assert.throws(() => evaluate('one([1, 2])'), /zero or one element/);
  assert.throws(() => evaluate('element(toset([1]), 0)'), /requires a list or tuple/);
  assert.throws(() => evaluate('lookup("not an object", "key")'), /Expected an object/);
  assert.equal(evaluate('lookup({ answer = "yes" }, "missing", "fallback")').value, 'fallback');
  assert.equal(evaluate('join(",", [true])').value, 'true');
});

test('covers generic function fallback errors and template validation', () => {
  assert.throws(() => evaluate('try(custom())', {}, {
    functions: { custom: () => { throw 'plain failure'; } },
  }), /plain failure/);
  assert.equal(evaluate('can(var.pending)', { pending: unknownValue(stringType) }).state, 'unknown');
  assert.throws(() => evaluate('upper("value")', {}, { functionsDisabled: true }), /not allowed in this context/);
  assert.throws(() => evaluate('templatestring(upper(var.template), { value = 1 })', {
    template: stringValue('${value}'),
  }), /direct reference/);
  assert.equal(evaluate('format("%s", true)').value, 'true');
  assert.throws(() => evaluate('format("%d", null)'), /null value cannot be formatted/);
  assert.equal(evaluate('format("%t", true)').value, 'true');
  assert.equal(evaluate('tostring(true)').value, 'true');
  assert.equal(evaluate('tostring(42)').value, '42');
  assert.equal(evaluate('tostring(null)').state, 'null');
});

test('covers failed sensitive and boolean conversions', () => {
  assert.throws(() => evaluate('1 && true'), /Expected a bool/);
  assert.throws(() => evaluate('ceil(null)'), /Expected a number/);
  assert.throws(() => evaluate('format("%s", ["value"])'), /cannot be converted to string/);
  const mark = evaluate('issensitive(sensitive("secret"))');
  assert.deepEqual(mark, booleanValue(true));
});

test('covers unknown collection and provider function result types', () => {
  const numberType = { kind: 'number' };
  const stringTypeValue = { kind: 'string' };
  const listNumbers = { kind: 'list', elementType: numberType };
  const listStrings = { kind: 'list', elementType: stringTypeValue };
  const tuple = { kind: 'tuple', elements: [stringTypeValue, numberType] };
  const mapStrings = { kind: 'map', elementType: stringTypeValue };
  const object = { kind: 'object', attributes: new Map([['answer', numberType]]) };
  const variables = {
    value: unknownValue(stringType),
    format: unknownValue(stringType),
    path: unknownValue(stringType),
    pattern: unknownValue(stringType),
    base: unknownValue(numberType),
    exponent: unknownValue(numberType),
    network: unknownValue(stringType),
    template: unknownValue(stringType),
    vars: unknownValue(object),
    time: unknownValue(stringType),
    values: unknownValue(listNumbers),
    keys: unknownValue(listStrings),
    search: unknownValue(listStrings),
    mapping: unknownValue(mapStrings),
    object: unknownValue(object),
    singleTuple: unknownValue({ kind: 'tuple', elements: [stringTypeValue] }),
    key: unknownValue(stringType),
    tuple: unknownValue(tuple),
    dynamic: unknownValue({ kind: 'dynamic' }),
    emptyTuple: unknownValue({ kind: 'tuple', elements: [] }),
    index: unknownValue(numberType),
  };
  const expressions = [
    'format(var.format, "unused")', 'formatlist(var.format, var.values)',
    'abspath(var.path)', 'basename(var.path)', 'dirname(var.path)', 'pathexpand(var.path)',
    'file(var.path)', 'filebase64(var.path)', 'fileexists(var.path)', 'filesha256(var.path)',
    'fileset(var.path, var.pattern)', 'log(var.base, 10)', 'pow(var.base, var.exponent)',
    'urlencode(var.value)', 'uuidv5(var.value, "name")',
    'templatestring(var.template, var.vars)', 'templatefile(var.path, var.vars)',
    'formatdate(var.format, var.time)', 'timeadd(var.time, "1h")', 'timecmp(var.time, "2025-01-01T00:00:00Z")',
    'csvdecode(var.value)', 'cidrhost(var.network, 1)', 'cidrsubnet(var.network, 1, 0)',
    'cidrnetmask(var.network)', 'cidrsubnets(var.network, 1, 1)',
    'setproduct(var.values, [1])', 'matchkeys(var.values, var.keys, var.search)',
    'transpose(var.mapping)', 'sensitive(var.value)', 'nonsensitive(var.value)',
    'issensitive(var.value)', 'ephemeralasnull(var.value)', 'regex("x", var.value)',
    'regexall(var.pattern, var.value)', 'regex(var.value, "x")', 'regexall(var.value, "x")',
    'base64decode(var.value)', 'textdecodebase64(var.value, "UTF-8")',
    'textencodebase64(var.value, "UTF-8")', 'yamlencode(var.object)', 'rsadecrypt(var.value, "key")',
    'yamldecode(var.value)', 'alltrue(var.keys)', 'anytrue(var.dynamic)',
    'length(var.tuple)', 'length(var.object)', 'keys(var.object)', 'keys(var.mapping)',
    'values(var.object)', 'values(var.mapping)', 'lookup(var.object, var.key, 0)',
    'lookup(var.mapping, "key")', 'lookup(var.dynamic, var.key)', 'index(var.values, 0)',
    'index(var.dynamic, 0)', 'parseint(var.value, 10)', 'signum(var.base)', 'sum(var.values)',
    'sum(var.dynamic)', 'chunklist(var.values, 2)', 'chunklist(var.dynamic, 2)',
    'slice(var.values, 0, 1)', 'slice(var.dynamic, 0, 1)', 'coalescelist(var.values, [])',
    'tolist(var.dynamic)', 'toset(var.values)', 'tomap(var.dynamic)', 'tomap(var.object)',
    'setintersection(var.values, [1])', 'setsubtract(var.values, [1])', 'setunion(var.values, [1])',
    'setunion(var.dynamic)', 'one(var.values)', 'one(var.singleTuple)', 'element(var.values, var.index)',
    'element(var.tuple, 0)', 'element(var.tuple, var.index)',
  ];
  for (const source of expressions) {
    const result = evaluate(source, variables);
    assert.ok(result && typeof result.state === 'string', source);
  }
  assert.equal(evaluate('one(var.emptyTuple)', variables).state, 'null');
  assert.throws(() => evaluate('signum(var.object)', variables), /requires a number/);
  assert.throws(() => evaluate('sum(var.emptyTuple)', variables), /must not be empty/);
  assert.throws(() => evaluate('element(var.emptyTuple, 0)', variables), /must not be empty/);
});
