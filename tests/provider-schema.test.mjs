import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import {
  collectProviderRequirements,
  configurationUsesBuiltinTerraformProvider,
  declaredProviderSources,
  normalizeProviderSource,
  parseLockedProviderSelections,
  providerSchemaRepresentation,
} from '../dist/providers/schema.js';

const typeBytes = (value) => Buffer.from(JSON.stringify(value));
const block = (attributes = [], blockTypes = []) => ({ attributes, block_types: blockTypes });
const configuration = (source) => {
  const parseResult = parseHcl(source);
  assert.deepEqual(parseResult.diagnostics, []);
  return { files: [{ parseResult }] };
};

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
  assert.throws(() => providerSchemaRepresentation({ provider: { version: Number.MAX_SAFE_INTEGER + 1, block: {} } }, 5, {}), /outside the safe range/);
});
