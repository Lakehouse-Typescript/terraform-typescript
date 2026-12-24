import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import {
  directActionDependencies,
  jsonIntegerString,
  mockResourceAction,
  operationConditionDependencies,
  operationProviderDependencies,
  operationScopeValues,
  orderProviderDataSources,
  orderProviderEphemeralResources,
  orderProviderResources,
  operationProviderBuiltinDependencies,
  operationProviderEphemeralDependencies,
  providerDataInstanceValue,
  providerInstanceGroupValue,
  providerStateInstanceKey,
  referencedProviderEphemerals,
  resourceAction,
  valuesEqualWithUnknowns,
} from '../dist/operations/provider-planning.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import {
  booleanValue,
  listValue,
  mapValue,
  nullValue,
  numberValue,
  numberType,
  objectValue,
  stringValue,
  tupleValue,
  unknownValue,
} from '../dist/runtime/value.js';

function block(expression) {
  const parsed = parseHcl(`resource "example_item" "consumer" { name = ${expression} }`, 'pure-values.tf');
  assert.deepEqual(parsed.diagnostics, [], expression);
  return parsed.body.items[0];
}

function parsedBlocks(source) {
  const parsed = parseHcl(source, 'provider-dependencies.tf');
  assert.deepEqual(parsed.diagnostics, [], source);
  return parsed.body.items.filter((item) => item.kind === 'block');
}

function configuration(block) {
  const [type = '', name = ''] = block.labels;
  const address = block.type === 'data' ? `data.${type}.${name}`
    : block.type === 'ephemeral' ? `ephemeral.${type}.${name}` : `${type}.${name}`;
  return { block, type, name, address, fullAddress: address, dependencies: [] };
}

function withSyntheticTraversals(block, traversals) {
  const template = block.body.items.find((item) => item.kind === 'attribute')?.value;
  assert.ok(template);
  return {
    ...block,
    body: {
      ...block.body,
      items: traversals.map(({ root, steps }, index) => ({
        kind: 'attribute',
        name: `synthetic_${index}`,
        value: { ...template, kind: 'traversal', root, steps },
      })),
    },
  };
}

function localExpressions(blocks) {
  const localBlock = blocks.find((item) => item.type === 'locals');
  return new Map((localBlock?.body.items ?? []).filter((item) => item.kind === 'attribute')
    .map((item) => [item.name, item.value]));
}

function keyed(key, value) {
  return { ...(key ? { key } : {}), value };
}

test('provider resource actions distinguish null, replacement, equality, and updates', () => {
  const empty = nullValue();
  const one = stringValue('one');
  const two = stringValue('two');
  assert.equal(resourceAction(empty, empty, []), 'no-op');
  assert.equal(resourceAction(one, empty, []), 'delete');
  assert.equal(resourceAction(empty, one, []), 'create');
  assert.equal(resourceAction(one, two, ['name']), 'replace');
  assert.equal(resourceAction(one, one, []), 'no-op');
  assert.equal(resourceAction(one, two, undefined), 'update');

  assert.equal(mockResourceAction(empty, empty, []), 'no-op');
  assert.equal(mockResourceAction(one, empty, []), 'delete');
  assert.equal(mockResourceAction(empty, one, []), 'create');
  assert.equal(mockResourceAction(one, two, ['name']), 'replace');
  assert.equal(mockResourceAction(one, one, []), 'no-op');
  assert.equal(mockResourceAction(one, two, undefined), 'update');
  assert.equal(mockResourceAction(one, unknownValue(one.type), []), 'no-op');
  assert.equal(mockResourceAction(unknownValue(one.type), two, []), 'no-op');
});

