import assert from 'node:assert/strict';
import test from 'node:test';
import {
  renderActionApplyEvent,
  renderApplyTerraformUiOutput,
  renderConfigGenerationWarning,
  renderPlanTerraformUiOutput,
  renderPlannedDataReadEvent,
  renderTargetingWarning,
  renderTerraformUiDiagnostic,
  renderTerraformUiLog,
  renderTerraformUiVersion,
} from '../dist/operations/plan-ui-output.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { parseStateFile } from '../dist/state/statefile.js';
import { objectValue, stringValue, withEphemeral } from '../dist/runtime/value.js';

function stateSource(outputs = {}) {
  return JSON.stringify({
    version: 4,
    terraform_version: '1.10.0',
    serial: 0,
    lineage: 'lineage',
    outputs,
    resources: [],
  });
}

function state(outputs = {}) {
  const parsed = parseStateFile(stateSource(outputs));
  assert.ok(parsed.state);
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.state;
}

function plan(overrides = {}) {
  return {
    format_version: 1,
    terraform_version: '1.10.0',
    directory: '/tmp/project',
    workspace: 'default',
    state_file: '/tmp/project/terraform.tfstate',
    prior_serial: '0',
    prior_lineage: 'lineage',
    changes: [],
    outputs_changed: false,
    changed: false,
    resulting_state: stateSource(),
    ...overrides,
  };
}

function outputSnapshot(name, value, sensitive = false) {
  const encoded = encodeDynamicValue(value, value.type);
  return {
    name,
    type: JSON.stringify('string'),
    value: Buffer.from(encoded.msgpack).toString('base64'),
    sensitive,
  };
}

function messages(source) {
  return source.trim().split('\n').map(JSON.parse);
}

test('renders plan changes, moves, actions, outputs, drift, and diagnostics', () => {
  const changes = [
    { address: 'example_item.new', action: 'create', imported: true, import_id: 'id-1', reason: 'replace by request' },
    { address: 'example_item.changed', action: 'update', reason: 'replace by triggers' },
    { address: 'example_item.requested', action: 'replace', reason: 'replace by request' },
    { address: 'example_item.replaced', action: 'replace', imported: true, import_identity: '{"id":"id-2"}', reason: 'resource is tainted' },
    { address: 'example_item.replaced_again', action: 'replace', reason: 'replace by triggers' },
    { address: 'example_item.replaced_once_more', action: 'replace', reason: 'cannot update' },
    { address: 'example_item.removed', action: 'delete', reason: 'removed from configuration' },
    { address: 'example_item.removed_instance', action: 'delete', reason: 'instance removed from configuration' },
    { address: 'example_item.forgotten', action: 'forget' },
    { address: 'example_item.unchanged', action: 'no-op' },
    { address: 'data.example_lookup.numeric[0]', action: 'create' },
    { address: 'data.example_lookup.string["key"]', action: 'create' },
  ];
  const result = renderPlanTerraformUiOutput(plan({
    changes,
    moved_addresses: [
      { from: 'example_item.old', to: 'example_item.changed' },
      { from: 'example_item.move_only', to: 'example_item.moved' },
    ],
    action_invocations: [
      { type_name: 'example_record', action_name: 'run', action_scope: '', action_block: {}, config_value: '',
        instance_key: { kind: 'string', value: 'west' }, trigger: { kind: 'invoke' } },
      { type_name: 'example_record', action_name: 'after', action_scope: '', action_block: {}, config_value: '',
        module_address: 'module.child', trigger: { kind: 'lifecycle', resource_address: 'example_item.changed',
          event: 'after_create', block_index: 1, action_index: 2, on_failure: 'continue' } },
    ],
    planned_outputs: [outputSnapshot('created', stringValue('new'))],
    condition_diagnostics: [{ severity: 'warning', summary: 'Condition warning', detail: 'More context' }],
    check_diagnostics: [{ severity: 'error', summary: 'Check failed' }],
  }), {
    drift: [{ address: 'example_item.drift', action: 'update' }],
    actions: [
      { address: 'module.child.action.example_record.run["key"]', resource: 'example_item.trigger', event: 'after_create',
        blockIndex: 2, actionsIndex: 1, onFailure: 'continue' },
      { address: 'action.example_record.run[invalid-json]' },
      { address: 'action.example_record.defaults', resource: 'data.example_item.lookup' },
    ],
    outputs: { external: { action: 'create', sensitive: false } },
  });
  const rendered = messages(result);
  const types = rendered.map((message) => message.type);
  assert(types.includes('resource_drift'));
  assert(types.includes('planned_change'));
  assert(types.includes('planned_action_invocation'));
  assert(types.includes('change_summary'));
  assert(types.includes('outputs'));
  assert(types.includes('diagnostic'));
  assert.match(rendered.find((message) => message.type === 'change_summary')['@message'], /2 to import/);
  assert.equal(rendered.find((message) => message.type === 'outputs').outputs.external.action, 'create');
  assert.equal(rendered.find((message) => message.type === 'planned_change').change.resource.addr, 'example_item.new');
  assert.match(renderPlanTerraformUiOutput(plan({ planning_mode: 'refresh-only', moved_addresses: [{ from: 'x.a', to: 'x.b' }] })),
    /resource_drift/);
  assert.doesNotMatch(renderPlanTerraformUiOutput(plan({ planning_mode: 'destroy', moved_addresses: [{ from: 'x.a', to: 'x.b' }] })),
    /Plan to move/);
  assert.match(renderPlanTerraformUiOutput(plan(), { actions: [{ address: 'action.example_record.run' }] }),
    /Actions: 1 to invoke/);
  assert.doesNotMatch(renderPlanTerraformUiOutput(plan({ action_invocations: [] }), { actions: [] }), /Actions:/);
  assert.match(renderPlanTerraformUiOutput(plan({ action_invocations: [
    { type_name: 'example_record', action_name: 'run', trigger: { kind: 'invoke' } },
  ] })), /Actions: 1 to invoke/);
  assert.throws(() => renderPlanTerraformUiOutput(plan(), { actions: [{ address: 'invalid' }] }), /Invalid planned action address/);
});

