import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { parseHcl } from '../dist/hcl/parser.js';
import { builtinTerraformProviderSource } from '../dist/providers/schema.js';
import { readStackProviderLocks, validateStackProviderLocks } from '../dist/stacks/lock-validation.js';
import { stackProviders, validateStackProviderBindings } from '../dist/stacks/provider-bindings.js';
import { validateStackProviderConfigurations } from '../dist/stacks/provider-config.js';

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'terraform-stacks-providers-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function blocks(source) {
  const parsed = parseHcl(source);
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.body.items.filter((item) => item.kind === 'block');
}

function block(source, type, label) {
  return blocks(source).find((item) => item.type === type && item.labels[0] === label);
}

test('validates stack provider slots, sources, and component bindings', async (t) => {
  const root = directory(t);
  const source = 'registry.terraform.io/hashicorp/aws';
  const otherSource = 'registry.terraform.io/hashicorp/other';
  const requirements = [
    { localName: 'aws', source },
    { localName: 'other', source: otherSource },
  ];
  const diagnostics = [];
  const providerBlocks = blocks(`
provider "aws" "west" {}
provider "other" "west" {}
provider "aws" {}
provider "missing" "west" {}
`);
  const providers = stackProviders(providerBlocks, requirements, diagnostics);
  assert.equal(providers.get('aws.west').source, source);
  assert.equal(providers.get('other.west').source, otherSource);
  assert.equal(providers.has('aws.'), false);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0].detail, /missing/);

  const moduleDirectory = join(root, 'module');
  mkdirSync(moduleDirectory);
  writeFileSync(join(moduleDirectory, 'main.tf'), `
terraform { required_providers { aws = { source = "hashicorp/aws" } } }
resource "aws_instance" "example" {}
`);
  const configuration = await loadConfiguration(moduleDirectory);
  const module = { name: 'module', address: '', source: './module', directory: moduleDirectory, configuration, children: [] };
  const component = (body) => block(`component "app" {
  source = "./module"
  ${body}
}`, 'component', 'app');

  const validDiagnostics = [];
  validateStackProviderBindings(component('providers = { aws = provider.aws.west }'), module, providers, validDiagnostics);
  assert.deepEqual(validDiagnostics, []);

  const cases = [
    [component(''), /Missing required provider configuration/],
    [component('providers = [provider.aws.west]'), /A static map expression is required/],
    [component('providers = { aws = "invalid" }'), /requires a configuration for provider/],
    [component('providers = { aws = provider.aws.missing }'), /undeclared provider configuration/],
    [component('providers = { aws = provider.other.west }'), /requires a configuration for provider/],
  ];
  for (const [candidate, expected] of cases) {
    const actual = [];
    validateStackProviderBindings(candidate, module, providers, actual);
    assert.match(actual.map((item) => item.summary + ' ' + item.detail).join('\n'), expected);
  }
});