test('mock resource equality follows nested objects, maps, collections, and unknowns', () => {
  const text = (value) => stringValue(value);
  const object = (entries) => objectValue(new Map(entries));
  const map = (entries) => mapValue(new Map(entries));
  const tuple = (...values) => tupleValue(values);
  const list = (...values) => listValue(values);

  assert.equal(valuesEqualWithUnknowns(unknownValue(), text('x')), true);
  assert.equal(valuesEqualWithUnknowns(text('x'), unknownValue()), true);
  assert.equal(valuesEqualWithUnknowns(text('x'), booleanValue(true)), false);
  assert.equal(valuesEqualWithUnknowns(nullValue(), nullValue()), true);
  assert.equal(valuesEqualWithUnknowns(text('x'), nullValue()), false);

  const leftObject = object([['value', text('x')]]);
  assert.equal(valuesEqualWithUnknowns(leftObject, object([['value', text('x')]])), true);
  assert.equal(valuesEqualWithUnknowns(leftObject, text('x')), false);
  assert.equal(valuesEqualWithUnknowns(leftObject, object([['other', text('x')]])), false);
  assert.equal(valuesEqualWithUnknowns(leftObject, object([['value', text('y')]])), false);
  assert.equal(valuesEqualWithUnknowns(map([['value', text('x')]]), map([['value', text('x')]])), true);

  assert.equal(valuesEqualWithUnknowns(tuple(text('x')), tuple(text('x'))), true);
  assert.equal(valuesEqualWithUnknowns(tuple(text('x')), text('x')), false);
  assert.equal(valuesEqualWithUnknowns(tuple(text('x')), tuple(text('x'), text('y'))), false);
  assert.equal(valuesEqualWithUnknowns(list(text('x')), list(text('y'))), false);
  assert.equal(valuesEqualWithUnknowns(text('x'), text('x')), true);
  assert.equal(valuesEqualWithUnknowns(text('x'), text('y')), false);
});

test('provider instance groups sort keys and preserve list, map, and singleton shapes', () => {
  const entries = new Map([
    ['two', keyed({ kind: 'number', value: 2 }, stringValue('two'))],
    ['east', keyed({ kind: 'string', value: 'east' }, stringValue('east'))],
    ['zero', keyed({ kind: 'number', value: 0 }, stringValue('zero'))],
    ['no-key', keyed(undefined, stringValue('unkeyed'))],
  ]);

  const list = providerInstanceGroupValue('list', entries);
  assert.deepEqual(list.value.map((item) => item.value), ['unkeyed', 'zero', 'two', 'east']);
  const map = providerInstanceGroupValue('map', entries);
  assert.deepEqual([...map.value.keys()], ['east']);
  assert.equal(providerInstanceGroupValue(undefined, new Map()).state, 'null');
  assert.equal(providerInstanceGroupValue(undefined, entries).value, 'unkeyed');
  providerInstanceGroupValue('list', new Map([
    ['unkeyed', keyed(undefined, stringValue('unkeyed'))],
    ['east', keyed({ kind: 'string', value: 'east' }, stringValue('east'))],
  ]));

  const groupList = listValue([stringValue('zero'), stringValue('one')]);
  const groupTuple = tupleValue([stringValue('zero'), stringValue('one')]);
  const groupMap = mapValue(new Map([['east', stringValue('id-east')]]));
  const groupObject = objectValue(new Map([['east', stringValue('id-east')]]));
  assert.equal(providerDataInstanceValue(undefined, 'list', { kind: 'number', value: 0 }), undefined);
  assert.equal(providerDataInstanceValue(groupList, 'list', { kind: 'number', value: 1 }).value, 'one');
  assert.equal(providerDataInstanceValue(groupTuple, 'list', { kind: 'number', value: 0 }).value, 'zero');
  assert.equal(providerDataInstanceValue(groupList, 'list', { kind: 'number', value: 3 }), undefined);
  assert.equal(providerDataInstanceValue(groupMap, 'map', { kind: 'string', value: 'east' }).value, 'id-east');
  assert.equal(providerDataInstanceValue(groupObject, 'map', { kind: 'string', value: 'east' }).value, 'id-east');
  assert.equal(providerDataInstanceValue(groupMap, 'map', { kind: 'string', value: 'west' }), undefined);
  assert.equal(providerDataInstanceValue(groupMap, 'map', { kind: 'number', value: 0 }), undefined);
  assert.equal(providerDataInstanceValue(groupList, undefined), groupList);
});

test('provider state instance keys accept valid strings and nonnegative safe integers', () => {
  assert.equal(providerStateInstanceKey({}), undefined);
  assert.deepEqual(providerStateInstanceKey({ indexKey: { kind: 'string', value: 'east' } }), { kind: 'string', value: 'east' });
  assert.deepEqual(providerStateInstanceKey({ indexKey: { kind: 'number', raw: '2' } }), { kind: 'number', value: 2 });
  assert.throws(() => providerStateInstanceKey({ indexKey: { kind: 'number', raw: '-1' } }), /invalid instance key/u);
  assert.throws(() => providerStateInstanceKey({ indexKey: { kind: 'number', raw: '9007199254740992' } }), /invalid instance key/u);
});

