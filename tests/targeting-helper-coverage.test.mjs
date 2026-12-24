import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import {
  createTargetSelection,
  formatTargetAddress,
  parseTargetAddress,
  targetContainsAddress,
  validateTargetedMoves,
} from '../dist/operations/targeting.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';

function moduleNode(source, { address = '', name = 'root', children = [] } = {}) {
  const parseResult = parseHcl(source, `${name}.tf`);
  assert.deepEqual(parseResult.diagnostics, []);
  return {
    address,
    name,
    source: '',
    directory: '/project',
    configuration: { files: [{ path: `${name}.tf`, parseResult }] },
    children,
  };
}

test('formats and compares resource, data, ephemeral, and module targets', () => {
  const resource = parseTargetAddress('example_item.item[1]');
  const data = parseTargetAddress('data.example_lookup.item["east"]');
  const ephemeral = parseTargetAddress('ephemeral.example_secret.item[0]');
  const module = parseTargetAddress('module.child["west"]');

  assert.equal(formatTargetAddress(resource), 'example_item.item[1]');
  assert.equal(formatTargetAddress(data), 'data.example_lookup.item["east"]');
  assert.equal(formatTargetAddress(ephemeral), 'ephemeral.example_secret.item[0]');
  assert.equal(formatTargetAddress(module), 'module.child["west"]');
  assert.deepEqual(parseTargetAddress('resource.example_item.item'), {
    modules: [], mode: 'resource', type: 'example_item', name: 'item',
  });
  assert.equal(targetContainsAddress(resource, 'example_item.item[1]'), true);
  assert.equal(targetContainsAddress(resource, 'example_item.item[2]'), false);
  assert.equal(targetContainsAddress(parseTargetAddress('module.child["west"]'),
    'module.child["west"].terraform_data.item'), true);
  assert.equal(targetContainsAddress(parseTargetAddress('module.child["west"]'),
    'module.child["east"].terraform_data.item'), false);

  validateTargetedMoves([], [{ from: 'example_item.old', to: 'example_item.new' }]);
  validateTargetedMoves([parseTargetAddress('example_item.old'), parseTargetAddress('example_item.new')], [
    { from: 'example_item.old', to: 'example_item.new' },
  ]);
  assert.throws(() => validateTargetedMoves([resource], [
    { from: 'example_item.old', to: 'module.child.example_item.new' },
  ]), /Moved resource instances excluded by targeting/);
  assert.throws(() => validateTargetedMoves([resource], [
    { from: 'data.example_lookup.old', to: 'data.example_lookup.new' },
  ]), /data\.example_lookup\.old/u);
  assert.equal(targetContainsAddress(parseTargetAddress('module.child.example_item.item'), 'example_item.item'), false);
  assert.throws(() => parseTargetAddress('var.name'), /Invalid target address/u);
  assert.throws(() => parseTargetAddress('example_item.'), /Invalid target address/u);
  assert.throws(() => parseTargetAddress('example_item[0].item'), /Invalid target address/u);
  assert.throws(() => parseTargetAddress('example_item.item.id'), /Invalid target address/u);
  assert.throws(() => parseTargetAddress('example_item.item[local.key]'), /Invalid target address/u);
  assert.throws(() => parseTargetAddress('example_item.item[1.5]'), /Invalid target address/u);
});

test('handles target selections with missing parsed configuration files and no state', () => {
  const root = {
    address: '',
    name: 'root',
    source: '',
    directory: '/project',
    configuration: { files: [{ path: 'missing.tf' }] },
    children: [],
  };
  const selected = createTargetSelection(root, [parseTargetAddress('terraform_data.item')], false);
  assert.equal(selected.allows(undefined, 'resource', 'terraform_data', 'item'), true);
  assert.equal(selected.allowsAddress('terraform_data.item'), true);
  assert.equal(selected.allowsAddress('terraform_data.other'), false);
});

test('selects variables, providers, references, and child-module members by dependency', () => {
  const child = moduleNode(`
variable "child_value" {}
variable "unused" {}
provider "example" { alias = "west" }
resource "terraform_data" "item" { input = var.child_value }
action "example_task" "run" {}
output "result" { value = terraform_data.item.id }
`, { address: 'module.child', name: 'child' });
  const root = moduleNode(`
variable "name" {}
provider "example" { alias = "west" }
locals {
  selected = var.name
  loop = local.again
  again = local.loop
}
resource "example_item" "source" {
  provider = example.west
  name = local.selected
  detail = local.loop
}
data "example_lookup" "read" { name = "source" }
resource "example_item" "from_data" { name = data.example_lookup.read.id }
ephemeral "example_secret" "secret" {}
resource "example_item" "from_ephemeral" { name = ephemeral.example_secret.secret.value }
action "example_task" "run" {}
resource "example_item" "from_action" { name = action.example_task.run.id }
module "child" { source = "./child" }
output "source" { value = example_item.source.id }
`, { children: [child] });
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);

  const source = createTargetSelection(root, [parseTargetAddress('example_item.source')], false, state);
  assert.equal(source.allows(undefined, 'resource', 'example_item', 'source'), true);
  assert.equal(source.allowsVariable(undefined, 'name'), true);
  assert.equal(source.allowsBlock(undefined, 'provider', 'example', 'west'), true);
  assert.equal(source.allowsBlock(undefined, 'output', 'source'), true);
  assert.equal(source.allowsAddress('example_item.source'), true);
  assert.equal(source.allowsAddress('example_item.from_data'), false);

  const data = createTargetSelection(root, [parseTargetAddress('example_item.from_data')], false, state);
  assert.equal(data.allows(undefined, 'data', 'example_lookup', 'read'), true);
  const ephemeral = createTargetSelection(root, [parseTargetAddress('example_item.from_ephemeral')], false, state);
  assert.equal(ephemeral.allows(undefined, 'ephemeral', 'example_secret', 'secret'), true);
  const action = createTargetSelection(root, [parseTargetAddress('example_item.from_action')], false, state);
  assert.equal(action.allows(undefined, 'action', 'example_task', 'run'), true);

  const module = createTargetSelection(root, [parseTargetAddress('module.child')], false, state);
  assert.equal(module.allowsModule('module.child'), true);
  assert.equal(module.allowsAddress('module.child.terraform_data.item'), true);
  assert.equal(module.allowsVariable('module.child', 'unused'), false);
  assert.equal(module.allowsBlock('module.child', 'provider', 'example', 'west'), false);
  assert.equal(module.allowsBlock('module.child', 'action', 'example_task', 'run'), false);
});

