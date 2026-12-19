import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import { stringType, toJsonText, unknownValue } from '../dist/runtime/value.js';

function evaluate(source, scope = {}) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return evaluateExpression(parsed.expression, { scope });
}

test('sets cannot be indexed or passed to element', () => {
  for (const source of [
    'toset([1, 2])[0]', 'toset([1, 2]).0', 'toset([1, 2])["0"]',
    'element(toset([1, 2]), 0)', 'element(toset([]), 0)',
  ]) {
    assert.throws(() => evaluate(source), undefined, source);
  }
  assert.equal(toJsonText(evaluate('element(tolist(toset([1, 2])), 0)')), '1');
  assert.equal(toJsonText(evaluate('element(["a", "b"], "1")')), '"b"');
});

test('unknown sets remain unindexable and list element types are retained', () => {
  const set = unknownValue({ kind: 'set', elementType: stringType });
  const list = unknownValue({ kind: 'list', elementType: stringType });
  const index = unknownValue({ kind: 'number' });
  for (const source of ['items[0]', 'items[index]', 'element(items, 0)', 'element(items, index)']) {
    assert.throws(() => evaluate(source, { items: set, index }), undefined, source);
  }
  assert.deepEqual(evaluate('element(items, "0")', { items: list }).type, stringType);
  assert.deepEqual(evaluate('items[index]', { items: list, index }).type, stringType);
});

const titles = [
  ['abc.abc', 'Abc.Abc'],
  ["a'bC", "A'BC"],
  ['a_b 123abc', 'A_b 123abc'],
  ['a💡b a中b', 'A💡b A中b'],
  ['é👩‍💻z', 'É👩‍💻z'],
  ['ǳuro ßeta ᾀ', 'ǲuro ßeta ᾈ'],
  ['ქართული', 'ქართული'],
  ['a\u00a0b a:b', 'A\u00a0B A:B'],
];

test('titles words using Terraform Unicode boundaries and simple case mappings', () => {
  for (const [input, expected] of titles) {
    assert.equal(evaluate('title(' + JSON.stringify(input) + ')').value, expected, input);
  }
  assert.equal(evaluate('title(sensitive("hello.world"))').sensitive, true);
  assert.equal(evaluate('title(value)', { value: unknownValue(stringType) }).state, 'unknown');
});

test('set indexing and title casing match Terraform', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-title-parity-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const expressions = [
    'can(toset([1, 2])[0])', 'can(toset([1, 2]).0)',
    'can(element(toset([1, 2]), 0))', 'element(["a", "b"], "1")',
    ...titles.map(([input]) => 'title(' + JSON.stringify(input) + ')'),
  ];
  const input = 'jsonencode([' + expressions.join(',') + '])\n';
  const reference = spawnSync(process.env.TERRAFORM_REFERENCE, ['console', '-no-color'], {
    cwd: directory, input, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1' },
  });
  assert.ifError(reference.error);
  assert.equal(reference.status, 0, reference.stderr);
  assert.equal(evaluate(input.trim()).value, JSON.parse(reference.stdout.trim()));
});
