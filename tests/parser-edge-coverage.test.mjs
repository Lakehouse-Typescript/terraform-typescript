import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';

test('reports malformed for expressions and namespaced function references', () => {
  const cases = [
    ['for', 'Unexpected for expression'],
    ['namespace::()', 'Expected function namespace'],
    ['namespace::function', 'Expected function call'],
    ['[for 1 in [] : 2]', 'Expected for variable'],
    ['[for key, 1 in [] : 2]', 'Expected value variable'],
  ];
  for (const [source, expected] of cases) {
    const result = parseHclExpression(source);
    assert(result.diagnostics.some((diagnostic) => diagnostic.summary === expected),
      `${source}\n${result.diagnostics.map((diagnostic) => diagnostic.summary).join('\n')}`);
  }
  const missingKeyword = parseHclExpression('[for key value in [] : value]');
  assert(missingKeyword.diagnostics.some((diagnostic) => diagnostic.summary === 'Expected keyword'));
});