test('provider data dependencies select built-in and ephemeral instance addresses', () => {
  assert.deepEqual(operationProviderBuiltinDependencies(undefined, new Map(), new Set()), []);
  const builtIn = block('terraform_data.seed.output');
  assert.deepEqual(operationProviderBuiltinDependencies(builtIn, new Map(), new Set([
    'terraform_data.seed', 'terraform_data.seed[0]', 'terraform_data.seed["east"]', 'terraform_data.other',
  ])).sort(), ['terraform_data.seed', 'terraform_data.seed["east"]', 'terraform_data.seed[0]']);
  assert.deepEqual(operationProviderBuiltinDependencies(block('terraform_data.seed[0].output'), new Map(), new Set([
    'terraform_data.seed', 'terraform_data.seed[0]', 'terraform_data.seed[1]',
  ])), ['terraform_data.seed[0]']);
  assert.deepEqual(operationProviderBuiltinDependencies(block('terraform_data.seed["east"].output'), new Map(), new Set([
    'terraform_data.seed["east"]',
  ])), ['terraform_data.seed["east"]']);
  assert.deepEqual(operationProviderBuiltinDependencies(block('terraform_data.seed[1].output'), new Map(), new Set([
    'module.child.terraform_data.seed[1]',
  ]), undefined, 'module.child'), ['module.child.terraform_data.seed[1]']);
  assert.deepEqual(operationProviderBuiltinDependencies(block('terraform_data.seed[count.index].output'), new Map(), new Set([
    'terraform_data.seed[1]', 'terraform_data.seed[2]',
  ]), { count: objectValue(new Map([['index', numberValue('1')]])) }), ['terraform_data.seed[1]']);
  const indexedAddresses = new Set(['terraform_data.seed["east"]', 'terraform_data.seed[1]']);
  assert.deepEqual(operationProviderBuiltinDependencies(block('terraform_data.seed[var.index].output'), new Map(), indexedAddresses),
    [...indexedAddresses]);
  assert.deepEqual(operationProviderBuiltinDependencies(block('terraform_data.seed[var.index].output'), new Map(), indexedAddresses, {
    var: objectValue(new Map([['index', unknownValue(numberType)]])),
  }), [...indexedAddresses]);
  assert.deepEqual(operationProviderBuiltinDependencies(block('terraform_data.seed[var.index].output'), new Map(), indexedAddresses, {
    var: objectValue(new Map([['index', stringValue('east')]])),
  }), ['terraform_data.seed["east"]']);
  assert.deepEqual(operationProviderBuiltinDependencies(block('terraform_data.seed[var.index].output'), new Map(), indexedAddresses, {
    var: objectValue(new Map([['index', booleanValue(true)]])),
  }), [...indexedAddresses]);
  assert.deepEqual(operationProviderBuiltinDependencies(block('terraform_data.seed[var.index].output'), new Map(), indexedAddresses, {
    var: objectValue(new Map([['index', numberValue('-1')]])),
  }), [...indexedAddresses]);
  assert.deepEqual(operationProviderBuiltinDependencies(block('terraform_data.seed[1 / 0].output'), new Map(), new Set([
    'terraform_data.seed[1]',
  ]), {}), ['terraform_data.seed[1]']);
  assert.deepEqual(operationProviderBuiltinDependencies(block('terraform_data.seed[9007199254740992].output'), new Map(), new Set([
    'terraform_data.seed', 'terraform_data.seed[9007199254740992]',
  ])), ['terraform_data.seed', 'terraform_data.seed[9007199254740992]']);
  assert.deepEqual(operationProviderBuiltinDependencies(block('terraform_data'), new Map(), new Set(['terraform_data.seed'])), []);
  assert.deepEqual(operationProviderBuiltinDependencies(block('terraform_data[0]'), new Map(), new Set(['terraform_data.seed'])), []);
  assert.deepEqual(operationProviderBuiltinDependencies(block('local'), new Map(), new Set(['terraform_data.seed'])), []);
  assert.deepEqual(operationProviderBuiltinDependencies(block('var.name'), new Map(), new Set(['terraform_data.seed'])), []);

  const operation = (name, key, module) => ({
    type_name: 'example_token', ephemeral_name: name,
    ...(key ? { instance_key: key } : {}),
    ...(module ? { module_address: module } : {}),
  });
  const available = [
    operation('session'),
    operation('session', { kind: 'number', value: 0 }),
    operation('session', { kind: 'number', value: 1 }),
    operation('other'),
    operation('session', undefined, 'module.child'),
  ];
  assert.deepEqual(operationProviderEphemeralDependencies(undefined, new Map(), available), []);
  assert.deepEqual(operationProviderEphemeralDependencies(block('ephemeral.example_token.session.result'), new Map(), available), [
    'ephemeral.example_token.session', 'ephemeral.example_token.session[0]', 'ephemeral.example_token.session[1]',
  ]);
  assert.deepEqual(operationProviderEphemeralDependencies(block('ephemeral.example_token.session[1].result'), new Map(), available), [
    'ephemeral.example_token.session[1]',
  ]);
  assert.deepEqual(operationProviderEphemeralDependencies(block('ephemeral.example_token.session["east"].result'), new Map(), [
    operation('session', { kind: 'string', value: 'east' }),
  ]), ['ephemeral.example_token.session["east"]']);
  assert.deepEqual(operationProviderEphemeralDependencies(block('ephemeral.example_token.session[count.index].result'), new Map(), [
    operation('session', { kind: 'number', value: 1 }), operation('session', { kind: 'number', value: 2 }),
  ], undefined, { count: objectValue(new Map([['index', numberValue('1')]])) }), ['ephemeral.example_token.session[1]']);
  assert.deepEqual(operationProviderEphemeralDependencies(block('ephemeral.example_token.session[1 / 0].result'), new Map(), [
    operation('session', { kind: 'number', value: 1 }),
  ], undefined, {}), ['ephemeral.example_token.session[1]']);
  assert.deepEqual(operationProviderEphemeralDependencies(block('ephemeral.example_token.session.result'), new Map(), []), []);
  assert.deepEqual(operationProviderEphemeralDependencies(
    block('ephemeral.example_token.session.result'), new Map(), available, 'module.child'),
  ['module.child.ephemeral.example_token.session']);
  assert.deepEqual(operationProviderEphemeralDependencies(block('ephemeral.example_token'), new Map(), available), []);
  assert.deepEqual(operationProviderEphemeralDependencies(block('ephemeral'), new Map(), available), []);
  assert.deepEqual(operationProviderEphemeralDependencies(block('var.name'), new Map(), available), []);
});

