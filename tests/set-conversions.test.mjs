import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import { toJsonText, unknownValue } from '../dist/runtime/value.js';

function evaluate(source, scope = {}) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  return evaluateExpression(parsed.expression, { scope });
}

function encoded(source) {
  return JSON.parse(toJsonText(evaluate(`try(jsonencode(${source}), "ERROR")`)));
}

test('unifies each set argument before combining element types', () => {
  const cases = [
    ['setunion([1], [true])', 'ERROR'],
    ['setunion([1], [true], ["a"])', '["1","a","true"]'],
    ['setunion([1, true], ["a"])', 'ERROR'],
    ['setunion([1, true, "a"], [])', '["1","a","true"]'],
    ['setunion([{a = 1}], [{b = 2}])', '[{"a":1},{"b":2}]'],
    ['setunion([null], [{a = 1}])', 'ERROR'],
    ['setunion([], [{a = 1}])', '[{"a":1}]'],
    ['setsubtract([1, null], [1])', '[null]'],
    ['setintersection([1, 2], [2, 3])', '[2]'],
    ['setintersection([[1]], [null])', 'ERROR'],
    ['setunion([[1, true]], [["a"]])', '[["1","true"],["a"]]'],
  ];
  for (const [source, expected] of cases) assert.equal(encoded(source), expected, source);
});

test('keeps the unified set type when a collection is unknown', () => {
  const scope = { values: unknownValue({ kind: 'list', elementType: { kind: 'number' } }) };
  const result = evaluate('setunion(values, ["a"])', scope);
  assert.equal(result.state, 'unknown');
  assert.deepEqual(result.type, { kind: 'set', elementType: { kind: 'string' } });
  assert.equal(encoded('setsubtract([1], [true])'), 'ERROR');
});

test('matches Terraform set conversions across collection types', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-set-conversions-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const values = ['[]', '[null]', '[1]', '[true]', '["a"]', '[1, true]', '[1, "a"]',
    '[1, true, "a"]', '[[1]]', '[[true]]', '[[1, true]]', '[{a = 1}]', '[{b = 2}]',
    'tolist([null])', 'toset(["a", "b"])'];
  const cases = [];
  for (const name of ['setunion', 'setintersection', 'setsubtract']) {
    for (const left of values) for (const right of values) cases.push(`${name}(${left}, ${right})`);
  }
  for (let offset = 0; offset < cases.length; offset += 60) {
    const batch = cases.slice(offset, offset + 60);
    const expressions = batch.map((source) => `try(jsonencode(${source}), "ERROR")`).join(',');
    const result = spawnSync(process.env.TERRAFORM_REFERENCE, ['console', '-no-color'], {
      cwd: directory, input: `jsonencode([${expressions}])\n`, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const expected = JSON.parse(JSON.parse(result.stdout.trim()));
    for (const [index, source] of batch.entries()) assert.equal(encoded(source), expected[index], source);
  }
});
