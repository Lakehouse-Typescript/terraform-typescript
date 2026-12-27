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

test('resolves indexed references without changing whole-group dependencies', async (t) => {
  const directory = project(t, `
variable "size" { type = number }
resource "terraform_data" "source" { count = 3 }
resource "terraform_data" "copy" {
  count = 3
  input = terraform_data.source[count.index].output
}
resource "terraform_data" "unknown" { count = var.size }
resource "terraform_data" "named" { for_each = { "a.b" = 1, "0" = 2 } }
resource "terraform_data" "all" { depends_on = [terraform_data.source] }
module "numbered" {
  source = "./child"
  count = 3
  item = terraform_data.source[count.index].output
}
module "keyed" {
  source = "./child"
  for_each = { "a.b" = 1, "0" = 2 }
  item = terraform_data.named[each.key].output
}
module "pending" {
  source = "./child"
  count = var.size
  item = terraform_data.source[count.index].output
}
output "picked" { value = terraform_data.named["a.b"].output }
output "missing" { value = terraform_data.named[0].output }
output "unresolved" { value = terraform_data.unknown[1].output }
output "dynamic" { value = terraform_data.source[var.size].output }
`);
  const configuration = await loadConfiguration(directory);
  assert.deepEqual(configuration.diagnostics, []);
  const graph = buildDependencyGraph(configuration);
  const dependencies = (address) => graph.edges
    .filter((item) => item.dependent === address && item.dependency.startsWith('terraform_data.'))
    .map((item) => item.dependency);
  const sources = ['terraform_data.source[0]', 'terraform_data.source[1]', 'terraform_data.source[2]'];
  for (const [index, source] of sources.entries()) {
    assert.deepEqual(dependencies(`terraform_data.copy[${index}]`), [source]);
    assert.deepEqual(dependencies(`module.numbered[${index}]`), [source]);
  }
  assert.deepEqual(dependencies('module.keyed["a.b"]'), ['terraform_data.named["a.b"]']);
  assert.deepEqual(dependencies('module.keyed["0"]'), ['terraform_data.named["0"]']);
  assert.deepEqual(dependencies('module.pending'), sources);
  assert.deepEqual(dependencies('terraform_data.all'), sources);
  assert.deepEqual(dependencies('output.picked'), ['terraform_data.named["a.b"]']);
  assert.deepEqual(dependencies('output.missing'), []);
  assert.deepEqual(dependencies('output.unresolved'), ['terraform_data.unknown']);
  assert.deepEqual(dependencies('output.dynamic'), sources);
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
  assert.ok(!graph.edges.some((item) => item.dependency === 'module.child["b"]' && item.dependent === 'output.result'));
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

test('walks deep dependency chains and reports back edges in traversal order', () => {
  const nodes = new Map();
  const edges = [];
  for (let i = 0; i < 15_000; i++) {
    const address = `r${i}`;
    nodes.set(address, { address, kind: 'resource', label: address });
    if (i) edges.push({ dependency: `r${i - 1}`, dependent: address, reason: 'reference' });
  }
  assert.deepEqual(findDependencyCycles({ nodes, edges }), []);
  edges.push(
    { dependency: 'r14999', dependent: 'r14997', reason: 'reference' },
    { dependency: 'r14999', dependent: 'r14999', reason: 'reference' },
    { dependency: 'r0', dependent: 'r14999', reason: 'reference' },
  );
  assert.deepEqual(findDependencyCycles({ nodes, edges }), [
    ['r14997', 'r14998', 'r14999', 'r14997'],
    ['r14999', 'r14999'],
  ]);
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