test('renders apply summaries and structured or plain action events', () => {
  const appliedState = state({
    plain: { value: 'ready', type: 'string', sensitive: false },
    secret: { value: 'hidden', type: 'string', sensitive: true },
    legacy: { value: 'legacy', sensitive: false },
    invalid: null,
  });
  const applied = messages(renderApplyTerraformUiOutput(plan({
    changes: [
      { address: 'example_item.new', action: 'create', imported: true },
      { address: 'example_item.changed', action: 'update' },
      { address: 'example_item.removed', action: 'delete' },
    ],
    action_invocations: [{}],
  }), appliedState));
  assert.equal(applied[0].type, 'change_summary');
  assert.match(applied[0]['@message'], /1 imported/);
  assert.equal(applied[1].outputs.secret.sensitive, true);
  assert.equal(applied[1].outputs.plain.value, 'ready');
  assert.equal(applied[1].outputs.secret.value, undefined);
  assert.equal(applied[1].outputs.legacy.value, 'legacy');
  const noChangeApply = messages(renderApplyTerraformUiOutput(plan(), state()));
  assert.doesNotMatch(noChangeApply[0]['@message'], /Actions:/);

  const invoke = { address: 'action.example_record.run["key"]', phase: 'progress', message: 'working',
    trigger: { kind: 'invoke' } };
  assert.match(renderActionApplyEvent(invoke, false), /triggered by CLI/);
  const invokeJson = JSON.parse(renderActionApplyEvent(invoke, true));
  assert.equal(invokeJson.type, 'action_progress');
  assert.equal(invokeJson.hook.message, 'working');
  assert.equal(invokeJson.hook.action.action_key, 'key');
  const failed = JSON.parse(renderActionApplyEvent({ ...invoke, address: 'action.example_record.run[invalid]',
    phase: 'failed', trigger: { kind: 'lifecycle', resource_address: 'example_item.item', event: 'after_destroy',
      block_index: 0, action_index: 1, on_failure: 'taint' } }, true));
  assert.equal(failed['@level'], 'error');
  assert.equal(failed.type, 'action_errored');
  assert.equal(failed.hook.action.action_key, null);
  assert.match(renderActionApplyEvent({ ...invoke, phase: 'progress', message: undefined }, false), /triggered by CLI\): \n/);
  const start = JSON.parse(renderActionApplyEvent({ address: 'malformed', phase: 'start', trigger: { kind: 'invoke' } }, true));
  assert.equal(start.type, 'action_start');
  assert.equal(start.hook.action.action_key, null);
  assert.equal(renderActionApplyEvent({ address: 'action.example_record.run', phase: 'start', trigger: {
    kind: 'lifecycle', resource_address: 'example_item.item', event: 'before_update', block_index: 1, action_index: 0,
    on_failure: 'halt' } }, false).includes('Action started'), true);

  assert.match(renderTerraformUiVersion('1.10.0'), /"type":"version"/);
  assert.match(renderTerraformUiLog('hello'), /"type":"log"/);
  assert.match(renderTargetingWarning(true), /"type":"diagnostic"/);
  assert.match(renderTargetingWarning(false), /Resource targeting is in effect/);
  assert.match(renderConfigGenerationWarning(true), /"type":"diagnostic"/);
  assert.match(renderConfigGenerationWarning(false), /Generating configuration/);
  assert.match(renderTerraformUiDiagnostic({ severity: 'warning', summary: 'Warn', range: {
    filename: 'main.tf', start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 2, offset: 1 },
  } }), /"byte":0/);
  assert.match(renderTerraformUiDiagnostic({ severity: 'error', summary: 'Error' }), /"detail":""/);
});