test('discovers provider slots from resource, check, and component module blocks', async (t) => {
  const root = directory(t);
  const moduleDirectory = join(root, 'module');
  mkdirSync(moduleDirectory);
  writeFileSync(join(moduleDirectory, 'main.tf'), `
terraform {
  required_providers {
    aws = { source = "registry.terraform.io/hashicorp/aws" }
    widget = { source = "registry.terraform.io/example/widget" }
  }
}
resource "aws_instance" "regional" { provider = aws.east }
resource "aws_instance" "fallback" { provider = aws[0] }
resource "widget_item" "default" {}
data "widget_lookup" "default" {}
ephemeral "widget_token" "token" {}
action "widget_record" "record" {}
list "widget_items" "items" {}
check "health" {
  assert { condition = true error_message = "ready" }
  data "widget_lookup" "nested_default" {}
  data "widget_lookup" "nested_alias" { provider = "widget.west" }
  data "widget_lookup" { provider = widget[0] }
}
`);
  const configuration = await loadConfiguration(moduleDirectory);
  const module = { name: 'module', address: '', source: './module', directory: moduleDirectory, configuration, children: [] };
  const source = (localName) => configuration.files
    && (localName === 'aws' ? 'registry.terraform.io/hashicorp/aws' : 'registry.terraform.io/example/widget');
  const providerBlocks = blocks(`
provider "aws" "east" {}
provider "widget" "default" {}
provider "widget" "west" {}
`);
  const providers = stackProviders(providerBlocks, [
    { localName: 'aws', source: source('aws') },
    { localName: 'widget', source: source('widget') },
  ], []);
  const component = block(`component "app" {
  providers = {
    (widget) = provider.widget.default
    "widget.west" = (provider.widget.west)
    aws.east = provider.aws.east[0]
  }
}`, 'component', 'app');
  const diagnostics = [];
  validateStackProviderBindings(component, module, providers, diagnostics);
  assert.deepEqual(diagnostics, []);

  for (const reference of ['aws.east', 'provider.aws', 'provider[0].east',
    'provider.aws.east.extra', 'provider.aws.east.extra.more']) {
    const invalidReference = block(`component "app" {
  providers = {
    widget = provider.widget.default
    "widget.west" = provider.widget.west
    aws.east = ${reference}
  }
}`, 'component', 'app');
    const actual = [];
    validateStackProviderBindings(invalidReference, module, providers, actual);
    assert.equal(actual.filter((item) => item.summary === 'Invalid provider configuration').length, 1, reference);
  }

  const bareComponent = block('component {}', 'component', undefined);
  const bareDiagnostics = [];
  validateStackProviderBindings(bareComponent, module, providers, bareDiagnostics);
  assert.match(bareDiagnostics[0].detail, /component\. requires/);

  const emptyMap = block('component "app" { providers = {} }', 'component', 'app');
  const emptyMapDiagnostics = [];
  validateStackProviderBindings(emptyMap, module, providers, emptyMapDiagnostics);
  assert.equal(emptyMapDiagnostics[0].range.start.line, 1);
});

test('maps child module provider slots and inherits default child slots', async (t) => {
  const root = directory(t);
  const parentDirectory = join(root, 'parent');
  const childDirectory = join(parentDirectory, 'child');
  mkdirSync(childDirectory, { recursive: true });
  writeFileSync(join(childDirectory, 'main.tf'), `
terraform { required_providers { child = { source = "registry.terraform.io/example/child" } } }
resource "child_item" "default" {}
resource "child_item" "east" { provider = child.east }
`);
  writeFileSync(join(parentDirectory, 'main.tf'), `
resource "terraform_data" "built_in" {}
module "mapped" {
  source = "./child"
  providers = {
    child.east = parent.west
    0 = fallback.west
    child = true
  }
}
module "inherited" { source = "./child" providers = [] }
module "missing" { source = "./absent" }
`);
  const loadedParentConfiguration = await loadConfiguration(parentDirectory);
  const parentConfiguration = {
    ...loadedParentConfiguration,
    files: [...loadedParentConfiguration.files,
      { parseResult: parseHcl('unused = true\n') }, { filename: 'missing-parse-result.tf' }],
  };
  const childConfiguration = await loadConfiguration(childDirectory);
  const parent = {
    name: 'parent', address: '', source: './parent', directory: parentDirectory,
    configuration: parentConfiguration,
    children: [{ name: 'mapped', address: 'module.mapped', source: './child', directory: childDirectory,
      configuration: childConfiguration, children: [] },
    { name: 'inherited', address: 'module.inherited', source: './child', directory: childDirectory,
      configuration: childConfiguration, children: [] }],
  };
  const providers = stackProviders(blocks(`
provider "parent" "west" {}
provider "fallback" "west" {}
provider "child" "default" {}
provider "terraform" "default" {}
`), [
    { localName: 'parent', source: 'registry.terraform.io/example/child' },
    { localName: 'fallback', source: 'registry.terraform.io/hashicorp/fallback' },
    { localName: 'child', source: 'registry.terraform.io/example/child' },
    { localName: 'terraform', source: builtinTerraformProviderSource },
  ], []);
  const component = block(`component "app" {
  providers = {
    parent.west = provider.parent.west
    fallback.west = provider.fallback.west
    child = provider.child.default
    terraform = provider.terraform.default
  }
}`, 'component', 'app');
  const diagnostics = [];
  validateStackProviderBindings(component, parent, providers, diagnostics);
  assert.deepEqual(diagnostics, []);
});

