import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import { parseHcl } from '../dist/hcl/parser.js';
import { parseStateFile } from '../dist/state/statefile.js';
import {
  decodeStateProviderValues,
  loadProviderSchemas,
  loadStateProviderSchemas,
  renderPlanHumanDetails,
  renderPlanJsonOutput,
} from '../dist/operations/plan-json-output.js';
import { REMOTE_STATE_SCHEMA } from '../dist/operations/remote-state.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { parseProviderProtocolSchema } from '../dist/providers/schema-model.js';
import {
  boolType,
  dynamicType,
  nullValue,
  objectValue,
  stringType,
  stringValue,
  unknownValue,
} from '../dist/runtime/value.js';

const identityProvider = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));
const actionProvider = fileURLToPath(new URL('./fixtures/action-provider.mjs', import.meta.url));
const providerSource = 'registry.terraform.io/example/example';

function installProvider(directory, executableSource) {
  const os = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const providerDirectory = join(directory, '.terraform', 'providers', ...providerSource.split('/'), '0.1.0', `${os}_${architecture}`);
  mkdirSync(providerDirectory, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  const executable = join(providerDirectory, `terraform-provider-example_v0.1.0${os === 'windows' ? '.exe' : ''}`);
  writeFileSync(executable, `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(executableSource)}' "$@"\n`, { mode: 0o755 });
  lockProviderFixture(directory, providerSource);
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

function state(outputs = {}, resources = []) {
  return JSON.stringify({
    version: 4,
    terraform_version: '1.9.0',
    serial: 1,
    lineage: 'lineage',
    outputs,
    resources,
  });
}

function plan(overrides = {}) {
  return {
    directory: '/tmp/terraform-plan-json-output-unit',
    terraform_version: '1.9.0',
    changed: true,
    changes: [],
    prior_state_snapshot: state(),
    resulting_state: state(),
    ...overrides,
  };
}

function snapshot(name, value, sensitive = false, type = 'string') {
  return {
    name,
    type: JSON.stringify(type),
    value: Buffer.from(encodeDynamicValue(stringValue(value), stringType).msgpack).toString('base64'),
    sensitive,
  };
}

test('renders output creations, updates, deletions, and unchanged values from state snapshots', async () => {
  const prior = state({
    updated: { value: 'old', type: 'string', sensitive: false },
    deleted: { value: 'gone', type: 'string', sensitive: true },
    unchanged: { value: 'same', type: 'string', sensitive: false },
  });
  const resulting = state({
    updated: { value: 'new', type: 'string', sensitive: true },
    created: { value: 'ready', type: 'string', sensitive: false },
    unchanged: { value: 'same', type: 'string', sensitive: false },
  });
  const output = JSON.parse(await renderPlanJsonOutput(plan({
    prior_state_snapshot: prior,
    resulting_state: resulting,
  })));
  assert.deepEqual(output.output_changes.updated.actions, ['update']);
  assert.deepEqual(output.output_changes.created.actions, ['create']);
  assert.deepEqual(output.output_changes.deleted.actions, ['delete']);
  assert.equal('unchanged' in output.output_changes, false);

  const planned = JSON.parse(await renderPlanJsonOutput(plan({
    prior_state_snapshot: prior,
    planned_outputs: [snapshot('updated', 'new', true), snapshot('created', 'ready'), snapshot('unchanged', 'same')],
  })));
  assert.deepEqual(planned.output_changes.updated.actions, ['update']);
  assert.deepEqual(planned.output_changes.created.actions, ['create']);
  assert.deepEqual(planned.output_changes.deleted.actions, ['delete']);
  assert.deepEqual(planned.output_changes.unchanged.actions, ['no-op']);
});

test('reports invalid saved output types and renders valid, unknown, and invalid variables', async () => {
  await assert.rejects(() => renderPlanJsonOutput(plan({
    planned_outputs: [{ name: 'broken', type: 'not-json', value: '', sensitive: false }],
  })), /invalid type/);

  const variables = encodeDynamicValue(objectValue(new Map([
    ['plain', stringValue('value')],
    ['unknown', unknownValue(stringType)],
  ])), dynamicType).msgpack;
  const output = JSON.parse(await renderPlanJsonOutput(plan({ variable_values: Buffer.from(variables).toString('base64') })));
  assert.deepEqual(output.variables, { plain: { value: 'value' }, unknown: { value: null } });

  const invalid = JSON.parse(await renderPlanJsonOutput(plan({ variable_values: '!' })));
  assert.deepEqual(invalid.variables, {});
});

test('renders a removed built-in remote-state data source from the prior snapshot', async () => {
  const prior = JSON.stringify({
    version: 4,
    terraform_version: '1.9.0',
    serial: 1,
    lineage: 'lineage',
    outputs: {},
    resources: [{
      mode: 'data',
      type: 'terraform_remote_state',
      name: 'previous',
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [{
        schema_version: 0,
        attributes: {
          backend: 'local',
          config: {},
          defaults: null,
          outputs: { type: ['object', { name: 'string' }], value: { name: 'older' } },
          workspace: 'default',
        },
        dependencies: [],
      }],
    }],
  });
  const rendered = JSON.parse(await renderPlanJsonOutput(plan({
    prior_state_snapshot: prior,
    changes: [{ address: 'data.terraform_remote_state.previous', action: 'delete' }],
    provider_data_removals: [{ type_name: 'terraform_remote_state', data_name: 'previous' }],
  })));

  assert.deepEqual(rendered.resource_changes[0].change.actions, ['delete']);
  assert.equal(rendered.resource_changes[0].change.before.outputs.name, 'older');
  assert.equal(rendered.resource_changes[0].change.after, null);
});

test('renders current remote-state data and raw external state values from snapshots', async () => {
  const remoteState = state({}, [{
    mode: 'data',
    type: 'terraform_remote_state',
    name: 'current',
    provider: 'provider["terraform.io/builtin/terraform"]',
    instances: [{
      schema_version: 0,
      attributes: {
        backend: 'local',
        config: { path: 'remote.tfstate' },
        defaults: null,
        outputs: { type: ['object', { name: 'string' }], value: { name: 'remote' } },
        workspace: 'default',
      },
      dependencies: [],
    }],
  }]);
  const remote = JSON.parse(await renderPlanJsonOutput(plan({
    resulting_state: remoteState,
    changes: [{ address: 'data.terraform_remote_state.current', action: 'read' }],
  })));
  assert.equal(remote.resource_changes[0].change.after.outputs.name, 'remote');
  assert.equal(remote.resource_changes[0].provider_name, 'terraform.io/builtin/terraform');

  const externalState = (name, id) => state({}, [{
    mode: 'managed',
    type: 'example_item',
    name,
    provider: 'provider["registry.terraform.io/example/example"]',
    instances: [{ schema_version: 0, attributes: { id, name: 'saved' }, dependencies: [] }],
  }]);
  const created = JSON.parse(await renderPlanJsonOutput(plan({
    resulting_state: externalState('created', 'new-id'),
    changes: [{ address: 'example_item.created', action: 'create' }],
  })));
  assert.deepEqual(created.resource_changes[0].change.after, { id: 'new-id', name: 'saved' });
  assert.equal(created.resource_changes[0].provider_name, 'registry.terraform.io/example/example');

  const updated = JSON.parse(await renderPlanJsonOutput(plan({
    prior_state_snapshot: externalState('updated', 'old-id'),
    resulting_state: externalState('updated', 'new-id'),
    changes: [{ address: 'example_item.updated', action: 'update' }],
  })));
  assert.deepEqual(updated.resource_changes[0].change.before, { id: 'old-id', name: 'saved' });
  assert.deepEqual(updated.resource_changes[0].change.after, { id: 'new-id', name: 'saved' });
});

test('renders a built-in data-source operation retained for a nested check', async () => {
  const value = objectValue(new Map([
    ['backend', stringValue('local')],
    ['config', objectValue(new Map())],
    ['defaults', objectValue(new Map())],
    ['outputs', objectValue(new Map([['name', stringValue('checked')]]))],
    ['workspace', stringValue('default')],
  ]));
  const planned = Buffer.from(encodeDynamicValue(value, REMOTE_STATE_SCHEMA.valueType).msgpack).toString('base64');
  const rendered = JSON.parse(await renderPlanJsonOutput(plan({
    provider_data_operations: [{
      source: 'terraform.io/builtin/terraform',
      provider_version: '1.9.0',
      builtin: true,
      type_name: 'terraform_remote_state',
      data_name: 'checked',
      check_name: 'check.validation',
      planned_value: planned,
      sensitive_paths: '[]',
      dependencies: [],
    }],
    data_reads: ['data.terraform_remote_state.checked'],
  })));

  assert.deepEqual(rendered.resource_changes[0].change.actions, ['read']);
  assert.equal(rendered.resource_changes[0].action_reason, 'read_because_check_nested');
  assert.equal(rendered.resource_changes[0].change.after.outputs.name, 'checked');
  assert.equal(rendered.resource_changes[0].provider_name, 'terraform.io/builtin/terraform');
});

test('renders built-in terraform_data plans and refresh-only data reads', async () => {
  const plannedValue = objectValue(new Map([['value', stringValue('ready')]]));
  const encoded = Buffer.from(encodeDynamicValue(plannedValue, dynamicType).msgpack).toString('base64');
  const rendered = JSON.parse(await renderPlanJsonOutput(plan({
    terraform_data_operations: [{
      resource_name: 'created', action: 'create', planned_value: encoded, sensitive_paths: '[]', dependencies: [],
    }],
    changes: [{ address: 'terraform_data.created', action: 'create' }],
  })));
  assert.deepEqual(rendered.resource_changes[0].change.actions, ['create']);
  assert.equal(rendered.resource_changes[0].change.after, 'ready');

  const refreshed = JSON.parse(await renderPlanJsonOutput(plan({
    planning_mode: 'refresh-only',
    changes: [{ address: 'data.example_lookup.item', action: 'read' }],
  })));
  assert.equal('resource_changes' in refreshed, false);
});

test('renders saved moved, deposed, no-op, and generated resource changes', async () => {
  const previousResource = {
    module: 'module.child',
    mode: 'managed',
    type: 'terraform_data',
    name: 'old',
    provider: 'provider["terraform.io/builtin/terraform"]',
    instances: [{
      index_key: 'blue',
      deposed: 'old-instance',
      schema_version: 0,
      attributes: { id: 'old-id', input: 'old', output: 'old', triggers_replace: null },
      dependencies: [],
    }],
  };
  const currentResource = {
    ...previousResource,
    name: 'item',
    instances: [{
      index_key: 'blue',
      schema_version: 0,
      attributes: { id: 'new-id', input: 'new', output: 'new', triggers_replace: null },
      dependencies: [],
    }],
  };
  const prior = state({}, [previousResource]);
  const moved = 'module.child.terraform_data.item["blue"]';
  const output = JSON.parse(await renderPlanJsonOutput(plan({
    plan_timestamp: '2025-01-01T00:00:00Z',
    prior_state_snapshot: prior,
    resulting_state: state({}, [currentResource]),
    moved_addresses: [{ from: 'module.child.terraform_data.old["blue"]', to: moved }],
    changes: [{
      address: moved,
      action: 'replace',
      create_before_destroy: true,
      deposed_key: 'old-instance',
      reason: 'replace by triggers',
      replace_paths: [['input']],
      generated_config: 'resource "terraform_data" "item" {}',
    }],
  })));
  const change = output.resource_changes[0];
  assert.equal(output.timestamp, '2025-01-01T00:00:00Z');
  assert.equal(change.module_address, 'module.child');
  assert.deepEqual(change.index, 'blue');
  assert.equal(change.deposed, 'old-instance');
  assert.equal(change.previous_address, 'module.child.terraform_data.old["blue"]');
  assert.deepEqual(change.change.actions, ['create', 'delete']);
  assert.equal(change.change.before.id, 'old-id');
  assert.deepEqual(change.change.replace_paths, [['input']]);
  assert.equal(change.change.generated_config, 'resource "terraform_data" "item" {}');
  assert.equal(change.action_reason, 'replace_by_triggers');

  const noOp = JSON.parse(await renderPlanJsonOutput(plan({
    prior_state_snapshot: prior,
    resulting_state: state({}, [currentResource]),
    no_op_addresses: [moved],
  })));
  assert.deepEqual(noOp.resource_changes[0].change.actions, ['no-op']);
  assert.equal(await renderPlanHumanDetails(plan({ changed: false })), undefined);
});

test('renders default replacement order and numeric address indexes', async () => {
  const output = JSON.parse(await renderPlanJsonOutput(plan({
    changes: [
      { address: 'terraform_data.replaced', action: 'replace' },
      { address: 'terraform_data.indexed[2]', action: 'create' },
    ],
  })));
  const changes = Object.fromEntries(output.resource_changes.map((change) => [change.address, change]));
  assert.deepEqual(changes['terraform_data.replaced'].change.actions, ['delete', 'create']);
  assert.deepEqual(changes['terraform_data.indexed[2]'].index, 2);
});

test('rejects saved plans without state snapshots, with invalid states, or with inconsistent provider versions', async () => {
  await assert.rejects(() => renderPlanJsonOutput(plan({ prior_state_snapshot: undefined })), /state snapshot required/);
  await assert.rejects(() => renderPlanJsonOutput(plan({ resulting_state: '{}' })), /Unable to produce plan JSON/);
  await assert.rejects(() => renderPlanJsonOutput(plan({
    provider_operations: [
      { source: 'registry.terraform.io/example/test', provider_version: '1.0.0' },
      { source: 'registry.terraform.io/example/test', provider_version: '2.0.0' },
    ],
  })), /multiple versions of provider/);
});

test('reports a missing installed provider when loading schemas for saved plans', async () => {
  await assert.rejects(() => loadProviderSchemas(
    '/tmp/terraform-plan-json-output-unit-missing-provider',
    new Map([['registry.terraform.io/example/missing', '1.0.0']]),
  ), /must be installed to display this plan as JSON/);
});

test('renders unknown deferred provider data and tolerates invalid provider sensitivity paths', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-plan-json-deferred-provider-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  installProvider(directory, identityProvider);

  const valueType = { kind: 'object', attributes: new Map([['id', stringType], ['name', stringType]]) };
  const plannedValue = Buffer.from(encodeDynamicValue(objectValue(new Map([
    ['id', stringValue('item-id')],
    ['name', stringValue('item-name')],
  ])), valueType).msgpack).toString('base64');
  const dynamicScope = Buffer.from(encodeDynamicValue(objectValue(new Map()), dynamicType).msgpack).toString('base64');
  const parsedBlock = parseHcl('data "example_lookup" "item" { dynamic "nested" { for_each = [] content { name = "ignored" } } }');
  const dataBlock = parsedBlock.body.items.find((item) => item.kind === 'block');
  assert.ok(dataBlock);
  const rendered = JSON.parse(await renderPlanJsonOutput(plan({
    directory,
    provider_operations: [{
      source: providerSource,
      provider_version: '0.1.0',
      type_name: 'example_item',
      resource_name: 'item',
      action: 'create',
      planned_state: plannedValue,
      sensitive_paths: '{',
      dependencies: [],
    }],
    provider_data_operations: [{
      source: providerSource,
      provider_version: '0.1.0',
      type_name: 'example_lookup',
      data_name: 'item',
      data_block: dataBlock,
      data_scope: dynamicScope,
      sensitive_paths: '{',
      dependencies: [],
    }],
    data_reads: ['data.example_lookup.item'],
    changes: [
      { address: 'example_item.item', action: 'create' },
      { address: 'terraform_data.saved_default_paths', action: 'create' },
    ],
    terraform_data_operations: [{
      resource_name: 'saved_default_paths',
      action: 'create',
      planned_value: Buffer.from(encodeDynamicValue(objectValue(new Map([['value', stringValue('ready')]])), dynamicType).msgpack)
        .toString('base64'),
      dependencies: [],
    }],
  })));
  const read = rendered.resource_changes.find((change) => change.address === 'data.example_lookup.item');
  assert.deepEqual(read.change.after_unknown, { id: true, name: true });
  assert.equal(rendered.resource_changes.some((change) => change.address === 'terraform_data.saved_default_paths'), true);

  const invalidScope = Buffer.from(encodeDynamicValue(stringValue('invalid scope'), dynamicType).msgpack).toString('base64');
  await assert.rejects(() => renderPlanJsonOutput(plan({
    terraform_data_operations: [{ resource_name: 'invalid_scope', action: 'create', planned_value: invalidScope, dependencies: [] }],
  })), /planned value for terraform_data.invalid_scope is invalid/u);
});

test('uses installed provider versions referenced by a saved state snapshot', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-plan-json-state-provider-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  installProvider(directory, identityProvider);
  rmSync(join(directory, '.terraform.lock.hcl'), { force: true });
  const saved = state({}, [{
    mode: 'managed',
    type: 'example_item',
    name: 'item',
    provider: `provider["${providerSource}"]`,
    instances: [{ schema_version: 0, attributes: { id: 'item-id', name: 'item' }, dependencies: [] }],
  }]);

  await assert.rejects(() => renderPlanJsonOutput(plan({
    directory,
    configuration_snapshot: {},
    prior_state_snapshot: saved,
    resulting_state: saved,
  })), /has no dependency lock entry/u);
});

