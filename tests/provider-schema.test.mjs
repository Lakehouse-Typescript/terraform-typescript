import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import {
  collectProviderRequirements,
  configurationUsesBuiltinTerraformProvider,
  declaredProviderSources,
  findInstalledProvider,
  normalizeProviderSource,
  parseLockedProviderSelections,
  providersSchemaCommand,
  providerSchemaRepresentation,
} from '../dist/providers/schema.js';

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
  assert.equal(normalizeProviderSource('example/demo'), 'registry.terraform.io/example/demo');
  assert.equal(normalizeProviderSource('registry.example.test/example/demo'), 'registry.example.test/example/demo');
  assert.throws(() => normalizeProviderSource('../demo'), /namespace and type/);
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
  assert.throws(() => parseLockedProviderSelections('provider "example/demo" {\n version = "1.0.0"\n hashes = ["ok", 1]\n}'), /invalid hashes/);
  assert.throws(() => parseLockedProviderSelections('provider "example/demo" { version = "1.0.0"'), /Could not parse/);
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
  assert.throws(() => providerSchemaRepresentation({ provider: { version: Number.MAX_SAFE_INTEGER + 1, block: {} } }, 5, {}), /outside the safe range/);
  const singleNested = providerSchemaRepresentation({ provider: { block: { attributes: [{ name: 'settings', nested_type: {
    nesting: 'single', attributes: [{ name: 'region', type: typeBytes('string') }],
  } }] } } }, 5, {});
  assert.deepEqual(singleNested.provider.block.attributes.settings.type, ['object', { region: 'string' }]);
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

  writeFileSync(join(directory, 'main.tf'), 'resource "terraform_data" "item" { input = "value" }\n');
  const builtIn = await capture(process.stdout, () => providersSchemaCommand([
    '-json', `-chdir=${directory}`,
  ]));
  assert.equal(builtIn.result, 0);
  assert.ok(JSON.parse(builtIn.output).provider_schemas['terraform.io/builtin/terraform']);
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
    addProvider('1.1.0');
    addProvider('1.2.0');
    addProvider('1.10.0');
    addProvider('1.3.0', { executable: false });
    addProvider('1.4.0', { archiveOnly: true });
    const externalVersion = join(directory, 'external-version');
    const externalPlatform = join(externalVersion, platformDirectory);
    mkdirSync(externalPlatform, { recursive: true });
    writeFileSync(join(externalPlatform, 'terraform-provider-demo_v1.9.0'), 'provider', { mode: 0o755 });
    symlinkSync(externalVersion, join(providerRoot, '1.9.0'), 'dir');
    symlinkSync(join(directory, 'missing-version'), join(providerRoot, '1.8.0'), 'dir');
    writeFileSync(join(providerRoot, '1.7.0'), 'not a directory');

    const selected = await findInstalledProvider(directory, source);
    assert.equal(selected?.version, '1.10.0');
    assert.equal((await findInstalledProvider(directory, source, '1.9.0'))?.version, '1.9.0');
    assert.equal(await findInstalledProvider(directory, source, '9.9.9'), undefined);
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
    const invalid = await withEnvironment({ TF_IDENTITY_FIXTURE_SCHEMA_ERROR: '1' }, () => capture(
      process.stderr,
      () => providersSchemaCommand(['-json', '-chdir', directory]),
    ));
    assert.equal(invalid.result, 1);
    assert.match(invalid.output, /returned an error while loading its schema/);
  });
});