test('parses stack lockfile shape, provider versions, constraints, and hashes', async (t) => {
  const root = directory(t);
  const read = async (source) => {
    writeFileSync(join(root, '.terraform.lock.hcl'), source);
    return readStackProviderLocks(root);
  };
  assert.deepEqual((await read('broken = [')).diagnostics.map((item) => item.summary), ['Expected closing bracket after tuple expression.']);
  assert.deepEqual((await read('version = "1.0.0"\n')).diagnostics.map((item) => item.summary), ['Unsupported argument']);
  assert.deepEqual((await read('module "sample" {}\n')).diagnostics.map((item) => item.summary), ['Unsupported block type']);
  assert.deepEqual((await read('provider {}\n')).diagnostics.map((item) => item.summary), ['Missing source_addr for provider']);
  assert.deepEqual((await read('provider "bad" { version = "1.0.0" }\n')).diagnostics.map((item) => item.summary), ['Invalid provider source address']);
  assert.deepEqual((await read(`provider "terraform.io/builtin/terraform" { version = "1.0.0" }`)).diagnostics.map((item) => item.summary), ['Invalid provider source address']);
  assert.deepEqual((await read(`provider "registry.terraform.io/hashicorp/demo" {}`)).diagnostics.map((item) => item.summary), ['Missing required argument']);
  assert.deepEqual((await read(`provider "registry.terraform.io/hashicorp/demo" { version = "v1.0.0" }`)).diagnostics.map((item) => item.summary), ['Invalid provider version number']);
  assert.deepEqual((await read(`provider "registry.terraform.io/hashicorp/demo" { version = 1 }`)).diagnostics.map((item) => item.summary), ['Invalid provider version number']);

  const comprehensive = await read(`
provider "registry.terraform.io/hashicorp/demo" {
  version = "1.0.0"
  constraints = var.version
  hashes = "h1:invalid"
  extra = true
  nested {}
}
provider "registry.terraform.io/hashicorp/demo" { version = "1.2.0" }
`);
  assert.deepEqual(comprehensive.diagnostics.map((item) => item.summary), [
    'Unsupported argument', 'Unsupported block type', 'Invalid provider version constraints',
    'Invalid provider hash string', 'Duplicate provider lock',
  ]);
  assert.equal(comprehensive.selections.get('registry.terraform.io/hashicorp/demo').version, '1.0.0');

  const invalidHashes = await read(`provider "registry.terraform.io/hashicorp/demo" {
  version = "1.0.0"
  hashes = ["bad", "h1:valid"]
}`);
  assert.deepEqual(invalidHashes.diagnostics.map((item) => item.summary), ['Invalid provider hash string']);
});

test('validates provider lock requirements and cached package availability', async (t) => {
  const root = directory(t);
  const source = 'registry.terraform.io/hashicorp/demo';
  const requirement = { localName: 'demo', source, constraints: '~> 2.0' };
  const missing = await validateStackProviderLocks(root, [requirement], new Map());
  assert.deepEqual(missing.map((item) => item.summary), ['Provider missing from lockfile']);

  const wrongVersion = await validateStackProviderLocks(root, [requirement], new Map([[source, {
    source, version: '1.0.0', hashes: [],
  }]]));
  assert.deepEqual(wrongVersion.map((item) => item.summary), ["Provider version doesn't match the lockfile"]);

  const invalidConstraints = await validateStackProviderLocks(root, [{ ...requirement, constraints: '>= 2.x' }], new Map([[source, {
    source, version: '2.0.0', hashes: [],
  }]]));
  assert.deepEqual(invalidConstraints.map((item) => item.summary), ['Invalid provider version constraints']);

  const unavailable = await validateStackProviderLocks(root, [], new Map([[source, {
    source, version: '1.0.0', hashes: [],
  }]]));
  assert.deepEqual(unavailable.map((item) => item.summary), ['Failed to validate stack configuration']);

  const builtin = await validateStackProviderLocks(root, [{ localName: 'terraform', source: builtinTerraformProviderSource }], new Map());
  assert.deepEqual(builtin, []);
});

