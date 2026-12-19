import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import { numberValue, objectValue, stringValue, toJsonText, unknownValue, withEphemeral } from '../dist/runtime/value.js';

const sensitiveCases = [
  ['flatten([sensitive([1]), [2]])', true],
  ['flatten([[sensitive(1)], [2]])', false],
  ['element([sensitive(1), 2], 0)', true],
  ['element([sensitive(1), 2], 1)', false],
  ['element([1, 2], sensitive(0))', true],
  ['one([sensitive(1)])', true],
  ['distinct([sensitive(1), 2])', true],
  ['compact([sensitive(""), "a"])', true],
  ['sort([sensitive("a"), "b"])', true],
  ['coalesce("a", sensitive("b"))', true],
  ['coalescelist([1], [sensitive(2)])', true],
  ['slice([1, 2], sensitive(0), 1)', true],
  ['chunklist([1, 2], sensitive(1))', true],
  ['formatlist("%s", [sensitive("a"), "b"])', true],
  ['tolist([sensitive(1), 2])', false],
  ['reverse([sensitive(1), 2])', false],
  ['concat([sensitive(1)], [2])', false],
  ['merge({a = sensitive(1)}, {b = 2})', false],
  ['merge(sensitive(null), {a = 1})', false],
  ['length([sensitive(1), 2])', false],
  ['setproduct([sensitive(1)], [2])', false],
  ['true ? 1 : sensitive(2)', true],
  ['false ? sensitive(1) : 2', true],
  ['true ? {a = 1} : {a = sensitive(2)}', false],
  ['false && sensitive(true)', true],
  ['true || sensitive(false)', true],
  ['{a = 1}[sensitive("a")]', false],
  ['tomap({a = 1})[sensitive("a")]', true],
  ['{(sensitive("a")) = 1}', true],
  ['{(sensitive("a")) = 1}.a', true],
  ['true ? [sensitive(1)] : toset([2])', true],
];

const ephemeralCases = [
  ['coalesce("a", var.secret)', null],
  ['coalescelist(["a"], [var.secret])', null],
  ['one([{a = var.secret, b = "b"}])', null],
  ['distinct([var.secret, "b"])', null],
  ['compact([var.secret, "b"])', null],
  ['sort([var.secret, "b"])', null],
  ['flatten([[var.secret], ["b"]])', [null, 'b']],
  ['flatten([var.sequence, ["b"]])', null],
  ['element([var.secret, "b"], 1)', 'b'],
  ['element([var.secret, "b"], 0)', null],
  ['true ? "a" : var.secret', null],
  ['true ? {a = var.secret, b = "b"} : {a = "a", b = "b"}', { a: null, b: 'b' }],
  ['false && (var.secret == "a")', null],
  ['[var.secret, "b"][1]', 'b'],
  ['{a = "v"}[var.secret]', 'v'],
  ['tomap({a = "v"})[var.secret]', null],
  ['lookup({a = "v"}, "a", var.secret)', 'v'],
  ['concat([var.secret], ["b"])', [null, 'b']],
  ['tolist([var.secret, "b"])', [null, 'b']],
  ['tomap({a = var.secret, b = "b"})', { a: null, b: 'b' }],
  ['toset([var.secret, "b"])', null],
  ['length([var.secret, "b"])', 2],
  ['setproduct([var.secret], ["b"])', [[null, 'b']]],
  ['slice([1, 2], var.index, 1)', null],
  ['chunklist([1, 2], var.index)', null],
  ['try(tonumber(var.secret), "fallback")', 'fallback'],
  ['try("a", var.secret)', 'a'],
  ['can(var.secret)', true],
  ['can(tonumber(var.secret))', false],
  ['{(var.secret) = "v"}', null],
];

const logicalCases = [
  ['true && null', false],
  ['null && true', false],
  ['null && null', false],
  ['null && (tonumber("bad") > 0)', false],
  ['(tonumber("bad") > 0) && null', false],
  ['false || null', 'ERROR'],
  ['null || false', 'ERROR'],
  ['null || null', 'ERROR'],
  ['true || null', true],
  ['false && (tonumber("bad") > 0)', false],
  ['(tonumber("bad") > 0) || true', true],
];

