import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfiguration } from '../dist/config/loader.js';
import { parseVariableOverride } from '../dist/operations/planning.js';

function fixture(t, files) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-validation-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) writeFileSync(join(directory, name), source);
  return directory;
}

test('validate accepts setproduct over variables without defaults', (t) => {
  const directory = fixture(t, {
    'main.tf': `
      variable "regions" { type = list(string) }
      variable "tiers" { type = list(string) }
      locals { pairs = setproduct(var.regions, var.tiers) }
      resource "terraform_data" "example" {
        for_each = { for pair in local.pairs : join("-", pair) => pair }
        input = each.value
      }
    `,
  });
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'validate', '-json'], { cwd: directory, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).valid, true);
});

test('variable declarations are checked before planning', async (t) => {
  const directory = fixture(t, {
    'main.tf': 'variable "number_value" { type = number\n default = "wrong" }\n'
      + 'variable "bad_type" { type = optional(string) }\n'
      + 'variable "non_null" { nullable = false\n default = null }\n'
      + 'variable "constant" { const = true\n sensitive = true }\n'
      + 'variable "invalid_flag" { ephemeral = "yes" }\n'
      + 'variable "function_default" { default = upper("x") }\n'
      + 'variable "duplicate" {}\nvariable "duplicate" {}\n'
      + 'variable "validation" {\n validation { condition = true\n error_message = "Invalid." }\n}\n'
      + 'variable {}\n'
      + 'variable "unsupported" { extra = true }\n'
      + 'variable "validation_shape" {\n validation "unexpected" { condition = true\n error_message = "Invalid." }\n}\n',
  });
  const configuration = await loadConfiguration(directory);
  const summaries = configuration.diagnostics.map((diagnostic) => diagnostic.summary);
  assert.equal(summaries.filter((summary) => summary === 'Invalid default value for variable').length, 3);
  for (const summary of ['Invalid variable type constraint', 'Const variable cannot be sensitive or ephemeral',
    'Invalid variable ephemeral setting', 'Duplicate variable declaration', 'Invalid variable validation condition',
    'Invalid variable declaration', 'Unsupported variable configuration', 'Invalid variable validation block']) {
    assert.ok(summaries.includes(summary), summary);
  }
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'validate', '-json'], { cwd: directory, encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(result.stdout).valid, false);
});

test('JSON types, Unicode names, and merged defaults validate', async (t) => {
  const directory = fixture(t, {
    'main.tf.json': JSON.stringify({ variable: { 'étiquette': { type: 'list(string)', default: ['one'] } } }),
    'override.tf': 'variable "étiquette" { default = ["two"] }\n',
  });
  assert.deepEqual((await loadConfiguration(directory)).diagnostics, []);
  assert.equal(parseVariableOverride('étiquette=example').name, 'étiquette');
});

test('native quoted types and reserved names are diagnosed', async (t) => {
  const directory = fixture(t, { 'main.tf': 'variable "value" { type = "string" }\nvariable "source" {}\n' });
  const summaries = (await loadConfiguration(directory)).diagnostics.map((diagnostic) => diagnostic.summary);
  assert.ok(summaries.includes('Invalid variable type constraint'));
  assert.ok(summaries.includes('Invalid variable name'));
});

test('accepts indexed self references in variable validation conditions', async (t) => {
  const directory = fixture(t, {
    'main.tf': `variable "value" {
  type = string
  validation {
    condition = var["value"] != ""
    error_message = "Value is required."
  }
}
`,
  });
  assert.deepEqual((await loadConfiguration(directory)).diagnostics, []);
});