test('renders prior and planned resource identities from provider operations', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-plan-json-provider-identity-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  installProvider(directory, identityProvider);
  const valueType = { kind: 'object', attributes: new Map([['id', stringType], ['name', stringType]]) };
  const identityType = { kind: 'object', attributes: new Map([['id', stringType]]) };
  const encode = (value, type) => Buffer.from(encodeDynamicValue(value, type).msgpack).toString('base64');
  const priorIdentity = encode(objectValue(new Map([['id', stringValue('prior-id')]])), identityType);
  const plannedIdentity = encode(objectValue(new Map([['id', stringValue('planned-id')]])), identityType);
  const plannedState = encode(objectValue(new Map([
    ['id', stringValue('planned-id')],
    ['name', stringValue('planned-name')],
  ])), valueType);
  const saved = (id, name) => state({}, [{
    mode: 'managed',
    type: 'example_item',
    name: 'item',
    provider: `provider["${providerSource}"]`,
    instances: [{
      schema_version: 0,
      attributes: { id, name },
      identity_schema_version: 0,
      identity: { id },
      dependencies: [],
    }],
  }]);

  const rendered = JSON.parse(await renderPlanJsonOutput(plan({
    directory,
    prior_state_snapshot: saved('prior-id', 'prior-name'),
    resulting_state: saved('planned-id', 'planned-name'),
    provider_operations: [{
      source: providerSource,
      provider_version: '0.1.0',
      type_name: 'example_item',
      resource_name: 'item',
      action: 'update',
      planned_state: plannedState,
      prior_identity: priorIdentity,
      planned_identity: plannedIdentity,
      sensitive_paths: '[]',
      dependencies: [],
    }],
    changes: [{ address: 'example_item.item', action: 'update' }],
  })));
  assert.deepEqual(rendered.resource_changes[0].change.before_identity, { id: 'prior-id' });
  assert.deepEqual(rendered.resource_changes[0].change.after_identity, { id: 'planned-id' });
});

