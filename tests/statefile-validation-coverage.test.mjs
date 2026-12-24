import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import {
  advanceStateSerial,
  clearStateDependencies,
  emptyStateSource,
  parseStateFile,
  readStateFile,
  stateInstances,
  stateResourceAddress,
  stateWithMetadata,
  updateStateInstanceStatus,
  updateStateResourceProvider,
} from '../dist/state/statefile.js';

const state = (resources) => JSON.stringify({
  version: 4,
  terraform_version: '1.17.3',
  serial: 0,
  lineage: 'statefile-validation',
  outputs: {},
  resources,
});

test('reports invalid state roots, resources, instances, and schema versions', () => {
  assert.match(parseStateFile('[]').diagnostics[0].summary, /must be a JSON object/u);

  assert.match(parseStateFile(state([true])).diagnostics[0].summary, /State resource 0 must be a JSON object/u);
  assert.match(parseStateFile(state([{ mode: 'managed', type: 'example_item', name: 'item' }]))
    .diagnostics[0].summary, /missing a string mode, type, name, or provider/u);
  assert.match(parseStateFile(state([{
    mode: 'managed', type: 'example_item', name: 'item', provider: 'provider["registry.terraform.io/example/example"]', instances: {},
  }])).diagnostics[0].summary, /must be an array/u);
  assert.match(parseStateFile(state([{
    mode: 'managed', type: 'example_item', name: 'item', provider: 'provider["registry.terraform.io/example/example"]', instances: [false],
  }])).diagnostics[0].summary, /must be a JSON object/u);
  assert.match(parseStateFile(state([{
    mode: 'managed', type: 'example_item', name: 'item', provider: 'provider["registry.terraform.io/example/example"]',
    instances: [{ schema_version: 'invalid' }],
  }])).diagnostics[0].summary, /invalid schema version/u);
  assert.match(parseStateFile(state([{
    mode: 'managed', type: 'example_item', name: 'item', provider: 'provider["registry.terraform.io/example/example"]',
    instances: [{}],
  }])).diagnostics[0].summary, /invalid schema version/u);
});

test('falls back to the unindexed resource address for unsupported state keys', () => {
  assert.equal(stateResourceAddress({ mode: 'managed', type: 'example_item', name: 'item' }, {
    indexKey: { kind: 'unsupported', value: 'key' },
  }), 'example_item.item');
});

test('covers state root property validation and optional instance metadata', () => {
  const invalidRoot = parseStateFile(JSON.stringify({
    version: '4',
    terraform_version: 1,
    serial: -1,
    lineage: 2,
    outputs: [],
    resources: {},
  }));
  for (const expected of [
    /format version/u,
    /missing its Terraform version/u,
    /serial must be a non-negative integer/u,
    /lineage must be a string/u,
    /outputs must be a JSON object/u,
    /resources must be a JSON array/u,
  ]) assert.ok(invalidRoot.diagnostics.some(({ summary }) => expected.test(summary)));
  const missingOutputs = parseStateFile(JSON.stringify({
    version: 4, terraform_version: '1.17.3', serial: 0, lineage: 'missing-outputs', resources: [],
  }));
  assert.equal(missingOutputs.state, undefined);
  assert.ok(missingOutputs.diagnostics.some(({ summary }) => /outputs must be a JSON object/u.test(summary)));

  const duplicated = parseStateFile('{"version":4,"version":4,"terraform_version":"1.17.3","serial":0,"lineage":"x","outputs":{},"resources":[]}');
  assert.ok(duplicated.diagnostics.some(({ summary }) => /defines "version" more than once/u.test(summary)));

  const parsed = parseStateFile(state([
    {
      mode: 'managed', type: 'example_item', name: 'empty',
      provider: 'provider["registry.terraform.io/example/example"]',
    },
    {
      mode: 'managed', type: 'example_item', name: 'item',
      provider: 'provider["registry.terraform.io/example/example"]',
      module: 42,
      each: false,
      instances: [
        {
          schema_version: 0,
          status: false,
          deposed: 1,
          create_before_destroy: 'invalid',
          attributes: null,
          sensitive_attributes: [],
          dependencies: ['terraform_data.seed', 2],
        },
        {
          schema_version: 1,
          index_key: 'east',
          status: 'tainted',
          deposed: 'old-key',
          create_before_destroy: true,
          attributes: { id: 'one' },
          sensitive_attributes: [{ type: 'get_attr', name: 'id' }],
          dependencies: ['terraform_data.other'],
        },
      ],
    },
  ]));
  assert.ok(parsed.state);
  assert.deepEqual(parsed.state.resources[0].instances, []);
  assert.equal(parsed.state.resources[1].module, undefined);
  assert.equal(parsed.state.resources[1].eachMode, undefined);
  assert.deepEqual(parsed.state.resources[1].instances[0].dependencies, ['terraform_data.seed']);
  assert.equal(parsed.state.resources[1].instances[0].status, undefined);
  assert.equal(parsed.state.resources[1].instances[0].createBeforeDestroy, undefined);
  assert.equal(parsed.state.resources[1].instances[1].status, 'tainted');
  assert.equal(parsed.state.resources[1].instances[1].createBeforeDestroy, true);
  assert.equal(parsed.state.resources[1].instances[1].indexKey.value, 'east');
});

