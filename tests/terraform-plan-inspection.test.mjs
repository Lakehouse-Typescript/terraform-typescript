import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readPlanMessage, readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';
import { readEmbeddedTerraformPlan } from '../dist/operations/terraform-plan-write.js';
import { renderPlanJsonOutput } from '../dist/operations/plan-json-output.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'terraform-ts-plan-inspection-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function run(path, executable, args, environment = {}) {
  const result = spawnSync(executable ?? process.execPath, executable ? args : [cli, ...args], {
    cwd: path, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1', ...environment },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

function normalize(plan) {
  for (const field of ['relevant_attributes', 'resource_changes', 'resource_drift']) {
    if (plan[field]) plan[field].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  return plan;
}

function compare(path, args, environment = {}) {
  run(path, reference, ['plan', '-out=plan', ...args], environment);
  const actual = JSON.parse(run(path, undefined, ['show', '-json', 'plan'], environment));
  const expected = JSON.parse(run(path, reference, ['show', '-json', 'plan'], environment));
  assert.deepEqual(normalize(actual), normalize(expected));
}

test('rejects malformed plan wire fields', () => {
  for (const bytes of [[0], [10, 5, 1], [11], [128], [13, 1]]) {
    assert.throws(() => readPlanMessage(Buffer.from(bytes)));
  }
  assert.deepEqual(readPlanMessage(Buffer.from([8, 3, 18, 1, 65])).get(1), [3n]);
});

test('inspects provider action invocations in Terraform plans', {
  skip: !reference || !process.env.TERRAFORM_TEST_ACTION_PROVIDER || process.platform === 'win32',
}, (t) => {
  const path = directory(t);
  const bin = join(path, '.terraform/providers/registry.terraform.io/example/test/0.1.0',
    `${process.platform}_${process.arch === 'x64' ? 'amd64' : process.arch}`);
  mkdirSync(bin, { recursive: true });
  const provider = process.env.TERRAFORM_TEST_ACTION_PROVIDER.replaceAll("'", "'\\''");
  writeFileSync(join(bin, 'terraform-provider-test_v0.1.0'), `#!/bin/sh\nexec '${provider}' "$@"\n`, { mode: 0o755 });
  lockProviderFixture(path, 'registry.terraform.io/example/test');
  const cliConfig = join(path, 'cli.tfrc');
  writeFileSync(cliConfig, `provider_installation {\n  dev_overrides {\n    "registry.terraform.io/example/test" = ${JSON.stringify(bin)}\n  }\n  direct {}\n}\n`);
  writeFileSync(join(path, 'main.tf'), [
    'terraform {',
    '  required_providers { test = { source = "example/test" } }',
    '}',
    'resource "terraform_data" "item" {',
    '  input = "value"',
    '  lifecycle {',
    '    action_trigger {',
    '      events = [before_create, after_create]',
    '      actions = [action.test_record.run]',
    '      on_failure = continue',
    '    }',
    '  }',
    '}',
    'action "test_record" "run" {',
    '  config {',
    '    path = "events"',
    '    message = terraform_data.item.output',
    '  }',
    '}',
    'action "test_record" "direct" {',
    '  config {',
    '    path = "events"',
    '    message = "direct"',
    '  }',
    '}',
  ].join('\n'));
  const environment = { TF_CLI_CONFIG_FILE: cliConfig };
  compare(path, [], environment);
  const human = run(path, undefined, ['show', 'plan'], environment);
  assert.match(human, /action\.test_record\.run will be invoked/);
  assert.doesNotMatch(human, /root module outputs will be updated/);
  compare(path, ['-invoke=action.test_record.direct'], environment);
});

test('inspects nested provider and resource configuration expressions', {
  skip: !reference || process.platform === 'win32',
}, async (t) => {
  const path = directory(t);
  const bin = join(path, '.terraform/providers/registry.terraform.io/example/example/0.1.0',
    `${process.platform}_${process.arch === 'x64' ? 'amd64' : process.arch}`);
  mkdirSync(bin, { recursive: true });
  const fixture = fileURLToPath(new URL('./fixtures/nested-schema-provider.mjs', import.meta.url));
  const quoted = (value) => value.replaceAll("'", "'\\''");
  writeFileSync(join(bin, 'terraform-provider-example_v0.1.0'),
    `#!/bin/sh\nexec '${quoted(process.execPath)}' '${quoted(fixture)}' "$@"\n`, { mode: 0o755 });
  lockProviderFixture(path);
  const cliConfig = join(path, 'cli.tfrc');
  writeFileSync(cliConfig, `provider_installation {\n  dev_overrides {\n    "registry.terraform.io/example/example" = ${JSON.stringify(bin)}\n  }\n  direct {}\n}\n`);
  writeFileSync(join(path, 'main.tf'), [
    'terraform {',
    '  required_providers { example = { source = "example/example" } }',
    '}',
    'variable "value" { default = "one" }',
    'provider "example" {',
    '  settings { value = var.value }',
    '}',
    'provider "example" { alias = "empty" }',
    'resource "example_item" "test" {',
    '  name = var.value',
    '  single { value = "nested-secret" }',
    '  replica { value = "first" }',
    '  replica { value = var.value }',
    '  tags { value = "tag" }',
    '  rule "first" { value = "one" }',
    '  rule "second" { value = var.value }',
    '  dynamic "replica" {',
    '    for_each = ["dynamic"]',
    '    content { value = replica.value }',
    '  }',
    '}',
  ].join('\n'));
  const environment = { TF_CLI_CONFIG_FILE: cliConfig };
  compare(path, [], environment);
  run(path, reference, ['apply', '-auto-approve'], environment);
  for (const args of [['show', '-json'], ['show', '-json', 'terraform.tfstate']]) {
    const actual = JSON.parse(run(path, undefined, args, environment));
    const expected = JSON.parse(run(path, reference, args, environment));
    assert.deepEqual(actual, expected);
  }
  for (const args of [['show'], ['show', 'terraform.tfstate']]) {
    const human = run(path, undefined, args, environment);
    assert.match(human, /\(sensitive value\)/);
    assert.doesNotMatch(human, /nested-secret/);
  }
  const statePath = join(path, 'terraform.tfstate');
  const originalState = readFileSync(statePath, 'utf8');
  const state = JSON.parse(originalState);
  state.resources[0].instances[0].sensitive_attributes = [];
  writeFileSync(statePath, JSON.stringify(state));
  try {
    const human = run(path, undefined, ['plan', '-refresh=false', '-var=value=two', '-out=sensitive-plan'], environment);
    assert.match(human, /\(sensitive value\)/);
    assert.doesNotMatch(human, /nested-secret/);
    const saved = readEmbeddedTerraformPlan(await readTerraformPlanArchive(readFileSync(join(path, 'sensitive-plan'))));
    assert.ok(saved);
    const plan = JSON.parse(await renderPlanJsonOutput(saved));
    assert.equal(plan.resource_changes[0].change.before_sensitive.single.value, true);
  } finally {
    writeFileSync(statePath, originalState);
  }
  compare(path, [], environment);
  compare(path, ['-var=value=two'], environment);
  compare(path, ['-destroy'], environment);
});

test('shows state and outputs with sensitive values redacted', (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'main.tf'), [
    'variable "secret" {',
    '  default = "private-state-value"',
    '  sensitive = true',
    '}',
    'resource "terraform_data" "item" {',
    '  store {',
    '    input = var.secret',
    '    sensitive = true',
    '  }',
    '}',
    'output "secret" {',
    '  value = terraform_data.item.store.sensitive_output',
    '  sensitive = true',
    '}',
  ].join('\n'));
  run(path, undefined, ['apply', '-auto-approve']);
  for (const args of [['show'], ['show', 'terraform.tfstate']]) {
    const human = run(path, undefined, args);
    assert.match(human, /terraform_data\.item/);
    assert.match(human, /\(sensitive value\)/);
    assert.doesNotMatch(human, /private-state-value/);
  }
  const json = JSON.parse(run(path, undefined, ['show', '-json']));
  assert.equal(json.values.outputs.secret.value, 'private-state-value');
  assert.equal(json.values.outputs.secret.sensitive, true);
});

test('inspects Terraform plans with variables, collections, sensitivity and checks', { skip: !reference }, (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'main.tf'), [
    'variable "value" {',
    '  type = string',
    '  default = "one"',
    '}',
    'variable "secret" {',
    '  default = "private"',
    '  sensitive = true',
    '}',
    'resource "terraform_data" "item" {',
    '  count = 2',
    '  input = { name = var.value, secret = var.secret, items = ["a", "b"] }',
    '  lifecycle {',
    '    postcondition {',
    '      condition = self.output.name != ""',
    '      error_message = "Empty name"',
    '    }',
    '  }',
    '}',
    'check "example" {',
    '  assert {',
    '    condition = terraform_data.item[0].output.name != ""',
    '    error_message = "Empty name"',
    '  }',
    '}',
    'output "items" {',
    '  value = [for item in terraform_data.item : item.output]',
    '  sensitive = true',
    '}',
  ].join('\n'));
  run(path, reference, ['init']);
  compare(path, []);
  run(path, reference, ['apply', '-auto-approve']);
  for (const args of [[], ['-var=value=two'], ['-destroy'], ['-refresh-only'], ['-target=terraform_data.item']]) {
    compare(path, args);
  }
  const text = run(path, undefined, ['show', 'plan']);
  assert.match(text, /Terraform TypeScript plan/);
  assert.doesNotMatch(text, /private/);
});

