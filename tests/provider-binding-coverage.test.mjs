import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import {
  createProviderConfigurationBindings,
  selectProvider,
} from '../dist/operations/provider-planning.js';

function block(source) {
  const parsed = parseHcl(source, 'provider-binding.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const result = parsed.body.items.find((item) => item.kind === 'block');
  assert.ok(result);
  return result;
}

function configuration(source) {
  const parsed = parseHcl(source, 'provider-binding.tf');
  assert.deepEqual(parsed.diagnostics, []);
  return {
    directory: '/provider-binding',
    files: [{ filename: 'provider-binding.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  };
}

test('selects explicit and inferred providers across reference forms', () => {
  const requirements = [
    { localName: 'example', source: 'registry.terraform.io/acme/example' },
    { localName: 'cloud', source: 'registry.terraform.io/acme/cloud' },
  ];

  assert.deepEqual(selectProvider(block('resource "example_item" "one" { provider = example }'), 'example_item', requirements), {
    localName: 'example',
  });
  assert.deepEqual(selectProvider(block('resource "example_item" "one" { provider = example.west }'), 'example_item', requirements), {
    localName: 'example',
    alias: 'west',
  });
  assert.deepEqual(selectProvider(block('resource "item" "one" {}'), 'item', [
    { localName: 'custom', source: 'registry.terraform.io/acme/item' },
  ]), { localName: 'custom' });
  assert.deepEqual(selectProvider(block('resource "thing" "one" {}'), 'thing', []), { localName: 'thing' });

  assert.throws(() => selectProvider(block('resource "example_item" "one" { provider = "example" }'), 'example_item', requirements),
    /must be a provider reference/);
  assert.throws(() => selectProvider(block('resource "example_item" "one" { provider = example.west.extra }'), 'example_item', requirements),
    /must be a provider reference/);
  assert.throws(() => selectProvider(block('resource "example_item" "one" { provider = example[0] }'), 'example_item', requirements),
    /must be a provider reference/);
  assert.throws(() => selectProvider(block('resource "example_item" "one" {}'), '', []),
    /Unable to resolve a provider/);
  assert.throws(() => selectProvider(block('resource "example_item" "one" {}'), 'example_item', [
    { localName: 'example', source: 'registry.terraform.io/acme/other' },
    { localName: 'other', source: 'registry.terraform.io/acme/example' },
  ]), /matches more than one provider source/);
});

test('creates inherited, local, and aliased provider configuration bindings', () => {
  const source = 'registry.terraform.io/acme/example';
  const scope = Object.freeze({ region: 'west' });
  const inheritedBinding = {
    localName: 'example',
    source,
    scope: Object.freeze({ region: 'east' }),
  };
  const parsed = configuration(`
provider "example" { region = "west" }
provider "example" { alias = "west" }
provider "custom" { alias = "test" }
provider {}
`);
  const bindings = createProviderConfigurationBindings(parsed, [
    { localName: 'example', source },
    { localName: 'unused', source: 'registry.terraform.io/acme/unused' },
  ], scope, 'module.child', new Map([['example.', inheritedBinding]]));

  assert.equal(bindings.get('example.')?.block, parsed.files[0].parseResult.body.items[0]);
  assert.equal(bindings.get('example.')?.scope, scope);
  assert.equal(bindings.get('example.')?.moduleAddress, 'module.child');
  assert.deepEqual(bindings.get('unused.'), {
    localName: 'unused',
    source: 'registry.terraform.io/acme/unused',
    scope,
  });
  assert.equal(bindings.get('example.west')?.alias, 'west');
  assert.equal(bindings.get('custom.test')?.source, 'registry.terraform.io/hashicorp/custom');

  const retained = createProviderConfigurationBindings(configuration(''), [
    { localName: 'example', source },
  ], scope, undefined, new Map([['example.', inheritedBinding]]));
  assert.equal(retained.get('example.'), inheritedBinding);
});

test('reports provider binding source conflicts and invalid alias expressions', () => {
  const inherited = new Map([['example.', {
    localName: 'example',
    source: 'registry.terraform.io/acme/old',
    scope: {},
  }]]);
  assert.throws(() => createProviderConfigurationBindings(configuration(''), [
    { localName: 'example', source: 'registry.terraform.io/acme/new' },
  ], {}, 'module.child', inherited), /inherited configuration uses/);
  assert.throws(() => createProviderConfigurationBindings(configuration(''), [
    { localName: 'example', source: 'registry.terraform.io/acme/new' },
  ], {}, undefined, inherited), /inherited configuration uses/);

  const local = createProviderConfigurationBindings(configuration('provider "example" {}'), [
    { localName: 'example', source: 'registry.terraform.io/acme/new' },
  ], {}, undefined, inherited);
  assert.equal(local.get('example.')?.source, 'registry.terraform.io/acme/new');

  assert.throws(() => createProviderConfigurationBindings(configuration('provider "example" { alias = var.alias }'), [], {}),
    /alias must be a string literal/);
  const requirement = [{ localName: 'example', source: 'registry.terraform.io/acme/example' }];
  assert.throws(() => createProviderConfigurationBindings(
    configuration('provider "example" { alias = var.alias }'), requirement, {},
  ), /alias must be a string literal/);
  assert.throws(() => createProviderConfigurationBindings(
    configuration('provider "example" { alias = 1 }'), requirement, {},
  ), /alias must be a string literal/);
});