test('renders unknown targeted outputs and omits output diffs when provider work owns them', async () => {
  const prior = state({
    changed: { value: 'old', type: 'string', sensitive: false },
    skipped: { value: 'unchanged-target', type: 'string', sensitive: false },
  });
  const unknown = Buffer.from(encodeDynamicValue(unknownValue(stringType), stringType).msgpack).toString('base64');
  const targeted = JSON.parse(await renderPlanJsonOutput(plan({
    prior_state_snapshot: prior,
    targeted: true,
    planned_outputs: [{ name: 'changed', type: JSON.stringify('string'), value: unknown, sensitive: false }],
  })));

  assert.deepEqual(targeted.output_changes.changed.actions, ['update']);
  assert.equal('after' in targeted.output_changes.changed, false);
  assert.equal(targeted.output_changes.changed.after_unknown, true);
  assert.equal('skipped' in targeted.output_changes, false);

  const providerOwned = JSON.parse(await renderPlanJsonOutput(plan({
    prior_state_snapshot: prior,
    resulting_state: state({ changed: { value: 'new', type: 'string', sensitive: false } }),
    provider_data_operations: [],
  })));
  assert.equal('output_changes' in providerOwned, false);
  assert.equal('planned_values' in providerOwned, true);
  const details = await renderPlanHumanDetails(plan({
    prior_state_snapshot: prior,
    resulting_state: state({ changed: { value: 'new', type: 'string', sensitive: false } }),
    provider_data_operations: [],
  }));
  assert.deepEqual(details?.outputs, []);
});

