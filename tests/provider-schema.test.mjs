import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import {
  collectProviderRequirements,
  compareVersions,
  configurationUsesBuiltinTerraformProvider,
  declaredProviderSources,
  findInstalledProvider,
  findVerifiedInstalledProvider,
  hasProviderErrors,
  normalizeProviderSource,
  parseLockedProviderSelections,
  providersSchemaCommand,
  providerSchemaRepresentation,
  readLockedProviderSelections,
  reportProviderDiagnostics,
} from '../dist/providers/schema.js';
import { hashDirectory } from '../dist/providers/package-hash.js';

const typeBytes = (value) => Buffer.from(JSON.stringify(value));
const block = (attributes = [], blockTypes = []) => ({ attributes, block_types: blockTypes });
const configuration = (source) => {
  const parseResult = parseHcl(source);
  assert.deepEqual(parseResult.diagnostics, []);
  return { files: [{ parseResult }] };
};
const skip = process.platform === 'win32';

async function capture(stream, operation) {
  const originalWrite = stream.write;
  let output = '';
  stream.write = (chunk) => {
    output += String(chunk);
    return true;
  };
  try {
    return { result: await operation(), output };
  } finally {
    stream.write = originalWrite;
  }
}

async function withProviderEnvironment(directory, operation) {
  const priorDataDirectory = process.env.TF_DATA_DIR;
  const priorPluginCache = process.env.TF_PLUGIN_CACHE_DIR;
  process.env.TF_DATA_DIR = '.terraform';
  process.env.TF_PLUGIN_CACHE_DIR = join(directory, 'plugin-cache');
  try {
    return await operation();
  } finally {
    if (priorDataDirectory === undefined) delete process.env.TF_DATA_DIR;
    else process.env.TF_DATA_DIR = priorDataDirectory;
    if (priorPluginCache === undefined) delete process.env.TF_PLUGIN_CACHE_DIR;
    else process.env.TF_PLUGIN_CACHE_DIR = priorPluginCache;
  }
}