const conditionalCases = [
  ['true ? 1 : true', 'ERROR'],
  ['false ? {a = 1} : {a = true}', 'ERROR'],
  ['true ? [1] : [true]', 'ERROR'],
  ['true ? "1" : true', '"1"'],
  ['false ? "1" : true', '"true"'],
  ['true ? [1] : [1, 2]', '[1]'],
  ['false ? tolist([1]) : toset([2])', '[2]'],
  ['true ? null : null', 'null'],
  ['true ? {a = 1} : {b = 2}', '{"a":1}'],
];

function evaluate(source, scope = {}) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  return evaluateExpression(parsed.expression, { scope });
}

const scope = {
  var: objectValue(new Map([
    ['secret', withEphemeral(stringValue('a'), true)],
    ['index', withEphemeral(numberValue('0'), true)],
    ['sequence', withEphemeral(evaluate('["a"]'), true)],
  ])),
};

test('propagates sensitivity through expressions like Terraform', () => {
  for (const [source, expected] of sensitiveCases) {
    assert.equal(JSON.parse(toJsonText(evaluate(`issensitive(${source})`))), expected, source);
  }
  assert.equal(JSON.parse(toJsonText(evaluate('issensitive(nonsensitive(coalesce({a = sensitive(1)}, {a = 2})).a)'))), false);
});

test('preserves ephemeral paths and promotes marks when functions require them', () => {
  for (const [source, expected] of ephemeralCases) {
    assert.deepEqual(JSON.parse(toJsonText(evaluate(`ephemeralasnull(${source})`, scope))), expected, source);
  }
});

test('keeps try and can conservative for unknown values', () => {
  const unknown = { value: unknownValue() };
  assert.equal(evaluate('try(value, "fallback")', unknown).state, 'unknown');
  assert.equal(evaluate('can(value)', unknown).state, 'unknown');
  assert.equal(JSON.parse(toJsonText(evaluate('value && false', unknown))), false);
  assert.equal(JSON.parse(toJsonText(evaluate('value || true', unknown))), true);
});

test('handles null and failing operands in logical expressions', () => {
  for (const [source, expected] of logicalCases) {
    assert.equal(JSON.parse(toJsonText(evaluate(`try(${source}, "ERROR")`))), expected, source);
  }
});

test('unifies conditional result types using Terraform conversions', () => {
  for (const [source, expected] of conditionalCases) {
    assert.equal(JSON.parse(toJsonText(evaluate(`try(nonsensitive(jsonencode(${source})), "ERROR")`))), expected, source);
  }
});

test('matches Terraform expression marks when available', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-expression-marks-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), `
variable "secret" {
  type = string
  ephemeral = true
  default = "a"
}
variable "index" {
  type = number
  ephemeral = true
  default = 0
}
variable "sequence" {
  type = list(string)
  ephemeral = true
  default = ["a"]
}
`);
  const expressions = [
    ...sensitiveCases.map(([source]) => `issensitive(${source})`),
    ...ephemeralCases.map(([source]) => `ephemeralasnull(${source})`),
    ...logicalCases.map(([source]) => `try(${source}, "ERROR")`),
    ...conditionalCases.map(([source]) => `try(nonsensitive(jsonencode(${source})), "ERROR")`),
  ];
  const result = spawnSync(process.env.TERRAFORM_REFERENCE, ['console', '-no-color'], {
    cwd: directory, input: `jsonencode(nonsensitive([${expressions.join(',')}]))\n`,
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, CHECKPOINT_DISABLE: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(JSON.parse(result.stdout.trim())), [
    ...sensitiveCases.map(([, expected]) => expected),
    ...ephemeralCases.map(([, expected]) => expected),
    ...logicalCases.map(([, expected]) => expected),
    ...conditionalCases.map(([, expected]) => expected),
  ]);
});
