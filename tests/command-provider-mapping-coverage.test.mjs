import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { createTestExecutionPlan } from '../dist/commands/planning.js';
import { parseHcl } from '../dist/hcl/parser.js';
import { providerMockKey } from '../dist/operations/provider-mocks.js';
import { localStateLocation } from '../dist/state/local-backend.js';

const providerSource = `terraform {
  required_providers {
    example = { source = "acme/example" }
  }
}
`;

function mapping(t, configuration = {}, testConfiguration = {}) {
  const parsed = parseHcl('provider "example" {}', 'mapping.tf');
  return {
    configuration: { localName: 'example', ...configuration },
    testConfiguration: { localName: 'example', ...testConfiguration },
    range: parsed.body.items[0].range,
  };
}

async function plan(t, source, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-command-provider-mapping-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), source);
  const configuration = await loadConfiguration(directory, { checkCoreVersion: true });
  assert.deepEqual(configuration.diagnostics, []);
  const location = localStateLocation(directory, configuration, 'default');
  return createTestExecutionPlan(directory, location, new Map(), false, { refresh: false, ...options });
}

test('rejects duplicate provider mappings and mismatched provider sources', async (t) => {
  const duplicate = mapping(t, { alias: 'west' });
  await assert.rejects(plan(t, providerSource, { providerMappings: [duplicate, duplicate] }), /mapped more than once/);

  const mismatched = mapping(t, { alias: 'west' }, { localName: 'other' });
  await assert.rejects(plan(t, providerSource, { providerMappings: [mismatched] }), /requires "registry\.terraform\.io\/acme\/example".*supplies "registry\.terraform\.io\/hashicorp\/other"/);
});

test('requires an aliased target and accepts a mocked target with an empty configuration', async (t) => {
  const missing = mapping(t, { alias: 'west' }, { alias: 'missing' });
  await assert.rejects(plan(t, providerSource, { providerMappings: [missing] }), /is not declared in this test file or configuration/);

  const mocked = mapping(t, { alias: 'west' }, { alias: 'mock' });
  const mockProviders = new Map([[providerMockKey('example', 'mock'), {
    overrideDuring: 'apply', resources: new Map(), dataSources: new Map(),
  }]]);
  const result = await plan(t, providerSource, { providerMappings: [mocked], mockProviders });
  assert.ok(result);
  assert.deepEqual(result.changes, []);
});

test('remaps a test provider block to the configured alias', async (t) => {
  const parsed = parseHcl(`provider "example" {
  alias = "mock"
  region = "test"
}`, 'providers.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const testProviderBlocks = parsed.body.items.filter((item) => item.kind === 'block' && item.type === 'provider');
  const remapped = mapping(t, { alias: 'west' }, { alias: 'mock' });
  const result = await plan(t, providerSource, { providerBlocks: testProviderBlocks, providerMappings: [remapped] });
  assert.ok(result);
  assert.deepEqual(result.changes, []);
});

test('rejects non-literal aliases in configured provider blocks', async (t) => {
  await assert.rejects(
    plan(t, `${providerSource}\nvariable "alias" { type = string }\nprovider "example" { alias = var.alias }\n`, { providerBlocks: [] }),
    /alias must be a string literal/,
  );
});