test('inspects module snapshots and built-in store blocks', { skip: !reference }, (t) => {
  const path = directory(t);
  mkdirSync(join(path, 'child'));
  writeFileSync(join(path, 'main.tf'), [
    'variable "value" { default = "one" }',
    'module "child" {',
    '  source = "./child"',
    '  for_each = toset(["a", "b"])',
    '  value = var.value',
    '}',
    'output "children" {',
    '  value = module.child',
    '  sensitive = true',
    '}',
  ].join('\n'));
  writeFileSync(join(path, 'child/main.tf'), [
    'variable "value" {}',
    'resource "terraform_data" "item" {',
    '  store {',
    '    input = var.value',
    '    sensitive = true',
    '  }',
    '}',
    'output "value" {',
    '  value = terraform_data.item.store.sensitive_output',
    '  sensitive = true',
    '}',
  ].join('\n'));
  run(path, reference, ['init']);
  compare(path, []);
  run(path, reference, ['apply', '-auto-approve']);
  compare(path, ['-var=value=two']);
  compare(path, ['-destroy']);
});

test('inspects plans using installed provider schemas', {
  skip: !reference || !process.env.TERRAFORM_TEST_PROVIDER_DIR || process.platform === 'win32',
}, (t) => {
  const path = directory(t);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  mkdirSync(join(path, '.terraform'));
  symlinkSync(join(installed, '.terraform/providers'), join(path, '.terraform/providers'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(path, '.terraform.lock.hcl'));
  writeFileSync(join(path, 'main.tf'), [
    'terraform {',
    '  required_providers { random = { source = "hashicorp/random" } }',
    '}',
    'variable "value" { default = "one" }',
    'resource "random_id" "item" { byte_length = 4 }',
    'output "value" { value = join("-", [random_id.item.hex, var.value]) }',
  ].join('\n'));
  run(path, reference, ['init']);
  compare(path, []);
  run(path, reference, ['apply', '-auto-approve']);
  compare(path, ['-var=value=two']);
  compare(path, ['-replace=random_id.item']);
  compare(path, ['-destroy']);
});
