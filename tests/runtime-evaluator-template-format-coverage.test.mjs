import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import {
  objectValue,
  numberValue,
  stringValue,
  tupleValue,
  unknownValue,
} from '../dist/runtime/value.js';

function evaluate(source, variables = {}, context = {}) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return evaluateExpression(parsed.expression, {
    scope: { var: objectValue(new Map(Object.entries(variables))) },
    ...context,
  });
}

test('renders templatestring and templatefile values from indexed references', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-template-reference-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'message.tftpl'), 'hello ${name}');

  const template = tupleValue([stringValue('hello ${name}')]);
  const paths = tupleValue([stringValue('message.tftpl')]);
  assert.equal(evaluate('templatestring(var.templates[0], { name = "world" })', { templates: template }).value,
    'hello world');
  assert.throws(() => evaluate('templatestring((var.templates)[0], { name = "world" })', { templates: template }),
    /direct reference/u);
  assert.equal(evaluate('templatefile(var.paths[0], { name = "world" })', { paths }, { moduleDirectory: directory }).value,
    'hello world');
});

test('unifies unknown conditional set values and preserves empty chunk element types', () => {
  const selected = evaluate('var.condition ? toset(["left"]) : toset(["right"])', {
    condition: unknownValue({ kind: 'bool' }),
  });
  assert.equal(selected.state, 'unknown');
  assert.deepEqual(selected.type, { kind: 'set', elementType: { kind: 'string' } });

  const chunks = evaluate('chunklist([], 2)');
  assert.equal(chunks.type.kind, 'list');
  assert.deepEqual(chunks.type.elementType, { kind: 'list', elementType: { kind: 'dynamic' } });
});

test('corrects decimal exponents around positive and negative powers of ten', () => {
  assert.equal(evaluate('format("%.3g", 100 / 21)').value, '4.76');
  assert.equal(evaluate('format("%.3g", 1 / 21)').value, '0.0476');
  assert.equal(evaluate('format("%.3g", 0 / 21)').value, '0');
  assert.equal(evaluate('format("%.3e", 100 / 21)').value, '4.762e+00');
  assert.equal(evaluate('format("%.3e", 1 / 21)').value, '4.762e-02');
  assert.equal(evaluate('format("%v", "text")').value, 'text');
  assert.equal(evaluate('format("%.2f", var.value)', {
    value: numberValue({ numerator: 125n, denominator: 100n }),
  }).value, '1.25');
  assert.equal(evaluate('format("%.2e", var.value)', {
    value: numberValue({ numerator: 100n, denominator: 21n }),
  }).value, '4.76e+00');
  assert.equal(evaluate('format("%.2e", var.value)', {
    value: numberValue({ numerator: 1n, denominator: 21n }),
  }).value, '4.76e-02');
  assert.equal(evaluate('format("%.2e", var.value)', {
    value: numberValue({ numerator: 9n, denominator: 10n }),
  }).value, '9.00e-01');
  assert.equal(evaluate('format("%.2e", var.value)', {
    value: numberValue({ numerator: 9n, denominator: 100n }),
  }).value, '9.00e-02');
  assert.equal(evaluate('format("%.2e", var.value)', {
    value: numberValue({ numerator: -100n, denominator: 21n }),
  }).value, '-4.76e+00');
  assert.equal(evaluate('format("%.2f", var.value)', {
    value: numberValue({ numerator: 125n, denominator: 100n, precision: 3 }),
  }).value, '1.25');
  assert.throws(() => evaluate('format("%")'), /invalid format string/u);
  assert.throws(() => evaluate('format("%0")'), /invalid format string/u);
});

