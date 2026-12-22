import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { renderConfigurationJson } from '../dist/operations/config-json-output.js';
import { dynamicType, stringType } from '../dist/runtime/value.js';

function blocks(source) {
  const parsed = parseHcl(source, 'configuration-json-output.tf');
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.body.items.filter((item) => item.kind === 'block');
}

function snapshot(name, source, address = '', children = [], details = {}) {
  return {
    address, name, source: details.source ?? '', directory: '.', blocks: blocks(source), children,
    ...(details.version ? { version: details.version } : {}),
  };
}

function providerBlockSchema(attributeNames = [], nestedBlocks = []) {
  return {
    version: 4,
    attributes: new Map(attributeNames.map((name) => [name, {
      name, type: stringType, required: false, optional: true, computed: false,
      sensitive: false, writeOnly: false,
    }])),
    nestedBlocks: new Map(nestedBlocks.map(([name, mode, schema]) => [name, {
      name, mode, schema, minItems: 0, maxItems: 0,
    }])),
    valueType: dynamicType,
  };
}

function protocolSchema({ provider, resources, dataSources, ephemeralResources } = {}) {
  return {
    provider: provider ?? providerBlockSchema(),
    resources: new Map(resources ?? []),
    dataSources: new Map(dataSources ?? []),
    ephemeralResources: new Map(ephemeralResources ?? []),
    actions: new Map(),
    listResources: new Map(),
    resourceIdentities: new Map(),
  };
}

