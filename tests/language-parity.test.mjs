import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl, parseHclExpression } from '../dist/hcl/parser.js';
import { tokenize } from '../dist/hcl/lexer.js';
import { findTemplateSequenceEnd } from '../dist/hcl/template-scanner.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import { objectValue, stringType, unknownValue } from '../dist/runtime/value.js';

function evaluate(source, variables = {}) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  return evaluateExpression(parsed.expression, { scope: { var: objectValue(new Map(Object.entries(variables))) } });
}

test('iterates sets by element and maps by UTF-8 key order', () => {
  const set = evaluate('{ for k, v in toset(["web", "db"]) : k => v }');
  assert.deepEqual([...set.value].map(([key, value]) => [key, value.value]), [['db', 'db'], ['web', 'web']]);
  const map = evaluate('[for k, v in { B = 1, a = 2, _z = 3, Z = 4 } : k]');
  assert.deepEqual(map.value.map((item) => item.value), ['B', 'Z', '_z', 'a']);
  assert.equal(evaluate('"%{ for k, v in toset(["web", "db"]) }${k}=${v};%{ endfor }"').value, 'db=db;web=web;');
});

test('recognises indented and padded heredoc closers without consuming the next attribute', () => {
  const source = 'value = <<END\r\nhello\r\n  END  \r\nafter = "preserved"\r\n';
  const parsed = parseHcl(source);
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(parsed.body.items.map((item) => item.name), ['value', 'after']);
  assert.equal(parsed.body.items[0].value.value, 'hello\r\n');
  assert.equal(tokenize('<<-END\n  hello\n  END  \n').tokens[0].value, 'hello\n');
  const nested = '${<<END\nline with }\n  END  \n}';
  assert.equal(findTemplateSequenceEnd(nested, 2), nested.lastIndexOf('}'));
});

test('strips only adjacent template literals and preserves indentation on following lines', () => {
  assert.equal(evaluate('<<END\nprefix ${~ "value" ~}\n      - nginx\nEND\n').value, 'prefixvalue      - nginx\n');
  assert.equal(evaluate('<<END\na\n  ${~ "x"}\nEND\n').value, 'a\nx\n');
  assert.equal(evaluate('<<END\na ${"x" ~}  \n  y\nEND\n').value, 'a x  y\n');
  assert.equal(evaluate('<<END\na %{ if true }x  %{ endif }${~ "y"}\nEND\n').value, 'a x  y\n');
  assert.equal(evaluate('<<END\na %{ for v in [] }x%{ endfor }${~ "y"}\nEND\n').value, 'a y\n');
  assert.equal(evaluate('"a\\n  ${~ "x"}"').value, 'ax');
});

test('keeps flattened collections unknown when a nested collection has unknown length', () => {
  const unknownList = unknownValue({ kind: 'list', elementType: stringType });
  assert.equal(evaluate('flatten([var.items, ["x"]])', { items: unknownList }).state, 'unknown');
  assert.equal(evaluate('length(flatten([var.items, ["x"]]))', { items: unknownList }).state, 'unknown');
  const unknownString = unknownValue(stringType);
  const flattened = evaluate('flatten([var.item, ["x"]])', { item: unknownString });
  assert.equal(flattened.state, 'known');
  assert.equal(flattened.value.length, 2);
  assert.equal(flattened.value[0].state, 'unknown');
  const nullCollection = evaluate('flatten([tolist(null), ["x"]])');
  assert.equal(nullCollection.value[0].state, 'null');
  assert.equal(nullCollection.value[1].value, 'x');
});