test('provider state integer versions handle protocol strings, numbers, and raw JSON numbers', () => {
  assert.equal(jsonIntegerString('12'), '12');
  assert.equal(jsonIntegerString('12x'), '0');
  assert.equal(jsonIntegerString(12), '12');
  assert.equal(jsonIntegerString(-1), '0');
  assert.equal(jsonIntegerString(Number.MAX_SAFE_INTEGER + 1), '0');
  assert.equal(jsonIntegerString({ kind: 'number', raw: '0007' }), '0007');
  assert.equal(jsonIntegerString({ kind: 'string', value: '7' }), '0');
  assert.equal(jsonIntegerString(null), '0');
});

test('provider resource and data ordering follows built-ins, locals, and provider references', () => {
  const blocks = parsedBlocks(`
locals {
  value = local.first
  first = local.second
  second = local.first
}
provider "example" {
  seed = terraform_data.seed.output
}
resource "terraform_data" "seed" {
  input = terraform_data.seed.output
}
resource "example_item" "root" {
  name = "root"
}
resource "example_item" "child" {
  name = local.value
  data_id = data.example_lookup.lookup.id
  root_name = example_item.root.name
  explicit_root_name = resource.example_item.root.name
  missing_builtin = terraform_data.missing.output
  bare_builtin = terraform_data
  bare_variable = var
  incomplete_resource = resource.example_item
  missing_resource = example_item.missing.name
}
data "example_lookup" "lookup" {
  name = example_item.root.name
  explicit_resource = resource.example_item.root.name
  bare_data = data
  bare_variable = var
}
data "example_lookup" "next" {
  name = data.example_lookup.lookup.id
}
data "example_lookup" "self" {
  name = data.example_lookup.self.id
}
data "terraform_remote_state" "remote" {
  backend = "local"
  config = { path = "state.tfstate" }
}
`);
  const locals = localExpressions(blocks);
  const resources = blocks.filter((item) => item.type === 'resource' && item.labels[0] !== 'terraform_data').map(configuration);
  const dataSources = blocks.filter((item) => item.type === 'data').map(configuration);
  const providerBlocks = blocks.filter((item) => item.type === 'provider');
  const builtins = blocks.find((item) => item.type === 'resource' && item.labels[0] === 'terraform_data');
  const orderedResources = orderProviderResources(resources, dataSources, locals,
    new Set(['terraform_data.seed']), new Map([['terraform_data.seed', builtins]]), providerBlocks);
  assert.deepEqual(orderedResources.map((item) => item.address), ['example_item.root', 'example_item.child']);
  assert.deepEqual(orderedResources[0].dependencies, ['terraform_data.seed']);
  assert.deepEqual(orderedResources[1].dependencies, [
    'data.example_lookup.lookup', 'example_item.root', 'terraform_data.seed',
  ]);

  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const orderedData = orderProviderDataSources(dataSources, resources, state, undefined, locals,
    new Set(['terraform_data.seed']), providerBlocks);
  assert.deepEqual(orderedData.map((item) => item.address), [
    'data.example_lookup.lookup', 'data.example_lookup.self', 'data.terraform_remote_state.remote', 'data.example_lookup.next',
  ]);
  assert.deepEqual(orderedData[0].dependencies, ['example_item.root', 'terraform_data.seed']);
  assert.deepEqual(orderedData[1].dependencies, ['terraform_data.seed']);
  assert.deepEqual(orderedData[2].dependencies, []);
  assert.deepEqual(orderedData[3].dependencies, ['data.example_lookup.lookup', 'terraform_data.seed']);

  const cyclic = parsedBlocks(`
resource "example_item" "first" { name = example_item.second.name }
resource "example_item" "second" { name = example_item.first.name }
`);
  assert.throws(() => orderProviderResources(cyclic.map(configuration), [], new Map(), new Set(), new Map(), [], []),
    /dependency cycle/u);

  const cyclicData = parsedBlocks(`
data "example_lookup" "first" { id = data.example_lookup.second.id }
data "example_lookup" "second" { id = data.example_lookup.first.id }
`);
  const cyclicState = parseStateFile(emptyStateSource()).state;
  assert.ok(cyclicState);
  assert.throws(() => orderProviderDataSources(cyclicData.map(configuration), [], cyclicState), /dependency cycle/u);

  const moduleDataSources = dataSources.map((item) => ({
    ...item, address: `module.child.${item.address}`,
  }));
  const moduleResources = resources.map((item) => ({ ...item, address: `module.child.${item.address}` }));
  assert.doesNotThrow(() => orderProviderDataSources(moduleDataSources, moduleResources, state, 'module.child', locals,
    new Set(['terraform_data.seed']), providerBlocks));
});