test('renders configuration blocks, provider inference, child modules, and expressions', () => {
  const child = snapshot('child', `
    variable "input" { default = "child" }
    output "result" { value = var.input }
    resource "terraform_data" "inside" { input = var.input }
  `, 'module.child', [], { source: './child', version: '>= 2.0' });
  const root = snapshot('root', `
    terraform {
      required_providers = {
        demo = { source = "acme/demo", version = ">= 1.0" }
        fallback = ">= 0.5"
        fallback_source = { source = var.source }
        7 = "ignored"
      }
      required_providers {
        legacy = ">= 1.1"
        skipped { source = "acme/skipped" }
      }
    }
    provider "demo" {
      alias = "west"
      endpoint = "https://example.test"
      token = var.token
    }
    provider "fallback" {}
    provider "implicit" {}
    variable "constant" {
      default = 1 + 2
      description = "A constant"
      sensitive = true
    }
    variable "dynamic" {
      default = timestamp()
      description = (var.description)
      sensitive = var.private
    }
    variable "no_default" { sensitive = (true) }
    variable "tuple" { default = [1, 2] }
    variable "unary" { default = -1 }
    variable "conditional" { default = true ? 1 : 2 }
    variable "grouped" { default = (1) }
    variable {}
    output "summary" {
      value = demo_item.one.id
      sensitive = true
      description = "summary"
      depends_on = [demo_item.one, module.child.result]
    }
    output { value = timestamp() }
    output "empty" { value = timestamp() }
    output "blank" {}
    output "splat" { value = demo_item.one.items[*].name }
    output "index" { value = demo_item.one.items[var.index] }
    output "root" { value = var }
    output "bad_constant" { value = 1 / 0 }
    resource "demo_item" "one" {
      provider = demo.west
      count = var.count
      for_each = var.items
      depends_on = [demo_item.other]
      name = var.name
      provisioner "local-exec" {
        command = "echo ready"
        connection { host = var.host }
      }
      provisioner { command = "echo unlabeled" }
    }
    resource "demo_item" "one" {}
    resource {}
    resource "extra_item" "implicit" {}
    resource "terraform_data" "stored" {
      input = "ready"
      store { key = "cache" }
    }
    data "terraform_remote_state" "prior" {
      backend = "local"
      config = { path = "terraform.tfstate" }
    }
    ephemeral "demo_token" "session" { audience = "example" }
    action "demo_run" "invoke" {
      provider = demo.west
      count = timestamp()
      for_each = var.actions
    }
    module "child" {
      input = var.input
      count = 2
      for_each = var.children
      depends_on = [demo_item.one]
    }
    module "absent" {
      source = "./absent"
      version = "~> 1.0"
    }
    module "empty" {}
    module {}
  `, '', [child]);

  const output = JSON.parse(renderConfigurationJson(root, { changes: [] }, new Map([
    ['demo_item.one', 8],
  ])));
  assert.deepEqual(Object.keys(output.root_module), ['outputs', 'resources', 'actions', 'module_calls', 'variables']);
  assert.equal(output.root_module.outputs.summary.sensitive, true);
  assert.deepEqual(output.root_module.outputs.summary.depends_on, ['demo_item.one', 'module.child.result']);
  assert.equal(output.root_module.resources.find((item) => item.address === 'demo_item.one').provider_config_key, 'demo.west');
  assert.equal(output.root_module.resources.find((item) => item.address === 'terraform_data.stored').provider_config_key, 'terraform');
  assert.equal(output.root_module.resources.find((item) => item.address === 'data.terraform_remote_state.prior').provider_config_key, 'terraform');
  assert.equal(output.root_module.resources.find((item) => item.address === 'demo_item.one').schema_version, 8);
  assert.equal(output.root_module.actions[0].provider_config_key, 'demo.west');
  assert.equal(output.root_module.module_calls.child.source, './child');
  assert.equal(output.root_module.module_calls.child.version_constraint, '>= 2.0');
  assert.deepEqual(output.root_module.module_calls.absent.module, {});
  assert.equal(output.root_module.variables.constant.default, 3);
  assert.equal('default' in output.root_module.variables.dynamic, false);
  assert.deepEqual(output.provider_config['demo.west'].alias, 'west');
  assert.equal(output.provider_config['demo.west'].full_name, 'registry.terraform.io/acme/demo');
  assert.ok(output.provider_config.fallback);
  assert.ok(output.provider_config.implicit);
  assert.ok(output.provider_config.extra);
  assert.ok(output.provider_config.terraform);

  const empty = snapshot('empty', '');
  assert.deepEqual(JSON.parse(renderConfigurationJson(empty, { changes: [] })), { root_module: {} });
  assert.deepEqual(JSON.parse(renderConfigurationJson(empty, { changes: [], prior_state_snapshot: 'not-json' })), { root_module: {} });

  const terraform = root.blocks.find((block) => block.type === 'terraform');
  const requirements = terraform.body.items.find((item) => item.kind === 'attribute' && item.name === 'required_providers');
  const variableKey = {
    ...requirements,
    value: {
      ...requirements.value,
      items: requirements.value.items.map((item, index) => index === 0
        ? { ...item, key: { kind: 'variable', name: 'provider_from_variable', range: item.key.range } }
        : item),
    },
  };
  const variableKeyTerraform = { ...terraform, body: { ...terraform.body, items: terraform.body.items.map((item) => item === requirements ? variableKey : item) } };
  const variableKeyRoot = { ...root, blocks: root.blocks.map((block) => block === terraform ? variableKeyTerraform : block) };
  JSON.parse(renderConfigurationJson(variableKeyRoot, { changes: [] }));

  const emptyOutput = root.blocks.find((block) => block.type === 'output' && block.labels[0] === 'empty');
  const emptyValue = emptyOutput.body.items.find((item) => item.kind === 'attribute' && item.name === 'value');
  const rootTraversal = { kind: 'traversal', root: 'root', steps: [], range: emptyValue.value.range };
  const traversalOutput = { ...emptyOutput, body: { ...emptyOutput.body, items: emptyOutput.body.items.map((item) => item === emptyValue ? { ...item, value: rootTraversal } : item) } };
  const traversalRoot = { ...root, blocks: root.blocks.map((block) => block === emptyOutput ? traversalOutput : block) };
  JSON.parse(renderConfigurationJson(traversalRoot, { changes: [] }));
});