test('validates built-in and unavailable stack provider configurations', async (t) => {
  const root = directory(t);
  const terraform = builtinTerraformProviderSource;
  const configBlocks = (source) => blocks(source).filter((item) => item.type === 'provider')
    .map((provider) => ({ source: terraform, block: provider }));

  const emptyDiagnostics = [];
  await validateStackProviderConfigurations([], {}, root, emptyDiagnostics);
  assert.deepEqual(emptyDiagnostics, []);

  const malformedLock = [];
  writeFileSync(join(root, '.terraform.lock.hcl'), 'provider "broken source" { version = "1.0.0" }\n');
  await validateStackProviderConfigurations(configBlocks(`provider "terraform" "default" {
  config {}
}`), {}, root, malformedLock);
  assert.deepEqual(malformedLock.map((item) => item.summary), ['Could not read provider selections']);

  writeFileSync(join(root, '.terraform.lock.hcl'), '');
  const builtIn = [];
  await validateStackProviderConfigurations(configBlocks(`
  provider "terraform" "valid" {
    config {}
  }
  provider "terraform" "missing" {
    config {
      unknown = "value"
    }
  }
  provider "terraform" "block" {
    config {
      unsupported {}
    }
  }
`), {}, root, builtIn);
  assert.deepEqual(builtIn.map((item) => item.summary), ['Unsupported argument', 'Unsupported block type']);

  const unavailable = [];
  await validateStackProviderConfigurations([{
    source: 'registry.terraform.io/example/demo',
    block: block(`provider "example" "default" {
      config {}
    }`, 'provider', 'example'),
  }], {}, root, unavailable);
  assert.deepEqual(unavailable.map((item) => item.summary), ['Could not load provider "registry.terraform.io/example/demo"']);
});

