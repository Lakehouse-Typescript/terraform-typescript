import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseHcl, parseHclExpression } from '../dist/hcl/parser.js';
import { referencesInExpression } from '../dist/hcl/references.js';
import { validateConfigurationReferences } from '../dist/config/static-references.js';

function diagnostics(source) {
  const parsed = parseHcl(source, 'main.tf');
  assert.deepEqual(parsed.diagnostics, []);
  return validateConfigurationReferences(parsed.body.items);
}

test('reports missing variables, locals, modules and resources', () => {
  const issues = diagnostics(`
    locals { value = var.missing }
    output "a" { value = local.other }
    output "b" { value = module.missing.result }
    output "c" { value = data.example.missing.id }
    output "d" { value = example_resource.missing.id }
  `);
  assert.equal(issues.length, 5);
  assert.ok(issues.every((issue) => issue.summary === 'Reference to undeclared object'));
});

test('reports cycles through locals and resources', () => {
  const issues = diagnostics(`
    locals { first = local.second }
    locals { second = terraform_data.item.id }
    resource "terraform_data" "item" { input = local.first }
  `);
  assert.equal(issues.filter((issue) => issue.summary === 'Dependency cycle').length, 1);
  assert.match(issues[0].detail, /local.first/);
});

test('accepts declared references and scoped iteration variables', () => {
  assert.deepEqual(diagnostics(`
    variable "names" { type = list(string) }
    variable "labels" { type = map(string) }
    provider "example" { alias = "west" }
    locals { names = [for name in var.names : name] }
    resource "terraform_data" "item" {
      count = length(local.names)
      input = local.names[count.index]
    }
    resource "example_item" "aliased" {
      provider = example.west
      name = var.labels["east"]
    }
    output "ids" { value = terraform_data.item[*].id }
    output "label" { value = var.labels["east"] }
  `), []);
});

test('handles partial reference roots, non-block items, and non-string provider aliases', () => {
  const parsed = parseHcl(`
    variable "self" { default = var.self }
    provider "example" { alias = 1 }
    resource "example_item" "ready" { provider = example }
    output "data" { value = data.example }
    output "ephemeral" { value = ephemeral.example.item.id }
    output "resource" { value = resource.example.item.id }
    output "other" { value = unrelated.example.id }
  `);
  assert.deepEqual(parsed.diagnostics, []);
  const issues = validateConfigurationReferences(parsed.body.items);
  assert.equal(issues.length, 3);
  assert.ok(issues.every((issue) => issue.summary === 'Reference to undeclared object'));
  const topLevelAttribute = parseHcl('name = "value"');
  assert.deepEqual(topLevelAttribute.diagnostics, []);
  assert.deepEqual(validateConfigurationReferences(topLevelAttribute.body.items), []);
});

test('accepts module, data, ephemeral, and provider declarations and ignores bare roots', () => {
  const parsed = parseHcl(`
    module "child" { source = "./child" }
    data "example" "remote" {}
    ephemeral "example" "token" {}
    provider "plain" {}
    provider "numeric" { alias = 1 }
    resource "plain_item" "thing" { provider = plain }
    resource "numeric_item" "thing" { provider = numeric }
    output "same" { value = "first" }
    output "same" { value = "second" }
  `);
  assert.deepEqual(parsed.diagnostics, []);
  const issues = validateConfigurationReferences(parsed.body.items);
  assert.equal(issues.filter((issue) => issue.summary === 'Duplicate declaration').length, 1);

  const synthetic = parseHcl('output "bare" { value = "ready" }');
  const output = synthetic.body.items.find((item) => item.kind === 'block');
  const value = output.body.items.find((item) => item.kind === 'attribute' && item.name === 'value');
  const range = value.value.range;
  value.value = {
    kind: 'tuple',
    items: [
      { kind: 'traversal', root: 'var', steps: [], range },
      { kind: 'traversal', root: 'unrelated', steps: [], range },
      { kind: 'traversal', root: 'resource', steps: [
        { kind: 'attribute', name: 'example' }, { kind: 'attribute', name: 'item' },
      ], range },
    ],
    range,
  };
  assert.deepEqual(validateConfigurationReferences(synthetic.body.items).map((issue) => issue.summary), [
    'Reference to undeclared object',
  ]);
});

test('collects references from template conditional directives', () => {
  const parsed = parseHclExpression('"prefix%{ if var.enabled }${var.value}%{ endif }"');
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(referencesInExpression(parsed.expression).map((reference) => [
    reference.root,
    reference.steps.filter((step) => step.kind === 'attribute').map((step) => step.name),
  ]), [['var', ['enabled']], ['var', ['value']]]);
});

test('validate fails for undeclared references before loading providers', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-static-references-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'output "result" { value = var.missing }\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { validateCommand } from './dist/commands/validate.js'; process.exitCode = await validateCommand(process.argv[1], { json: true, noTests: true });`, directory],
  { encoding: 'utf8', cwd: fileURLToPath(new URL('..', import.meta.url)) });
  assert.equal(result.stderr, '');
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).valid, false);
});
