import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildDependencyGraph, buildModuleDependencyGraph, toMermaid } from '../dist/config/graph.js';
import { loadConfiguration } from '../dist/config/loader.js';
import { installModuleTree } from '../dist/modules/installer.js';

function project(t, source) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-graph-coverage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), source);
  return directory;
}

test('tracks nested expressions and leaves unknown expansions unresolved', async (t) => {
  const directory = project(t, `
variable "resource_count" { type = number }
variable "module_values" { type = map(string) }
variable "host" { default = "localhost" }
variable "flag" { default = true }
variable "name" { default = "name" }
variable "names" { default = ["one"] }
variable "number" { default = 3 }
variable "mapping" { default = { one = "one" } }
variable "secret_index" {
  type = string
  sensitive = true
  default = "0"
}

provider "example" { alias = "west" }
resource "example_item" "seed" {
  count = 2
  name = "seed"
}
resource "example_item" "dynamic" {
  count = var.resource_count
  name = example_item.seed[0].name
}
resource "example_item" "expression" {
  provider = "invalid"
  input = [
    var.name,
    { key = var.name },
    upper(var.name),
    !var.flag,
    var.number + 1,
    var.flag ? var.name : "fallback",
    [for item in var.names : item],
    [{ for key, value in var.mapping : key => value if value != "" }],
    (var.name),
    (var.name).attribute,
    example_item.seed[-1].name,
    example_item.seed[true].name,
    example_item.seed[1 / 0].name,
    example_item.seed[var.resource_count].name,
    example_item.seed[var.secret_index].name,
    data.example_item,
  ]
  nested {
    host = var.host
  }
  dynamic "default_iterator" {
    for_each = var.names
    content { host = default_iterator.value }
  }
  dynamic "named_iterator" {
    for_each = var.mapping
    iterator = entry
    content { host = entry.value }
  }
}
data "example_item" "lookup" { name = "lookup" }
ephemeral "example_token" "lease" { seed = data.example_item.lookup.id }
action "example_task" "apply" { input = example_item.seed[1].id }
resource "example_item" "consumer" {
  input = data.example_item.lookup.id
  token = ephemeral.example_token.lease.result
  status = action.example_task.apply.result
  depends_on = [example_item.dynamic]
}
resource "terraform_data" "empty" {
  count = 0
  input = "empty"
}
resource "terraform_data" "empty_consumer" {
  input = terraform_data.empty[0].output
}
resource "terraform_data" "mapped" {
  for_each = { west = "west" }
  input = each.value
}
resource "_item" "no_provider" { input = "test" }
module "child" {
  source = "./not-installed"
  for_each = var.module_values
  value = each.value
  depends_on = [example_item.dynamic]
  providers = {
    "example" = "invalid"
    (1 + 2) = example.west
    other[0] = example
  }
}
module "named" {
  source = "./not-installed"
  for_each = { west = "west" }
}
check "ready" {
  assert {
    condition = var.flag ? true : false
    error_message = "not ready"
  }
}
terraform { required_version = ">= 1.0" }
moved {
  from = example_item.old
  to = example_item.seed[0]
}
import {
  to = example_item.seed[0]
  id = "seed"
}
removed {
  from = example_item.old
  lifecycle { destroy = false }
}
output "result" { value = example_item.seed[0].id }
unrecognized {}
unrecognized_attribute = "value"
`);
  const configuration = await loadConfiguration(directory);
  assert.deepEqual(configuration.diagnostics, []);

  const graph = buildDependencyGraph(configuration);
  const edge = (dependency, dependent, reason) => assert.ok(graph.edges.some((item) =>
    item.dependency === dependency && item.dependent === dependent
      && (reason === undefined || item.reason === reason)), JSON.stringify({ dependency, dependent, reason }));

  assert.ok(graph.nodes.has('example_item.dynamic'));
  assert.ok(graph.nodes.has('module.child'));
  assert.ok(graph.nodes.has('module.named["west"]'));
  assert.ok(graph.nodes.has('terraform_data.mapped["west"]'));
  assert.ok([...graph.nodes.values()].some((node) => node.kind === 'terraform'));
  assert.ok([...graph.nodes.values()].some((node) => node.kind === 'check'));
  assert.ok([...graph.nodes.values()].some((node) => node.kind === 'removed'));
  assert.ok([...graph.nodes.values()].some((node) => node.kind === 'import'));
  assert.ok([...graph.nodes.values()].some((node) => node.kind === 'moved'));
  edge('var.resource_count', 'example_item.dynamic');
  edge('example_item.seed[0]', 'example_item.dynamic');
  edge('example_item.dynamic', 'module.child', 'depends_on');
  edge('data.example_item.lookup', 'ephemeral.example_token.lease');
  edge('data.example_item.lookup', 'example_item.consumer');
  edge('ephemeral.example_token.lease', 'example_item.consumer');
  edge('action.example_task.apply', 'example_item.consumer');
  edge('var.host', 'example_item.expression');
  edge('var.flag', 'check.ready');
  edge('example_item.seed[0]', 'output.result');
});

