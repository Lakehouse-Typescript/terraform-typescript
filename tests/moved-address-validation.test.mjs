import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { validateMovedBlocks } from '../dist/operations/moved-blocks.js';

function configuration(source) {
  const parsed = parseHcl(source, 'main.tf');
  assert.deepEqual(parsed.diagnostics, []);
  return {
    directory: '/project',
    files: [{ filename: 'main.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  };
}

test('rejects moved indexes that are not literal whole numbers or strings', () => {
  for (const [index, message] of [
    ['1.5', /numeric indexes must be whole numbers/],
    ['9007199254740992', /numeric indexes are outside the supported range/],
    ['true', /indexes must be literal strings or whole numbers/],
    ['var.key', /indexes must be literal strings or whole numbers/],
  ]) {
    assert.throws(() => validateMovedBlocks(configuration(`moved {
  from = terraform_data.old[${index}]
  to = terraform_data.new
}`), false), message, index);
  }
});
