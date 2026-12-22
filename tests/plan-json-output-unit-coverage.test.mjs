import assert from 'node:assert/strict';
import test from 'node:test';
import { loadProviderSchemas, renderPlanJsonOutput } from '../dist/operations/plan-json-output.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import {
  dynamicType,
  objectValue,
  stringType,
  stringValue,
  unknownValue,
} from '../dist/runtime/value.js';

function state(outputs = {}) {
  return JSON.stringify({
    version: 4,
    terraform_version: '1.9.0',
    serial: 1,
    lineage: 'lineage',
    outputs,
    resources: [],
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
