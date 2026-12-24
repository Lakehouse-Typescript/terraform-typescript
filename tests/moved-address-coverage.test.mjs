import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import {
  applyMovedBlocks,
  applyModuleMovedBlocks,
  compactMovedAddresses,
  declaredResourceMoves,
  validateMovedBlocks,
} from '../dist/operations/moved-blocks.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';

function configuration(source) {
  const parsed = parseHcl(source, 'main.tf');
  return {
    directory: '/project',
    files: [{ filename: 'main.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  };
}

test('validates static moved addresses and supported block structure', () => {
  const valid = configuration([
    'resource "terraform_data" "old" {',
    '  count = 2',
    '}',
    'resource "terraform_data" "new" {',
    '  count = 2',
    '}',
    'moved {',
    '  from = (terraform_data.old[0])',
    '  to = terraform_data.new[1]',
    '}',
  ].join('\n'));
  assert.doesNotThrow(() => validateMovedBlocks(valid));

  const invalidMoves = [
    ['moved {\n  from = terraform_data.old\n  to = terraform_data.new\n  extra = true\n}', /Unsupported moved block argument "extra"/u],
    ['moved {\n  from = terraform_data.old\n  to = terraform_data.new\n  lifecycle {}\n}', /Nested "lifecycle" blocks are not supported/u],
    ['moved {\n  from = terraform_data.old\n  from = terraform_data.other\n  to = terraform_data.new\n}', /Moved block argument "from" is specified more than once/u],
    ['moved {\n  from = terraform_data.old\n}', /Moved block requires the "to" argument/u],
    ['moved {\n  from = var.old\n  to = terraform_data.new\n}', /must identify a static module or resource address/u],
    ['moved {\n  from = ephemeral.example_token.session\n  to = terraform_data.new\n}', /Ephemeral resources cannot be moved/u],
    ['moved {\n  from = terraform_data.old[*]\n  to = terraform_data.new\n}', /Splat expressions are not valid moved block addresses/u],
    ['moved {\n  from = module.old\n  to = terraform_data.new\n}', /must match two module addresses or two resource addresses/u],
  ];
  for (const [source, message] of invalidMoves) {
    assert.throws(() => validateMovedBlocks(configuration(source), false), message, source);
  }
});

test('collects declared resource moves while leaving module moves to module planning', () => {
  const moves = declaredResourceMoves(configuration([
    'moved {',
    '  from = terraform_data.old[0]',
    '  to = terraform_data.new',
    '}',
    'moved {',
    '  from = module.old',
    '  to = module.new',
    '}',
  ].join('\n')), 'module.child');

  assert.equal(moves.length, 2);
  assert.deepEqual(moves.map((move) => [move.mode, move.type, move.name, move.modules.map((module) => module.name)]), [
    ['resource', 'terraform_data', 'old', ['child']],
    ['resource', 'terraform_data', 'new', ['child']],
  ]);
});

test('compacts moved-address chains and rejects conflicting move declarations', () => {
  assert.deepEqual(compactMovedAddresses([
    { from: 'terraform_data.old', to: 'terraform_data.middle' },
    { from: 'terraform_data.middle', to: 'terraform_data.new' },
    { from: 'terraform_data.old', to: 'terraform_data.middle' },
  ]), [{ from: 'terraform_data.old', to: 'terraform_data.new' }]);

  assert.throws(() => compactMovedAddresses([
    { from: 'terraform_data.old', to: 'terraform_data.first' },
    { from: 'terraform_data.old', to: 'terraform_data.second' },
  ]), /source .* specified more than once/u);
  assert.throws(() => compactMovedAddresses([
    { from: 'terraform_data.first', to: 'terraform_data.new' },
    { from: 'terraform_data.second', to: 'terraform_data.new' },
  ]), /destination .* specified more than once/u);
  assert.throws(() => compactMovedAddresses([
    { from: 'terraform_data.first', to: 'terraform_data.second' },
    { from: 'terraform_data.second', to: 'terraform_data.first' },
  ]), /Moved blocks contain a cycle/u);
});

test('returns unchanged state for absent and unapplied module moves', () => {
  const parsedState = parseStateFile(emptyStateSource());
  assert.ok(parsedState.state);
  const state = parsedState.state;
  const absentConfiguration = {
    directory: '/project',
    files: [{ filename: 'generated.tf', format: 'hcl', diagnostics: [] }],
    diagnostics: [],
  };

  assert.deepEqual(declaredResourceMoves(absentConfiguration), []);
  assert.deepEqual(applyMovedBlocks(absentConfiguration, state), { state, addresses: [] });
  assert.deepEqual(applyModuleMovedBlocks(configuration([
    'moved {',
    '  from = module.old',
    '  to = module.new',
    '}',
  ].join('\n')), state), { state, addresses: [] });
});