test('handles built-in-only state schemas and rejects malformed provider addresses', async () => {
  const builtinState = JSON.parse(state({}, [{
    mode: 'managed',
    type: 'terraform_data',
    name: 'item',
    provider: 'provider["terraform.io/builtin/terraform"]',
    instances: [{ schema_version: 0, attributes: { id: 'item' }, dependencies: [] }],
  }]));
  assert.equal((await loadStateProviderSchemas('/tmp/terraform-plan-json-output-unit', builtinState)).size, 0);
  assert.equal(decodeStateProviderValues(builtinState, new Map()).size, 0);

  const malformed = { ...builtinState, resources: [{ ...builtinState.resources[0], provider: 'not-a-provider-address' }] };
  await assert.rejects(() => loadStateProviderSchemas('/tmp/terraform-plan-json-output-unit', malformed), /invalid provider address/);
});

test('decodes managed and data provider state while skipping non-object attributes', () => {
  const source = 'registry.terraform.io/example/test';
  const schema = parseProviderProtocolSchema({
    provider: { block: {} },
    resource_schemas: { example_item: { version: 0, block: { attributes: [
      { name: 'name', type: Buffer.from(JSON.stringify('string')), optional: true },
    ] } } },
    data_source_schemas: { example_lookup: { version: 0, block: { attributes: [
      { name: 'name', type: Buffer.from(JSON.stringify('string')), optional: true },
    ] } } },
  });
  const decodedState = parseStateFile(state({}, [
    {
      mode: 'managed', type: 'example_item', name: 'item', provider: `provider["${source}"]`,
      instances: [
        { schema_version: 0, attributes: null, dependencies: [] },
        { schema_version: 0, attributes: { name: 'managed' }, dependencies: [] },
      ],
    },
    {
      mode: 'data', type: 'example_lookup', name: 'lookup', provider: `provider["${source}"]`,
      instances: [{ schema_version: 0, attributes: { name: 'data' }, dependencies: [] }],
    },
  ])).state;
  assert.ok(decodedState);
  const values = decodeStateProviderValues(decodedState, new Map([[source, schema]]));
  assert.equal(values.size, 2);
  assert.deepEqual([...values.values()].map((value) => value.value.get('name').value).sort(), ['data', 'managed']);
});

