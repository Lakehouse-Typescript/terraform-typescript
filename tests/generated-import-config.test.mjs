import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { generateImportConfiguration, renderImportedResource } from '../dist/operations/generated-import-config.js';
import { loadConfiguration } from '../dist/config/loader.js';
import { markProviderSensitiveValues } from '../dist/providers/schema-model.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import { dynamicType, mapValue, objectValue, stringValue } from '../dist/runtime/value.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;
const providers = process.env.TERRAFORM_TEST_PROVIDER_DIR;

function run(directory, args, useReference, status = 0) {
  const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

function directoryFor(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-generated-import-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function builtin(t, useReference) {
  const directory = directoryFor(t);
  writeFileSync(join(directory, 'main.tf'), `
variable "id" { default = "11111111-1111-4111-8111-111111111111" }
locals { id = var.id }
import {
  to = terraform_data.example
  id = local.id
}
`);
  run(directory, ['init', '-no-color'], useReference);
  const planned = run(directory, ['plan', '-json', '-generate-config-out=generated.tf', '-out=plan'], useReference);
  const messages = planned.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(messages.some((message) => message.type === 'diagnostic' && message.diagnostic.summary === 'Config generation is experimental'));
  const generated = readFileSync(join(directory, 'generated.tf'), 'utf8');
  const resource = 'resource "terraform_data" "example" {\n  input            = null\n  triggers_replace = null\n}';
  assert.ok(generated.includes(resource));
  const plan = JSON.parse(run(directory, ['show', '-json', 'plan'], useReference).stdout);
  const change = plan.resource_changes.find((item) => item.address === 'terraform_data.example').change;
  assert.equal(change.generated_config, resource);
  assert.equal(change.importing.id, '11111111-1111-4111-8111-111111111111');
  run(directory, ['apply', '-no-color', 'plan'], useReference);
  run(directory, ['plan', '-no-color', '-generate-config-out=generated.tf'], useReference, 1);
  assert.equal(readFileSync(join(directory, 'generated.tf'), 'utf8'), generated);
  const next = run(directory, ['plan', '-no-color', '-generate-config-out=unused.tf'], useReference);
  assert.equal(existsSync(join(directory, 'unused.tf')), false, next.stdout + next.stderr);
}

test('generates and applies imported built-in resource configuration', (t) => builtin(t, false));
test('Terraform generates built-in import configuration', { skip: !reference }, (t) => builtin(t, true));

function provider(t, useReference) {
  const directory = directoryFor(t);
  symlinkSync(join(providers, '.terraform'), join(directory, '.terraform'), 'dir');
  copyFileSync(join(providers, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  writeFileSync(join(directory, 'main.tf'), `
terraform {
  required_providers {
    random = { source = "hashicorp/random", version = "~> 3.7" }
  }
}
provider "random" { alias = "west" }
import {
  to = random_id.example
  id = "aGVsbG8"
  provider = random.west
}
`);
  run(directory, ['plan', '-no-color', '-generate-config-out=generated.tf', '-out=plan'], useReference);
  const generated = readFileSync(join(directory, 'generated.tf'), 'utf8');
  const resource = 'resource "random_id" "example" {\n  provider    = random.west\n  byte_length = 5\n  keepers     = null\n  prefix      = null\n}';
  assert.ok(generated.includes(resource), generated);
  const plan = JSON.parse(run(directory, ['show', '-json', 'plan'], useReference).stdout);
  assert.equal(plan.resource_changes.find((item) => item.address === 'random_id.example').change.generated_config, resource);
  run(directory, ['apply', '-no-color', 'plan'], useReference);
  run(directory, ['plan', '-no-color'], useReference);
}

test('generates provider configuration with an alias', { skip: !providers }, (t) => provider(t, false));
test('Terraform generates aliased provider configuration', { skip: !providers || !reference }, (t) => provider(t, true));

function targeting(t, useReference) {
  const directory = directoryFor(t);
  writeFileSync(join(directory, 'main.tf'), `
resource "terraform_data" "other" { input = "other" }
import {
  to = terraform_data.example
  id = "11111111-1111-4111-8111-111111111111"
}
`);
  run(directory, ['init', '-no-color'], useReference);
  run(directory, ['plan', '-no-color', '-target=terraform_data.other', '-generate-config-out=generated.tf'], useReference);
  assert.equal(existsSync(join(directory, 'generated.tf')), false);
}

test('generation respects resource targeting', (t) => targeting(t, false));
test('Terraform skips untargeted configuration generation', { skip: !reference }, (t) => targeting(t, true));

for (const mode of ['-destroy', '-refresh-only']) {
  test(`configuration generation rejects ${mode}`, (t) => {
    const directory = directoryFor(t);
    writeFileSync(join(directory, 'main.tf'), 'resource "terraform_data" "example" {}\n');
    const result = run(directory, ['plan', mode, '-generate-config-out=generated.tf'], false, 1);
    assert.match(result.stderr, /only be generated during a normal plan/);
    assert.equal(existsSync(join(directory, 'generated.tf')), false);
  });
}

test('generated configuration protects nested sensitive values and escapes templates', () => {
  const attribute = (name, extra = {}) => ({
    name, type: dynamicType, required: false, optional: true, computed: false, sensitive: false, writeOnly: false, ...extra,
  });
  const block = (attributes, nestedBlocks = []) => ({
    version: 0, attributes: new Map(attributes.map((item) => [item.name, item])),
    nestedBlocks: new Map(nestedBlocks), valueType: dynamicType,
  });
  const inner = attribute('inner', { nestedMode: 'single', nestedAttributes: new Map([
    ['secret', attribute('secret', { sensitive: true })], ['computed', attribute('computed', { optional: false, computed: true })],
    ['visible', attribute('visible')],
  ]) });
  const settings = attribute('settings', { nestedMode: 'single', nestedAttributes: new Map([['inner', inner]]) });
  const schema = block([settings, attribute('payload'), attribute('template')], [['entry', {
    name: 'entry', mode: 'map', minItems: 0, maxItems: 0, schema: block([attribute('secret', { sensitive: true })]),
  }]]);
  const template = '${var.secret} %{if true} \\b \b \f';
  const value = objectValue(new Map([
    ['settings', objectValue(new Map([['inner', objectValue(new Map([
      ['secret', stringValue('nested-secret')], ['computed', stringValue('computed-value')], ['visible', stringValue('visible-value')],
    ]))]]))],
    ['payload', stringValue('{"key":"${value}","list":[1,2]}')], ['template', stringValue(template)],
    ['entry', mapValue(new Map([['${label}', objectValue(new Map([['secret', stringValue('block-secret')]]))]]))],
  ]));
  const source = renderImportedResource('example_resource', 'sample', markProviderSensitiveValues(value, schema), schema);
  assert.doesNotMatch(source, /nested-secret|block-secret|computed-value/);
  assert.match(source, /jsonencode\(/);
  assert.match(source, /\$\$\{label\}/);
  const parsed = parseHcl(source);
  assert.deepEqual(parsed.diagnostics, []);
  const attributes = parsed.body.items[0].body.items.filter((item) => item.kind === 'attribute');
  const expression = (name) => attributes.find((item) => item.name === name).value;
  assert.equal(evaluateExpression(expression('template')).value, template);
  assert.deepEqual(JSON.parse(evaluateExpression(expression('payload')).value), { key: '${value}', list: [1, 2] });
});

test('uses provider-generated configuration when the provider advertises it', { skip: process.platform === 'win32' }, async (t) => {
  const directory = directoryFor(t);
  const os = process.platform;
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'ia32' ? '386' : process.arch;
  const providerDir = join(directory, '.terraform', 'providers', 'registry.terraform.io', 'acme', 'example', '1.0.0', `${os}_${arch}`);
  mkdirSync(providerDir, { recursive: true });
  const fixture = fileURLToPath(new URL('./fixtures/generated-config-provider.mjs', import.meta.url));
  writeFileSync(join(providerDir, 'terraform-provider-example'), `#!/bin/sh\nexec "${process.execPath}" "${fixture}"\n`, { mode: 0o755 });
  writeFileSync(join(directory, 'main.tf'), `
terraform {
  required_providers {
    example = { source = "acme/example" }
  }
}
import {
  to = example_item.sample
  id = "existing"
}
`);
  const configuration = await loadConfiguration(directory);
  assert.deepEqual(configuration.diagnostics, []);
  const state = parseStateFile(emptyStateSource()).state;
  const generated = await generateImportConfiguration({
    configuration, state, directory, workspace: 'default', variables: new Map(), cliVariableNames: new Set(), targets: [],
  });
  const source = generated.resources.get('example_item.sample').config;
  assert.match(source, /name\s*= "provider-generated"/);
  assert.match(source, /secret\s*= null # sensitive/);
  assert.doesNotMatch(source, /private-value|"remote"/);
});