test('provider ordering ignores incomplete traversal roots safely', () => {
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const dataBlock = parsedBlocks('data "example_lookup" "consumer" { value = "unused" }')[0];
  const incompleteReferences = withSyntheticTraversals(dataBlock, [
    { root: 'data', steps: [{ kind: 'attribute', name: 'example_lookup' }] },
    { root: 'resource', steps: [{ kind: 'attribute', name: 'example_item' }] },
    { root: 'local', steps: [] },
  ]);
  const orderedData = orderProviderDataSources(
    [configuration(incompleteReferences)], [], state,
  );
  assert.deepEqual(orderedData[0].dependencies, []);

  const resourceBlock = parsedBlocks('resource "example_item" "consumer" { value = "unused" }')[0];
  const incompleteBuiltin = withSyntheticTraversals(resourceBlock, [
    { root: 'terraform_data', steps: [] },
    { root: 'local', steps: [] },
  ]);
  const orderedResources = orderProviderResources(
    [configuration(incompleteBuiltin)], [], new Map(), new Set(), new Map(), [],
  );
  assert.deepEqual(orderedResources[0].dependencies, []);
});

test('provider ephemeral and action dependencies include transitive references and triggers', () => {
  const blocks = parsedBlocks(`
locals {
  first = local.second
  second = local.first
}
provider "example" {
  token = data.example_lookup.lookup.id
}
data "example_lookup" "lookup" {
  id = "one"
}
ephemeral "example_token" "first" {
  value = "first"
}
ephemeral "example_token" "second" {
  value = ephemeral.example_token.first.value
}
resource "example_item" "seed" {
  name = "seed"
}
resource "example_item" "also_first" {
  name = ephemeral.example_token.first.value
}
resource "example_item" "triggered" {
  name = local.first
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.example_run.task]
    }
  }
}
resource "example_item" "unrelated" {
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.example_run.other]
    }
  }
}
action "example_run" "task" {
  input = data.example_lookup.lookup.id + ephemeral.example_token.second.value + example_item.seed.name + caller.name + local.first + data + var
}
action "example_run" "other" {
  input = "other"
}
`);
  const locals = localExpressions(blocks);
  const ephemerals = blocks.filter((item) => item.type === 'ephemeral').map(configuration);
  const required = referencedProviderEphemerals(blocks, ephemerals, locals);
  assert.deepEqual([...required].sort(), ['example_token.first', 'example_token.second']);
  const ordered = orderProviderEphemeralResources(ephemerals, locals, blocks, []);
  assert.deepEqual(ordered.map((item) => item.address), [
    'ephemeral.example_token.first', 'ephemeral.example_token.second',
  ]);

  const dependencies = directActionDependencies(blocks, locals, 'action.example_run.task', []);
  assert.deepEqual([...dependencies].sort(), [
    'data.example_lookup.lookup', 'ephemeral.example_token.first', 'ephemeral.example_token.second',
    'example_item.seed', 'example_item.triggered',
  ]);
  assert.deepEqual([...directActionDependencies(blocks, locals, 'action.example_run.missing', [])], []);
  const incompleteAction = withSyntheticTraversals(
    parsedBlocks('action "example_run" "incomplete" { input = "unused" }')[0], [
      { root: 'data', steps: [{ kind: 'attribute', name: 'example_lookup' }] },
      { root: 'local', steps: [] },
    ],
  );
  assert.deepEqual([...directActionDependencies(
    [incompleteAction], new Map(), 'action.example_run.incomplete', [],
  )], []);

  const irrelevantEphemerals = parsedBlocks(`
ephemeral "example_token" "unused" { value = ephemeral.missing.session.value }
resource "example_item" "consumer" { name = ephemeral.missing.value }
`);
  assert.deepEqual([...referencedProviderEphemerals(irrelevantEphemerals,
    irrelevantEphemerals.filter((item) => item.type === 'ephemeral').map(configuration), new Map())], []);
  assert.deepEqual(orderProviderEphemeralResources(
    irrelevantEphemerals.filter((item) => item.type === 'ephemeral').map(configuration), new Map(), irrelevantEphemerals, [],
  ).map((item) => item.address), ['ephemeral.example_token.unused']);

  const incompleteEphemeral = withSyntheticTraversals(
    parsedBlocks('ephemeral "example_token" "consumer" { value = "unused" }')[0],
    [{ root: 'ephemeral', steps: [{ kind: 'attribute', name: 'example_token' }] }],
  );
  assert.deepEqual(orderProviderEphemeralResources(
    [configuration(incompleteEphemeral)], new Map(), [incompleteEphemeral], [],
  ).map((item) => item.address), ['ephemeral.example_token.consumer']);

  const transitiveEphemerals = parsedBlocks(`
ephemeral "example_token" "base" { value = "base" }
ephemeral "example_token" "derived" { value = ephemeral.example_token.base.value }
resource "example_item" "consumer" { name = ephemeral.example_token.derived.value }
`);
  const transitiveRequired = referencedProviderEphemerals(
    transitiveEphemerals.filter((item) => item.type !== 'ephemeral'),
    transitiveEphemerals.filter((item) => item.type === 'ephemeral').map(configuration),
    new Map(),
  );
  assert.deepEqual([...transitiveRequired].sort(), ['example_token.base', 'example_token.derived']);

  const cyclic = parsedBlocks(`
ephemeral "example_token" "first" { value = ephemeral.example_token.second.value }
ephemeral "example_token" "second" { value = ephemeral.example_token.first.value }
`);
  assert.throws(() => orderProviderEphemeralResources(cyclic.map(configuration), new Map(), cyclic, []),
    /dependency cycle/u);
});

