import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import { numberType, stringType, toJsonText, tupleValue, unknownValue } from '../dist/runtime/value.js';

function evaluate(source) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return evaluateExpression(parsed.expression);
}

const cases = [
  ['coalesce(1, "other")', '1'],
  ['coalesce(null, true, "other")', 'true'],
  ['coalesce([1], ["other"])', ['1']],
  ['coalesce(["a", "b"], toset([2, 1, 2]))', [1, 2]],
  ['coalesce(toset(["a", "b"]), tolist([1, 2]))', [1, 2]],
  ['coalesce(tolist([1, 2]), toset(["a", "b"]))', [1, 2]],
  ['coalesce(["1", "2"], toset([true, false]))', [false, true]],
  ['coalesce(null, toset([true, false]), toset(["a", "b"]))', [false, true]],
  ['coalesce(["a", "b"], null, tolist([true, false]))', [true, false]],
  ['coalesce(null, {a = 1}, {a = "x"})', { a: 1 }],
  ['coalesce("", null, toset(["a"]))', ''],
  ['can(tolist([null, [1]]))', false],
  ['can(toset([null, {a = 1}]))', false],
  ['tolist([null, [1], tolist([2])])', [null, [1], [2]]],
  ['tomap({a = null, b = {x = 1}, c = {x = 1}})', { a: null, b: { x: 1 }, c: { x: 1 } }],
  ['can(tomap({a = null, b = {x = 1}, c = {x = "a"}}))', false],
  ['jsonencode(tolist(toset([0, -0, 0, -0])))', '[-0,0]'],
  ['jsonencode(tolist(toset([[0], [-0], [0], [-0]])))', '[[-0],[0]]'],
  ['jsonencode(tolist(toset([tolist([0]), tolist([-0]), tolist([0])])))', '[[0],[-0]]'],
  ['tolist(toset([tolist([true, false]), [], []]))', [[true, false], []]],
  ['tolist(toset([toset([true, false]), [], tolist([true, false])]))', [[false, true], [true, false], []]],
  ['tolist(toset([{a = 2, b = "z"}, {a = 10, b = "a"}, {a = -1, b = "ä"}]))',
    [{ a: -1, b: 'ä' }, { a: 10, b: 'a' }, { a: 2, b: 'z' }]],
  ['compact(["", null, "a", false, 42])', ['a', 'false', '42']],
  ['distinct([1, "1", true])', ['1', 'true']],
  ['concat(tolist([1]), tolist(["x"]))', ['1', 'x']],
  ['sort(["b", "a", "A", "ä", "Z"])', ['A', 'Z', 'a', 'b', 'ä']],
  ['split("", "👨‍👩")', ['👨', '‍', '👩']],
  ['length("é👨‍👩‍👧‍👦")', 2],
  ['substr("a👨‍👩‍👧‍👦éz", 1, 2)', '👨‍👩‍👧‍👦é'],
  ['substr("abc", -9, 2)', 'ab'],
  ['substr("abc", -1, -2)', 'c'],
  ['substr("abc", -1, 0)', 'c'],
  ['substr("abc", -9, 0)', 'abc'],
  ['substr("abc", 1, 0)', ''],
  ['can(cidrsubnet("10.1.0.0/16", -17, 1))', false],
  ['cidrsubnet("10.1.0.0/16", -17, 0)', '<nil>'],
  ['upper("ß ﬃ ı")', 'ß ﬃ I'],
  ['lower("İ ΣΟΣ")', 'i σοσ'],
  ['replace("a12b34", "/([0-9]+)/", "<$1>")', 'a<12>b<34>'],
  ['replace("abc", "/(?P<x>a)(b)/", "$x-$2")', 'a-bc'],
  ['replace("abc", "/a*/", "X")', 'XbXcX'],
  ['replace("abc", "", "X")', 'XaXbXcX'],
  ['replace("abc", "/b/g", "X")', 'abc'],
  ['alltrue([true, null])', false],
  ['anytrue([false, null])', false],
  ['alltrue(["1"])', true],
  ['jsonencode({z = "<>&", a = [1, true, null]})', '{"a":[1,true,null],"z":"\\u003c\\u003e\\u0026"}'],
  ['format("%.2f", 1.235)', '1.23'],
  ['format("%.2f", 1.225)', '1.23'],
  ['format("%.2f", 2.675)', '2.67'],
  ['format("%.1f", 1.25)', '1.2'],
  ['format("%g", 1.23456789)', '1.23456789'],
  ['format("%#g", 1.23456789)', '1.23456789'],
  ['format("%v", 1000000)', '1e+06'],
  ['format("%.3g", 999.9)', '1e+03'],
  ['format("%.3g", 0.00009999)', '0.0001'],
  ['format("%#.0f", 42)', '42'],
  ['format("%#.0e", 42)', '4e+01'],
  ['format("%#12.3o", 42)', '        0052'],
  ['format("%#.0d", 0)', ''],
  ['format("%#o", 0)', '00'],
  ['format("%0-12.2f", 1.25)', '000000001.25'],
  ['format("%g", 1e-5)', '1e-05'],
  ['signum(-2)', -1],
  ['tonumber("-1.25")', -1.25],
  ['jsonencode(1 / 3)', '0.' + '3'.repeat(154) + '5'],
  ['jsonencode(0.3 - 0.2)', '0.1' + '0'.repeat(153) + '1'],
  ['-5 % 3', -2],
  ['5 % -3', 2],
  ['1 % 0.1', 0],
  ['-1 % 0.1', 0],
  ['range(-3)', [0, -1, -2]],
  ['range(0, 0.3, 0.1)', [0, 0.1, 0.2]],
  ['merge()', {}],
  ['merge({a = 1}, null, {b = 2})', { a: 1, b: 2 }],
  ['flatten([toset([1, 2]), [3]])', [1, 2, 3]],
  ['[{a = [1, 2]}, {a = [3]}][*].a[0]', [1, 3]],
  ['[{a = [1, 2]}, {a = [3]}].*.a[0]', [1, 2]],
  ['{a = 1}[*].a', [1]],
  ['null[*].a', []],
  ['regexall("a*", "aba")', ['a', 'a']],
  ['regexall("a*", "ab")', ['a', '']],
  ['nonsensitive("x")', 'x'],
  ['issensitive({a = sensitive("x")})', false],
  ['issensitive(nonsensitive({a = sensitive("x")}).a)', true],
  ['issensitive(toset([sensitive("x")]))', true],
  ['issensitive(toset([{a = sensitive("x"), b = "plain"}]))', true],
  ['issensitive(one(nonsensitive(toset([{a = sensitive("x")}]))).a)', false],
  ['tolist(toset(["a", "B", "ä", "Z", "2", "😀", "é", "é", "_", "-"]))', ['-', '2', 'B', 'Z', '_', 'a', 'ä', 'é', '😀']],
  ['tolist(toset([10, 2, -1, 0, 1.5, null]))', [-1, 0, 1.5, 2, 10, null]],
  ['tolist(toset([true, null, false]))', [false, true, null]],
  ['lookup(tomap({a = 1}), "b", "2")', 2],
  ['lookup(tomap({a = "1"}), "b", true)', 'true'],
  ['lookup({a = 1}, "b", "2")', '2'],
  ['can(lookup(tomap({a = 1}), "a", "bad"))', false],
  ['parseint("+101", 2)', 5],
  ['parseint("+101", 62)', 3845],
  ['yamldecode("a: 2020-01-01")', { a: '2020-01-01T00:00:00Z' }],
  ['yamldecode("a: 2001-12-15t02:59:43.123+02:30")', { a: '2001-12-15T02:59:43+02:30' }],
  ['yamldecode("a: 2020-01-01  1:2:3")', { a: '2020-01-01T01:02:03Z' }],
  ['yamlencode(1)', '1\n...\n'],
  ['yamlencode(true)', 'true\n...\n'],
  ['yamlencode(null)', 'null\n...\n'],
  ['yamlencode("😀")', '"\\U0001F600"\n'],
  ['yamlencode("first\\nsecond")', '|-\n  first\n  second\n'],
  ['yamlencode("\\n")', '|2+\n\n'],
  ['yamlencode("a \\nb")', '"a \\nb"\n'],
  ['yamlencode("a\\nb😀")', '"a\\nb\\U0001F600"\n'],
  ['yamlencode("\\uFEFFb")', '"\\uFEFF\\x62"\n'],
  ['yamlencode("a\\nb\\u2028")', '|\n  a\n  b\u2028'],
  ['yamlencode({a = "first\\nsecond", b = "😀"})', '"a": |-\n  first\n  second\n"b": "\\U0001F600"\n'],
  ['yamlencode([{a = [], b = {}}])', '- "a": []\n  "b": {}\n'],
  ['yamlencode({"a\\nb" = [1, 2], x = {}})', '? |-\n  a\n  b\n: - 1\n  - 2\n"x": {}\n'],
  ['yamlencode({"a\\u2028b" = 1})', '? "a\\Lb"\n: 1\n'],
  ['tostring(1 / 0)', '+Inf'],
  ['tostring(1 / -0)', '-Inf'],
  ['tostring(1 % 0)', '1'],
  ['tostring(abs(-1 / 0))', '+Inf'],
  ['can(0 / 0)', false],
  ['can((1 / 0) * 0)', false],
  ['can((1 / 0) % 2)', false],
  ['can(jsonencode(1 / 0))', false],
  ['(1 / 0) > 999', true],
  ['(1 / 0) == (2 / 0)', true],
  ['format("%10.2f", 1 / 0)', '      +Inf'],
  ['format("%+ f", 1 / 0)', ' Inf'],
  ['format("%f", -0)', '-0.000000'],
  ['jsonencode(-0)', '-0'],
  ['can(tonumber("0x10"))', false],
  ['can(tonumber("1_0"))', false],
  ['tostring(tonumber("Inf"))', '+Inf'],
  ['tostring(yamldecode("a: -.inf").a)', '-Inf'],
  ['yamlencode(1 / 0)', '+Inf\n...\n'],
  ['["a", "b"].0', 'a'],
  ['1.e2', 100],
  ['tostring(pow(1.2, 3))', '1.728'],
  ['tostring(pow(10, 23))', '100000000000000000000000'],
  ['pow(1.2, 3) == 1.728', true],
  ['pow(1.2, 3) < 1.728', true],
  ['pow(10, 23) == 1e23', false],
  ['tostring(pow(2, 0.5))', '1.4142135623730951'],
  ['tostring(pow(0.3, 0.3))', '0.696845301935949'],
  ['tostring(pow(0.5, 0.3))', '0.8122523963562355'],
  ['tostring(pow(0.5, 1.1))', '0.46651649576840365'],
  ['tostring(pow(10, 1.5))', '31.622776601683796'],
  ['tostring(log(46.94504854416168, 10))', '1.671589792483951'],
  ['pow(5e-324, 0.3) > 4e-93', true],
  ['pow(1, 1 / 0)', 1],
  ['pow(2, -1074) > 0', true],
];

