import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import {
  applyImpliedCountMoves,
  applyMovedBlocks,
  applyModuleMovedBlocks,
  collectModuleStateMigrations,
  compactMovedAddresses,
  declaredResourceMoves,
  validateTargetedModuleMoves,
  validateTargetedStateMoves,
  validateMovedBlocks,
} from '../dist/operations/moved-blocks.js';
import { parseTargetAddress } from '../dist/operations/targeting.js';
import { parseStateFile } from '../dist/state/statefile.js';

const provider = 'provider["terraform.io/builtin/terraform"]';

function configuration(source) {
  const parsed = parseHcl(source, 'main.tf');
  assert.deepEqual(parsed.diagnostics, []);
  return {
    directory: '/project',
    files: [{ filename: 'main.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  };
}

function resource(name, overrides = {}) {
  return {
    mode: 'managed',
    type: 'terraform_data',
    name,
    provider,
    instances: [{ schema_version: 0, attributes: { id: name, input: name, output: name, triggers_replace: null }, dependencies: [] }],
    ...overrides,
  };
}

function state(resources = []) {
  const parsed = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.9.0',
    serial: 1,
    lineage: 'lineage',
    outputs: {},
    resources,
  }));
  assert.ok(parsed.state, parsed.diagnostics.map((item) => item.summary).join('\n'));
  return parsed.state;
}

test('applies resource and module moved blocks to existing state', () => {
  const movedResource = applyMovedBlocks(configuration(`
resource "terraform_data" "new" { input = "kept" }
moved {
  from = terraform_data.old
  to = terraform_data.new
}
`), state([resource('old')]));
  assert.deepEqual(movedResource.addresses, [{ from: 'terraform_data.old', to: 'terraform_data.new' }]);
  assert.equal(movedResource.state.resources[0].name, 'new');

  const movedModule = applyModuleMovedBlocks(configuration(`
moved {
  from = module.old
  to = module.new
}
`), state([resource('item', { module: 'module.old' })]));
  assert.deepEqual(movedModule.addresses, [{ from: 'module.old.terraform_data.item', to: 'module.new.terraform_data.item' }]);
  assert.equal(movedModule.state.resources[0].module, 'module.new');

  assert.throws(() => applyMovedBlocks(configuration(`
moved {
  from = module.old
  to = module.new
}
moved {
  from = module.old.terraform_data.old
  to = module.new.terraform_data.new
}
`), state([resource('old', { module: 'module.old' })])), /cycle between a module and a resource/u);
});

test('applies implied singleton and count moves while skipping for_each and explicit moves', () => {
  const addedCount = applyImpliedCountMoves(configuration('resource "terraform_data" "item" { count = 1 }'), state([resource('item')]));
  assert.deepEqual(addedCount.addresses, [{ from: 'terraform_data.item', to: 'terraform_data.item[0]' }]);

  const removedCount = applyImpliedCountMoves(configuration('resource "terraform_data" "item" {}'), state([resource('item', {
    each: 'list',
    instances: [{ schema_version: 0, index_key: 0, attributes: { id: 'item' }, dependencies: [] }],
  })]));
  assert.deepEqual(removedCount.addresses, [{ from: 'terraform_data.item[0]', to: 'terraform_data.item' }]);

  const explicit = configuration(`
resource "terraform_data" "item" { count = 1 }
moved {
  from = terraform_data.item
  to = terraform_data.item[1]
}
`);
  const notImplied = applyImpliedCountMoves(explicit, state([resource('item')]));
  assert.deepEqual(notImplied.addresses, []);

  const forEach = applyImpliedCountMoves(configuration('resource "terraform_data" "item" { for_each = { one = "one" } }'), state([
    resource('item', { each: 'map', instances: [{ schema_version: 0, index_key: 'one', attributes: { id: 'item' }, dependencies: [] }] }),
  ]));
  assert.deepEqual(forEach.addresses, []);

  const existingIndexed = applyImpliedCountMoves(configuration('resource "terraform_data" "item" { count = 1 }'), state([
    resource('item', { instances: [
      { schema_version: 0, attributes: { id: 'plain' }, dependencies: [] },
      { schema_version: 0, index_key: 1, attributes: { id: 'indexed' }, dependencies: [] },
    ] }),
  ]));
  assert.deepEqual(existingIndexed.addresses, []);

  const noParsedFiles = {
    directory: '/project',
    files: [{ filename: 'generated.tf', format: 'hcl', diagnostics: [] }],
    diagnostics: [],
  };
  assert.deepEqual(applyImpliedCountMoves(noParsedFiles, state()).addresses, []);
  assert.doesNotThrow(() => validateMovedBlocks(noParsedFiles));
});

