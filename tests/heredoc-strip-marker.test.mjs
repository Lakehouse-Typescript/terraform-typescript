import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';

function render(source) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, []);
  return evaluateExpression(parsed.expression, { scope: {} }).value;
}

test('strip markers consume a newline before heredoc indentation is calculated', () => {
  assert.equal(render(`<<-EOT
    %{ for n in ["b", "a"] ~}
    - \${n}
    %{ endfor ~}
    end
  EOT
`), '    - b\n    - a\n    end\n');
  assert.equal(render(`<<-EOT
    %{ if true ~}

      here
    %{ endif ~}
    there
EOT
`), '\n  here\n    there\n');
});
