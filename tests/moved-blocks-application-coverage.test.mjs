import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import {
  applyImpliedCountMoves,
  applyMovedBlocks,
  applyModuleMovedBlocks,
  collectModuleStateMigrations,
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