test('parses quoted resource address indexes in data-source changes', async () => {
  const output = JSON.parse(await renderPlanJsonOutput(plan({
    changes: [{ address: 'module.child.data.example_lookup.item["a.b\\\"c"]', action: 'read' }],
  })));
  assert.equal(output.resource_changes[0].module_address, 'module.child');
  assert.equal(output.resource_changes[0].mode, 'data');
  assert.equal(output.resource_changes[0].type, 'example_lookup');
  assert.equal(output.resource_changes[0].name, 'item');
  assert.equal(output.resource_changes[0].index, 'a.b"c');

  const malformedIndex = JSON.parse(await renderPlanJsonOutput(plan({
    changes: [{ address: 'example_lookup.item["bad\\q"]', action: 'read' }],
  })));
  assert.equal('index' in malformedIndex.resource_changes[0], false);
});

test('renders data-read-only changes and skips state with an invalid provider source', async () => {
  const rendered = JSON.parse(await renderPlanJsonOutput(plan({ data_reads: ['data.example_lookup.item'] })));
  assert.equal(rendered.resource_changes[0].address, 'data.example_lookup.item');
  assert.deepEqual(rendered.resource_changes[0].change.actions, ['read']);

  const malformed = parseStateFile(state({}, [{
    mode: 'managed',
    type: 'example_item',
    name: 'item',
    provider: 'invalid-provider',
    instances: [{ schema_version: 0, attributes: { id: 'item' }, dependencies: [] }],
  }])).state;
  assert.ok(malformed);
  assert.equal(decodeStateProviderValues(malformed, new Map()).size, 0);
});