test('renders nested provider schemas and selects planned and state schema versions', () => {
  const leaf = providerBlockSchema(['value']);
  const resource = providerBlockSchema(['name'], [
    ['profile', 'single', leaf],
    ['placement', 'group', leaf],
    ['replica', 'list', leaf],
    ['feature', 'set', leaf],
    ['label', 'map', leaf],
  ]);
  const data = providerBlockSchema(['query']);
  const ephemeral = providerBlockSchema(['audience']);
  const schema = protocolSchema({
    provider: providerBlockSchema(['endpoint']),
    resources: [['demo_item', resource]],
    dataSources: [['demo_info', data]],
    ephemeralResources: [['demo_token', ephemeral]],
  });
  const source = 'registry.terraform.io/acme/demo';
  const root = snapshot('root', `
    terraform { required_providers = { demo = { source = "acme/demo" } } }
    provider "demo" {
      alias = "west"
      endpoint = "https://api.example.test"
      ignored = "filtered"
    }
    provider "demo" { endpoint = "https://default.example.test" }
    resource "demo_item" "planned" {
      name = "ready"
      ignored = "filtered"
      profile { value = "primary" }
      placement { value = "eu" }
      replica { value = "one" }
      feature { value = "fast" }
      label "first" { value = "blue" }
      label "second" { value = "green" }
      label { value = "unkeyed" }
    }
    resource "demo_item" "saved" { name = "saved" }
    resource "demo_item" "fallback" { name = "fallback" }
    data "demo_info" "lookup" { query = var.query }
    ephemeral "demo_token" "temporary" { audience = "tests" }
  `);
  const state = JSON.stringify({
    version: 4, terraform_version: '1.9.0', serial: 1, lineage: 'configuration-json', outputs: {},
    resources: [{
      mode: 'managed', type: 'demo_item', name: 'saved', provider: `provider["${source}"]`,
      instances: [{ schema_version: 12, attributes: { name: 'saved' } }],
    }, {
      module: 'module.saved', mode: 'data', type: 'demo_info', name: 'state_lookup', provider: `provider["${source}"]`,
      instances: [{ schema_version: 13, attributes: { query: 'state' } }],
    }, {
      mode: 'ephemeral', type: 'demo_token', name: 'state_token', provider: `provider["${source}"]`,
      instances: [{ schema_version: 14, attributes: { audience: 'state' } }],
    }],
  });
  const output = JSON.parse(renderConfigurationJson(root, {
    changes: [], prior_state_snapshot: state,
    provider_operations: [{ type_name: 'demo_item', resource_name: 'planned', schema_version: 8 }],
    provider_data_operations: [{ type_name: 'demo_info', data_name: 'lookup', schema_version: 9 }],
    provider_ephemeral_operations: [{ type_name: 'demo_token', ephemeral_name: 'temporary', schema_version: 10 }],
  }, new Map(), new Map([[source, schema]])));

  const resources = output.root_module.resources;
  assert.equal(resources.find((item) => item.address === 'demo_item.planned').schema_version, 8);
  assert.equal(resources.find((item) => item.address === 'demo_item.saved').schema_version, 12);
  assert.equal(resources.find((item) => item.address === 'demo_item.fallback').schema_version, 4);
  assert.equal(resources.find((item) => item.address === 'data.demo_info.lookup').schema_version, 9);
  assert.equal(resources.find((item) => item.address === 'ephemeral.demo_token.temporary').schema_version, 10);
  const expressions = resources.find((item) => item.address === 'demo_item.planned').expressions;
  assert.deepEqual(Object.keys(expressions), ['name', 'profile', 'placement', 'replica', 'feature', 'label']);
  assert.deepEqual(expressions.label, { first: { value: { constant_value: 'blue' } }, second: { value: { constant_value: 'green' } } });
  assert.equal(output.provider_config['demo.west'].expressions.endpoint.references, undefined);
  assert.equal(output.provider_config.demo.expressions.endpoint.constant_value, 'https://default.example.test');
});
