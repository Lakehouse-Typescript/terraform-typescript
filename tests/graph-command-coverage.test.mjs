import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function project(t, source) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-graph-command-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  if (source !== undefined) writeFileSync(join(directory, 'main.tf'), source);
  return directory;
}

function run(directory, args = [], cwd = directory) {
  return spawnSync(process.execPath, [cli, 'graph', directory, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

test('loads variable files and installs local modules for graph output', (t) => {
  const directory = project(t, `
variable "items" { type = list(string) }
module "child" { source = "./child" }
resource "example_item" "item" {
  count = length(var.items)
  name = "item"
}
`);
  const child = join(directory, 'child');
  mkdirSync(child);
  writeFileSync(join(child, 'main.tf'), 'resource "example_item" "child" { name = "child" }\n');
  writeFileSync(join(directory, 'items.tfvars'), 'items = ["from-file"]\n');

  const result = run(directory, [
    '-var-file=items.tfvars', '-var-file', 'items.tfvars',
    '-var', 'items=["one"]', '-var=items=["one", "two"]',
    '-format', 'mermaid', '-format=mermaid',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^flowchart LR/);
  assert.match(result.stdout, /example_item.item\[0\]/);
  assert.match(result.stdout, /example_item.item\[1\]/);
  assert.match(result.stdout, /module.child.example_item.child/);
});

test('reports graph load, configuration, module, and variable file failures', (t) => {
  const missing = run(join(tmpdir(), 'terraform-graph-missing-directory'), [], process.cwd());
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Error loading configuration/);

  const malformed = project(t, 'resource {\n');
  const syntax = run(malformed);
  assert.equal(syntax.status, 1);
  assert.match(syntax.stderr, /Error|Unexpected|Expected/);

  const missingModule = project(t, 'module "child" { source = "./missing" }\n');
  const moduleError = run(missingModule);
  assert.equal(moduleError.status, 1);
  assert.match(moduleError.stderr, /Error generating dependency graph/);

  const missingVariableFile = project(t, 'variable "name" { default = "value" }\n');
  const variableFileError = run(missingVariableFile, ['-var-file=missing.tfvars']);
  assert.equal(variableFileError.status, 1);
  assert.match(variableFileError.stderr, /Error generating dependency graph/);
});

test('rejects incomplete graph options before loading a project', (t) => {
  const directory = project(t, 'output "value" { value = "ok" }\n');
  for (const args of [
    ['-var'],
    ['-var-file'],
    ['-format'],
    ['-format='],
    ['-var=broken'],
    ['-format=json'],
    ['-unknown'],
    [directory, 'second-directory'],
  ]) {
    const result = run(directory, args);
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.match(result.stderr, /Error parsing graph options/, JSON.stringify(args));
  }
});