test('keeps provider configurations local to child modules', async (t) => {
  const directory = project(t, `module "child" { source = "./child" }\n`);
  const childDirectory = join(directory, 'child');
  mkdirSync(childDirectory);
  writeFileSync(join(childDirectory, 'main.tf'), `
terraform {
  required_providers { example = { source = "example/example" } }
}
provider "example" {}
resource "example_item" "this" { name = "child" }
`);

  const configuration = await loadConfiguration(directory);
  const { root } = await installModuleTree(configuration, { directory });
  const graph = buildModuleDependencyGraph(root, { rootDirectory: directory, workspace: 'default' });

  assert.ok(graph.nodes.has('module.child.provider.example'));
  assert.ok(graph.nodes.has('module.child.example_item.this'));
  assert.ok(graph.edges.some((item) => item.dependency === 'module.child.provider.example'
    && item.dependent === 'module.child.example_item.this' && item.reason === 'provider'));
  assert.equal(graph.edges.some((item) => item.dependency === 'provider.example'
    && item.dependent === 'module.child.example_item.this'), false);
});

test('propagates inherited providers through unresolved installed modules', async (t) => {
  const directory = project(t, `
variable "module_values" { type = map(string) }
module "child" {
  source = "./child"
  for_each = var.module_values
}
`);
  const childDirectory = join(directory, 'child');
  const grandchildDirectory = join(childDirectory, 'grandchild');
  mkdirSync(grandchildDirectory, { recursive: true });
  writeFileSync(join(childDirectory, 'main.tf'), `
terraform {
  required_providers { example = { source = "example/example" } }
}
provider "example" {}
module "grandchild" { source = "./grandchild" }
resource "example_item" "local" { name = "local" }
`);
  writeFileSync(join(grandchildDirectory, 'main.tf'), `
terraform {
  required_providers { example = { source = "example/example" } }
}
resource "example_item" "nested" { name = "nested" }
`);

  const configuration = await loadConfiguration(directory);
  const { root } = await installModuleTree(configuration, { directory });
  const graph = buildModuleDependencyGraph(root, { rootDirectory: directory, workspace: 'default' });

  assert.ok(graph.nodes.has('module.child'));
  assert.ok(graph.nodes.has('module.child.module.grandchild'));
  assert.ok(graph.nodes.has('module.child.provider.example'));
  assert.ok(graph.nodes.has('module.child.module.grandchild.example_item.nested'));
  assert.ok(graph.edges.some((item) => item.dependency === 'module.child.provider.example'
    && item.dependent === 'module.child.module.grandchild.example_item.nested' && item.reason === 'provider'));
});

test('rejects invalid expansion and incomplete installed-module metadata', async (t) => {
  const directory = project(t, 'resource "terraform_data" "invalid" { count = -1, input = "bad" }\n');
  const configuration = await loadConfiguration(directory);
  assert.throws(() => buildDependencyGraph(configuration), /count value must not be negative/);

  const emptyDirectory = project(t, '');
  const emptyConfiguration = await loadConfiguration(emptyDirectory);
  const root = {
    address: '',
    name: '',
    source: '',
    directory: emptyDirectory,
    configuration: emptyConfiguration,
    children: [{
      address: 'module.broken',
      name: 'broken',
      source: './broken',
      directory: emptyDirectory,
      configuration: emptyConfiguration,
      children: [],
    }],
  };
  assert.throws(() => buildModuleDependencyGraph(root, {
    rootDirectory: emptyDirectory,
    workspace: 'default',
  }), /has no calling block/);

  assert.match(toMermaid({
    nodes: new Map([['', { address: '', kind: 'empty', label: 'root' }]]),
    edges: [],
  }), /node_root/);
});
