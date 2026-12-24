import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { relevantAttributes } from '../dist/operations/relevant-attributes.js';

function snapshot(source, { address = '', name = 'root', children = [] } = {}) {
  const parsed = parseHcl(source, name + '.tf');
  assert.deepEqual(parsed.diagnostics, []);
  return {
    address,
    name,
    source: '',
    blocks: parsed.body.items.filter((item) => item.kind === 'block'),
    children,
  };
}

function plan(configuration_snapshot, extra = {}) {
  return {
    format_version: 1,
    terraform_version: '1.17.3',
    directory: '/project',
    workspace: 'default',
    state_file: '/project/terraform.tfstate',
    prior_serial: '0',
    prior_lineage: '',
    changes: [],
    outputs_changed: false,
    changed: false,
    resulting_state: '',
    ...(configuration_snapshot ? { configuration_snapshot } : {}),
    ...extra,
  };
}

function schema(valueType) {
  const empty = { version: 0, attributes: new Map(), nestedBlocks: new Map(), valueType: { kind: 'object', attributes: new Map() } };
  return {
    provider: empty,
    resources: new Map([['example_item', { ...empty, valueType }]]),
    resourceIdentities: new Map(),
    dataSources: new Map(),
    ephemeralResources: new Map(),
    actions: new Map(),
    listResources: new Map(),
  };
}

test('returns no relevant attributes without a snapshot or for invalid and absent addresses', () => {
  assert.deepEqual(relevantAttributes(plan(undefined), [], new Map()), []);
  const root = snapshot('resource \"terraform_data\" \"item\" { input = \"value\" }');
  const result = relevantAttributes(plan(root, {
    changes: [{ address: 'invalid' }],
    data_reads: ['data.example_lookup.missing'],
    provider_module_outputs: [{ module_address: 'module.missing', blocks: [], unselected_output_names: [] }],
  }), [], new Map());
  assert.deepEqual(result, []);
});

test('follows nested collection paths and visits only the selected repeated block', () => {
  const root = snapshot([
    'resource \"terraform_data\" \"first\" { input = \"first\" }',
    'resource \"terraform_data\" \"second\" { input = \"second\" }',
    'resource \"example_item\" \"source\" {',
    '  settings { value = terraform_data.first.output }',
    '  settings { value = terraform_data.second.output }',
    '}',
    'resource \"terraform_data\" \"target\" {',
    '  input = example_item.source.settings[1].value',
    '}',
  ].join('\n'));
  const nestedObject = { kind: 'object', attributes: new Map([['value', { kind: 'string' }]]) };
  const providerSchema = schema({
    kind: 'object',
    attributes: new Map([['settings', { kind: 'list', elementType: nestedObject }]]),
  });
  const results = relevantAttributes(plan(root, {
    changes: [{ address: 'terraform_data.target' }],
  }), [], new Map([['registry.terraform.io/example/example', providerSchema]]));

  assert.deepEqual(results, [
    { resource: 'example_item.source', attribute: ['settings', 1, 'value'] },
    { resource: 'terraform_data.second', attribute: ['output'] },
  ]);
});

test('retains map and tuple paths while stopping at dynamic or unknown provider paths', () => {
  const root = snapshot(`
variable "zone" {}
resource "example_item" "source" { name = "one" }
resource "missing_item" "source" { name = "one" }
resource "terraform_data" "target" {
  input = [
    example_item.source.settings["east"],
    example_item.source.pair[1],
    example_item.source.settings[var.zone],
    missing_item.source.value,
  ]
}
`);
  const providerSchema = schema({
    kind: 'object',
    attributes: new Map([
      ['settings', { kind: 'map', elementType: { kind: 'string' } }],
      ['pair', { kind: 'tuple', elements: [{ kind: 'string' }, { kind: 'string' }] }],
    ]),
  });
  const results = relevantAttributes(plan(root, {
    changes: [{ address: 'terraform_data.target' }],
  }), [], new Map([['registry.terraform.io/example/example', providerSchema]]));

  assert.ok(results.some((entry) => entry.resource === 'example_item.source'
    && JSON.stringify(entry.attribute) === JSON.stringify(['settings', 'east'])));
  assert.ok(results.some((entry) => entry.resource === 'example_item.source'
    && JSON.stringify(entry.attribute) === JSON.stringify(['pair', 1])));
  assert.ok(results.some((entry) => entry.resource === 'example_item.source'
    && JSON.stringify(entry.attribute) === JSON.stringify(['settings'])));
  assert.ok(results.some((entry) => entry.resource === 'missing_item.source' && entry.attribute.length === 0));
});