test('preserves instance suffixes when checking targeted resource moves', () => {
  const current = state([resource('old', {
    each: 'list',
    instances: [0, 1].map((index) => ({
      schema_version: 0, index_key: index, attributes: { id: String(index) }, dependencies: [],
    })),
  })]);
  const target = parseTargetAddress('terraform_data.new[0]');
  assert.throws(() => validateTargetedStateMoves(current, [target], [
    { from: 'terraform_data.old', to: 'terraform_data.new' },
  ]), /excluded by targeting/u);
  assert.doesNotThrow(() => validateTargetedStateMoves(
    state([resource('old', { each: 'list', instances: [{ schema_version: 0, index_key: 0, attributes: { id: '0' }, dependencies: [] }] })]),
    [parseTargetAddress('terraform_data.old[0]'), parseTargetAddress('terraform_data.new[0]')],
    [{ from: 'terraform_data.old[0]', to: 'terraform_data.new[0]' }],
  ));
  assert.doesNotThrow(() => validateTargetedStateMoves(current, [], [
    { from: 'terraform_data.old', to: 'terraform_data.new' },
  ]));
  assert.doesNotThrow(() => validateTargetedStateMoves(current, [target], []));
});

test('checks moved resource targets under module instances', () => {
  const child = {
    name: 'child',
    configuration: configuration(`
moved {
  from = terraform_data.old
  to = terraform_data.new
}
`),
    children: [],
  };
  const root = { name: 'root', configuration: configuration(''), children: [child] };
  const current = state([
    resource('old', { module: 'module.child["east"]' }),
    resource('root_item'),
    resource('other', { module: 'module.missing' }),
  ]);
  assert.doesNotThrow(() => validateTargetedModuleMoves(root, current, [parseTargetAddress('module.child')]));
  assert.throws(() => validateTargetedModuleMoves(root, current, [parseTargetAddress('module.child.terraform_data.old')]),
    /excluded by targeting/u);
});

test('collects provider migration declarations from child modules', () => {
  const moves = collectModuleStateMigrations(configuration(`
moved {
  from = null_resource.old
  to = terraform_data.new
}
`), 'module.child');
  assert.deepEqual(moves.map(({ from, to }) => [from, to]), [[
    'module.child.null_resource.old',
    'module.child.terraform_data.new',
  ]]);
  assert.deepEqual(collectModuleStateMigrations(configuration(`
moved {
  from = module.old
  to = module.new
}
`), 'module.child'), []);
});

test('compacts move chains, preserves duplicate declarations, and handles empty move targets', () => {
  assert.deepEqual(compactMovedAddresses([]), []);
  assert.deepEqual(compactMovedAddresses([
    { from: 'terraform_data.first', to: 'terraform_data.middle' },
    { from: 'terraform_data.middle', to: 'terraform_data.last' },
  ]), [{ from: 'terraform_data.first', to: 'terraform_data.last' }]);
  assert.deepEqual(compactMovedAddresses([
    { from: 'terraform_data.first', to: 'terraform_data.last' },
    { from: 'terraform_data.first', to: 'terraform_data.last' },
  ]), [{ from: 'terraform_data.first', to: 'terraform_data.last' }]);
  assert.throws(() => compactMovedAddresses([
    { from: 'terraform_data.first', to: 'terraform_data.last' },
    { from: 'terraform_data.first', to: 'terraform_data.other' },
  ]), /source .* specified more than once/u);
  assert.throws(() => compactMovedAddresses([
    { from: 'terraform_data.first', to: 'terraform_data.last' },
    { from: 'terraform_data.other', to: 'terraform_data.last' },
  ]), /destination .* specified more than once/u);
  assert.throws(() => compactMovedAddresses([
    { from: 'terraform_data.first', to: 'terraform_data.second' },
    { from: 'terraform_data.second', to: 'terraform_data.first' },
  ]), /contain a cycle/u);

  const moduleMove = configuration(`
moved {
  from = module.old
  to = module.new
}
`);
  assert.deepEqual(declaredResourceMoves(moduleMove), []);
  assert.deepEqual(applyMovedBlocks(moduleMove, state([])).addresses, []);
  const noStateMove = applyModuleMovedBlocks(moduleMove, state([]));
  assert.deepEqual(noStateMove.addresses, []);
  assert.equal(noStateMove.source, undefined);

  const pairedMoves = configuration(`
moved {
  from = module.old
  to = module.new
}
moved {
  from = module.other.terraform_data.old
  to = module.other.terraform_data.new
}
`);
  assert.deepEqual(applyMovedBlocks(pairedMoves, state([])).addresses, []);
});