test('renders import metadata and replacement reasons from saved resource changes', async () => {
  const imported = state({}, [{
    mode: 'managed',
    type: 'terraform_data',
    name: 'adopted',
    provider: 'provider["terraform.io/builtin/terraform"]',
    instances: [{
      schema_version: 0,
      attributes: { id: 'external-id', input: 'adopted', output: 'adopted', triggers_replace: null },
      dependencies: [],
    }],
  }]);
  const output = JSON.parse(await renderPlanJsonOutput(plan({
    imported_state: imported,
    changes: [
      { address: 'terraform_data.adopted', action: 'create', imported: true, import_id: 'external-id' },
      { address: 'terraform_data.identified', action: 'create', imported: true, import_identity: '{"id":"external-id"}' },
      { address: 'example_item.tainted', action: 'replace', reason: 'resource is tainted' },
      { address: 'example_item.requested', action: 'replace', reason: 'replace by request' },
      { address: 'example_item.blocked', action: 'replace', reason: 'cannot update' },
      { address: 'example_item.removed', action: 'delete', reason: 'removed block' },
    ],
  })));

  const byAddress = Object.fromEntries(output.resource_changes.map((change) => [change.address, change]));
  assert.deepEqual(byAddress['terraform_data.adopted'].change.importing, { id: 'external-id' });
  assert.deepEqual(byAddress['terraform_data.identified'].change.importing, { identity: { id: 'external-id' } });
  assert.equal(byAddress['terraform_data.adopted'].change.before.id, 'external-id');
  assert.equal(byAddress['example_item.tainted'].action_reason, 'replace_because_tainted');
  assert.equal(byAddress['example_item.requested'].action_reason, 'replace_by_request');
  assert.equal(byAddress['example_item.blocked'].action_reason, 'replace_because_cannot_update');
  assert.equal(byAddress['example_item.removed'].action_reason, 'delete_because_no_resource_config');
});

test('falls back to an update when a prior output cannot be compared to its saved type', async () => {
  const output = JSON.parse(await renderPlanJsonOutput(plan({
    prior_state_snapshot: state({
      answer: { value: { nested: 'value' }, type: ['object', { nested: 'string' }], sensitive: false },
    }),
    planned_outputs: [snapshot('answer', 'value')],
  })));
  assert.deepEqual(output.output_changes.answer.actions, ['update']);
});

test('uses partial built-in data values for listed reads and skips unused deferred reads', async () => {
  const block = parseHcl('data "terraform_remote_state" "partial" { backend = "local" config = {} }').body.items[0];
  assert.equal(block.kind, 'block');
  const scope = Buffer.from(encodeDynamicValue(objectValue(new Map()), dynamicType).msgpack).toString('base64');
  const partial = objectValue(new Map([
    ['backend', stringValue('local')],
    ['config', objectValue(new Map())],
    ['defaults', objectValue(new Map())],
    ['outputs', objectValue(new Map([['name', stringValue('partial')]]))],
    ['workspace', stringValue('default')],
  ]));
  const partialValue = Buffer.from(encodeDynamicValue(partial, REMOTE_STATE_SCHEMA.valueType).msgpack).toString('base64');
  const operation = {
    source: 'terraform.io/builtin/terraform',
    provider_version: '1.9.0',
    builtin: true,
    type_name: 'terraform_remote_state',
    data_name: 'partial',
    data_block: block,
    data_scope: scope,
    planned_partial_value: partialValue,
    sensitive_paths: '[]',
    dependencies: [],
  };
  const rendered = JSON.parse(await renderPlanJsonOutput(plan({
    provider_data_operations: [operation],
    data_reads: ['data.terraform_remote_state.partial'],
  })));
  assert.deepEqual(rendered.resource_changes[0].change.actions, ['read']);
  assert.equal(rendered.resource_changes[0].change.after.outputs.name, 'partial');

  const skipped = JSON.parse(await renderPlanJsonOutput(plan({ provider_data_operations: [operation] })));
  assert.equal('resource_changes' in skipped, false);
});

test('renders deferred built-in reads and skips terraform_data operations without saved values', async () => {
  const block = parseHcl('data "terraform_remote_state" "deferred" { backend = "local" config = {} }').body.items[0];
  assert.equal(block.kind, 'block');
  const scope = Buffer.from(encodeDynamicValue(objectValue(new Map()), dynamicType).msgpack).toString('base64');
  const address = 'data.terraform_remote_state.deferred';
  const operation = {
    source: 'terraform.io/builtin/terraform',
    provider_version: '1.9.0',
    builtin: true,
    type_name: 'terraform_remote_state',
    data_name: 'deferred',
    data_block: block,
    data_scope: scope,
    dependencies: ['terraform_data.pending'],
    sensitive_paths: '[]',
    check_read_failed: true,
  };
  const rendered = JSON.parse(await renderPlanJsonOutput(plan({
    provider_data_operations: [operation],
    data_reads: [address],
    changes: [{ address: 'terraform_data.pending', action: 'create' }],
  })));
  const read = rendered.resource_changes.find((change) => change.address === address);
  assert.equal(read.action_reason, 'read_because_dependency_pending');

  const noValue = JSON.parse(await renderPlanJsonOutput(plan({
    terraform_data_operations: [{ resource_name: 'not_saved', action: 'update', dependencies: [] }],
  })));
  assert.equal('resource_changes' in noValue, false);
});

test('renders human output changes when no provider operation owns them', async () => {
  const details = await renderPlanHumanDetails(plan({
    prior_state_snapshot: state({ answer: { value: 'before', type: 'string', sensitive: false } }),
    resulting_state: state({ answer: { value: 'after', type: 'string', sensitive: false } }),
  }));
  assert.equal(details?.outputs.length, 1);
});