test('follows reverse state dependencies while targeting destroy operations', () => {
  const root = moduleNode(`
resource "terraform_data" "upstream" { input = "ready" }
resource "example_item" "source" { name = "ready" }
output "children" {
  value = module.child
}
module "child" {
  source = "./child"
}
`, { children: [moduleNode('resource "terraform_data" "item" { input = "ready" }', {
    address: 'module.child', name: 'child',
  })] });
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  state.resources.push({
    mode: 'managed',
    type: 'example_item',
    name: 'source',
    provider: 'provider["registry.terraform.io/example/example"]',
    instances: [{
      schema_version: 0,
      attributes: '{}',
      dependencies: ['terraform_data.upstream', 'ephemeral.example_secret.token', 'not an address'],
    }],
  });
  state.resources.push({
    mode: 'data',
    type: 'example_lookup',
    name: 'stored',
    provider: 'provider["registry.terraform.io/example/example"]',
    instances: [{ schema_version: 0, attributes: '{}', dependencies: [] }],
  });
  state.resources.push({
    mode: 'ephemeral',
    type: 'example_secret',
    name: 'ignored',
    provider: 'provider["registry.terraform.io/example/example"]',
    instances: [],
  });

  const selection = createTargetSelection(root, [parseTargetAddress('terraform_data.upstream')], true, state);
  assert.equal(selection.allows(undefined, 'resource', 'terraform_data', 'upstream'), true);
  assert.equal(selection.allows(undefined, 'resource', 'example_item', 'source'), true);
  assert.equal(selection.allowsAddress('data.example_lookup.stored'), false);
  assert.equal(selection.allowsModule('module.child'), false);
  const childSelection = createTargetSelection(root, [parseTargetAddress('module.child')], true, state);
  assert.equal(childSelection.allowsModule('module.child'), true);

  const keyed = createTargetSelection(root, [parseTargetAddress('example_item.source[0]')], false, state);
  assert.equal(keyed.allows(undefined, 'resource', 'example_item', 'source', { kind: 'number', value: 0 }), true);
  assert.equal(keyed.allows(undefined, 'resource', 'example_item', 'source', { kind: 'number', value: 1 }), false);
});

test('selects whole-module outputs only when every referenced member is targeted', () => {
  const child = moduleNode(`resource "terraform_data" "item" { input = "ready" }
output "result" { value = terraform_data.item.id }`, {
    address: 'module.child', name: 'child',
  });
  const root = moduleNode(`module "child" { source = "./child" }
resource "terraform_data" "root" { input = "root" }
output "whole" { value = module.child }
output "mixed" { value = [module.child, terraform_data.root.id] }`, { children: [child] });
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);

  const childSelection = createTargetSelection(root, [parseTargetAddress('module.child.terraform_data.item')], false, state);
  assert.equal(childSelection.allowsBlock(undefined, 'output', 'whole'), true);
  assert.equal(childSelection.allowsBlock(undefined, 'output', 'mixed'), false);
  assert.equal(childSelection.allowsAddress('module.child.terraform_data.item'), true);

  const wholeModule = createTargetSelection(root, [parseTargetAddress('module.child')], false, state);
  assert.equal(wholeModule.allowsAddress('module.child.terraform_data.item'), true);
  assert.equal(wholeModule.allowsModule('module.child'), true);
  assert.equal(wholeModule.allowsModule('module.other'), false);
});

test('selects nested module instances and skips invalid state addresses', () => {
  const grandchild = moduleNode('resource "terraform_data" "item" { input = "ready" }', {
    address: 'module.child.module.grandchild',
    name: 'grandchild',
  });
  const child = moduleNode(`
module "grandchild" { source = "./grandchild" }
output "item" { value = module.grandchild.item }
`, { address: 'module.child', name: 'child', children: [grandchild] });
  const root = moduleNode(`
module "child" {
  source = "./child"
  for_each = { west = true }
}
output "item" { value = module.child["west"].item }
`, { children: [child] });
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  state.resources.push({
    mode: 'managed', type: '', name: 'malformed',
    provider: 'provider["registry.terraform.io/hashicorp/terraform"]', instances: [],
  });

  const selected = createTargetSelection(root, [parseTargetAddress('module.child["west"]')], false, state);
  assert.equal(selected.allowsAddress('module.child["west"].module.grandchild.terraform_data.item'), true);
  assert.equal(selected.allowsModule('module.child["west"].module.grandchild'), true);
});