test('updates state metadata, instance status, resource providers, and dependencies', () => {
  const provider = 'provider["registry.terraform.io/example/example"]';
  const parsed = parseStateFile(state([{
    module: 'module.child',
    mode: 'managed',
    type: 'example_item',
    name: 'item',
    provider,
    instances: [
      { schema_version: 0, index_key: 0, dependencies: ['terraform_data.seed', 'other.address'] },
      { schema_version: 0, index_key: 0, deposed: 'old', dependencies: ['terraform_data.seed'] },
    ],
  }, {
    mode: 'managed',
    type: 'other_item',
    name: 'other',
    provider,
    instances: [{ schema_version: 0, dependencies: ['other.address'] }],
  }]));
  assert.ok(parsed.state);
  const address = 'module.child.example_item.item[0]';
  assert.deepEqual(stateInstances(parsed.state).map((entry) => entry.address), [address, address, 'other_item.other']);

  const tainted = parseStateFile(updateStateInstanceStatus(parsed.state, address, 'tainted')).state;
  assert.equal(tainted?.serial, 1n);
  assert.equal(tainted?.resources[0].instances[0].status, 'tainted');
  const ready = parseStateFile(updateStateInstanceStatus(tainted, address, 'ready')).state;
  assert.equal(ready?.resources[0].instances[0].status, undefined);
  assert.throws(() => updateStateInstanceStatus(parsed.state, 'example_item.missing', 'tainted'), /unavailable/u);

  const unchangedProvider = parseStateFile(updateStateResourceProvider(parsed.state, 'module.child', 'example_item', 'item', provider)).state;
  assert.equal(unchangedProvider?.serial, parsed.state.serial);
  const changedProvider = parseStateFile(updateStateResourceProvider(
    parsed.state, 'module.child', 'example_item', 'item', 'provider["registry.terraform.io/other/example"]',
  )).state;
  assert.equal(changedProvider?.serial, 1n);
  assert.equal(changedProvider?.resources[0].provider, 'provider["registry.terraform.io/other/example"]');
  assert.throws(() => updateStateResourceProvider(parsed.state, undefined, 'example_item', 'item', provider), /unavailable/u);

  const cleared = parseStateFile(clearStateDependencies(parsed.state, (dependency) => dependency === 'terraform_data.seed')).state;
  assert.deepEqual(cleared?.resources[0].instances[0].dependencies, []);
  assert.deepEqual(cleared?.resources[0].instances[1].dependencies, ['terraform_data.seed']);

  const advanced = parseStateFile(advanceStateSerial(parsed.state)).state;
  assert.equal(advanced?.serial, 1n);
  const metadata = parseStateFile(stateWithMetadata(parsed.state, 9n, 'replacement-lineage')).state;
  assert.equal(metadata?.serial, 9n);
  assert.equal(metadata?.lineage, 'replacement-lineage');

  const lineageLess = parseStateFile(emptyStateSource()).state;
  assert.ok(lineageLess);
  const initializedLineage = parseStateFile(advanceStateSerial(lineageLess)).state;
  assert.equal(initializedLineage?.serial, 1n);
  assert.ok(initializedLineage?.lineage);
});

test('reads valid, missing, and inaccessible state files', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-statefile-read-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, 'terraform.tfstate');

  const missing = await readStateFile(filename);
  assert.equal(missing.found, false);
  assert.ok(missing.state);
  writeFileSync(filename, state([]));
  const found = await readStateFile(filename);
  assert.equal(found.found, true);
  assert.equal(found.state?.serial, 0n);
  const unreadable = await readStateFile(directory);
  assert.equal(unreadable.found, false);
  assert.match(unreadable.diagnostics[0]?.summary ?? '', /Unable to read state file/u);
});

test('renders module, data, and ephemeral resource addresses with valid instance keys', () => {
  assert.equal(stateResourceAddress({ mode: 'data', type: 'example_lookup', name: 'lookup' }), 'data.example_lookup.lookup');
  assert.equal(stateResourceAddress({ mode: 'ephemeral', type: 'example_secret', name: 'secret' }, {
    indexKey: { kind: 'number', raw: '2' },
  }), 'ephemeral.example_secret.secret[2]');
  assert.equal(stateResourceAddress({ mode: 'managed', type: 'example_item', name: 'item' }, {
    indexKey: { kind: 'string', value: 'east' },
  }), 'example_item.item["east"]');
});