test('provider operation dependencies respect module addresses and instance keys', () => {
  const referenceBlock = block('data.example_lookup.lookup.id + data.example_lookup.lookup[1].id + data.example_lookup.missing.id + example_item.source.name + example_item.source[1].name + example_item.missing.name + data + terraform_data.seed.output + local.value');
  const resources = [0, 1].map((value) => ({
    type_name: 'example_item', resource_name: 'source', instance_key: { kind: 'number', value },
  }));
  const dataSources = [0, 1].map((value) => ({
    type_name: 'example_lookup', data_name: 'lookup', instance_key: { kind: 'number', value },
  }));
  assert.deepEqual(operationProviderDependencies(referenceBlock, new Map(), resources, dataSources).sort(), [
    'data.example_lookup.lookup[0]', 'data.example_lookup.lookup[1]', 'example_item.source[0]', 'example_item.source[1]',
  ]);
  assert.deepEqual(operationProviderDependencies(block('data'), new Map(), [], []), []);
  assert.deepEqual(operationProviderDependencies(undefined, new Map(), [], []), []);
  const incompleteDataReference = withSyntheticTraversals(block('"unused"'), [
    { root: 'data', steps: [{ kind: 'attribute', name: 'example_lookup' }] },
  ]);
  assert.deepEqual(operationProviderDependencies(incompleteDataReference, new Map(), [], []), []);
  const optionalInstanceKeys = operationProviderDependencies(
    block('example_item.plain.name + example_item.named["east"].name'),
    new Map(),
    [
      { type_name: 'example_item', resource_name: 'plain' },
      { type_name: 'example_item', resource_name: 'named', instance_key: { kind: 'string', value: 'east' } },
    ],
    [],
  );
  assert.deepEqual(optionalInstanceKeys.sort(), ['example_item.named["east"]', 'example_item.plain']);

  const moduleBlock = block('data.example_lookup.lookup[1].id + example_item.source[1].name');
  const moduleResources = resources.map((operation) => ({ ...operation, module_address: 'module.child' }));
  const moduleData = dataSources.map((operation) => ({ ...operation, module_address: 'module.child' }));
  assert.deepEqual(operationProviderDependencies(moduleBlock, new Map(), moduleResources, moduleData, 'module.child'), [
    'module.child.data.example_lookup.lookup[1]', 'module.child.example_item.source[1]',
  ]);

  const conditions = operationConditionDependencies(block('example_item.source.name + example_item.source[1].name + data'), new Map(), [
    { address: 'example_item.source' },
    { address: 'example_item.source[0]' },
    { address: 'example_item.source[1]' },
    { address: 'example_item.other' },
  ]);
  assert.deepEqual(conditions, ['example_item.source', 'example_item.source[0]', 'example_item.source[1]']);
  assert.deepEqual(operationConditionDependencies(block('data'), new Map(), []), []);
  assert.deepEqual(operationConditionDependencies(block('example_item.source.name'), new Map(), [
    { address: 'module.child.example_item.source' },
    { address: 'module.child.example_item.source[0]' },
  ], 'module.child'), ['module.child.example_item.source', 'module.child.example_item.source[0]']);
  assert.deepEqual(operationConditionDependencies(undefined, new Map(), [{ address: 'example_item.source' }]), []);
  const incompleteConditionReference = withSyntheticTraversals(block('"unused"'), [
    { root: 'local', steps: [] },
  ]);
  assert.deepEqual(operationConditionDependencies(incompleteConditionReference, new Map(), []), []);

  const encoded = encodeDynamicValue(objectValue(new Map([['key', stringValue('value')]])), { kind: 'dynamic' }).msgpack;
  assert.deepEqual(operationScopeValues(encoded.toString('base64')), {
    key: stringValue('value'),
  });
  assert.equal(operationScopeValues(undefined), undefined);
  assert.equal(operationScopeValues('not-valid-base64'), undefined);
  const unknown = encodeDynamicValue(unknownValue(), { kind: 'dynamic' }).msgpack;
  assert.equal(operationScopeValues(unknown.toString('base64')), undefined);
});