test('validates installed provider configuration and catches schema evaluation errors', async (t) => {
  const root = directory(t);
  const source = 'registry.terraform.io/example/nested';
  const version = '1.0.0';
  const operatingSystem = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const executable = 'terraform-provider-nested_v' + version + (platform() === 'win32' ? '.exe' : '');
  const executablePath = join(root, '.terraform', 'providers', source, version,
    operatingSystem + '_' + architecture, executable);
  mkdirSync(join(executablePath, '..'), { recursive: true });
  const fixture = fileURLToPath(new URL('./fixtures/nested-schema-provider.mjs', import.meta.url));
  writeFileSync(executablePath, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`, { mode: 0o755 });
  chmodSync(executablePath, 0o755);
  writeFileSync(join(root, '.terraform.lock.hcl'), `provider "${source}" { version = "${version}" }\n`);
  lockProviderFixture(root, source, version);

  const makeProvider = (config) => ({
    source,
    block: block(`provider "nested" "default" {
  config {
    ${config}
  }
}`, 'provider', 'nested'),
  });
  const valid = [];
  await validateStackProviderConfigurations([makeProvider('settings { plain = "ready" }')], {}, root, valid);
  assert.deepEqual(valid, []);

  const noConfig = [];
  const providerWithoutConfig = {
    source,
    block: block('provider "nested" "empty" {}', 'provider', 'nested'),
  };
  const originalConfigurationWarning = process.env.TF_NESTED_PROVIDER_CONFIG_WARNING;
  process.env.TF_NESTED_PROVIDER_CONFIG_WARNING = '1';
  try {
    await validateStackProviderConfigurations([providerWithoutConfig], {}, root, noConfig);
  } finally {
    if (originalConfigurationWarning === undefined) delete process.env.TF_NESTED_PROVIDER_CONFIG_WARNING;
    else process.env.TF_NESTED_PROVIDER_CONFIG_WARNING = originalConfigurationWarning;
  }
  assert.equal(noConfig[0].summary, 'Fixture provider configuration warning.');
  assert.equal(noConfig[0].range.start.line, 1);

  const configuredWarning = [];
  process.env.TF_NESTED_PROVIDER_CONFIG_WARNING = '1';
  try {
    await validateStackProviderConfigurations([makeProvider('settings { plain = "ready" }')], {}, root, configuredWarning);
  } finally {
    if (originalConfigurationWarning === undefined) delete process.env.TF_NESTED_PROVIDER_CONFIG_WARNING;
    else process.env.TF_NESTED_PROVIDER_CONFIG_WARNING = originalConfigurationWarning;
  }
  assert.equal(configuredWarning[0].summary, 'Fixture provider configuration warning.');
  assert.equal(configuredWarning[0].range.start.line, 2);

  const invalid = [];
  await validateStackProviderConfigurations([makeProvider('settings { unsupported = "value" }')], {}, root, invalid);
  assert.deepEqual(invalid.map((item) => item.summary), ['Provider configuration validation failed']);

  const noConfigFailure = [];
  const originalConfigurationError = process.env.TF_NESTED_PROVIDER_CONFIG_ERROR;
  process.env.TF_NESTED_PROVIDER_CONFIG_ERROR = '1';
  try {
    await validateStackProviderConfigurations([providerWithoutConfig], {}, root, noConfigFailure);
  } finally {
    if (originalConfigurationError === undefined) delete process.env.TF_NESTED_PROVIDER_CONFIG_ERROR;
    else process.env.TF_NESTED_PROVIDER_CONFIG_ERROR = originalConfigurationError;
  }
  assert.equal(noConfigFailure[0].summary, 'Provider configuration validation failed');
  assert.equal(noConfigFailure[0].range.start.line, 1);

  const nonError = [];
  const scope = new Proxy({}, { get() { throw 'fixture evaluation failure'; } });
  await validateStackProviderConfigurations([makeProvider('settings { plain = var.value }')], scope, root, nonError);
  assert.match(nonError[0].detail, /fixture evaluation failure/);

  const identitySource = 'registry.terraform.io/example/identity';
  const identityVersion = '1.0.0';
  const identityExecutable = 'terraform-provider-identity_v' + identityVersion + (platform() === 'win32' ? '.exe' : '');
  const identityPath = join(root, '.terraform', 'providers', identitySource, identityVersion,
    operatingSystem + '_' + architecture, identityExecutable);
  mkdirSync(join(identityPath, '..'), { recursive: true });
  const identityFixture = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));
  writeFileSync(identityPath, `#!/bin/sh\nexec '${process.execPath}' '${identityFixture}' "$@"\n`, { mode: 0o755 });
  chmodSync(identityPath, 0o755);
  writeFileSync(join(root, '.terraform.lock.hcl'), `provider "${source}" { version = "${version}" }
provider "${identitySource}" { version = "${identityVersion}" }
`);
  lockProviderFixture(root, source, version);
  lockProviderFixture(root, identitySource, identityVersion);
  const schemaError = [];
  const originalSchemaError = process.env.TF_IDENTITY_FIXTURE_SCHEMA_ERROR;
  process.env.TF_IDENTITY_FIXTURE_SCHEMA_ERROR = '1';
  try {
    await validateStackProviderConfigurations([{
      source: identitySource,
      block: block('provider "identity" "default" {}', 'provider', 'identity'),
    }], {}, root, schemaError);
  } finally {
    if (originalSchemaError === undefined) delete process.env.TF_IDENTITY_FIXTURE_SCHEMA_ERROR;
    else process.env.TF_IDENTITY_FIXTURE_SCHEMA_ERROR = originalSchemaError;
  }
  assert.equal(schemaError.length, 1);
  assert.equal(schemaError[0].summary, 'Fixture schema error.');
});