test('rejects malformed terraform_data output and sensitivity snapshots', async () => {
  const missingValue = Buffer.from(encodeDynamicValue(objectValue(new Map()), dynamicType).msgpack).toString('base64');
  await assert.rejects(() => renderPlanJsonOutput(plan({
    terraform_data_operations: [{
      resource_name: 'missing', action: 'create', planned_value: missingValue, sensitive_paths: '[]', dependencies: [],
    }],
  })), /planned value for terraform_data.missing is missing/);

  const plannedValue = Buffer.from(encodeDynamicValue(objectValue(new Map([['value', stringValue('value')]])), dynamicType).msgpack)
    .toString('base64');
  await assert.rejects(() => renderPlanJsonOutput(plan({
    terraform_data_operations: [{
      resource_name: 'bad_paths', action: 'create', planned_value: plannedValue, sensitive_paths: '{', dependencies: [],
    }],
  })), /sensitivity paths for terraform_data.bad_paths are invalid/);
});

test('renders refresh-only moved state as drift and ignores non-object variable values', async () => {
  const resource = {
    mode: 'managed',
    type: 'terraform_data',
    name: 'current',
    provider: 'provider["terraform.io/builtin/terraform"]',
    instances: [{
      schema_version: 0,
      attributes: { id: 'current-id', input: 'ready', output: 'ready', triggers_replace: null },
      dependencies: [],
    }],
  };
  const stateSource = state({}, [resource]);
  const variables = Buffer.from(encodeDynamicValue(stringValue('not an object'), dynamicType).msgpack).toString('base64');
  const output = JSON.parse(await renderPlanJsonOutput(plan({
    planning_mode: 'refresh-only',
    prior_state_snapshot: stateSource,
    resulting_state: stateSource,
    moved_addresses: [{ from: 'terraform_data.previous', to: 'terraform_data.current' }],
    variable_values: variables,
  })));
  assert.deepEqual(output.resource_drift[0].change.actions, ['no-op']);
  assert.deepEqual(output.variables, {});
});

test('requires an installed provider to inspect non-built-in state', async () => {
  const external = parseStateFile(state({}, [{
    mode: 'managed',
    type: 'example_item',
    name: 'item',
    provider: 'provider["registry.terraform.io/example/missing"]',
    instances: [],
  }])).state;
  assert.ok(external);
  await assert.rejects(() => loadStateProviderSchemas('/tmp/terraform-plan-json-output-unit-no-provider', external),
    /must be installed to display this state/);
});

test('renders lifecycle action trigger details from provider schemas', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-plan-json-action-trigger-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  installProvider(directory, actionProvider);
  const parsed = parseHcl('action "example_record" "run" { config { message = "ready" } }\n', 'main.tf');
  const actionBlock = parsed.body.items.find((item) => item.kind === 'block');
  assert.ok(actionBlock);
  const configType = { kind: 'object', attributes: new Map([['path', stringType], ['message', stringType], ['fail', boolType]]) };
  const configValue = encodeDynamicValue(objectValue(new Map([
    ['path', nullValue(stringType)], ['message', stringValue('ready')], ['fail', nullValue(boolType)],
  ])), configType).msgpack.toString('base64');
  const rendered = JSON.parse(await renderPlanJsonOutput(plan({
    directory,
    action_invocations: [{
      source: providerSource,
      provider_version: '0.1.0',
      protocol_version: 6,
      provider_local_name: 'example',
      provider_config: '',
      type_name: 'example_record',
      action_name: 'run',
      action_block: actionBlock,
      schema_version: 0,
      action_scope: '',
      config_value: configValue,
      trigger: {
        kind: 'lifecycle',
        resource_address: 'terraform_data.item',
        event: 'after_create',
        block_index: 1,
        action_index: 2,
        on_failure: 'continue',
      },
    }, {
      source: providerSource,
      provider_version: '0.1.0',
      protocol_version: 6,
      provider_local_name: 'example',
      provider_config: '',
      type_name: 'example_record',
      action_name: 'run',
      action_block: actionBlock,
      schema_version: 0,
      action_scope: '',
      config_value: configValue,
      module_address: 'module.child',
      instance_key: { kind: 'string', value: 'east' },
      trigger: { kind: 'invoke', caller_address: 'terraform_data.caller' },
    }],
  })));
  assert.deepEqual(rendered.action_invocations[0].lifecycle_action_trigger, {
    triggering_resource_address: 'terraform_data.item',
    action_trigger_event: 'AfterCreate',
    action_trigger_block_index: 1,
    actions_list_index: 2,
    on_failure: 'ActionOnFailureContinue',
  });
  assert.equal(rendered.action_invocations[1].address, 'module.child.action.example_record.run["east"]');
  assert.deepEqual(rendered.action_invocations[1].invoke_action_trigger, {
    calling_resource_address: 'terraform_data.caller',
  });

  const unknownConfigValue = Buffer.from(encodeDynamicValue(unknownValue(dynamicType), dynamicType).msgpack).toString('base64');
  const unknownConfig = JSON.parse(await renderPlanJsonOutput(plan({
    directory,
    action_invocations: [{
      source: providerSource,
      provider_version: '0.1.0',
      protocol_version: 6,
      provider_local_name: 'example',
      provider_config: '',
      type_name: 'example_record',
      action_name: 'run',
      action_block: actionBlock,
      schema_version: 0,
      action_scope: '',
      config_value: unknownConfigValue,
      trigger: { kind: 'invoke' },
    }],
  })));
  assert.deepEqual(unknownConfig.action_invocations[0].config_values, {});

  await withEnvironment({ TF_ACTION_FIXTURE_OMIT_ACTION: '1' }, async () => {
    await assert.rejects(() => renderPlanJsonOutput(plan({
      directory,
      action_invocations: [{
        source: providerSource,
        provider_version: '0.1.0',
        type_name: 'example_record',
        action_name: 'run',
        config_value: '',
        trigger: { kind: 'invoke' },
      }],
    })), /Provider schema for action example_record is unavailable/u);
  });
});