async function withEnvironment(values, operation) {
  const previous = new Map(Object.keys(values).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await operation();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function withOperatingSystem({ platformName, architecture, processPlatform }, operation) {
  const originalOsPlatform = os.platform;
  const originalOsArch = os.arch;
  const originalProcessPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  os.platform = () => platformName;
  os.arch = () => architecture;
  syncBuiltinESMExports();
  if (processPlatform) Object.defineProperty(process, 'platform', { ...originalProcessPlatform, value: processPlatform });
  try {
    return await operation();
  } finally {
    os.platform = originalOsPlatform;
    os.arch = originalOsArch;
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', originalProcessPlatform);
  }
}

test('collects provider requirements from declarations and used resource types', () => {
  const loaded = configuration(`terraform {
  required_providers = {
    custom = { source = "acme/custom", version = ">= 1.2" }
    random = "~> 3.0"
  }
}
provider "custom" {}
resource "aws_instance" "web" {}
data "dns_record" "example" {}
ephemeral "random_password" "secret" {}
action "shell_command" "run" {}
check "health" {
  data "http_test" "endpoint" {}
}
`);
  const requirements = collectProviderRequirements(loaded);
  assert.deepEqual(requirements, [
    { localName: 'custom', source: 'registry.terraform.io/acme/custom', constraints: '>= 1.2' },
    { localName: 'aws', source: 'registry.terraform.io/hashicorp/aws' },
    { localName: 'dns', source: 'registry.terraform.io/hashicorp/dns' },
    { localName: 'http', source: 'registry.terraform.io/hashicorp/http' },
    { localName: 'random', source: 'registry.terraform.io/hashicorp/random', constraints: '~> 3.0' },
    { localName: 'shell', source: 'registry.terraform.io/hashicorp/shell' },
  ]);
  const terraform = loaded.files[0].parseResult.body.items.find((item) => item.kind === 'block' && item.type === 'terraform');
  assert.deepEqual([...declaredProviderSources([terraform])], [
    ['custom', 'registry.terraform.io/acme/custom'],
    ['random', 'registry.terraform.io/hashicorp/random'],
  ]);
  assert.equal(configurationUsesBuiltinTerraformProvider(configuration('resource "terraform_data" "item" {}')), true);
  assert.equal(configurationUsesBuiltinTerraformProvider(configuration('data "terraform_remote_state" "remote" {}')), true);
  assert.equal(configurationUsesBuiltinTerraformProvider(configuration('resource "aws_instance" "web" {}')), false);
  assert.equal(configurationUsesBuiltinTerraformProvider({ files: [{}] }), false);
  assert.equal(normalizeProviderSource('example/demo'), 'registry.terraform.io/example/demo');
  assert.equal(normalizeProviderSource('registry.example.test/example/demo'), 'registry.example.test/example/demo');
  assert.throws(() => normalizeProviderSource('../demo'), /namespace and type/);
});

test('uses default provider sources for sparse and computed requirements', () => {
  const loaded = configuration(`terraform {
  required_providers {
    custom = {}
    random = var.constraint
  }
}
`);
  assert.deepEqual(collectProviderRequirements(loaded), [
    { localName: 'custom', source: 'registry.terraform.io/hashicorp/custom' },
    { localName: 'random', source: 'registry.terraform.io/hashicorp/random' },
  ]);

  const objectRequirement = configuration('terraform { required_providers = { custom = {} } }');
  const terraform = objectRequirement.files[0].parseResult.body.items[0];
  terraform.body.items[0].value.items[0].key = { kind: 'traversal', root: 'custom', steps: [] };
  assert.deepEqual(collectProviderRequirements(objectRequirement), [
    { localName: 'custom', source: 'registry.terraform.io/hashicorp/custom' },
  ]);
  assert.deepEqual(collectProviderRequirements({ files: [{}] }), []);
  assert.deepEqual(collectProviderRequirements(configuration('terraform_version = "1.0"')), []);
  assert.deepEqual(collectProviderRequirements(configuration('provider "ghost" {}')), [
    { localName: 'ghost', source: 'registry.terraform.io/hashicorp/ghost' },
  ]);
});

test('formats provider diagnostics and recognizes all error severities', async () => {
  const warning = await capture(process.stderr, async () => {
    reportProviderDiagnostics(undefined, 'example/demo');
    reportProviderDiagnostics([
      { severity: 'WARNING' },
      { severity: 'warning', summary: 'With detail', detail: 'Details' },
      {},
      { severity: 'INFO', summary: 'Skipped' },
    ], 'example/demo');
  });
  assert.equal(warning.output, [
    'Warning from provider example/demo: Provider schema warning\n',
    'Warning from provider example/demo: With detail: Details\n',
  ].join(''));
  assert.equal(hasProviderErrors(undefined), false);
  assert.equal(hasProviderErrors([]), false);
  assert.equal(hasProviderErrors([{ severity: 'warning' }]), false);
  assert.equal(hasProviderErrors([{ severity: 'info' }]), true);
  assert.equal(hasProviderErrors([{}]), true);
  assert.equal(hasProviderErrors([null]), true);
});

test('parses provider lock selections and validates malformed entries', () => {
  const selections = parseLockedProviderSelections(`provider "example/demo" {
  version = "1.2.3"
  constraints = "~> 1.2"
  hashes = ["h1:abc", "zh:def"]
}
`);
  assert.deepEqual(selections.get('registry.terraform.io/example/demo'), {
    source: 'registry.terraform.io/example/demo',
    version: '1.2.3',
    constraints: '~> 1.2',
    hashes: ['h1:abc', 'zh:def'],
  });
  assert.throws(() => parseLockedProviderSelections('provider "example/demo" { version = 1 }'), /no valid version/);
  assert.throws(() => parseLockedProviderSelections('provider "example/demo" {\n version = "1.0.0"\n constraints = 2\n}'), /invalid constraints/);
  assert.throws(() => parseLockedProviderSelections('provider "example/demo" {\n version = "1.0.0"\n hashes = "not a tuple"\n}'), /invalid hashes/);
  assert.throws(() => parseLockedProviderSelections('provider "example/demo" {\n version = "1.0.0"\n hashes = ["ok", 1]\n}'), /invalid hashes/);
  assert.throws(() => parseLockedProviderSelections('provider "example/demo" { version = "1.0.0"'), /Could not parse/);
  assert.throws(() => parseLockedProviderSelections(`provider "example/demo" { version = "1.0.0" }
provider "registry.terraform.io/example/demo" { version = "1.0.0" }
`), /more than one selection/);
  assert.deepEqual(parseLockedProviderSelections(`terraform { required_version = ">= 1.0" }
provider "example/demo" { version = "1.0.0" }
`).get('registry.terraform.io/example/demo')?.hashes, []);
});

test('propagates lock read failures other than a missing lock file', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-lock-read-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, '.terraform.lock.hcl'));
  await assert.rejects(readLockedProviderSelections(directory), /EISDIR|illegal operation on a directory/i);
});

