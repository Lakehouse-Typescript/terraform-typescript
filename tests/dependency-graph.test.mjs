import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildDependencyGraph, buildModuleDependencyGraph, findDependencyCycles, toDot, toMermaid } from '../dist/config/graph.js';
import { loadConfiguration } from '../dist/config/loader.js';
import { installModuleTree } from '../dist/modules/installer.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function project(t, source) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-graph-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), source);
  return directory;
}

function edge(graph, dependency, dependent, reason) {
  assert.ok(graph.edges.some((item) => item.dependency === dependency && item.dependent === dependent
    && (reason === undefined || item.reason === reason)), JSON.stringify({ dependency, dependent, reason, edges: graph.edges }));
}

test('builds dependencies for instances, provider aliases, expressions and dynamic blocks', async (t) => {
  const directory = project(t, `
variable "names" { default = { alpha = "A", beta = "B" } }
locals { names = var.names }
provider "example" { alias = "west" }
resource "example_item" "items" {
  for_each = local.names
  provider = example.west
  name = each.value
}
resource "example_item" "consumer" {
  value = upper(example_item.items["alpha"].id)
  depends_on = [example_item.items]
  dynamic "setting" {
    for_each = local.names
    iterator = entry
    content { value = entry.value }
  }
}
output "result" { value = example_item.items["beta"].id }
`);
  const configuration = await loadConfiguration(directory);
  assert.deepEqual(configuration.diagnostics, []);
  const graph = buildDependencyGraph(configuration);
  assert.ok(graph.nodes.has('example_item.items["alpha"]'));
  assert.ok(graph.nodes.has('example_item.items["beta"]'));
  edge(graph, 'var.names', 'local.names', 'reference');
  edge(graph, 'local.names', 'example_item.items["alpha"]', 'reference');
  edge(graph, 'provider.example.west', 'example_item.items["alpha"]', 'provider');
  edge(graph, 'example_item.items["alpha"]', 'example_item.consumer', 'reference');
  edge(graph, 'example_item.items["beta"]', 'example_item.consumer', 'depends_on');
  edge(graph, 'example_item.items["beta"]', 'output.result', 'reference');
  assert.equal([...graph.nodes.keys()].some((name) => name.startsWith('entry.')), false);
  assert.deepEqual(findDependencyCycles(graph), []);
  assert.match(toDot(graph), /^digraph terraform \{/);
  assert.match(toMermaid(graph), /^flowchart LR/);
});

test('propagates module inputs and provider mappings into child operations', async (t) => {
  const directory = project(t, `
variable "names" { default = { a = "A", b = "B" } }
provider "example" { alias = "west" }
module "child" {
  source = "./child"
  for_each = var.names
  providers = { example = example.west }
  input = each.value
}
output "result" { value = module.child["a"].result }
`);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child/main.tf'), `
variable "input" { type = string }
resource "example_item" "this" { value = var.input }
output "result" { value = example_item.this.id }
`);
  const configuration = await loadConfiguration(directory);
  const { root } = await installModuleTree(configuration, { directory });
  const graph = buildModuleDependencyGraph(root, { rootDirectory: directory, workspace: 'default' });
  edge(graph, 'var.names', 'module.child["a"]', 'reference');
  edge(graph, 'provider.example.west', 'module.child["a"].example_item.this', 'provider');
  edge(graph, 'module.child["a"].example_item.this', 'module.child["a"]', 'module');
  edge(graph, 'module.child["a"]', 'output.result', 'reference');
  assert.ok(graph.nodes.has('module.child["b"].example_item.this'));
});

test('includes template references and omits variable validation self-edges', async (t) => {
  const directory = project(t, `
variable "name" {
  default = "value"
  validation {
    condition = length(var.name) > 0
    error_message = "Name is required."
  }
}
resource "example_item" "source" { name = var.name }
resource "example_item" "quoted" {
  name = "prefix-\${example_item.source.id}"
}
resource "example_item" "heredoc" {
  content = <<-EOT
    value: \${example_item.source.id}
  EOT
}
resource "example_item" "qualified" { name = resource.example_item.source.id }
`);
  const graph = buildDependencyGraph(await loadConfiguration(directory));
  for (const name of ['quoted', 'heredoc', 'qualified']) edge(graph, 'example_item.source', `example_item.${name}`, 'reference');
  assert.ok(!graph.edges.some((item) => item.dependency === 'var.name' && item.dependent === 'var.name'));
  assert.deepEqual(findDependencyCycles(graph), []);
});

test('reports cycles and escapes graph labels', () => {
  const nodes = new Map(['a', 'b', 'c', 'x'].map((address) => [address, {
    address, kind: 'test', label: address === 'a' ? 'a "<&|>\nnext' : address,
  }]));
  const graph = { nodes, edges: [
    { dependency: 'a', dependent: 'b', reason: 'ref' },
    { dependency: 'b', dependent: 'c', reason: '' },
    { dependency: 'c', dependent: 'a', reason: 'ref' },
    { dependency: 'x', dependent: 'x', reason: 'self' },
    { dependency: 'missing', dependent: 'a', reason: 'missing' },
  ] };
  assert.deepEqual(findDependencyCycles(graph), [['a', 'b', 'c', 'a'], ['x', 'x']]);
  assert.match(toDot(graph), /a \\"/);
  const mermaid = toMermaid(graph);
  assert.match(mermaid, /&quot;&lt;&amp;&#124;&gt;<br\/>next/);
  assert.equal(mermaid.includes('missing'), false);
  assert.match(mermaid, / --> node_/);
});

test('graph command handles formats, variables and invalid options', (t) => {
  const directory = project(t, 'variable "name" { type = string }\nlocals { value = var.name }\n');
  const run = (...args) => spawnSync(process.execPath, [cli, 'graph', ...args], {
    cwd: directory, encoding: 'utf8', timeout: 30_000,
  });
  const dot = run('-var=name=hello');
  assert.equal(dot.status, 0, dot.stderr);
  assert.match(dot.stdout, /"var.name" -> "local.value"/);
  const mermaid = run('-format', 'mermaid', '-var', 'name=hello');
  assert.equal(mermaid.status, 0, mermaid.stderr);
  assert.match(mermaid.stdout, /^flowchart LR/);
  for (const args of [['-format=bad'], ['-var'], ['-unknown'], ['one', 'two']]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Error parsing graph options/);
  }
});
