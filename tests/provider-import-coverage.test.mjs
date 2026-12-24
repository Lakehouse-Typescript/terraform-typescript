import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { importProviderResourceState } from '../dist/operations/provider-apply.js';
import { parseStateFile } from '../dist/state/statefile.js';
import { objectValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';

const source = 'registry.terraform.io/example/example';
const fixture = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));
const protocol5Fixture = fileURLToPath(new URL('./fixtures/protocol5-import-provider.mjs', import.meta.url));
const emptyObjectType = { kind: 'object', attributes: new Map() };
const emptyProviderConfig = Buffer.from(encodeDynamicValue(objectValue(new Map()), emptyObjectType).msgpack).toString('base64');
const knownIdentity = objectValue(new Map([['id', stringValue('id-one')]]));
const unknownIdentity = unknownValue(knownIdentity.type);

function state(resources = []) {
  const parsed = parseStateFile(JSON.stringify({
    version: 4, terraform_version: '1.9.0', serial: 0, lineage: 'lineage', outputs: {}, resources,
  }));
  assert.ok(parsed.state, parsed.diagnostics.map((item) => item.summary).join('\n'));
  return parsed.state;
}

function operation(overrides = {}) {
  return {
    source,
    provider_version: '0.1.0',
    protocol_version: 6,
    provider_local_name: 'example',
    provider_config: emptyProviderConfig,
    provider_config_explicit: true,
    type_name: 'example_item',
    resource_name: 'item',
    schema_version: 0,
    resource_config: '',
    prior_state: '',
    planned_state: '',
    prior_private: '',
    planned_private: '',
    dependencies: [],
    ...overrides,
  };
}

