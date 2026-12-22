import assert from 'node:assert/strict';
import test from 'node:test';
import { tokenize } from '../dist/hcl/lexer.js';

test('indented heredocs preserve blank lines and ignore newlines inside expressions', () => {
  const cases = [
    ['    ${\n1\n}\n      text\n', '${\n1\n}\n  text\n'],
    ['  a\n      \n  b\n', 'a\n      \nb\n'],
    ['    ${"  x"}\n      text\n', '${"  x"}\n  text\n'],
    ['    $\${literal}\n      text\n', '$\${literal}\n  text\n'],
  ];
  for (const [body, expected] of cases) {
    const result = tokenize('<<-EOF\n' + body + 'EOF\n');
    assert.deepEqual(result.diagnostics, []);
    assert.equal(result.tokens[0].value, expected);
  }
});