test('represents provider protocol schemas, nested types and optional sections', () => {
  const nestedType = {
    nesting: 'list',
    attributes: [{ name: 'name', type: typeBytes('string') }],
  };
  const providerBlock = {
    description: 'Provider settings',
    description_kind: 'MARKDOWN',
    deprecation_message: 'Move to environment credentials.',
    deprecated: true,
    attributes: [
      { name: 'token', type: typeBytes('string'), required: true, sensitive: true, write_only: true,
        description: 'API token', description_kind: 'plain' },
      { name: 'targets', nested_type: nestedType, optional: true },
    ],
    block_types: [{ type_name: 'settings', nesting: 'single', block: block(), min_items: '1', max_items: 2 }],
  };
  const response = {
    provider: { version: '2', block: providerBlock },
    resource_schemas: { example_item: { version: 3, block: block([{ name: 'id', type: typeBytes('string'), computed: true }]) } },
    data_source_schemas: { example_lookup: { block: block() } },
    list_resource_schemas: { example_items: { block: block() } },
    ephemeral_resource_schemas: { example_session: { block: block() } },
    functions: {
      lookup: {
        summary: 'Looks up a value',
        description: 'Long description',
        description_kind: 'markdown',
        deprecation_message: 'Use a resource instead.',
        return: { type: typeBytes('string') },
        parameters: [{ name: 'key', type: typeBytes('string'), allow_null_value: true, description: 'Lookup key' }],
        variadic_parameter: { name: 'fallback', type: typeBytes('string') },
      },
    },
    action_schemas: { example_run: { schema: { block: block([{ name: 'command', type: typeBytes('string'), required: true }]) } } },
  };
  const identities = { identity_schemas: { example_item: { version: '4', identity_attributes: [
    { name: 'id', type: typeBytes('string'), required_for_import: true },
    { name: 'region', type: typeBytes('string'), optional_for_import: true, description: 'Provider region' },
  ] } } };
  const actual = providerSchemaRepresentation(response, 6, identities);
  assert.deepEqual(actual, {
    provider: { version: 2, block: {
      attributes: {
        token: { type: 'string', description: 'API token', description_kind: 'plain', required: true, sensitive: true, write_only: true },
        targets: { type: ['list', ['object', { name: 'string' }]], optional: true },
      },
      block_types: { settings: { nesting_mode: 'single', block: {}, min_items: 1, max_items: 2 } },
      description: 'Provider settings', description_kind: 'markdown',
      deprecation_message: 'Move to environment credentials.', deprecated: true,
    } },
    resource_schemas: { example_item: { version: 3, block: { attributes: { id: { type: 'string', computed: true } } } } },
    data_source_schemas: { example_lookup: { version: 0, block: {} } },
    list_resource_schemas: { example_items: { version: 0, block: {} } },
    ephemeral_resource_schemas: { example_session: { version: 0, block: {} } },
    functions: { lookup: {
      summary: 'Looks up a value', description: 'Long description', description_kind: 'markdown',
      deprecation_message: 'Use a resource instead.', return_type: 'string',
      parameters: [{ type: 'string', is_nullable: true, name: 'key', description: 'Lookup key' }],
      variadic_parameter: { type: 'string', name: 'fallback' },
    } },
    resource_identity_schemas: { example_item: { version: 4, attributes: {
      id: { type: 'string', required_for_import: true },
      region: { type: 'string', description: 'Provider region', optional_for_import: true },
    } } },
    action_schemas: { example_run: { block: { attributes: { command: { type: 'string', required: true } } } } },
  });
  const protocolFive = providerSchemaRepresentation(response, 5, {});
  assert.equal('ephemeral_resource_schemas' in protocolFive, false);
  assert.equal('resource_identity_schemas' in protocolFive, false);
  assert.throws(() => providerSchemaRepresentation({}, 6, {}), /no provider schema/);
  assert.throws(() => providerSchemaRepresentation({ provider: { block: {} }, resource_schemas: { bad: null } }, 6, {}), /invalid schema/);
  assert.throws(() => providerSchemaRepresentation({ provider: { block: { attributes: [{ name: 'bad' }] } } }, 5, {}), /no type constraint/);
  assert.throws(() => providerSchemaRepresentation({ provider: { block: { attributes: [
    { name: 'bad', type: Buffer.from('{') },
  ] } } }, 5, {}), /invalid type constraint/);
  assert.throws(() => providerSchemaRepresentation({ provider: { block: { attributes: [{}] } } }, 5, {}), /attribute has no name/);
  assert.throws(() => providerSchemaRepresentation({ provider: { block: { block_types: [{ nesting: 'single', block: {} }] } } }, 5, {}), /nested block has no name/);
  assert.throws(() => providerSchemaRepresentation({ provider: { version: Number.MAX_SAFE_INTEGER + 1, block: {} } }, 5, {}), /outside the safe range/);
  const singleNested = providerSchemaRepresentation({ provider: { block: { attributes: [{ name: 'settings', nested_type: {
    nesting: 'single', attributes: [{ name: 'region', type: typeBytes('string') }],
  } }] } } }, 5, {});
  assert.deepEqual(singleNested.provider.block.attributes.settings.type, ['object', { region: 'string' }]);
  assert.deepEqual(providerSchemaRepresentation({ provider: { block: { attributes: [
    { name: 'not_nested', nested_type: { attributes: {} } },
  ] } } }, 5, {}).provider.block.attributes.not_nested.type, ['object', {}]);
  assert.throws(() => providerSchemaRepresentation({ provider: { block: { attributes: [
    { name: 'nested', nested_type: { attributes: [{}] } },
  ] } } }, 5, {}), /nested attribute has no name/);
  assert.throws(() => providerSchemaRepresentation({ provider: { block: {} } }, 5, { identity_schemas: {
    invalid: { identity_attributes: [{ type: typeBytes('string') }] },
  } }), /identity attribute has no name/);
  assert.deepEqual(providerSchemaRepresentation({ provider: { block: {} } }, 5, { identity_schemas: {
    empty: { identity_attributes: 'not an array' },
  } }).resource_identity_schemas, { empty: { version: 0 } });
  assert.throws(() => providerSchemaRepresentation({ provider: { block: {} }, functions: {
    invalid: { parameters: [{ type: null }] },
  } }, 5, {}), /function schema has no type constraint/);
});

