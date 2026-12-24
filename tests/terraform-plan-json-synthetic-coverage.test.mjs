import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { inspectTerraformPlan } from '../dist/operations/terraform-plan-json.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { boolType, dynamicType, listValue, nullValue, objectValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';
import { terraformDataStoreType } from '../dist/state/terraform-data.js';
import { readPlanMessage } from '../dist/operations/terraform-plan-archive.js';

function varint(value) {
  let remaining = BigInt(value);
  const bytes = [];
  while (remaining > 0x7fn) {
    bytes.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

function wireMessage(fields) {
  return Buffer.concat(fields.flatMap(([field, value]) => {
    if (Buffer.isBuffer(value)) {
      return [varint(BigInt(field << 3) | 2n), varint(value.length), value];
    }
    return [varint(BigInt(field << 3)), varint(value)];
  }));
}

function stringField(field, value) {
  return [field, Buffer.from(value)];
}

function valueMessage(value, type = dynamicType) {
  const encoded = encodeDynamicValue(value, type).msgpack;
  assert.ok(encoded?.length);
  return wireMessage([[1, encoded]]);
}

function archive(fields, config = '', extraFiles = [], state = JSON.stringify({
  version: 4, terraform_version: '1.9.0', serial: 3, lineage: 'synthetic', outputs: {}, resources: [],
})) {
  return {
    message: readPlanMessage(wireMessage(fields)),
    state,
    files: new Map([
      ['tfconfig/modules.json', Buffer.from('[{"Key":""}]')],
      ...(config ? [['tfconfig/m-/main.tf', Buffer.from(config)]] : []),
      ...extraFiles,
    ]),
  };
}

const terraformDataType = {
  kind: 'object',
  attributes: new Map([
    ['id', stringType], ['input', dynamicType], ['output', dynamicType],
    ['triggers_replace', dynamicType], ['store', terraformDataStoreType],
  ]),
};

const remoteStateType = {
  kind: 'object',
  attributes: new Map([
    ['backend', stringType], ['config', dynamicType], ['defaults', dynamicType],
    ['outputs', dynamicType], ['workspace', stringType],
  ]),
};

function terraformDataValue(id, input) {
  return objectValue(new Map([
    ['id', stringValue(id)], ['input', stringValue(input)], ['output', stringValue(input)],
    ['triggers_replace', nullValue()], ['store', nullValue()],
  ]));
}

function remoteStateValue() {
  return objectValue(new Map([
    ['backend', stringValue('local')], ['config', nullValue()], ['defaults', nullValue()],
    ['outputs', objectValue(new Map())], ['workspace', stringValue('default')],
  ]));
}

function installProviderFixture(directory, source, localName, fixture) {
  const platform = process.platform + '_' + (process.arch === 'x64' ? 'amd64' : process.arch === 'ia32' ? '386' : process.arch);
  const providerDirectory = join(directory, '.terraform', 'providers', ...source.split('/'), '0.1.0', platform);
  mkdirSync(providerDirectory, { recursive: true });
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  const executable = join(providerDirectory, `terraform-provider-${localName}_v0.1.0`);
  writeFileSync(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`, { mode: 0o755 });
  lockProviderFixture(directory, source);
}

test('inspects native resource changes, output changes, variables, checks, and timestamps', async () => {
  const create = wireMessage([
    stringField(8, 'provider["terraform.io/builtin/terraform"]'),
    stringField(13, 'terraform_data.created'),
    [9, wireMessage([[1, 1], [2, valueMessage(terraformDataValue('created', 'ready'), terraformDataType)]])],
    stringField(6, 'resource "terraform_data" "created" {}'),
  ]);
  const remove = wireMessage([
    stringField(8, 'provider["terraform.io/builtin/terraform"]'),
    stringField(13, 'terraform_data.removed'),
    [9, wireMessage([[1, 5], [2, valueMessage(terraformDataValue('removed', 'old'), terraformDataType)]])],
  ]);
  const output = wireMessage([
    stringField(1, 'result'),
    [2, wireMessage([[1, 1], [2, valueMessage(stringValue('ready'))]])],
    [3, 1],
  ]);
  const variable = wireMessage([
    stringField(1, 'provided'),
    [2, valueMessage(stringValue('explicit'))],
  ]);
  const checkInstance = wireMessage([
    stringField(1, 'output.result'),
    [2, 2], [3, Buffer.from('value did not match')],
  ]);
  const check = wireMessage([
    [1, 2], stringField(2, 'output.result'), [3, 2], [4, checkInstance],
  ]);
  const moduleChecks = [
    ['output', 2, 'module.child.output.result'],
    ['check', 3, 'module.child.check.validation'],
    ['var', 4, 'module.child.var.region'],
  ].map(([kindName, kind, display]) => wireMessage([
    [1, kind], stringField(2, `${kindName === 'output' ? 'output' : kindName === 'check' ? 'check' : 'var'}.validation`), [3, 1],
    [4, wireMessage([stringField(1, display), [2, 1]])],
  ]));
  const relevant = wireMessage([stringField(1, 'terraform_data.created'), [2, wireMessage([])]]);
  const workspace = wireMessage([stringField(3, 'test')]);
  const result = await inspectTerraformPlan(archive([
    stringField(14, '1.9.0'), [25, 1], [26, 1], [20, 0], [21, Buffer.from('2026-12-21T00:00:00Z')],
    [3, create], [3, remove], [4, output], [2, variable], [15, relevant], [19, check],
    ...moduleChecks.map((item) => [19, item]), [13, workspace],
  ], 'variable "fallback" { default = "default-value" }\n'), process.cwd());

  const rendered = JSON.parse(result.json);
  assert.equal(result.workspace, 'test');
  assert.equal(result.applyable, true);
  assert.equal(result.outputsChanged, true);
  assert.deepEqual(result.changes.map((change) => change.actions), [['create'], ['delete']]);
  assert.equal(rendered.resource_changes.length, 2);
  assert.equal(rendered.output_changes.result.after, 'ready');
  assert.equal(rendered.output_changes.result.before_sensitive, true);
  assert.deepEqual(rendered.variables, { provided: { value: 'explicit' }, fallback: { value: 'default-value' } });
  assert.ok(rendered.checks.some((item) => item.instances?.[0]?.problems?.[0]?.message === 'value did not match'));
  assert.equal(rendered.checks.find((item) => item.instances?.some((instance) =>
    instance.address.to_display === 'module.child.output.result'))
    .instances[0].address.module, 'module.child');
  assert.equal(rendered.checks.find((item) => item.address.kind === 'check')
    .instances[0].address.module, 'module.child');
  assert.equal(rendered.checks.find((item) => item.address.kind === 'var')
    .instances[0].address.module, 'module.child');
  assert.equal(rendered.timestamp, '2026-12-21T00:00:00Z');
});

test('inspects unknown outputs, deferred changes, remote-state deletes, and configured variable defaults', async () => {
  const remoteDelete = wireMessage([
    stringField(8, 'provider["terraform.io/builtin/terraform"]'),
    stringField(13, 'data.terraform_remote_state.previous'),
    [9, wireMessage([[1, 5], [2, valueMessage(remoteStateValue(), remoteStateType)]])],
  ]);
  const deferredResource = wireMessage([
    stringField(8, 'provider["terraform.io/builtin/terraform"]'),
    stringField(13, 'terraform_data.waiting'),
    [9, wireMessage([[1, 1], [2, valueMessage(terraformDataValue('waiting', 'pending'), terraformDataType)]])],
  ]);
  const deferred = wireMessage([
    [1, wireMessage([[1, 1]])],
    [2, deferredResource],
  ]);
  const output = wireMessage([
    stringField(1, 'result'),
    [2, wireMessage([
      [1, 3],
      [2, valueMessage(stringValue('before'))],
      [2, valueMessage(objectValue(new Map([
        ['ready', stringValue('yes')], ['later', unknownValue(stringType)],
      ])))],
    ])],
  ]);
  const provided = wireMessage([stringField(1, 'provided'), [2, valueMessage(stringValue('explicit'))]]);
  const result = await inspectTerraformPlan(archive([
    stringField(14, '1.9.0'), [25, 1], [26, 1], [17, 2],
    [4, output], [2, provided], [18, remoteDelete], [27, deferred],
  ], [
    'variable "provided" { default = "ignored" }',
    'variable "typed" {',
    '  type = number',
    '  default = 42',
    '}',
    'variable "unset" { type = string }',
  ].join('\n')));

  const rendered = JSON.parse(result.json);
  assert.deepEqual(rendered.output_changes.result.after_unknown, { later: true });
  assert.deepEqual(rendered.variables, { provided: { value: 'explicit' }, typed: { value: 42 } });
  assert.deepEqual(rendered.deferred_changes.map((item) => item.reason), ['instance_count_unknown']);
  assert.deepEqual(rendered.resource_drift[0].change.actions, ['delete']);
  assert.equal(result.workspace, 'default');
});

test('covers drift filtering, unknown optional values, and missing deferred metadata', async () => {
  const driftNoOp = wireMessage([
    stringField(8, 'provider["terraform.io/builtin/terraform"]'), stringField(13, 'terraform_data.same'),
    [9, wireMessage([[1, 0], [2, valueMessage(terraformDataValue('same', 'ready'), terraformDataType)]])],
  ]);
  const driftCreate = wireMessage([
    stringField(8, 'provider["terraform.io/builtin/terraform"]'), stringField(13, 'terraform_data.changed'),
    [9, wireMessage([[1, 1], [2, valueMessage(terraformDataValue('changed', 'ready'), terraformDataType)]])],
  ]);
  const driftWithoutChange = wireMessage([
    stringField(8, 'provider["terraform.io/builtin/terraform"]'), stringField(13, 'terraform_data.unavailable'),
  ]);
  const beforeUnknown = wireMessage([
    stringField(1, 'unknown_before'),
    [2, wireMessage([[1, 3], [2, valueMessage(unknownValue(dynamicType))], [2, valueMessage(stringValue('after'))]])],
  ]);
  const afterUnknown = wireMessage([
    stringField(1, 'unknown_after'),
    [2, wireMessage([[1, 1], [2, valueMessage(unknownValue(dynamicType))]])],
  ]);
  const variableUnknown = wireMessage([
    stringField(1, 'unknown_input'), [2, valueMessage(unknownValue(dynamicType))],
  ]);
  const deletedOutput = wireMessage([
    stringField(1, 'deleted'), [2, wireMessage([[1, 5], [2, valueMessage(stringValue('before'))]])],
  ]);
  const listOutput = wireMessage([
    stringField(1, 'list'), [2, wireMessage([[1, 1], [2, valueMessage(listValue([unknownValue(stringType), stringValue('known')]))]])],
  ]);
  const nestedUnknownOutput = wireMessage([
    stringField(1, 'nested'), [2, wireMessage([[1, 1], [2, valueMessage(objectValue(new Map([
      ['empty', nullValue()], ['later', unknownValue(stringType)],
    ]))) ]])],
  ]);
  const deferredResource = wireMessage([
    stringField(8, 'provider["terraform.io/builtin/terraform"]'), stringField(13, 'terraform_data.waiting'),
    [9, wireMessage([[1, 1], [2, valueMessage(terraformDataValue('waiting', 'ready'), terraformDataType)]])],
  ]);
  const deferredMissingReason = wireMessage([[2, deferredResource]]);
  const result = await inspectTerraformPlan(archive([
    [17, 1], [18, driftNoOp], [18, driftCreate], [18, driftWithoutChange],
    [4, beforeUnknown], [4, afterUnknown], [4, deletedOutput], [4, listOutput], [4, nestedUnknownOutput], [2, variableUnknown],
    [15, wireMessage([stringField(1, 'terraform_data.changed')])], [27, deferredMissingReason],
  ], 'variable { default = "unlabelled" }\nlocals { marker = "seen" }\n'));
  const rendered = JSON.parse(result.json);
  assert.deepEqual(rendered.resource_drift.map((item) => item.address), ['terraform_data.changed']);
  const refreshDrift = JSON.parse((await inspectTerraformPlan(archive([[17, 2], [18, driftNoOp]]), process.cwd())).json);
  assert.deepEqual(refreshDrift.resource_drift.map((item) => item.address), ['terraform_data.same']);
  assert.equal(rendered.output_changes.unknown_before.before, null);
  assert.equal(rendered.output_changes.unknown_after.after_unknown, true);
  assert.equal(rendered.output_changes.unknown_after.after, undefined);
  assert.equal(rendered.output_changes.deleted.after, null);
  assert.deepEqual(rendered.output_changes.list.after_unknown, [true, false]);
  assert.deepEqual(rendered.output_changes.nested.after_unknown, { later: true });
  assert.deepEqual(rendered.variables, { unknown_input: { value: null } });
  assert.equal(rendered.deferred_changes[0].reason, 'unknown');
  assert.deepEqual(rendered.relevant_attributes[0].attribute, []);
});

test('inspects indexed replacements, imports, generated configuration, and prior output state', async () => {
  const before = terraformDataValue('item', 'old');
  const after = terraformDataValue('item', 'new');
  const attribute = wireMessage([stringField(1, 'input')]);
  const path = wireMessage([[1, attribute]]);
  const importDetails = wireMessage([stringField(1, 'external-id')]);
  const change = wireMessage([
    [1, 7], [2, valueMessage(before, terraformDataType)], [2, valueMessage(after, terraformDataType)],
    [3, path], [4, path], [5, importDetails], stringField(6, 'resource "terraform_data" "item" {}'),
  ]);
  const address = 'module.child.terraform_data.item["a"]';
  const resource = (deposedKey) => wireMessage([
    stringField(8, 'provider["terraform.io/builtin/terraform"]'), stringField(13, address), [9, change],
    stringField(14, 'module.child.terraform_data.previous'), [12, 9], [11, path],
    ...(deposedKey === undefined ? [] : [stringField(7, deposedKey)]),
  ]);
  const remoteDelete = wireMessage([
    stringField(8, 'provider["terraform.io/builtin/terraform"]'), stringField(13, 'data.terraform_remote_state.old'),
    [9, wireMessage([[1, 5], [2, valueMessage(remoteStateValue(), remoteStateType)]])],
  ]);
  const state = JSON.stringify({
    version: 4, terraform_version: '1.9.0', serial: 8, lineage: 'with-output',
    outputs: { previous: { value: 'old', type: ['string'], sensitive: false } }, resources: [],
  });
  const result = await inspectTerraformPlan(archive([
    [3, resource('deposed-z')], [3, resource()], [3, resource('deposed-a')], [3, remoteDelete],
  ], '', [], state));
  const rendered = JSON.parse(result.json);
  assert.deepEqual(result.changes.map(({ deposedKey }) => deposedKey ?? ''), ['', 'deposed-a', 'deposed-z']);
  const replacement = rendered.resource_changes[0];
  assert.deepEqual(replacement.change.actions, ['create', 'delete']);
  assert.equal(replacement.previous_address, 'module.child.terraform_data.previous');
  assert.deepEqual(replacement.change.replace_paths, [['input']]);
  assert.deepEqual(replacement.change.importing, { id: 'external-id' });
  assert.equal(replacement.change.generated_config, 'resource "terraform_data" "item" {}');
  assert.deepEqual(replacement.change.before_sensitive, { input: true });
  assert.deepEqual(replacement.change.after_sensitive, { input: true });
  assert.equal(replacement.action_reason, 'replace_by_triggers');
  assert.equal(replacement.index, 'a');
  assert.equal(replacement.module_address, 'module.child');
  assert.equal(rendered.prior_state.values.outputs.previous.value, 'old');
  assert.equal(rendered.resource_changes.some((item) => item.address === 'data.terraform_remote_state.old'), false);
});

test('rejects invalid state, provider addresses, and unsupported change records', async () => {
  const invalidState = archive([]);
  invalidState.state = '{}';
  await assert.rejects(inspectTerraformPlan(invalidState, process.cwd()), /invalid state snapshot/);

  const invalidProvider = wireMessage([[8, Buffer.from('invalid')]]);
  await assert.rejects(inspectTerraformPlan(archive([[3, invalidProvider]]), process.cwd()), /invalid provider address/);

  const unsupportedChange = wireMessage([
    stringField(8, 'provider["terraform.io/builtin/terraform"]'),
    stringField(13, 'terraform_data.invalid'),
    [9, wireMessage([[1, 4]])],
  ]);
  await assert.rejects(inspectTerraformPlan(archive([[3, unsupportedChange]]), process.cwd()), /unsupported change action/);
});

test('inspects lifecycle and direct action invocations with an installed provider schema', {
  skip: process.platform === 'win32',
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-plan-json-actions-'));
  const previousDataDirectory = process.env.TF_DATA_DIR;
  process.env.TF_DATA_DIR = '.terraform';
  try {
    const fixture = fileURLToPath(new URL('./fixtures/action-provider.mjs', import.meta.url));
    installProviderFixture(directory, 'registry.terraform.io/example/test', 'test', fixture);
    const identitySource = 'registry.terraform.io/example/identity';
    const identityFixture = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));
    installProviderFixture(directory, identitySource, 'identity', identityFixture);

    const configType = {
      kind: 'object',
      attributes: new Map([['path', stringType], ['message', stringType], ['fail', boolType]]),
    };
    const config = objectValue(new Map([
      ['path', nullValue()], ['message', stringValue('recorded')], ['fail', nullValue()],
    ]));
    const provider = 'provider["registry.terraform.io/example/test"]';
    const lifecycle = wireMessage([
      stringField(1, 'terraform_data.item'), [2, 2], [3, 0], [4, 0], [5, 2],
    ]);
    const invoke = wireMessage([stringField(1, 'terraform_data.item')]);
    const invocation = (address, triggerField, trigger) => wireMessage([
      stringField(1, address), stringField(2, provider), [4, valueMessage(config, configType)], [triggerField, trigger],
    ]);
    const deferredInvocation = wireMessage([
      [1, wireMessage([[1, 2]])], [2, invocation('action.test_record.deferred', 7, invoke)],
    ]);
    const result = await inspectTerraformPlan(archive([
      stringField(14, '1.9.0'), [25, 1],
      [30, invocation('action.test_record.direct', 7, invoke)],
      [30, invocation('action.test_record.run', 6, lifecycle)],
      [31, deferredInvocation],
    ], '', [['.terraform.lock.hcl', readFileSync(join(directory, '.terraform.lock.hcl'))]]), directory);
    assert.deepEqual(result.actions.map(({ address }) => address), [
      'action.test_record.direct', 'action.test_record.run',
    ]);
    assert.equal(result.actions[0].resource, undefined);
    assert.equal(result.actions[1].resource, 'terraform_data.item');
    assert.equal(result.actions[1].event, 'AfterCreate');
    assert.match(result.json, /"action_invocations"/u);
    const deferred = JSON.parse(result.json).deferred_action_invocations;
    assert.equal(deferred[0].reason, 'resource_config_unknown');
    assert.equal(deferred[0].action_invocation.address, 'action.test_record.deferred');

    const actionPlan = (...messages) => archive([
      stringField(14, '1.9.0'), [25, 1], ...messages,
    ], '', [['.terraform.lock.hcl', readFileSync(join(directory, '.terraform.lock.hcl'))]]);
    const emptyInvoke = wireMessage([]);
    const directZ = invocation('action.test_record.zulu', 7, emptyInvoke);
    const directA = invocation('action.test_record.alpha', 7, invoke);
    const lifecycleAction = (address, resource, block, action, event) => invocation(address, 6, wireMessage([
      stringField(1, resource), [2, event], [3, block], [4, action], [5, 0],
    ]));
    const ordered = await inspectTerraformPlan(actionPlan(
      [30, lifecycleAction('action.test_record.resource_z', 'terraform_data.zulu', 1, 0, 3)],
      [30, directZ],
      [30, lifecycleAction('action.test_record.resource_a', 'terraform_data.alpha', 0, 2, 1)],
      [30, directA],
    ), directory);
    assert.deepEqual(ordered.actions.map(({ address }) => address), [
      'action.test_record.alpha', 'action.test_record.zulu',
      'action.test_record.resource_a', 'action.test_record.resource_z',
    ]);
    assert.equal(JSON.parse(ordered.json).action_invocations.find((item) => item.address === 'action.test_record.zulu').invoke_action_trigger.calling_resource_address, undefined);
    const sameResource = await inspectTerraformPlan(actionPlan(
      [30, lifecycleAction('action.test_record.event_z', 'terraform_data.same', 1, 2, 3)],
      [30, lifecycleAction('action.test_record.event_y', 'terraform_data.same', 1, 2, 1)],
      [30, lifecycleAction('action.test_record.action_x', 'terraform_data.same', 1, 1, 2)],
      [30, lifecycleAction('action.test_record.block_w', 'terraform_data.same', 0, 9, 2)],
    ), directory);
    assert.deepEqual(sameResource.actions.map(({ address }) => address), [
      'action.test_record.block_w', 'action.test_record.action_x',
      'action.test_record.event_y', 'action.test_record.event_z',
    ]);

    const unlocked = await inspectTerraformPlan(archive([[30, directA]]), directory);
    assert.equal(unlocked.actions.length, 1);
    const sensitivePath = wireMessage([[1, wireMessage([stringField(1, 'message')])]]);
    const sensitiveAction = wireMessage([
      stringField(1, 'action.test_record.sensitive'), stringField(2, provider),
      [4, valueMessage(config, configType)], [5, sensitivePath], [7, invoke],
    ]);
    const sensitive = await inspectTerraformPlan(actionPlan([30, sensitiveAction]), directory);
    assert.equal(JSON.parse(sensitive.json).action_invocations[0].config_sensitive.message, true);
    const unknownConfig = wireMessage([
      stringField(1, 'action.test_record.unknown'), stringField(2, provider),
      [4, valueMessage(unknownValue(configType), configType)], [7, invoke],
    ]);
    const unknownConfigResult = await inspectTerraformPlan(actionPlan([30, unknownConfig]), directory);
    assert.deepEqual(JSON.parse(unknownConfigResult.json).action_invocations[0].config_values, {});
    assert.deepEqual(JSON.parse(unknownConfigResult.json).action_invocations[0].config_sensitive, {});
    const nullConfig = wireMessage([
      stringField(1, 'action.test_record.null_config'), stringField(2, provider),
      [4, valueMessage(nullValue(configType), configType)], [7, invoke],
    ]);
    const nullConfigResult = await inspectTerraformPlan(actionPlan([30, nullConfig]), directory);
    assert.deepEqual(JSON.parse(nullConfigResult.json).action_invocations[0].config_sensitive, {});
    const missingReasonAction = wireMessage([[2, invocation('action.test_record.unknown_reason', 7, invoke)]]);
    const unknownReason = await inspectTerraformPlan(actionPlan([31, missingReasonAction]), directory);
    assert.equal(JSON.parse(unknownReason.json).deferred_action_invocations[0].reason, 'unknown');

    const itemType = { kind: 'object', attributes: new Map([['id', stringType], ['name', stringType]]) };
    const itemIdentityType = { kind: 'object', attributes: new Map([['id', stringType]]) };
    const itemValue = objectValue(new Map([['id', stringValue('item-id')], ['name', unknownValue(stringType)]]));
    const itemIdentity = objectValue(new Map([['id', stringValue('import-id')]]));
    const identityChange = wireMessage([
      [1, 1], [2, valueMessage(itemValue, itemType)],
      [5, wireMessage([[3, valueMessage(itemIdentity, itemIdentityType)]])],
      [7, valueMessage(objectValue(new Map([['id', stringValue('old-id')]])), itemIdentityType)],
      [8, valueMessage(objectValue(new Map([['id', stringValue('new-id')]])), itemIdentityType)],
    ]);
    const identityResource = wireMessage([
      stringField(8, `provider["${identitySource}"]`),
      stringField(13, 'module.child.example_item.item[2]'), [9, identityChange],
    ]);
    const dataChange = wireMessage([
      [1, 2], [2, valueMessage(itemValue, itemType)], [2, valueMessage(itemValue, itemType)],
    ]);
    const dataResource = wireMessage([
      stringField(8, `provider["${identitySource}"]`),
      stringField(13, 'data.example_lookup.item'), [9, dataChange],
    ]);
    const identityResult = await inspectTerraformPlan(archive([[3, identityResource], [3, dataResource]]), directory);
    const identityJson = JSON.parse(identityResult.json);
    const renderedIdentity = identityJson.resource_changes.find((item) => item.type === 'example_item');
    assert.equal(renderedIdentity.index, 2);
    assert.equal(renderedIdentity.module_address, 'module.child');
    assert.deepEqual(renderedIdentity.change.importing, { identity: { id: 'import-id' } });
    assert.deepEqual(renderedIdentity.change.before_identity, { id: 'old-id' });
    assert.deepEqual(renderedIdentity.change.after_identity, { id: 'new-id' });
    assert.deepEqual(renderedIdentity.change.after_unknown, { name: true });
    assert.equal(identityJson.resource_changes.find((item) => item.mode === 'data').type, 'example_lookup');

    const unknownIdentityChange = wireMessage([
      [1, 1], [2, valueMessage(itemValue, itemType)],
      [5, wireMessage([[3, valueMessage(unknownValue(itemIdentityType), itemIdentityType)]])],
    ]);
    const unknownIdentityResource = wireMessage([
      stringField(8, `provider["${identitySource}"]`), stringField(13, 'example_item.unknown_identity'), [9, unknownIdentityChange],
    ]);
    const unknownIdentity = JSON.parse((await inspectTerraformPlan(archive([[3, unknownIdentityResource]]), directory)).json);
    assert.deepEqual(unknownIdentity.resource_changes[0].change.importing, { identity: null });

    const nullIdentityChange = wireMessage([
      [1, 1], [2, valueMessage(itemValue, itemType)],
      [8, valueMessage(nullValue(itemIdentityType), itemIdentityType)],
    ]);
    const nullIdentityResource = wireMessage([
      stringField(8, `provider["${identitySource}"]`), stringField(13, 'example_item.null_identity'), [9, nullIdentityChange],
    ]);
    const unknownIdentityFieldChange = wireMessage([
      [1, 1], [2, valueMessage(itemValue, itemType)],
      [7, valueMessage(unknownValue(itemIdentityType), itemIdentityType)],
    ]);
    const unknownIdentityFieldResource = wireMessage([
      stringField(8, `provider["${identitySource}"]`), stringField(13, 'example_item.unknown_identity_field'), [9, unknownIdentityFieldChange],
    ]);
    const unknownBeforeChange = wireMessage([
      [1, 3], [2, valueMessage(unknownValue(itemType), itemType)], [2, valueMessage(itemValue, itemType)],
    ]);
    const unknownBeforeResource = wireMessage([
      stringField(8, `provider["${identitySource}"]`), stringField(13, 'example_item.unknown_before'), [9, unknownBeforeChange],
    ]);
    const edgeResources = JSON.parse((await inspectTerraformPlan(archive([
      [3, nullIdentityResource], [3, unknownBeforeResource], [3, unknownIdentityFieldResource],
    ]), directory)).json).resource_changes;
    assert.equal('before_identity' in edgeResources[0].change, false);
    assert.equal('after_identity' in edgeResources[0].change, false);
    assert.equal(edgeResources[1].change.before, null);
    assert.equal(edgeResources[2].change.before_identity, null);

    const malformedActions = [
      [wireMessage([stringField(1, 'not-an-action'), stringField(2, provider), [4, valueMessage(config, configType)], [7, invoke]]), /invalid action invocation/],
      [wireMessage([stringField(1, 'action.missing.run'), stringField(2, provider), [4, valueMessage(config, configType)], [7, invoke]]), /invalid action invocation/],
      [wireMessage([stringField(1, 'action.test_record.missing_config'), stringField(2, provider), [7, invoke]]), /invalid action invocation/],
      [wireMessage([stringField(1, 'action.test_record.missing_trigger'), stringField(2, provider), [4, valueMessage(config, configType)]]), /without a trigger/],
      [wireMessage([
        stringField(1, 'action.test_record.invalid_event'), stringField(2, provider), [4, valueMessage(config, configType)],
        [6, wireMessage([stringField(1, 'terraform_data.item'), [2, 99]])],
      ]), /invalid action trigger/],
    ];
    for (const [message, expected] of malformedActions) {
      await assert.rejects(inspectTerraformPlan(actionPlan([30, message]), directory), expected);
    }

    const missingResourceProvider = wireMessage([
      stringField(8, 'provider["registry.terraform.io/example/missing"]'), stringField(13, 'missing_resource.item'),
    ]);
    await assert.rejects(inspectTerraformPlan(archive([[3, missingResourceProvider]]), directory), /no installed or locked version/);
    const missingActionProvider = wireMessage([
      stringField(1, 'action.record.run'), stringField(2, 'provider["registry.terraform.io/example/missing"]'),
    ]);
    await assert.rejects(inspectTerraformPlan(archive([[30, missingActionProvider]]), directory), /no installed or locked version/);
    const invalidActionProvider = wireMessage([
      stringField(1, 'action.test_record.bad_provider'), stringField(2, 'invalid-provider'),
    ]);
    await assert.rejects(inspectTerraformPlan(archive([[30, invalidActionProvider]]), directory), /invalid action provider address/);

    const deferredResource = wireMessage([
      stringField(8, 'provider["terraform.io/builtin/terraform"]'),
      stringField(13, 'terraform_data.later'),
      [9, wireMessage([[1, 1], [2, valueMessage(terraformDataValue('later', 'ready'), terraformDataType)]])],
    ]);
    const deferredUnknown = wireMessage([[1, wireMessage([[1, 99]])], [2, deferredResource]]);
    const deferredResult = await inspectTerraformPlan(archive([[27, deferredUnknown]]), directory);
    assert.equal(JSON.parse(deferredResult.json).deferred_changes[0].reason, 'unknown');
    await assert.rejects(inspectTerraformPlan(archive([[27, wireMessage([[1, wireMessage([[1, 1]])]])]]), directory), /invalid deferred change/);
    await assert.rejects(inspectTerraformPlan(archive([[31, wireMessage([[1, wireMessage([[1, 1]])]])]]), directory), /invalid deferred action/);
  } finally {
    if (previousDataDirectory === undefined) delete process.env.TF_DATA_DIR;
    else process.env.TF_DATA_DIR = previousDataDirectory;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('rejects incomplete resource, output, variable, and check records', async () => {
  await assert.rejects(inspectTerraformPlan(archive([[4, wireMessage([])]]), process.cwd()), /invalid output change/);
  await assert.rejects(inspectTerraformPlan(archive([[2, wireMessage([stringField(1, 'missing')])]]), process.cwd()), /invalid variable/);
  await assert.rejects(inspectTerraformPlan(archive([[4, wireMessage([
    stringField(1, 'missing_value'), [2, wireMessage([[1, 1]])],
  ])]]), process.cwd()), /without its value/);
  const noProvider = wireMessage([
    stringField(13, 'terraform_data.item'), [9, wireMessage([[1, 1]])],
  ]);
  await assert.rejects(inspectTerraformPlan(archive([[3, noProvider]]), process.cwd()), /invalid provider address/);
  const noChange = wireMessage([stringField(8, 'provider["terraform.io/builtin/terraform"]'), stringField(13, 'terraform_data.item')]);
  await assert.rejects(inspectTerraformPlan(archive([[3, noChange]]), process.cwd()), /invalid resource change/);
  const unsupportedType = wireMessage([
    stringField(8, 'provider["terraform.io/builtin/terraform"]'), stringField(13, 'terraform_unknown.item'),
    [9, wireMessage([[1, 1]])],
  ]);
  await assert.rejects(inspectTerraformPlan(archive([[3, unsupportedType]]), process.cwd()), /No schema is available/);
  const unknownImport = wireMessage([
    stringField(8, 'provider["terraform.io/builtin/terraform"]'), stringField(13, 'terraform_data.imported'),
    [9, wireMessage([[1, 1], [2, valueMessage(unknownValue(terraformDataType), terraformDataType)], [5, wireMessage([[2, 1]])]])],
  ]);
  const invalidImport = wireMessage([
    stringField(8, 'provider["terraform.io/builtin/terraform"]'), stringField(13, 'terraform_data.invalid_import'),
    [9, wireMessage([[1, 1], [2, valueMessage(terraformDataValue('invalid_import', 'ready'), terraformDataType)], [5, wireMessage([])]])],
  ]);
  const imported = await inspectTerraformPlan(archive([[3, unknownImport]]), process.cwd());
  assert.deepEqual(JSON.parse(imported.json).resource_changes[0].change.importing, { unknown: true });
  assert.deepEqual(JSON.parse(imported.json).resource_changes[0].change.after_unknown, { id: true, input: true, output: true, store: { input: true, output: true, replace: true, sensitive: true, sensitive_output: true, version: true }, triggers_replace: true });
  await assert.rejects(inspectTerraformPlan(archive([[3, invalidImport]]), process.cwd()), /invalid import identity/);
  const check = wireMessage([[1, 1], stringField(2, 'terraform_data.item'), [3, 99]]);
  const result = await inspectTerraformPlan(archive([[19, check]]), process.cwd());
  assert.deepEqual(JSON.parse(result.json).checks[0], {
    address: { kind: 'resource', mode: 'managed', type: 'terraform_data', name: 'item', to_display: 'terraform_data.item' },
    status: 'unknown',
  });
  const outputCheck = wireMessage([
    [1, 2], stringField(2, 'module.child.output.value'), [3, 99],
    [4, wireMessage([stringField(1, '.output.value'), [2, 99]])],
  ]);
  const resourceCheck = wireMessage([
    [1, 1], stringField(2, 'module.child.terraform_data.item[0]'), [3, 1],
    [4, wireMessage([stringField(1, 'module.child.terraform_data.item[0]'), [2, 99], stringField(3, 'unknown result')])],
  ]);
  const detailedChecks = JSON.parse((await inspectTerraformPlan(archive([[19, outputCheck], [19, resourceCheck]]), process.cwd())).json).checks;
  assert.equal(detailedChecks[0].address.module, 'module.child');
  assert.equal(detailedChecks[0].instances[0].status, 'unknown');
  assert.equal(detailedChecks[0].instances[0].address.module, undefined);
  assert.equal(detailedChecks[1].instances[0].address.instance_key, 0);
  assert.equal(detailedChecks[1].instances[0].problems[0].message, 'unknown result');
  await assert.rejects(inspectTerraformPlan(archive([[19, wireMessage([[1, 9], stringField(2, 'invalid')])]]), process.cwd()), /invalid check address/);
  const malformedValue = wireMessage([stringField(1, 'result'), [2, wireMessage([[1, 1], [2, wireMessage([])]])]]);
  await assert.rejects(inspectTerraformPlan(archive([[4, malformedValue]]), process.cwd()), /unsupported value encoding/);
});