test('evaluates Terraform expressions with compatible values', () => {
  for (const [source, expected] of cases) {
    assert.deepEqual(JSON.parse(toJsonText(evaluate(source))), expected, source);
  }
});

test('preserves collection types and rejects invalid arguments', () => {
  for (const source of ['compact(["a"])', 'split(",", "a,b")', 'distinct([1, 1])', 'sort(["b", "a"])',
    'concat(tolist([1]), tolist([2]))', 'reverse(tolist([1]))', 'range(3)',
    'tolist([{a = 1}])[*].a']) {
    assert.equal(evaluate(source).type.kind, 'list', source);
  }
  assert.equal(evaluate('slice([1, 2], 0, 1)').type.kind, 'tuple');
  assert.equal(evaluate('slice(tolist([1, 2]), 0, 1)').type.kind, 'list');
  assert.equal(evaluate('merge(tomap({a = 1}), tomap({b = 2}))').type.kind, 'map');
  assert.deepEqual(evaluate('coalesce(["a"], toset([1]))').type, { kind: 'set', elementType: numberType });
  assert.deepEqual(evaluate('coalesce(toset(["a"]), tolist([1]))').type, { kind: 'list', elementType: numberType });
  for (const source of ['coalesce(1, true)', 'coalesce(null, {}, [])', 'coalescelist(null, ["a"])', 'slice(toset([1]), 0, 1)',
    'sort([null, "a"])', 'signum(0.5)', 'range(0, 3, -1)', 'index([null, 1], null)']) {
    assert.throws(() => evaluate(source), undefined, source);
  }
});