test('represents sparse schemas and nested protocol types', () => {
  const actual = providerSchemaRepresentation({
    provider: { block: {
      computed: true,
      attributes: [
        { name: 'encoded', type: new Uint8Array(typeBytes(['tuple', ['string']])) },
        { name: 'nested', nested_type: {
          nesting: 'map',
          attributes: [{ name: 'children', nested_type: { nesting: 'list', attributes: [] } }],
        } },
      ],
      block_types: [{ type_name: 'empty', nesting: 0, block: {}, min_items: 0, max_items: '0' }],
    } },
    resource_schemas: {},
    data_source_schemas: [],
    list_resource_schemas: null,
    ephemeral_resource_schemas: {},
    functions: {
      simple: { return: { type: new Uint8Array(typeBytes('bool')) }, parameters: [] },
      parameter: { parameters: [{ type: new Uint8Array(typeBytes('number')), allow_null_value: false, name: '', description: '' }] },
    },
    action_schemas: {},
  }, 6, {
    identity_schemas: {
      empty: { version: 0, identity_attributes: [] },
    },
  });

  assert.deepEqual(actual.provider, {
    version: 0,
    block: {
      attributes: {
        encoded: { type: ['tuple', ['string']] },
        nested: { type: ['map', ['object', { children: ['list', ['object', {}]] }]] },
      },
      block_types: { empty: { nesting_mode: 'single', block: {} } },
      computed: true,
    },
  });
  assert.deepEqual(actual.functions, {
    simple: { return_type: 'bool' },
    parameter: { parameters: [{ type: 'number' }] },
  });
  assert.deepEqual(actual.resource_identity_schemas, { empty: { version: 0 } });
  assert.equal('resource_schemas' in actual, false);
  assert.equal('data_source_schemas' in actual, false);
  assert.equal('list_resource_schemas' in actual, false);
  assert.equal('ephemeral_resource_schemas' in actual, false);
  assert.equal('action_schemas' in actual, false);
});