test('follows dynamic blocks, locals, module inputs, keyed outputs, and provider module outputs', () => {
  const child = snapshot([
    'variable \"value\" {}',
    'resource \"terraform_data\" \"item\" { input = var.value }',
    'output \"result\" { value = terraform_data.item.id }',
    'output \"unused\" { value = \"unused\" }',
  ].join('\n'), { address: 'module.child', name: 'child' });
  const root = snapshot([
    'resource \"terraform_data\" \"source\" { input = \"ready\" }',
    'locals { selected = terraform_data.source.output }',
    'module \"child\" {',
    '  source = \"./child\"',
    '  value = local.selected',
    '}',
    'resource \"example_item\" \"dynamic\" {',
    '  dynamic \"settings\" {',
    '    for_each = [terraform_data.source.id]',
    '    content { value = module.child[\"blue\"].result }',
    '  }',
    '}',
    'output \"selected\" { value = module.child[\"blue\"].result }',
  ].join('\n'), { children: [child] });
  const nestedObject = { kind: 'object', attributes: new Map([['value', { kind: 'string' }]]) };
  const providerSchema = schema({
    kind: 'object',
    attributes: new Map([['settings', { kind: 'list', elementType: nestedObject }]]),
  });
  const results = relevantAttributes(plan(root, {
    changes: [{ address: 'module.child[\"blue\"].terraform_data.item' }, { address: 'example_item.dynamic' }],
    provider_module_outputs: [{
      module_address: 'module.child',
      blocks: child.blocks.filter((block) => block.type === 'output'),
      unselected_output_names: ['unused'],
    }],
  }), ['selected'], new Map([['registry.terraform.io/example/example', providerSchema]]));

  assert.ok(results.some((entry) => entry.resource === 'terraform_data.source' && entry.attribute[0] === 'output'));
  assert.ok(results.some((entry) => entry.resource === 'module.child[\"blue\"].terraform_data.item'
    && entry.attribute[0] === 'id'));
  assert.ok(results.every((entry) => !entry.resource.includes('unused')));
});

test('ignores module outputs for targeted, destroy, or unavailable contexts', () => {
  const child = snapshot('output \"value\" { value = \"ready\" }', { address: 'module.child', name: 'child' });
  const root = snapshot('module \"child\" { source = \"./child\" }', { children: [child] });
  const moduleOutput = {
    module_address: 'module.child',
    blocks: child.blocks,
    unselected_output_names: [],
  };
  for (const extra of [
    { targeted: true },
    { planning_mode: 'destroy' },
    { provider_module_outputs: [{ ...moduleOutput, module_address: 'module.missing' }] },
  ]) {
    assert.deepEqual(relevantAttributes(plan(root, { provider_module_outputs: [moduleOutput], ...extra }), [], new Map()), []);
  }
});

test('resolves remote state and data schemas with counted nested resource paths', () => {
  const root = snapshot(`
data "terraform_remote_state" "remote" {
  backend = "local"
  config = {}
}
data "example_lookup" "lookup" {
  name = "ready"
}
resource "terraform_data" "meta" { input = "metadata-only" }
resource "example_item" "counted" {
  count = 2
  name = "ready"
  lifecycle {
    precondition {
      condition = terraform_data.meta.output != ""
      error_message = "unused"
    }
  }
}
resource "terraform_data" "target" {
  input = [
    data.terraform_remote_state.remote.outputs.value,
    data.example_lookup.lookup.id,
    example_item.counted[1].settings[0].value,
  ]
}
`);
  const valueType = {
    kind: 'object',
    attributes: new Map([
      ['id', { kind: 'string' }],
      ['settings', {
        kind: 'list',
        elementType: { kind: 'object', attributes: new Map([['value', { kind: 'string' }]]) },
      }],
    ]),
  };
  const providerSchema = {
    provider: { version: 0, attributes: new Map(), nestedBlocks: new Map(), valueType: { kind: 'object', attributes: new Map() } },
    resources: new Map([['example_item', { version: 0, attributes: new Map(), nestedBlocks: new Map(), valueType }]]),
    dataSources: new Map([['example_lookup', {
      version: 0,
      attributes: new Map(),
      nestedBlocks: new Map(),
      valueType,
    }]]),
    resourceIdentities: new Map(),
    ephemeralResources: new Map(),
    actions: new Map(),
    listResources: new Map(),
  };
  const results = relevantAttributes(plan(root, {
    changes: [{ address: 'terraform_data.target' }, { address: 'example_item.counted[0]' }],
  }), [], new Map([['registry.terraform.io/example/example', providerSchema]]));

  assert.ok(results.some((entry) => entry.resource === 'data.terraform_remote_state.remote'
    && JSON.stringify(entry.attribute) === JSON.stringify(['outputs'])));
  assert.ok(results.some((entry) => entry.resource === 'data.example_lookup.lookup'
    && JSON.stringify(entry.attribute) === JSON.stringify(['id'])));
  assert.ok(results.some((entry) => entry.resource === 'example_item.counted[1]'
    && JSON.stringify(entry.attribute) === JSON.stringify(['settings', 0, 'value'])));
  assert.ok(!results.some((entry) => entry.resource === 'terraform_data.meta'));
});