test('reports provider schema warnings, errors, missing resources, and state version mismatches', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-plan-json-provider-schema-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  installProvider(directory, identityProvider);
  const selection = new Map([[providerSource, '0.1.0']]);

  await withEnvironment({ TF_IDENTITY_FIXTURE_SCHEMA_WARNING: '1', TF_IDENTITY_FIXTURE_SCHEMA_ERROR: undefined }, async () => {
    assert.equal((await loadProviderSchemas(directory, selection)).size, 1);
  });
  await withEnvironment({ TF_IDENTITY_FIXTURE_IDENTITY_RPC_UNIMPLEMENTED: '1', TF_IDENTITY_FIXTURE_SCHEMA_ERROR: undefined }, async () => {
    assert.equal((await loadProviderSchemas(directory, selection)).size, 1);
  });
  await withEnvironment({ TF_IDENTITY_FIXTURE_SCHEMA_WARNING: undefined, TF_IDENTITY_FIXTURE_SCHEMA_ERROR: '1' }, async () => {
    await assert.rejects(() => loadProviderSchemas(directory, selection), /Fixture schema error/u);
  });
  await withEnvironment({
    TF_IDENTITY_FIXTURE_SCHEMA_WARNING: undefined,
    TF_IDENTITY_FIXTURE_SCHEMA_ERROR: undefined,
    TF_IDENTITY_FIXTURE_SCHEMA_DIAGNOSTIC_DEFAULTS: '1',
  }, async () => {
    await assert.rejects(() => loadProviderSchemas(directory, selection), (error) =>
      error instanceof Error && error.message.startsWith(`Provider ${providerSource}:`));
  });

  await assert.rejects(() => renderPlanJsonOutput(plan({
    directory,
    provider_operations: [{ source: providerSource, provider_version: '0.1.0', type_name: 'example_missing' }],
  })), /has no schema for resource "example_missing"/u);
  await assert.rejects(() => renderPlanJsonOutput(plan({
    directory,
    provider_data_operations: [{
      source: providerSource,
      provider_version: '0.1.0',
      type_name: 'example_missing_lookup',
      data_name: 'item',
    }],
  })), /has no schema for data source "example_missing_lookup"/u);

  const externalState = (type, schemaVersion) => parseStateFile(state({}, [{
    mode: 'managed',
    type,
    name: 'item',
    provider: `provider["${providerSource}"]`,
    instances: [{ schema_version: schemaVersion, attributes: { id: 'item', name: 'saved' }, dependencies: [] }],
  }])).state;
  const missingSchema = externalState('example_missing', 0);
  assert.ok(missingSchema);
  await assert.rejects(() => loadStateProviderSchemas(directory, missingSchema), /has no schema for example_missing/u);

  const validState = externalState('example_item', 0);
  assert.ok(validState);
  const versionMismatch = externalState('example_item', 99);
  assert.ok(versionMismatch);
  await assert.rejects(() => loadStateProviderSchemas(directory, versionMismatch), /uses schema version 99/u);

  rmSync(join(directory, '.terraform.lock.hcl'), { force: true });
  await assert.rejects(() => loadStateProviderSchemas(directory, validState), /no dependency lock entry/u);
});

test('handles sparse provider schema warnings and provider identity RPC failures', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-plan-json-sparse-schema-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  installProvider(directory, identityProvider);
  const selection = new Map([[providerSource, '0.1.0']]);

  await withEnvironment({
    TF_IDENTITY_FIXTURE_SCHEMA_SPARSE_WARNING: '1',
    TF_IDENTITY_FIXTURE_SCHEMA_WARNING: undefined,
  }, async () => {
    assert.equal((await loadProviderSchemas(directory, selection)).size, 1);
  });

  await withEnvironment({
    TF_IDENTITY_FIXTURE_IDENTITY_RPC_ERROR: '1',
    TF_IDENTITY_FIXTURE_IDENTITY_RPC_UNIMPLEMENTED: undefined,
    TF_IDENTITY_FIXTURE_IDENTITY_RPC_UNIMPLEMENTED_MESSAGE: undefined,
  }, async () => {
    await assert.rejects(() => loadProviderSchemas(directory, selection), /identity schemas failed/u);
  });
});