test('parses literal moved resource indexes and rejects computed or splat addresses', () => {
  const indexed = declaredResourceMoves(configuration(`
moved {
  from = terraform_data.old[0]
  to = terraform_data.new["east"]
}
`));
  assert.equal(indexed.length, 2);
  assert.deepEqual(indexed.map((target) => target.key?.value), [0, 'east']);

  assert.equal(declaredResourceMoves(configuration(`
moved {
  from = (terraform_data.old)
  to = terraform_data.new
}
`)).length, 2);

  assert.throws(() => declaredResourceMoves(configuration(`
moved {
  from = terraform_data.old[count.index]
  to = terraform_data.new
}
`)), /indexes must be literal/u);
  assert.throws(() => declaredResourceMoves(configuration(`
moved {
  from = terraform_data.old[1.5]
  to = terraform_data.new
}
`)), /whole numbers/u);
  assert.throws(() => declaredResourceMoves(configuration(`
moved {
  from = terraform_data.old[9007199254740992]
  to = terraform_data.new
}
`)), /outside the supported range/u);
  assert.throws(() => declaredResourceMoves(configuration(`
moved {
  from = terraform_data.old[-1]
  to = terraform_data.new
}
`)), /literal strings or whole numbers/u);
  assert.throws(() => declaredResourceMoves(configuration(`
moved {
  from = terraform_data.old[true]
  to = terraform_data.new
}
`)), /literal strings or whole numbers/u);
  assert.throws(() => declaredResourceMoves(configuration(`
moved {
  from = terraform_data.old[*]
  to = terraform_data.new
}
`)), /Splat expressions are not valid/u);
  assert.throws(() => declaredResourceMoves(configuration(`
moved {
  from = ephemeral.example_token.session
  to = terraform_data.new
}
`)), /Ephemeral resources cannot be moved/u);
});

test('applies moved blocks from a child module scope', () => {
  const resourceMove = configuration(`
moved {
  from = terraform_data.old
  to = terraform_data.new
}
`);
  assert.equal(declaredResourceMoves(resourceMove, 'module.parent').length, 2);

  const moduleMove = configuration(`
moved {
  from = module.old
  to = module.new
}
`);
  const result = applyModuleMovedBlocks(moduleMove, state([
    resource('item', { module: 'module.parent.module.old' }),
  ]), 'module.parent');
  assert.deepEqual(result.addresses, [{
    from: 'module.parent.module.old.terraform_data.item',
    to: 'module.parent.module.new.terraform_data.item',
  }]);
});

test('applies implied count moves to child data-source instances', () => {
  const configurationWithCount = configuration(`
data "example_lookup" "item" {
  count = 1
}
`);
  const current = state([{
    mode: 'data',
    type: 'example_lookup',
    name: 'item',
    module: 'module.child',
    provider: 'provider["registry.terraform.io/example/example"]',
    instances: [{ schema_version: 0, attributes: { id: 'saved' }, dependencies: [] }],
  }]);
  const moved = applyImpliedCountMoves(configurationWithCount, current, current, 'module.child');
  assert.deepEqual(moved.addresses, [{
    from: 'module.child.data.example_lookup.item',
    to: 'module.child.data.example_lookup.item[0]',
  }]);
  assert.equal(moved.state.resources[0].instances[0].indexKey?.kind, 'number');
  assert.equal(moved.state.resources[0].instances[0].indexKey?.raw, '0');
});

test('validates moved block address kinds and declared source instances', () => {
  assert.throws(() => validateMovedBlocks(configuration(`
moved {
  from = module.old
  to = terraform_data.new
}
`)), /must match two module addresses or two resource addresses/u);

  assert.throws(() => validateMovedBlocks(configuration(`
resource "terraform_data" "old" { input = "still configured" }
moved {
  from = terraform_data.old
  to = terraform_data.new
}
`)), /is still declared in the configuration/u);

  assert.doesNotThrow(() => validateMovedBlocks(configuration(`
resource "terraform_data" "old" {
  count = 1
  input = "still configured"
}
moved {
  from = terraform_data.old
  to = terraform_data.new[0]
}
`)));

  assert.throws(() => validateMovedBlocks(configuration(`
moved {
  from = terraform_data.old
}
`)), /requires the "to" argument/u);
});