test('rejects non-Terraform numeric literals', () => {
  for (const source of ['.5', '1.', '0x10', '0b10', '0o10', '1_000', '[1,2].0.1']) {
    assert.ok(parseHclExpression(source).diagnostics.length > 0, source);
  }
});

test('retains the result type of a splat over an unknown list', () => {
  const parsed = parseHclExpression('items[*].a');
  const input = unknownValue({ kind: 'list', elementType: {
    kind: 'object', attributes: new Map([['a', numberType]]),
  } });
  const result = evaluateExpression(parsed.expression, { scope: { items: input } });
  assert.equal(result.state, 'unknown');
  assert.deepEqual(result.type, { kind: 'list', elementType: numberType });
});

test('join propagates unknown elements in a known collection', () => {
  const parsed = parseHclExpression('join(",", items)');
  const items = tupleValue([unknownValue(stringType, true)]);
  const result = evaluateExpression(parsed.expression, { scope: { items } });
  assert.equal(result.state, 'unknown');
  assert.deepEqual(result.type, stringType);
  assert.equal(result.sensitive, true);
  assert.throws(() => evaluate('join(",", [null])'));
});

test('sort returns an unknown string list when an element is unknown', () => {
  const parsed = parseHclExpression('sort(items)');
  for (const items of [
    tupleValue([unknownValue(stringType, true)]),
    tupleValue([unknownValue(stringType), evaluate('"b"')]),
    tupleValue([evaluate('"a"'), unknownValue(stringType), evaluate('null')]),
    unknownValue({ kind: 'list', elementType: stringType }),
  ]) {
    const result = evaluateExpression(parsed.expression, { scope: { items } });
    assert.equal(result.state, 'unknown');
    assert.deepEqual(result.type, { kind: 'list', elementType: stringType });
    assert.equal(result.sensitive, items.sensitive);
  }
});

test('matches the reference console when available', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-expression-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const run = (args, input) => spawnSync(process.env.TERRAFORM_REFERENCE, args, {
    cwd: directory, input, encoding: 'utf8', timeout: 60_000,
  });
  const init = run(['init', '-no-color']);
  assert.equal(init.status, 0, init.stderr);
  const expression = 'jsonencode({' + cases.map(([source], index) => 'k' + index + ' = (' + source + ')').join(',') + '})\n';
  const result = run(['console', '-no-color'], expression);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const values = JSON.parse(JSON.parse(result.stdout.trim()));
  for (const [index, [source, expected]] of cases.entries()) {
    assert.deepEqual(values['k' + index], expected, source);
  }
});