test('includes count and for_each expressions when traversing referenced instances', () => {
  const root = snapshot(`
variable "index" {}
data "example_lookup" "lookup" {
  name = "ready"
}
resource "terraform_data" "counted" {
  count = length(data.example_lookup.lookup.items)
  input = count.index
}
resource "terraform_data" "iterated" {
  for_each = { east = data.example_lookup.lookup.items[0] }
  input = each.value
}
resource "terraform_data" "target" {
  input = [
    terraform_data.counted[1].output,
    terraform_data.counted[var.index].output,
    terraform_data.counted[*].output,
    terraform_data.counted[1.5].output,
    terraform_data.iterated["east"].output,
  ]
}
`);
  const providerSchema = {
    provider: { version: 0, attributes: new Map(), nestedBlocks: new Map(), valueType: { kind: 'object', attributes: new Map() } },
    resources: new Map(),
    dataSources: new Map([['example_lookup', {
      version: 0,
      attributes: new Map(),
      nestedBlocks: new Map(),
      valueType: {
        kind: 'object',
        attributes: new Map([['items', { kind: 'list', elementType: { kind: 'string' } }]]),
      },
    }]]),
    resourceIdentities: new Map(),
    ephemeralResources: new Map(),
    actions: new Map(),
    listResources: new Map(),
  };
  const results = relevantAttributes(plan(root, {
    changes: [
      { address: 'terraform_data.target' },
      { address: 'terraform_data.counted[1]' },
      { address: 'terraform_data.iterated["east"]' },
    ],
  }), [], new Map([['registry.terraform.io/example/example', providerSchema]]));

  assert.ok(results.some((entry) => entry.resource === 'terraform_data.counted[1]'
    && JSON.stringify(entry.attribute) === JSON.stringify(['output'])));
  assert.ok(results.some((entry) => entry.resource === 'terraform_data.counted'
    && entry.attribute.length === 0));
  assert.ok(results.some((entry) => entry.resource === 'terraform_data.iterated["east"]'
    && JSON.stringify(entry.attribute) === JSON.stringify(['output'])));
  assert.ok(results.some((entry) => entry.resource === 'data.example_lookup.lookup'
    && JSON.stringify(entry.attribute) === JSON.stringify(['items'])));
});

test('handles incomplete traversal and module paths and preserves labelled nested blocks', () => {
  const child = snapshot([
    'resource "terraform_data" "source" { input = "child" }',
    'output "value" { value = terraform_data.source.output }',
    'output { value = terraform_data.source.id }',
  ].join('\n'), { address: 'module.child', name: 'child' });
  const root = snapshot([
    'resource "terraform_data" "source" { input = "root" }',
    'resource "terraform_data" "target" { input = [module.missing.value, module.child.value, data[0], resource[0], data.missing.lookup, resource.missing.item, example_item.labelled.settings["east"].value, example_item.labelled.missing.value, example_item.plain.settings.value, example_item.dynamic.settings.value] }',
    'resource "example_item" "labelled" {',
    '  settings "east" { value = terraform_data.source.output }',
    '  settings "west" { value = "unused" }',
    '}',
    'resource "example_item" "plain" {',
    '  settings {',
    '    value = terraform_data.source.id',
    '  }',
    '}',
    'resource "example_item" "dynamic" {',
    '  dynamic {',
    '    for_each = []',
    '    content {',
    '      value = terraform_data.source.id',
    '    }',
    '  }',
    '  dynamic "other" {',
    '    for_each = []',
    '    content { value = terraform_data.source.output }',
    '  }',
    '}',
  ].join('\n'), { children: [child] });
  const setting = { kind: 'object', attributes: new Map([['value', { kind: 'string' }]]) };
  const providerSchema = schema({
    kind: 'object',
    attributes: new Map([['settings', { kind: 'map', elementType: setting }]]),
  });
  const results = relevantAttributes(plan(root, {
    changes: [
      { address: 'terraform_data.target' },
      { address: 'example_item.labelled' },
      { address: 'example_item.dynamic' },
    ],
    provider_module_outputs: [
      { module_address: 'module[invalid', blocks: child.blocks },
      { module_address: 'module.child', blocks: child.blocks },
    ],
  }), [], new Map([['registry.terraform.io/example/example', providerSchema]]));

  assert.ok(results.some((entry) => entry.resource === 'example_item.labelled'
    && JSON.stringify(entry.attribute) === JSON.stringify(['settings', 'east', 'value'])));
  assert.ok(results.some((entry) => entry.resource === 'terraform_data.source' && entry.attribute[0] === 'id'));
  assert.ok(results.some((entry) => entry.resource === 'example_item.plain'
    && JSON.stringify(entry.attribute) === JSON.stringify(['settings', 'value'])));
  assert.ok(results.some((entry) => entry.resource === 'module.child.terraform_data.source' && entry.attribute[0] === 'output'));
  assert.ok(results.every((entry) => !JSON.stringify(entry.attribute).includes('west')));
});