test('handles providers schema command options, diagnostics, and built-in schemas', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-providers-schema-command-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const noJson = await capture(process.stderr, () => providersSchemaCommand([
    '-chdir', directory,
    `-chdir=${directory}`,
    '-no-color',
    '-var', 'name=value',
    '-var-file', 'terraform.tfvars',
    '-var=other=value',
    '-var-file=other.tfvars',
  ]));
  assert.equal(noJson.result, 1);
  assert.match(noJson.output, /requires -json/);

  for (const args of [['-chdir'], ['-var'], ['-var-file'], ['-unknown']]) {
    const result = await capture(process.stderr, () => providersSchemaCommand(args));
    assert.equal(result.result, 1);
    assert.match(result.output, /Error reading provider schemas/);
  }

  const missingDirectory = await capture(process.stderr, () => providersSchemaCommand([
    '-json', '-chdir', join(directory, 'missing'),
  ]));
  assert.equal(missingDirectory.result, 1);
  assert.match(missingDirectory.output, /Error reading provider schemas/);

  writeFileSync(join(directory, 'main.tf'), 'resource "broken" {\n');
  const invalidConfiguration = await capture(process.stderr, () => providersSchemaCommand([
    '-json', '-chdir', directory,
  ]));
  assert.equal(invalidConfiguration.result, 1);
  assert.match(invalidConfiguration.output, /Expected/);

  writeFileSync(join(directory, 'main.tf'), 'terraform { required_providers { example = { source = "invalid" } } }\n');
  const detailedConfiguration = await capture(process.stderr, () => providersSchemaCommand([
    '-json', '-chdir', directory,
  ]));
  assert.equal(detailedConfiguration.result, 1);
  assert.match(detailedConfiguration.output, /Argument definition required:/);

  const nonError = new Proxy([], {
    get(target, property, receiver) {
      if (property === 'length') throw 'plain failure';
      return Reflect.get(target, property, receiver);
    },
  });
  const plainFailure = await capture(process.stderr, () => providersSchemaCommand(nonError));
  assert.equal(plainFailure.result, 1);
  assert.match(plainFailure.output, /plain failure/);

  writeFileSync(join(directory, 'main.tf'), 'resource "terraform_data" "item" { input = "value" }\n');
  const builtIn = await capture(process.stdout, () => providersSchemaCommand([
    '-json', `-chdir=${directory}`,
  ]));
  assert.equal(builtIn.result, 0);
  assert.ok(JSON.parse(builtIn.output).provider_schemas['terraform.io/builtin/terraform']);
});

