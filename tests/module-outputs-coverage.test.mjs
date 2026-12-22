import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { collectLocals } from '../dist/operations/planning.js';
import {
  assertModuleCallFeaturesSupported,
  configurationItems,
  evaluateModuleInputs,
  evaluateModuleOutputs,
  firstAttribute,
  instantiateModuleNode,
  makeModuleScope,
  moduleBlockEachMode,
  moduleInstanceGroupValue,
  moduleTreeHasChecks,
  moduleTreeHasInstanceExpansion,
  moduleTreeHasProviderOperations,
  moduleTreeHasStateTransitions,
  moduleTreeHasTerraformData,
  orderModulesByInput,
  referencesInExpression,
  resolveLocalsAvailable,
} from '../dist/modules/outputs.js';
import {
  mapValue,
  objectValue,
  stringValue,
  tupleValue,
  unknownValue,
} from '../dist/runtime/value.js';

function configuration(source, directory = '/project') {
  const parsed = parseHcl(source, 'main.tf');
  assert.deepEqual(parsed.diagnostics, []);
  return {
    directory,
    files: [{ filename: 'main.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  };
}

function items(source, directory = '/project') {
  return configuration(source, directory).files[0].parseResult.body.items;
}

function block(source, type, name) {
  const result = items(source).find((item) => item.kind === 'block' && item.type === type
    && (name === undefined || item.labels[0] === name));
  assert.ok(result, `expected ${type} ${name ?? ''} block`);
  return result;
}

function node(name, source = '', options = {}) {
  const directory = options.directory ?? `/project/${name || 'root'}`;
  return {
    address: options.address ?? (name ? `module.${name}` : ''),
    name,
    source: options.source ?? (name ? `./${name}` : ''),
    ...(options.callBlock ? { callBlock: options.callBlock } : {}),
    directory,
    configuration: options.configuration ?? configuration(source, directory),
    children: options.children ?? [],
  };
}

function installation(root, children = []) {
  return {
    root,
    configurations: [root.configuration, ...children.map((child) => child.configuration)],
  };
}

test('evaluates nested module outputs in dependency order with resolved root locals', () => {
  const rootConfiguration = configuration(`
variable "prefix" { default = "root" }
locals { first_input = var.prefix }
module "consumer" {
  source = "./consumer"
  text = local.second_input
}
module "producer" {
  source = "./producer"
  text = local.first_input
}
locals { second_input = module.producer.result }
`);
  const producerBlock = rootConfiguration.files[0].parseResult.body.items.find((item) =>
    item.kind === 'block' && item.type === 'module' && item.labels[0] === 'producer');
  const consumerBlock = rootConfiguration.files[0].parseResult.body.items.find((item) =>
    item.kind === 'block' && item.type === 'module' && item.labels[0] === 'consumer');
  const producer = node('producer', `
variable "text" { type = string }
output "result" {
  type = string
  value = var.text
}
`, { callBlock: producerBlock });
  const consumer = node('consumer', `
variable "text" { type = string }
output "result" {
  value = var.text
}
`, { callBlock: consumerBlock });
  const root = node('', '', { configuration: rootConfiguration, children: [consumer, producer] });

  const output = evaluateModuleOutputs(installation(root, [consumer, producer]), {
    directory: '/project', workspace: 'default',
  });

  assert.equal(output.modules.get('producer').value.get('result').value, 'root');
  assert.equal(output.modules.get('consumer').value.get('result').value, 'root');
  assert.equal(output.modules.get('producer').type.kind, 'object');
});

test('evaluates count and for_each module instances with typed output groups', () => {
  const rootConfiguration = configuration(`
module "counted" {
  source = "./child"
  count = 2
  text = "item-${'${count.index}'}"
}
module "named" {
  source = "./child"
  for_each = { east = "E", west = "W" }
  text = each.value
}
`);
  const calls = rootConfiguration.files[0].parseResult.body.items.filter((item) =>
    item.kind === 'block' && item.type === 'module');
  const childConfiguration = configuration(`
variable "text" { type = string }
output "result" {
  type = string
  value = var.text
}
`);
  const children = calls.map((call) => node(call.labels[0], '', {
    callBlock: call,
    configuration: childConfiguration,
  }));
  const root = node('', '', { configuration: rootConfiguration, children });

  const output = evaluateModuleOutputs(installation(root, children), {
    directory: '/project', workspace: 'dev',
  }).modules;
  const counted = output.get('counted');
  const named = output.get('named');

  assert.equal(counted.type.kind, 'list');
  assert.deepEqual(counted.value.map((entry) => entry.value.get('result').value), ['item-0', 'item-1']);
  assert.equal(named.type.kind, 'map');
  assert.deepEqual([...named.value].map(([key, entry]) => [key, entry.value.get('result').value]), [
    ['east', 'E'], ['west', 'W'],
  ]);
});

test('handles module calls with no call block, empty instance groups, and typed output fallbacks', () => {
  const plain = stringValue('plain');
  assert.equal(moduleInstanceGroupValue(undefined, [{ value: plain }]), plain);
  assert.deepEqual(moduleInstanceGroupValue(undefined, []), objectValue(new Map()));
  assert.deepEqual(moduleInstanceGroupValue('list', []).value, []);
  assert.deepEqual([...moduleInstanceGroupValue('map', []).value], []);

  const typedNode = node('typed', 'output "name" {\n type = string\n value = "x"\n}');
  const keyed = [
    { key: { kind: 'string', value: 'west' }, value: objectValue(new Map([['name', stringValue('W')]])) },
    { key: { kind: 'number', value: 1 }, value: objectValue(new Map([['name', stringValue('ignored')]])) },
  ];
  assert.equal(moduleInstanceGroupValue('map', keyed, typedNode).type.kind, 'map');
  assert.deepEqual([...moduleInstanceGroupValue('map', keyed, typedNode).value.keys()], ['west']);
  assert.equal(moduleInstanceGroupValue('list', keyed, typedNode).type.kind, 'list');

  const missingType = node('missing_type', 'output "name" { value = "x" }');
  assert.equal(moduleInstanceGroupValue('list', keyed, missingType).type.kind, 'tuple');
  const dynamicType = node('dynamic_type', 'output "name" {\n type = any\n value = "x"\n}');
  assert.equal(moduleInstanceGroupValue('map', keyed, dynamicType).type.kind, 'object');
});

test('reports module nodes that lack their calling block', () => {
  const rootConfiguration = configuration('module "missing" { source = "./missing" }');
  const root = node('', '', { configuration: rootConfiguration, children: [node('missing')] });
  assert.throws(() => evaluateModuleOutputs(installation(root, root.children), {
    directory: '/project', workspace: 'default',
  }), /has no calling module block/);
});

test('rebases nested modules and records only supplied instance metadata', () => {
  const leaf = node('leaf', '');
  const child = node('child', '', { children: [leaf] });
  const plain = instantiateModuleNode(child, 'module.parent');
  assert.equal(plain.address, 'module.parent.child');
  assert.equal(plain.children[0].address, 'module.parent.child.leaf');
  assert.equal(plain.instanceKey, undefined);
  assert.equal(plain.eachMode, undefined);

  const instance = instantiateModuleNode(child, '', { kind: 'string', value: 'west' }, 'map');
  assert.equal(instance.address, 'child["west"]');
  assert.deepEqual(instance.instanceKey, { kind: 'string', value: 'west' });
  assert.equal(instance.eachMode, 'map');
});

test('detects module instance modes and rejects provider configurations for expanded calls', () => {
  assert.equal(moduleBlockEachMode(undefined), undefined);
  assert.equal(moduleBlockEachMode(block('module "x" { source = "./x" }', 'module')), undefined);
  assert.equal(moduleBlockEachMode(block('module "x" {\n source = "./x"\n count = 1\n}', 'module')), 'list');
  assert.equal(moduleBlockEachMode(block('module "x" {\n source = "./x"\n for_each = {}\n}', 'module')), 'map');

  const unexpanded = node('child', 'provider "test" {}');
  assert.doesNotThrow(() => assertModuleCallFeaturesSupported(unexpanded));
  const featureBlock = block('module "child" {\n source = "./child"\n depends_on = []\n}', 'module');
  assert.doesNotThrow(() => assertModuleCallFeaturesSupported(node('child', '', { callBlock: featureBlock })));
  assert.throws(() => assertModuleCallFeaturesSupported(node('child', 'provider "test" {}', {
    callBlock: featureBlock,
  })), /must receive provider configurations from its caller/);
  const nestedProvider = node('child', '', {
    callBlock: featureBlock,
    children: [node('nested', 'provider "test" {}')],
  });
  assert.throws(() => assertModuleCallFeaturesSupported(nestedProvider), /provider configurations/);
});

test('resolves independent locals and defers module, resource, and transitive references', () => {
  const expressions = collectLocals(configuration(`locals {
  plain = "available"
  pending = module.child.result
  downstream = local.pending
  resource_value = example_item.one.value
  data_value = data.remote.outputs.name
  explicit_resource = resource.example_item.one.value
}`).files.flatMap((file) => file.parseResult.body.items));
  const scope = makeModuleScope('/project', '/project', 'default', new Map(), new Map(), new Map());
  const unresolved = resolveLocalsAvailable(expressions, scope, new Map(), new Set(['example_item']));

  assert.equal(unresolved.get('plain').value, 'available');
  for (const name of ['pending', 'downstream', 'resource_value', 'data_value', 'explicit_resource']) {
    assert.equal(unresolved.get(name).state, 'unknown', name);
  }

  const modules = new Map([['child', objectValue(new Map([['result', stringValue('known')]]))]]);
  const withModule = resolveLocalsAvailable(collectLocals(items('locals { value = module.child.result }')),
    makeModuleScope('/project', '/project', 'default', new Map(), new Map(), modules), modules);
  assert.equal(withModule.get('value').value, 'known');

  const resourceScope = {
    ...scope,
    example_item: objectValue(new Map([['one', objectValue(new Map([['value', stringValue('ready')]]))]])),
    data: objectValue(new Map([['remote', objectValue(new Map([['outputs', objectValue(new Map([['name', stringValue('remote')]]))]]))]])),
    resource: objectValue(new Map([['example_item', objectValue(new Map([['one', objectValue(new Map([['value', stringValue('explicit')]]))]]))]])),
  };
  const available = resolveLocalsAvailable(expressions, resourceScope, new Map(), new Set(['example_item']), true);
  assert.equal(available.get('resource_value').value, 'ready');
  assert.equal(available.get('data_value').value, 'remote');
  assert.equal(available.get('explicit_resource').value, 'explicit');

  const emptySteps = { kind: 'traversal', root: 'module', steps: [] };
  const localEmptySteps = { kind: 'traversal', root: 'local', steps: [] };
  const noAttribute = resolveLocalsAvailable(new Map([
    ['', emptySteps],
    ['direct', emptySteps],
    ['nested', localEmptySteps],
  ]), scope, new Map());
  assert.equal(noAttribute.get('direct').state, 'unknown');
  assert.equal(noAttribute.get('nested').state, 'unknown');
});

test('preserves existing local values and handles unavailable local scope shapes', () => {
  const expressions = collectLocals(items('locals {\n fresh = "fresh"\n pending = module.later.value\n}'));
  const existing = new Map([['old', stringValue('old')]]);
  const scope = { local: objectValue(existing) };
  const result = resolveLocalsAvailable(expressions, scope, new Map());
  assert.equal(result.get('fresh').value, 'fresh');
  assert.equal(result.get('old').value, 'old');
  assert.equal(result.get('pending').state, 'unknown');

  const dependent = collectLocals(items('locals { derived = local.old }'));
  assert.equal(resolveLocalsAvailable(dependent, scope, new Map()).get('derived').value, 'old');
  const mapped = resolveLocalsAvailable(expressions, { local: mapValue(existing) }, new Map());
  assert.equal(mapped.get('old').value, 'old');

  const unknownScope = resolveLocalsAvailable(expressions, { local: unknownValue() }, new Map());
  assert.equal(unknownScope.get('fresh').value, 'fresh');
  assert.equal(unknownScope.get('old'), undefined);
  const listScope = resolveLocalsAvailable(expressions, { local: tupleValue([]) }, new Map());
  assert.equal(listScope.get('old'), undefined);
});

test('orders module inputs through locals, resources, providers, and additional blocks', () => {
  const parent = configuration(`
locals { first = module.alpha.value }
resource "test_item" "one" {
  value = module.beta.value
  provider = test.special
  nested {
    value = module.zeta.value
  }
}
data "test_lookup" "one" { value = module.gamma.value }
provider "test" {
  alias = "special"
  value = module.delta.value
}
module "consumer" {
  source = "./consumer"
  first = local.first
  second = test_item.one.id
  third = data.test_lookup.one.id
  fourth = resource.test_item.one.id
  fifth = test_missing.one.value
  sixth = resource.orphan
  also = local.first
  depends_on = [module.alpha, test_item.one]
}
module "alpha" { source = "./alpha" }
module "beta" { source = "./beta" }
module "gamma" { source = "./gamma" }
module "delta" { source = "./delta" }
module "epsilon" { source = "./epsilon" }
module "zeta" { source = "./zeta" }
`);
  const calls = parent.files[0].parseResult.body.items.filter((item) => item.kind === 'block' && item.type === 'module');
  const children = calls.map((call) => node(call.labels[0], '', { callBlock: call }));
  const localExpressions = collectLocals(parent.files.flatMap((file) => file.parseResult.body.items));
  const parentItems = parent.files.flatMap((file) => file.parseResult.body.items);
  const provider = parentItems.find((item) => item.kind === 'block' && item.type === 'provider');
  const nestedBlock = block('resource "test_item" "one" {\n nested {\n value = module.zeta.value\n }\n}', 'resource');
  const noAttributeReference = { kind: 'traversal', root: 'test_item', steps: [] };
  const noLocalAttributeReference = { kind: 'traversal', root: 'local', steps: [] };
  const additional = block('resource "extra" "input" { value = module.epsilon.value }', 'resource');
  const emptyReferences = {
    ...additional,
    body: {
      ...additional.body,
      items: [
        ...additional.body.items,
        { kind: 'attribute', name: 'missing_first', value: noAttributeReference },
        { kind: 'attribute', name: 'missing_local', value: noLocalAttributeReference },
      ],
    },
  };
  const ordered = orderModulesByInput(children, localExpressions, parentItems, {
    providerBlockForResource: (candidate) => candidate.type === 'resource' ? provider : undefined,
    additionalBlocksForChild: (child) => child.name === 'consumer'
      ? [emptyReferences, nestedBlock]
      : [],
  });

  assert.deepEqual(ordered.map((child) => child.name), [
    'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'consumer',
  ]);
});

test('handles independent module outputs and reports missing dependencies and cycles', () => {
  const calls = items(`
module "first" {\n source = "./first"\n value = module.second.result\n}
module "second" {\n source = "./second"\n value = module.first.result\n}
`);
  const children = calls.filter((item) => item.kind === 'block').map((call) => node(call.labels[0], '', { callBlock: call }));
  assert.throws(() => orderModulesByInput(children, new Map()), /dependency cycle includes/);

  const consumer = node('consumer', '', {
    callBlock: block('module "consumer" {\n source = "./consumer"\n depends_on = [module.absent]\n}', 'module'),
  });
  assert.throws(() => orderModulesByInput([consumer], new Map()), /depends on undeclared module "absent"/);

  const one = node('one', '', { callBlock: block('module "one" {\n source = "./one"\n value = module.two.result\n}', 'module') });
  const two = node('two', '', { callBlock: block('module "two" {\n source = "./two"\n}', 'module') });
  assert.deepEqual(orderModulesByInput([one, two], new Map(), [], {
    independentOutputs: new Map([['two', new Set(['result'])]]),
  }).map((child) => child.name), ['one', 'two']);

  const noOutput = node('no_output', '', {
    callBlock: block('module "no_output" {\n source = "./no_output"\n value = module.target\n}', 'module'),
  });
  const target = node('target', '', { callBlock: block('module "target" {\n source = "./target"\n}', 'module') });
  assert.deepEqual(orderModulesByInput([noOutput, target], new Map()).map((child) => child.name), ['target', 'no_output']);

  const localWithoutNameBlock = block('module "local_empty" {\n source = "./local_empty"\n value = "x"\n}', 'module');
  const localWithoutName = {
    ...localWithoutNameBlock,
    body: {
      ...localWithoutNameBlock.body,
      items: localWithoutNameBlock.body.items.map((item) => item.kind === 'attribute' && item.name === 'value'
        ? { ...item, value: { kind: 'traversal', root: 'local', steps: [] } }
        : item),
    },
  };
  assert.deepEqual(orderModulesByInput([node('local_empty', '', { callBlock: localWithoutName })], new Map())
    .map((child) => child.name), ['local_empty']);
});

test('evaluates declared module inputs and rejects duplicates or undeclared names', () => {
  const child = node('child', 'variable "name" { type = string }');
  const call = block(`module "child" {
  source = "./child"
  version = "1.0.0"
  providers = {}
  count = 1
  for_each = {}
  depends_on = []
  name = "accepted"
}`, 'module');
  const inputs = evaluateModuleInputs(call, child, {});
  assert.equal(inputs.get('name').value, 'accepted');

  const duplicate = { ...call, body: { ...call.body, items: [...call.body.items, call.body.items.find((item) => item.kind === 'attribute' && item.name === 'name')] } };
  assert.throws(() => evaluateModuleInputs(duplicate, child, {}), /specified more than once/);
  const undeclared = block('module "child" {\n source = "./child"\n missing = "value"\n}', 'module');
  assert.throws(() => evaluateModuleInputs(undeclared, child, {}), /does not declare input "missing"/);
});

test('detects module tree features only in the intended part of the tree', () => {
  const rootWithFeatures = node('', `
import {\n to = terraform_data.root\n id = "root"\n}
check "root" {\n assert {\n condition = true\n error_message = "ok"\n }\n}
resource "terraform_data" "root" {}
resource "test_item" "root" {}
data "test_lookup" "root" {}
ephemeral "test_item" "root" {}
action "test_action" "root" {}
`);
  const child = node('child', `
removed {\n from = terraform_data.old\n lifecycle {\n destroy = false\n }\n}
moved {\n from = terraform_data.before\n to = terraform_data.after\n}
resource "terraform_data" "child" {}
resource "test_item" "child" {}
data "test_lookup" "child" {}
ephemeral "test_item" "child" {}
action "test_action" "child" {}
`);
  const childless = node('quiet', '', { callBlock: undefined });
  const tree = installation({ ...rootWithFeatures, children: [child, childless] }, [child, childless]);

  assert.equal(moduleTreeHasStateTransitions(tree), true);
  assert.equal(moduleTreeHasChecks(tree), true);
  assert.equal(moduleTreeHasTerraformData(tree), true);
  assert.equal(moduleTreeHasProviderOperations(tree), true);
  assert.equal(moduleTreeHasInstanceExpansion(tree), false);

  const rootOnly = installation(rootWithFeatures);
  assert.equal(moduleTreeHasStateTransitions(rootOnly), false);
  assert.equal(moduleTreeHasTerraformData(rootOnly), false);
  assert.equal(moduleTreeHasProviderOperations(rootOnly), false);
  assert.equal(moduleTreeHasChecks(rootOnly), true);

  const expansion = node('outer', '', { callBlock: block('module "outer" {\n source = "./outer"\n for_each = {}\n}', 'module') });
  const nestedExpansion = node('nested', '', {
    children: [node('inner', '', { callBlock: block('module "inner" {\n source = "./inner"\n count = 0\n}', 'module') })],
  });
  const withoutParseResult = {
    directory: '/missing',
    files: [{ filename: 'broken.tf', format: 'hcl', diagnostics: [] }],
    diagnostics: [],
  };
  const partial = node('partial', '', { configuration: withoutParseResult });
  const partialTree = installation(node('', '', { children: [partial] }), [partial]);
  assert.equal(moduleTreeHasStateTransitions(partialTree), false);
  assert.equal(moduleTreeHasChecks(partialTree), false);
  assert.equal(moduleTreeHasTerraformData(partialTree), false);
  assert.equal(moduleTreeHasProviderOperations(partialTree), false);
  assert.deepEqual(configurationItems({ ...node('empty'), configuration: withoutParseResult }), []);
  assert.equal(moduleTreeHasInstanceExpansion(installation(node('', '', { children: [expansion] }), [expansion])), true);
  assert.equal(moduleTreeHasInstanceExpansion(installation(node('', '', { children: [nestedExpansion] }), [nestedExpansion])), true);

  const rootCheck = configuration('check "root" {\n assert {\n condition = true\n error_message = "ok"\n }\n}');
  const noFeatures = installation(node('', '', { configuration: rootCheck }));
  assert.equal(moduleTreeHasChecks(noFeatures), true);
  assert.equal(moduleTreeHasStateTransitions(noFeatures), false);
});

test('exposes traversal helpers for rooted and empty references', () => {
  const expression = block('output "value" { value = module.child.result }', 'output').body.items[0].value;
  const references = referencesInExpression(expression);
  assert.equal(references.length, 1);
  assert.equal(firstAttribute(references[0]), 'child');
  assert.equal(firstAttribute({ kind: 'traversal', root: 'module', steps: [] }), undefined);
});
