import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { generateImportConfiguration, renderConfigLiteral, renderImportedResource } from '../dist/operations/generated-import-config.js';
import { loadConfiguration } from '../dist/config/loader.js';
import { markProviderSensitiveValues } from '../dist/providers/schema-model.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import { booleanValue, dynamicType, mapValue, nullValue, numberValue, objectValue, stringValue, tupleValue, unknownValue, withSensitive } from '../dist/runtime/value.js';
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
  lockProviderFixture(directory, 'registry.terraform.io/acme/example', '1.0.0');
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

test('renders provider attributes, nested blocks, and runtime value shapes', () => {
  const attribute = (name, extra = {}) => ({
    name, type: dynamicType, required: false, optional: true, computed: false,
    deprecated: false, sensitive: false, writeOnly: false, ...extra,
  });
  const block = (attributes = [], nestedBlocks = []) => ({
    version: 0,
    attributes: new Map(attributes.map((item) => [item.name, item])),
    nestedBlocks: new Map(nestedBlocks),
    valueType: dynamicType,
  });
  const nestedAttributes = new Map([
    ['required_missing', attribute('required_missing', { required: true, optional: false })],
    ['write_only', attribute('write_only', { writeOnly: true })],
    ['secret', attribute('secret', { sensitive: true })],
    ['computed_null', attribute('computed_null', { computed: true })],
    ['deprecated', attribute('deprecated', { deprecated: true })],
  ]);
  const settings = attribute('settings', { nestedMode: 'single', nestedAttributes });
  const schema = block([
    attribute('id', { computed: true }),
    attribute('deprecated', { deprecated: true }),
    attribute('computed_null', { computed: true }),
    attribute('computed_value', { computed: true }),
    attribute('empty', { optional: true }),
    attribute('write_only', { writeOnly: true }),
    attribute('secret_list', { sensitive: true, nestedMode: 'list' }),
    attribute('secret_map', { sensitive: true, nestedMode: 'map' }),
    attribute('payload'),
    attribute('invalid_json'),
    attribute('json_with_trailing_comma'),
    attribute('unknown'),
    settings,
    attribute('settings_map', { nestedMode: 'map', nestedAttributes }),
    attribute('settings_object_map', { nestedMode: 'map', nestedAttributes }),
    attribute('settings_list', { nestedMode: 'list', nestedAttributes }),
    attribute('object_value'),
  ], [
    ['by_name', { name: 'by_name', mode: 'map', schema: block([attribute('value')]) }],
    ['ordered', { name: 'ordered', mode: 'list', schema: block([attribute('value')]) }],
    ['unique', { name: 'unique', mode: 'set', schema: block([attribute('value')]) }],
    ['single', { name: 'single', mode: 'single', schema: block([attribute('value')]) }],
    ['hidden', { name: 'hidden', mode: 'single', schema: block([attribute('value')]) }],
    ['unavailable', { name: 'unavailable', mode: 'single', schema: block([attribute('value')]) }],
  ]);
  const settingsValue = objectValue(new Map([
    ['write_only', stringValue('must-not-appear')],
    ['secret', stringValue('nested-secret')],
    ['computed_null', nullValue()],
    ['deprecated', stringValue('deprecated-value')],
  ]));
  const entry = (value) => objectValue(new Map([['value', stringValue(value)]]));
  const value = objectValue(new Map([
    ['id', stringValue('computed-id')],
    ['deprecated', stringValue('deprecated-value')],
    ['computed_null', nullValue()],
    ['computed_value', stringValue('computed-value')],
    ['empty', stringValue('')],
    ['write_only', stringValue('write-only-value')],
    ['secret_list', tupleValue([stringValue('list-secret')])],
    ['secret_map', mapValue(new Map([['secret', stringValue('map-secret')]]))],
    ['payload', stringValue('[1, {"name": "${value}"}]')],
    ['invalid_json', stringValue('{invalid json}')],
    ['json_with_trailing_comma', stringValue('[1,]')],
    ['unknown', unknownValue(dynamicType)],
    ['settings', settingsValue],
    ['settings_map', mapValue(new Map([['first', settingsValue]]))],
    ['settings_object_map', objectValue(new Map([['first', settingsValue]]))],
    ['settings_list', tupleValue([settingsValue, stringValue('not an object')])],
    ['object_value', objectValue(new Map([['bad key', stringValue('quoted-key')], ['valid_key', stringValue('identifier-key')]]))],
    ['by_name', mapValue(new Map([['${label}', entry('map-value')]]))],
    ['ordered', tupleValue([entry('list-value')])],
    ['unique', tupleValue([entry('set-value')])],
    ['single', entry('single-value')],
    ['hidden', withSensitive(entry('hidden-value'), true)],
    ['unavailable', unknownValue(dynamicType)],
  ]));

  const source = renderImportedResource('example_resource', 'shape', value, schema, 'example.west');
  assert.match(source, /provider\s+= example\.west/);
  assert.match(source, /computed_value\s+= "computed-value"/);
  assert.match(source, /empty\s+= null/);
  assert.match(source, /write_only\s+= null/);
  assert.match(source, /secret_list\s+= \[\] # sensitive/);
  assert.match(source, /secret_map\s+= \{\} # sensitive/);
  assert.match(source, /payload\s+= jsonencode\(/);
  assert.match(source, /invalid_json\s+= "\{invalid json\}"/);
  assert.match(source, /json_with_trailing_comma\s+= "\[1,\]"/);
  assert.match(source, /required_missing\s+= null/);
  assert.match(source, /write_only\s+= null/);
  assert.doesNotMatch(source, /computed-id|deprecated-value|must-not-appear|nested-secret|map-secret|list-secret/);
  assert.match(source, /by_name "\$\$\{label\}"/);
  assert.match(source, /ordered \{/);
  assert.match(source, /unique \{/);
  assert.match(source, /single \{/);
  assert.match(source, /"bad key"\s+= "quoted-key"/);
  assert.doesNotMatch(source, /hidden-value|unavailable/);
  assert.deepEqual(parseHcl(source).diagnostics, []);

  assert.match(renderImportedResource('example_resource', 'unknown', unknownValue(dynamicType), schema), /computed_value\s+= null/);
  assert.match(renderImportedResource('example_resource', 'map', mapValue(new Map([
    ['computed_value', stringValue('map-value')], ['object_value', objectValue(new Map())],
  ])), schema), /computed_value\s+= "map-value"/);
  assert.equal(renderConfigLiteral(numberValue('42'), 2), '42');
  assert.equal(renderConfigLiteral(booleanValue(true), 2), 'true');
  assert.equal(renderConfigLiteral(objectValue(new Map()), 2), '{}');
  assert.equal(renderConfigLiteral(tupleValue([]), 2), '[]');
  assert.equal(renderConfigLiteral(unknownValue(dynamicType), 2), 'null');
  assert.equal(renderConfigLiteral({ type: dynamicType, state: 'known', value: 'dynamic', sensitive: false }, 2), 'null');
});

test('skips import generation for configured, targeted-out, and unsupported import addresses', async (t) => {
  const directory = directoryFor(t);
  const state = parseStateFile(emptyStateSource()).state;
  const generate = async (source, targets = []) => {
    writeFileSync(join(directory, 'main.tf'), source);
    const configuration = await loadConfiguration(directory);
    assert.deepEqual(configuration.diagnostics, []);
    return generateImportConfiguration({
      configuration, state, directory, workspace: 'default', variables: new Map(), cliVariableNames: new Set(), targets,
    });
  };

  const unsupported = await generate(`
import {
  to = module.child.example
  id = "module"
}
import {
  to = data.example_lookup.item
  id = "data"
}
import {
  to = example_item[0]
  id = "indexed"
}
`);
  assert.equal(unsupported.configuration.files.length, 1);
  assert.equal(unsupported.resources.size, 0);

  const configured = await generate(`
resource "terraform_data" "present" {}
import {
  to = terraform_data.present
  id = "configured"
}
import {
  to = terraform_data.other
  id = "outside"
}
`, [{ modules: [], mode: 'resource', type: 'terraform_data', name: 'present' }]);
  assert.equal(configured.resources.size, 0);

  await assert.rejects(() => generate(`
import {
  to = terraform_data.duplicate
  id = "first"
}
import {
  to = terraform_data.duplicate
  id = "second"
}
`), /declared more than once/);
  await assert.rejects(() => generate(`import {
  to = terraform_data.repeated[0]
  id = "id"
}`), /without count or for_each/);
  await assert.rejects(() => generate(`import {
  to = terraform_data.missing_id
}`), /exactly one of id or identity/);
  await assert.rejects(() => generate(`import {
  to = terraform_data.both_ids
  id = "id"
  identity = { key = "value" }
}`), /exactly one of id or identity/);
  await assert.rejects(() => generate(`import {
  to = terraform_data.invalid_provider
  id = "id"
  provider = "terraform"
}`), /provider must be a provider reference/);
  await assert.rejects(() => generate(`import {
  to = terraform_data.identity
  identity = { key = "value" }
}`), /terraform_data does not support identity imports/);
  await assert.rejects(() => generate(`import {
  to = unavailable_item.example
  id = "id"
}`), /is not installed for this platform/);
  await assert.rejects(() => generate(`import {
  to = terraform_data.missing_local
  id = local.missing
}`), /does not have an attribute named "missing"/);

  const recursiveLocal = await generate(`locals {
  first = local.second
  second = "nested"
}
import {
  to = terraform_data.recursive
  id = "${'${local.first}'}-${'${local.first}'}"
}
`);
  assert.equal(recursiveLocal.resources.get('terraform_data.recursive').id, 'nested-nested');

  const loaded = await loadConfiguration(directory);
  const withoutParsedFile = {
    ...loaded,
    files: loaded.files.map((file) => ({ ...file, parseResult: undefined })),
  };
  const noParsedBlocks = await generateImportConfiguration({
    configuration: withoutParsedFile, state, directory, workspace: 'default',
    variables: new Map(), cliVariableNames: new Set(), targets: [],
  });
  assert.equal(noParsedBlocks.configuration, withoutParsedFile);
  assert.equal(noParsedBlocks.resources.size, 0);
});

test('generates identity imports through inherited provider source names', { skip: process.platform === 'win32' }, async (t) => {
  const directory = directoryFor(t);
  const os = process.platform;
  const architecture = process.arch === 'x64' ? 'amd64' : process.arch === 'ia32' ? '386' : process.arch;
  const providerDirectory = join(directory, '.terraform', 'providers', 'registry.terraform.io', 'acme', 'example', '1.0.0', `${os}_${architecture}`);
  mkdirSync(providerDirectory, { recursive: true });
  const fixture = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));
  const executable = `terraform-provider-example${os === 'win32' ? '.exe' : ''}`;
  writeFileSync(join(providerDirectory, executable),
    `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
  lockProviderFixture(directory, 'registry.terraform.io/acme/example', '1.0.0');

  const source = `terraform {
  required_providers {
    custom = { source = "acme/example" }
  }
}
provider "custom" {}
import {
  to = example_item.identity
  identity = { id = "identity-1" }
}
`;
  writeFileSync(join(directory, 'main.tf'), source);
  const configuration = await loadConfiguration(directory);
  assert.deepEqual(configuration.diagnostics, []);
  const state = parseStateFile(emptyStateSource()).state;
  const options = {
    configuration, state, directory, workspace: 'default', variables: new Map(), cliVariableNames: new Set(), targets: [],
  };
  const previousMode = process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE;
  delete process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE;
  t.after(() => {
    if (previousMode === undefined) delete process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE;
    else process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE = previousMode;
  });

  const generated = await generateImportConfiguration(options);
  assert.match(generated.resources.get('example_item.identity').config, /provider\s+= custom/);

  writeFileSync(join(directory, 'main.tf'), source.replace('example_item.identity', 'example_missing.identity'));
  const missingSchemaConfiguration = await loadConfiguration(directory);
  await assert.rejects(() => generateImportConfiguration({ ...options, configuration: missingSchemaConfiguration }), /does not define resource/);

  process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE = 'import-multiple';
  writeFileSync(join(directory, 'main.tf'), source.replace('identity = { id = "identity-1" }', 'id = "multiple"'));
  const multipleConfiguration = await loadConfiguration(directory);
  await assert.rejects(() => generateImportConfiguration({ ...options, configuration: multipleConfiguration }), /imported additional resources/);
});
