import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { storedModuleOutputs } from '../dist/modules/stored-outputs.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';
import { stringValue } from '../dist/runtime/value.js';

function configuration(source, directory) {
  const parsed = parseHcl(source, 'main.tf');
  assert.deepEqual(parsed.diagnostics, []);
  return {
    directory,
    files: [{ filename: 'main.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  };
}

function instance(attributes, extra = {}) {
  return {
    schema_version: 0,
    attributes,
    dependencies: [],
    ...extra,
  };
}

function state(resources = []) {
  const parsed = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 2,
    lineage: 'stored-output-test',
    outputs: {},
    resources,
  }));
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.state);
  return parsed.state;
}

function dataAttributes(id, output) {
  return {
    id,
    input: { type: 'string', value: 'input' },
    output: { type: 'string', value: output },
    store: null,
  };
}

function dataResource(name, attributes, extra = {}) {
  return {
    mode: 'managed',
    type: 'terraform_data',
    name,
    provider: 'provider["terraform.io/builtin/terraform"]',
    instances: [instance(attributes, extra)],
  };
}

test('rebuilds stored outputs across nested modules and built-in state values', async () => {
  const rootDirectory = '/terraform-project';
  const rootConfiguration = configuration(`
variable "prefix" { default = "root" }
locals { value = var.prefix }
module "child" {
  source = "./child"
  input = local.value
}
output "root_resource" { value = terraform_data.root.output }
output "remote_value" { value = data.terraform_remote_state.remote.outputs.name }
output "remote_list_value" { value = data.terraform_remote_state.multiple[1].outputs.name }
output "remote_map_value" { value = data.terraform_remote_state.named["west"].outputs.name }
output "child_value" { value = module.child.result }
output "first_item" { value = terraform_data.items[0].output }
output "named_item" { value = terraform_data.named["east"].output }
resource "terraform_data" "missing" { input = "not saved" }
data "terraform_remote_state" "missing" {}
`, rootDirectory);
  const childConfiguration = configuration(`
variable "input" { type = string }
output "result" { value = "${'${var.input}'}-${'${terraform_data.child.output}'}" }
`, rootDirectory + '/child');
  const callBlock = rootConfiguration.files[0].parseResult.body.items.find((item) => item.kind === 'block' && item.type === 'module');
  const child = {
    address: 'module.child', name: 'child', source: './child', callBlock,
    directory: rootDirectory + '/child', configuration: childConfiguration, children: [],
  };
  const uncalled = {
    address: 'module.uncalled', name: 'uncalled', source: './uncalled',
    directory: rootDirectory + '/uncalled', configuration: configuration('', rootDirectory + '/uncalled'), children: [],
  };
  const root = {
    address: '', name: '', source: '', directory: rootDirectory,
    configuration: rootConfiguration, children: [child, uncalled],
  };
  const savedState = state([
    dataResource('root', dataAttributes('root-id', 'root-value')),
    { ...dataResource('child', dataAttributes('child-id', 'child-value')), module: 'module.child' },
    {
      mode: 'data',
      type: 'terraform_remote_state',
      name: 'remote',
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [instance({
        outputs: {
          type: ['object', { name: 'string' }],
          value: { name: 'remote-value' },
        },
      })],
    },
    {
      mode: 'data',
      type: 'terraform_remote_state',
      name: 'multiple',
      each_mode: 'list',
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [
        instance({ outputs: { type: ['object', { name: 'string' }], value: { name: 'west-0' } } }, { index_key: 0 }),
        instance({ outputs: { type: ['object', { name: 'string' }], value: { name: 'west-1' } } }, { index_key: 1 }),
      ],
    },
    {
      mode: 'data',
      type: 'terraform_remote_state',
      name: 'named',
      each_mode: 'map',
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [
        instance({ outputs: { type: ['object', { name: 'string' }], value: { name: 'west' } } }, { index_key: 'west' }),
      ],
    },
    {
      mode: 'managed',
      type: 'terraform_data',
      name: 'items',
      each_mode: 'list',
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [
        instance(dataAttributes('item-0', 'first'), { index_key: 0 }),
        instance(dataAttributes('item-1', 'second'), { index_key: 1 }),
        instance(dataAttributes('item-old', 'deposed'), { deposed: 'old' }),
      ],
    },
    {
      mode: 'managed',
      type: 'terraform_data',
      name: 'named',
      each_mode: 'map',
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [instance(dataAttributes('named-id', 'east-value'), { index_key: 'east' })],
    },
    {
      mode: 'managed',
      type: 'example_item',
      name: 'not-decoded-without-schema',
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [instance({ value: 'unavailable' })],
    },
  ]);
  const evaluate = storedModuleOutputs(rootDirectory, 'default', savedState, rootDirectory);
  const first = await evaluate(root, new Map());
  assert.equal(first.get('root_resource').value, 'root-value');
  assert.equal(first.get('remote_value').value, 'remote-value');
  assert.equal(first.get('remote_list_value').value, 'west-1');
  assert.equal(first.get('remote_map_value').value, 'west');
  assert.equal(first.get('child_value').value, 'root-child-value');
  assert.equal(first.get('first_item').value, 'first');
  assert.equal(first.get('named_item').value, 'east-value');

  const second = await evaluate(root, new Map([['prefix', stringValue('next')]]));
  assert.equal(second.get('child_value').value, 'next-child-value');
});

test('returns configured outputs when state instances cannot supply values', async () => {
  const directory = '/empty-project';
  const config = configuration('output "value" { value = "configured" }', directory);
  const root = { address: '', name: '', source: '', directory, configuration: config, children: [] };
  const savedState = state([
    {
      mode: 'managed', type: 'terraform_data', name: 'unavailable',
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [instance({ id: null }, { deposed: 'old' })],
    },
  ]);
  const evaluate = storedModuleOutputs(directory, 'default', savedState, directory);
  assert.equal((await evaluate(root, new Map())).get('value').value, 'configured');
});