test('reports a missing provider executable and ignores versions without a platform directory', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-schema-missing-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), `terraform {
  required_providers {
    example = { source = "example/demo" }
  }
}
`);
  const missing = await capture(process.stderr, () => providersSchemaCommand(['-json', '-chdir', directory]));
  assert.equal(missing.result, 1);
  assert.match(missing.output, /no installed executable/);

  const source = 'registry.terraform.io/example/demo';
  const providerRoot = join(directory, '.terraform', 'providers', ...source.split('/'));
  mkdirSync(join(providerRoot, '1.0.0'), { recursive: true });
  await withProviderEnvironment(directory, async () => {
    assert.equal(await findInstalledProvider(directory, source), undefined);
  });
});

test('verifies installed providers against lock versions and package hashes', { skip }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-lock-verify-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = 'registry.terraform.io/example/demo';
  const osName = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const platformRoot = join(directory, '.terraform', 'providers', ...source.split('/'), '1.0.0', `${osName}_${architecture}`);
  mkdirSync(platformRoot, { recursive: true });
  writeFileSync(join(platformRoot, `terraform-provider-demo_v1.0.0${osName === 'windows' ? '.exe' : ''}`), 'provider', { mode: 0o755 });
  const lockFile = join(directory, '.terraform.lock.hcl');
  const writeLock = (version, hashes = []) => writeFileSync(lockFile, `provider "example/demo" {
  version = "${version}"
  hashes = [${hashes.map((hash) => JSON.stringify(hash)).join(', ')}]
}
`);

  await withProviderEnvironment(directory, async () => {
    await assert.rejects(findVerifiedInstalledProvider(directory, source), /no dependency lock entry/);
    writeLock('2.0.0');
    assert.equal(await findVerifiedInstalledProvider(directory, source), undefined);
    await assert.rejects(findVerifiedInstalledProvider(directory, source, '3.0.0'), /is locked to 2.0.0/);
    writeLock('1.0.0', ['h1:wrong']);
    await assert.rejects(findVerifiedInstalledProvider(directory, source), /does not match .terraform.lock.hcl/);
    const hash = await hashDirectory(platformRoot);
    writeLock('1.0.0', [`h1:${hash}`]);
    assert.equal((await findVerifiedInstalledProvider(directory, source, '1.0.0'))?.version, '1.0.0');
  });
});

test('discovers installed provider versions and respects lock selections', { skip }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-installed-provider-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const osName = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const platformDirectory = `${osName}_${architecture}`;
  const source = 'registry.terraform.io/example/demo';
  const providerRoot = join(directory, '.terraform', 'providers', ...source.split('/'));
  const addProvider = (version, options = {}) => {
    const versionRoot = join(providerRoot, version);
    const target = join(versionRoot, platformDirectory);
    mkdirSync(target, { recursive: true });
    if (options.archiveOnly) {
      writeFileSync(join(target, 'terraform-provider-demo_v1.0.0.zip.sha256'), 'hash');
      return target;
    }
    writeFileSync(join(target, `terraform-provider-demo_v${version}`), 'provider', {
      mode: options.executable === false ? 0o644 : 0o755,
    });
    return target;
  };

  await withProviderEnvironment(directory, async () => {
    addProvider('1.1.0-rc1');
    addProvider('1.5.0-alpha');
    addProvider('1.5.0-beta');
    addProvider('1.1.0');
    addProvider('1.2.0');
    addProvider('1.2.1');
    addProvider('1.10.0');
    addProvider('1.10.0-rc1');
    addProvider('1.10.0-rc2');
    addProvider('1.3.0', { executable: false });
    addProvider('1.4.0', { archiveOnly: true });
    const externalVersion = join(directory, 'external-version');
    const externalPlatform = join(externalVersion, platformDirectory);
    mkdirSync(externalPlatform, { recursive: true });
    writeFileSync(join(externalPlatform, 'terraform-provider-demo_v1.9.0'), 'provider', { mode: 0o755 });
    symlinkSync(externalVersion, join(providerRoot, '1.9.0'), 'dir');
    symlinkSync(join(directory, 'missing-version'), join(providerRoot, '1.8.0'), 'dir');
    writeFileSync(join(directory, 'version-file'), 'not a directory');
    symlinkSync(join(directory, 'version-file'), join(providerRoot, '1.6.0'), 'dir');
    writeFileSync(join(providerRoot, '1.7.0'), 'not a directory');
    symlinkSync('missing-provider-binary', join(providerRoot, '1.10.0', platformDirectory,
      'terraform-provider-demo_vmissing'), 'file');

    const selected = await findInstalledProvider(directory, source);
    assert.equal(selected?.version, '1.10.0');
    assert.equal((await findInstalledProvider(directory, source, '1.9.0'))?.version, '1.9.0');
    assert.equal(await findInstalledProvider(directory, source, '9.9.9'), undefined);
    addProvider('invalid-a');
    addProvider('invalid-b');
    assert.equal((await findInstalledProvider(directory, source, 'invalid-a'))?.version, 'invalid-a');
    assert.equal((await findInstalledProvider(directory, source))?.version, 'invalid-b');
  });
});