async function withEnvironment(values, callback) {
  const previous = new Map(Object.keys(values).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await callback();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test('covers provider resource import replies and state outcomes', { skip: process.platform === 'win32' }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-import-coverage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const os = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const providerDirectory = join(directory, '.terraform', 'providers', ...source.split('/'), '0.1.0', `${os}_${architecture}`);
  mkdirSync(providerDirectory, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  writeFileSync(join(providerDirectory, 'terraform-provider-example_v0.1.0'),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(fixture)}' "$@"\n`, { mode: 0o755 });
  const protocol5Directory = join(directory, '.terraform', 'providers', ...source.split('/'), '0.2.0', `${os}_${architecture}`);
  mkdirSync(protocol5Directory, { recursive: true });
  writeFileSync(join(protocol5Directory, 'terraform-provider-example_v0.2.0'),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(protocol5Fixture)}' "$@"\n`, { mode: 0o755 });

  lockProviderFixture(directory, source);
  const invoke = (mode = 'success', overrides = {}, environment = {}) => withEnvironment({
    TF_DATA_DIR: '.terraform',
    TF_IDENTITY_FIXTURE_IMPORT_MODE: mode === 'success' ? undefined : mode,
    TF_IDENTITY_FIXTURE_SCHEMA_ERROR: undefined,
    TF_IDENTITY_FIXTURE_VERSION: undefined,
    TF_IDENTITY_FIXTURE_OMIT_ITEM: undefined,
    TF_IDENTITY_FIXTURE_OMIT_ITEM_IDENTITY: undefined,
    TF_IDENTITY_FIXTURE_IDENTITY_RPC_UNIMPLEMENTED: undefined,
    TF_IDENTITY_FIXTURE_IDENTITY_RPC_ERROR: undefined,
    TF_IDENTITY_FIXTURE_IDENTITY_SCHEMA_ERROR: undefined,
    TF_IDENTITY_FIXTURE_PROVIDER_VALIDATION_ERROR: undefined,
    TF_IDENTITY_FIXTURE_PROVIDER_CONFIGURATION_ERROR: undefined,
    TF_IDENTITY_FIXTURE_WRITE_ONLY_SCHEMA: undefined,
    TF_IDENTITY_FIXTURE_NESTED_WRITE_ONLY_SCHEMA: undefined,
    TF_IDENTITY_FIXTURE_GENERATE_CONFIG: undefined,
    TF_IDENTITY_FIXTURE_IMPORT_NO_IDENTITY: undefined,
    TF_IDENTITY_FIXTURE_READ_NO_IDENTITY: undefined,
    ...environment,
  }, () => importProviderResourceState(
    directory, operation(overrides.operation), overrides.identifier ?? 'id-one', overrides.state ?? state(),
    overrides.generateConfig ?? false,
  ));
  const rejects = async (mode, pattern, overrides = {}, environment = {}) => {
    await assert.rejects(invoke(mode, overrides, environment), pattern);
  };

  const imported = await invoke();
  assert.deepEqual(imported.addresses, ['example_item.item']);
  assert.equal(JSON.parse(imported.source).resources[0].instances[0].private,
    Buffer.from('import-private').toString('base64'));

  const identityImported = await invoke('success', {
    identifier: { identity: knownIdentity },
  });
  assert.equal(identityImported.addresses[0], 'example_item.item');
  assert.equal(identityImported.importIdentity.state, 'known');

  const multiple = await invoke('import-multiple');
  assert.deepEqual(multiple.addresses, ['example_item.item', 'example_item.item-1', 'example_renamed.item']);
  const jsonValues = await invoke('import-json-state', { identifier: 'id-json' });
  assert.deepEqual(jsonValues.addresses, ['example_item.item']);
  const jsonRefresh = await invoke('read-json', { identifier: 'id-json' });
  assert.deepEqual(jsonRefresh.addresses, ['example_item.item']);
  const noPrivate = await invoke('import-empty-private');
  assert.equal(noPrivate.source.includes('"private"'), false);
  const noIdentity = await invoke('read-no-identity');
  assert.deepEqual(noIdentity.addresses, ['example_item.item']);
  const importWithoutIdentity = await invoke('import-no-identity');
  assert.deepEqual(importWithoutIdentity.addresses, ['example_item.item']);
  const emptyIdentity = await invoke('import-empty-identity');
  assert.deepEqual(emptyIdentity.addresses, ['example_item.item']);
  const unimplementedIdentityRpc = await invoke('success', {}, {
    TF_IDENTITY_FIXTURE_IDENTITY_RPC_UNIMPLEMENTED: '1',
    TF_IDENTITY_FIXTURE_IMPORT_NO_IDENTITY: '1',
    TF_IDENTITY_FIXTURE_READ_NO_IDENTITY: '1',
  });
  assert.deepEqual(unimplementedIdentityRpc.addresses, ['example_item.item']);

  await rejects('success', /started protocol 6, but import requires 5/u, { operation: { protocol_version: 5 } });
  await withEnvironment({ TF_DATA_DIR: '.terraform' }, async () => {
    lockProviderFixture(directory, source, '0.2.0');
    await assert.rejects(importProviderResourceState(directory, operation({
      provider_version: '0.2.0', protocol_version: 5,
    }), { identity: knownIdentity }, state()), /uses protocol 5; identity imports require protocol 6/u);
    lockProviderFixture(directory, source);
  });
  await assert.rejects(importProviderResourceState(join(directory, 'missing-provider-directory'), operation(), 'id-one', state()),
    /is not installed for this platform/u);
  await rejects('success', /Provider configuration for .* is invalid/u, { operation: { provider_config: '' } });
  await rejects('success', /Fixture schema error/u, {}, { TF_IDENTITY_FIXTURE_SCHEMA_ERROR: '1' });
  await rejects('success', /identity schemas failed/u, {}, { TF_IDENTITY_FIXTURE_IDENTITY_RPC_ERROR: '1' });
  await rejects('success', /Fixture identity schema error/u, {}, { TF_IDENTITY_FIXTURE_IDENTITY_SCHEMA_ERROR: '1' });
  await rejects('success', /does not define resource "example_item"/u, {}, { TF_IDENTITY_FIXTURE_OMIT_ITEM: '1' });
  await rejects('success', /schema for example_item is version 1/u, {}, { TF_IDENTITY_FIXTURE_VERSION: '1' });
  await rejects('success', /Provider configuration rejected by fixture/u, {}, { TF_IDENTITY_FIXTURE_PROVIDER_VALIDATION_ERROR: '1' });
  await rejects('success', /Provider configuration failed in fixture/u, {}, { TF_IDENTITY_FIXTURE_PROVIDER_CONFIGURATION_ERROR: '1' });
  const skipsProviderValidation = await invoke('success', { operation: { provider_config_explicit: false } }, {
    TF_IDENTITY_FIXTURE_PROVIDER_VALIDATION_ERROR: '1',
  });
  assert.deepEqual(skipsProviderValidation.addresses, ['example_item.item']);

  await rejects('success', /unknown value/u, { identifier: { identity: unknownIdentity } });
  await rejects('success', /does not define an identity schema/u, {
    identifier: { identity: knownIdentity },
  }, { TF_IDENTITY_FIXTURE_OMIT_ITEM_IDENTITY: '1' });
  await rejects('success', /unknown value.*import identity\.id/u, {
    identifier: { identity: objectValue(new Map([['id', unknownValue(stringType)]])) },
  });
  await rejects('success', /convert/u, {
    identifier: { identity: stringValue('invalid-shape') },
  });
  await rejects('success', /without defining its identity schema/u, {}, { TF_IDENTITY_FIXTURE_OMIT_ITEM_IDENTITY: '1' });
  await rejects('success', /returned no identity while importing/u, {
    identifier: { identity: knownIdentity },
  }, { TF_IDENTITY_FIXTURE_IMPORT_MODE: 'import-no-identity' });

  await rejects('import-diagnostic', /Fixture import failed/u);
  await rejects('import-deferred', /deferred importing/u);
  await rejects('import-empty', /returned no imported resources/u);
  await rejects('import-missing-type', /no type name/u);
  await rejects('import-unknown-type', /does not define/u);
  await rejects('import-missing-state', /returned no state/u);
  await rejects('import-null-state', /no usable state/u);
  await rejects('import-unknown-state', /no usable state/u);
  await rejects('import-unknown-identity', /incomplete identity data/u);
  await rejects('import-null-identity', /incomplete identity data/u);
  await rejects('success', /Resource already managed by Terraform/u, {
    state: state([{
      mode: 'managed', type: 'example_item', name: 'item',
      provider: 'provider["registry.terraform.io/example/example"]',
      instances: [{ schema_version: 0, attributes: { id: 'id-one', name: 'one' } }],
    }]),
  });
  await rejects('import-write-only-state', /write-only attribute/u, {}, { TF_IDENTITY_FIXTURE_WRITE_ONLY_SCHEMA: '1' });
  const nestedWriteOnlyCases = [
    ['single-attribute', 'nested_single.secret'],
    ['list-attribute', 'nested_list[0].secret'],
    ['set-attribute', 'nested_set[0].secret'],
    ['map-attribute', 'nested_map.west.secret'],
    ['single-block', 'block_single.secret'],
    ['group-block', 'block_group.secret'],
    ['list-block', 'block_list[0].secret'],
    ['set-block', 'block_set[0].secret'],
    ['map-block', 'block_map.west.secret'],
  ];
  for (const [suffix, path] of nestedWriteOnlyCases) {
    let failure;
    try {
      await invoke('import-nested-write-only-' + suffix, {}, { TF_IDENTITY_FIXTURE_NESTED_WRITE_ONLY_SCHEMA: '1' });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof Error, 'expected nested write-only validation for ' + suffix);
    assert.ok(failure.message.includes('write-only attribute example_item.item.' + path), failure.message);
  }

  await rejects('read-diagnostic', /Fixture read failed/u);
  await rejects('read-deferred', /deferred reading/u);
  await rejects('read-missing-state', /no refreshed state/u);
  await rejects('read-null-state', /non-existent remote object/u);
  await rejects('read-unknown-state', /unknown state while refreshing/u);
  await rejects('read-unknown-attribute', /unknown value.*\.id/u);
  await rejects('read-unknown-identity', /incomplete identity data/u);
  await rejects('read-null-identity', /incomplete identity data/u);

  const generated = await invoke('success', { generateConfig: true }, { TF_IDENTITY_FIXTURE_GENERATE_CONFIG: '1' });
  assert.equal(generated.generatedConfig.state, 'known');
  const generatedMultiple = await invoke('import-multiple', { generateConfig: true }, {
    TF_IDENTITY_FIXTURE_GENERATE_CONFIG: '1',
  });
  assert.equal(generatedMultiple.generatedConfig.state, 'known');
  const skippedGenerated = await invoke('success', { generateConfig: true });
  assert.equal(skippedGenerated.generatedConfig, undefined);
  await rejects('generated-config-diagnostic', /Fixture config generation failed/u, { generateConfig: true }, {
    TF_IDENTITY_FIXTURE_GENERATE_CONFIG: '1',
  });
  await rejects('generated-config-missing', /no generated configuration/u, { generateConfig: true }, {
    TF_IDENTITY_FIXTURE_GENERATE_CONFIG: '1',
  });
  await rejects('generated-config-unknown', /unknown value.*generated configuration/u, { generateConfig: true }, {
    TF_IDENTITY_FIXTURE_GENERATE_CONFIG: '1',
  });
});
