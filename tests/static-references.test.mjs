import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseHcl } from '../dist/hcl/parser.js';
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
    locals { names = [for name in var.names : name] }
    resource "terraform_data" "item" {
      count = length(local.names)
      input = local.names[count.index]
    }
    output "ids" { value = terraform_data.item[*].id }
  `), []);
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