test('orders a stable provider release above its prerelease', { skip }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-prerelease-order-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = 'registry.terraform.io/example/demo';
  const osName = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const providerRoot = join(directory, '.terraform', 'providers', ...source.split('/'));
  for (const version of ['1.0.0-rc1', '1.0.0']) {
    const platformRoot = join(providerRoot, version, `${osName}_${architecture}`);
    mkdirSync(platformRoot, { recursive: true });
    writeFileSync(join(platformRoot, `terraform-provider-demo_v${version}`), 'provider', { mode: 0o755 });
  }
  await withProviderEnvironment(directory, async () => {
    assert.equal((await findInstalledProvider(directory, source))?.version, '1.0.0');
  });
  assert.equal(compareVersions('1.0.0-rc1', '1.0.0'), -1);
  assert.equal(compareVersions('1.0.0', '1.0.0-rc1'), 1);
});

test('maps provider platform and architecture names and filters Windows executables', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-platform-map-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = 'registry.terraform.io/example/demo';
  const providerRoot = join(directory, '.terraform', 'providers', ...source.split('/'));
  const windowsPlatform = join(providerRoot, '1.0.0', 'windows_386');
  mkdirSync(windowsPlatform, { recursive: true });
  writeFileSync(join(windowsPlatform, 'terraform-provider-demo_v1.0.0'), 'ignored', { mode: 0o755 });
  writeFileSync(join(windowsPlatform, 'terraform-provider-demo_v1.0.0.exe'), 'provider', { mode: 0o644 });

  await withEnvironment({ TF_DATA_DIR: '.terraform', TF_PLUGIN_CACHE_DIR: undefined }, async () => {
    await withOperatingSystem({ platformName: 'win32', architecture: 'ia32', processPlatform: 'win32' }, async () => {
      assert.match((await findInstalledProvider(directory, source))?.executable ?? '', /\.exe$/);
    });
    const darwinPlatform = join(providerRoot, '2.0.0', 'darwin_arm64');
    mkdirSync(darwinPlatform, { recursive: true });
    writeFileSync(join(darwinPlatform, 'terraform-provider-demo_v2.0.0'), 'provider', { mode: 0o755 });
    await withOperatingSystem({ platformName: 'darwin', architecture: 'arm64', processPlatform: 'linux' }, async () => {
      assert.equal((await findInstalledProvider(directory, source))?.version, '2.0.0');
    });
  });
});

test('reports provider package symlink loops during discovery', { skip }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-symlink-loop-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = 'registry.terraform.io/example/demo';
  const providerRoot = join(directory, '.terraform', 'providers', ...source.split('/'));
  mkdirSync(providerRoot, { recursive: true });
  symlinkSync('loop', join(providerRoot, 'loop'), 'dir');
  await withProviderEnvironment(directory, async () => {
    await assert.rejects(findInstalledProvider(directory, source), /symbolic link|too many/i);
  });
});