test('renders planned data-read phases and safe identifiers', () => {
  const value = objectValue(new Map([['id', stringValue('item-1')], ['name', stringValue('item')]]));
  assert.equal(renderPlannedDataReadEvent({ address: 'data.example_item.item', phase: 'start' }, false),
    'data.example_item.item: Reading...\n');
  assert.equal(renderPlannedDataReadEvent({ address: 'data.example_item.item', phase: 'errored' }, false), '');
  assert.match(renderPlannedDataReadEvent({ address: 'data.example_item.item', phase: 'complete', value,
    elapsedSeconds: 2 }, false), /\[id=item-1\]/);
  const jsonStart = JSON.parse(renderPlannedDataReadEvent({ address: 'data.example_item.item', phase: 'start' }, true));
  assert.equal(jsonStart.type, 'apply_start');
  assert.equal(jsonStart.hook.elapsed_seconds, undefined);
  const jsonDone = JSON.parse(renderPlannedDataReadEvent({ address: 'data.example_item.item', phase: 'complete', value,
    elapsedSeconds: 3 }, true));
  assert.equal(jsonDone.hook.id_value, 'item-1');
  const jsonError = JSON.parse(renderPlannedDataReadEvent({ address: 'data.example_item.item', phase: 'errored',
    elapsedSeconds: 4 }, true));
  assert.equal(jsonError['@level'], 'error');
  assert.equal(jsonError.hook.elapsed_seconds, 4);
  assert.doesNotMatch(renderPlannedDataReadEvent({ address: 'data.example_item.item', phase: 'complete',
    value: { ...value, sensitive: true, sensitiveMark: true } }, false), /item-1/);
  assert.doesNotMatch(renderPlannedDataReadEvent({ address: 'data.example_item.item', phase: 'complete',
    value: objectValue(new Map([['id', withEphemeral(stringValue('secret'), true)]])) }, false), /secret/);
});

test('compares planned output values and handles saved plan output failures', () => {
  const before = {
    unchanged: { value: 'same', type: 'string', sensitive: false },
    list: { type: ['list', 'string'], sensitive: false },
    set: { type: ['set', 'string'], sensitive: false },
    map: { type: ['map', 'string'], sensitive: false },
    tuple: { type: ['tuple', ['string', 'number']], sensitive: false },
    object: { type: ['object', { name: 'string', count: 'number' }], sensitive: false },
    object_changed: { type: ['object', { name: 'string', count: 'number' }], sensitive: false },
    tuple_changed: { type: ['tuple', ['string', 'number']], sensitive: false },
    changed_type: { type: ['list', 'string'], sensitive: false },
    changed_value: { value: 'before', type: 'string', sensitive: false },
    deleted: { value: 'old', type: 'string', sensitive: false },
    legacy: { value: 'ready', sensitive: false },
    non_object: 'ignored',
  };
  const after = {
    unchanged: { value: 'same', type: 'string', sensitive: false },
    list: { type: ['list', 'string'], sensitive: false },
    set: { type: ['set', 'string'], sensitive: false },
    map: { type: ['map', 'string'], sensitive: false },
    tuple: { type: ['tuple', ['string', 'number']], sensitive: false },
    object: { type: ['object', { name: 'string', count: 'number' }], sensitive: false },
    object_changed: { type: ['object', { name: 'string', total: 'number' }], sensitive: false },
    tuple_changed: { type: ['tuple', ['string']], sensitive: false },
    changed_type: { type: ['list', 'number'], sensitive: false },
    changed_value: { value: 'after', type: 'string', sensitive: false },
    created: { value: 'new', sensitive: false },
    legacy: { value: 'ready', sensitive: false },
    non_object: null,
  };
  const result = messages(renderPlanTerraformUiOutput(plan({
    prior_state_snapshot: stateSource(before),
    resulting_state: stateSource(after),
  })));
  const outputMessage = result.find((item) => item.type === 'outputs');
  assert.deepEqual(outputMessage.outputs, {
    changed_type: { action: 'update', sensitive: false },
    changed_value: { action: 'update', sensitive: false },
    created: { action: 'create', sensitive: false },
    deleted: { action: 'delete', sensitive: false },
    object_changed: { action: 'update', sensitive: false },
    tuple_changed: { action: 'update', sensitive: false },
  });
  const targeted = messages(renderPlanTerraformUiOutput(plan({
    targeted: true,
    prior_state_snapshot: stateSource(before),
    resulting_state: stateSource(after),
  })));
  const targetedOutputs = targeted.find((item) => item.type === 'outputs').outputs;
  assert.equal(targetedOutputs.deleted, undefined);
  assert.equal(targetedOutputs.created.action, 'create');
  const encodedOutputs = messages(renderPlanTerraformUiOutput(plan({
    planned_outputs: [outputSnapshot('encoded', stringValue('planned'))],
  }))).find((item) => item.type === 'outputs');
  assert.equal(encodedOutputs.outputs.encoded.action, 'create');
  assert.doesNotMatch(renderPlanTerraformUiOutput(plan({ prior_state_snapshot: '{ invalid', resulting_state: '{ invalid' })),
    /"type":"outputs"/);
  assert.doesNotMatch(renderPlanTerraformUiOutput(plan({ resulting_state: '{ invalid' })), /"type":"outputs"/);
  assert.throws(() => renderPlanTerraformUiOutput(plan({ planned_outputs: [{
    name: 'broken', type: 'not-json', value: '', sensitive: false,
  }] })), /invalid type/);
});