test('reports provider executable symlink loops during discovery', { skip }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-binary-symlink-loop-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = 'registry.terraform.io/example/demo';
  const osName = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const platformRoot = join(directory, '.terraform', 'providers', ...source.split('/'), '1.0.0', `${osName}_${architecture}`);
  mkdirSync(platformRoot, { recursive: true });
  const executable = join(platformRoot, 'terraform-provider-demo_loop');
  symlinkSync(executable, executable, 'file');
  await withProviderEnvironment(directory, async () => {
    await assert.rejects(findInstalledProvider(directory, source), /symbolic link|too many/i);
  });
});

test('reads installed provider schemas and reports provider warnings and errors', { skip }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-schema-plugin-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const osName = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const pluginDirectory = join(directory, '.terraform', 'providers', 'registry.terraform.io', 'example', 'example', '0.1.0', `${osName}_${architecture}`);
  mkdirSync(pluginDirectory, { recursive: true });
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  const pluginExecutable = join(pluginDirectory, `terraform-provider-example_v0.1.0${osName === 'windows' ? '.exe' : ''}`);
  writeFileSync(pluginExecutable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url)))} "$@"\n`, { mode: 0o755 });
  lockProviderFixture(directory);
  writeFileSync(join(directory, 'main.tf'), `terraform {
  required_providers {
    example = { source = "example/example", version = "0.1.0" }
  }
}
resource "example_item" "item" { name = "one" }
`);

  await withProviderEnvironment(directory, async () => {
    const warning = await withEnvironment({ TF_IDENTITY_FIXTURE_SCHEMA_WARNING: '1' }, () => capture(
      process.stderr,
      () => capture(process.stdout, () => providersSchemaCommand(['-json', '-chdir', directory])),
    ));
    assert.equal(warning.result.result, 0);
    assert.match(warning.result.output, /example_item/);
    assert.match(warning.output, /Warning from provider/);
    const sparseWarnings = await withEnvironment({
      TF_IDENTITY_FIXTURE_SCHEMA_SPARSE_WARNING: '1',
      TF_IDENTITY_FIXTURE_IDENTITY_SCHEMA_SPARSE_WARNING: '1',
    }, () => capture(process.stderr, () => capture(
      process.stdout,
      () => providersSchemaCommand(['-json', '-chdir', directory]),
    )));
    assert.equal(sparseWarnings.result.result, 0);
    assert.equal((sparseWarnings.output.match(/Warning from provider/g) ?? []).length, 2);
    const withoutIdentityRpc = await withEnvironment({ TF_IDENTITY_FIXTURE_IDENTITY_RPC_UNIMPLEMENTED: '1' }, () => capture(
      process.stdout,
      () => providersSchemaCommand(['-json', '-chdir', directory]),
    ));
    assert.equal(withoutIdentityRpc.result, 0);
    assert.equal(JSON.parse(withoutIdentityRpc.output).provider_schemas['registry.terraform.io/example/example']
      .resource_identity_schemas, undefined);
    const withoutIdentityRpcMessage = await withEnvironment({
      TF_IDENTITY_FIXTURE_IDENTITY_RPC_UNIMPLEMENTED_MESSAGE: '1',
    }, () => capture(process.stderr, () => capture(
      process.stdout,
      () => providersSchemaCommand(['-json', '-chdir', directory]),
    )));
    assert.equal(withoutIdentityRpcMessage.result.result, 0);
    assert.equal(JSON.parse(withoutIdentityRpcMessage.result.output).provider_schemas['registry.terraform.io/example/example']
      .resource_identity_schemas, undefined);
    const invalid = await withEnvironment({ TF_IDENTITY_FIXTURE_SCHEMA_ERROR: '1' }, () => capture(
      process.stderr,
      () => providersSchemaCommand(['-json', '-chdir', directory]),
    ));
    assert.equal(invalid.result, 1);
    assert.match(invalid.output, /returned an error while loading its schema/);
    const invalidIdentity = await withEnvironment({ TF_IDENTITY_FIXTURE_IDENTITY_SCHEMA_ERROR: '1' }, () => capture(
      process.stderr,
      () => providersSchemaCommand(['-json', '-chdir', directory]),
    ));
    assert.equal(invalidIdentity.result, 1);
    assert.match(invalidIdentity.output, /error while loading identity schemas/);
  });
});
