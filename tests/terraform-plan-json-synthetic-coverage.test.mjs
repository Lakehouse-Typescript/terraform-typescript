import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { inspectTerraformPlan } from '../dist/operations/terraform-plan-json.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { boolType, dynamicType, nullValue, objectValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';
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

function archive(fields, config = '', extraFiles = []) {
  return {
    message: readPlanMessage(wireMessage(fields)),
    state: JSON.stringify({ version: 4, terraform_version: '1.9.0', serial: 3, lineage: 'synthetic', outputs: {}, resources: [] }),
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
    const platform = process.platform === 'win32' ? 'windows' : process.platform;
    const architecture = process.arch === 'x64' ? 'amd64' : process.arch === 'ia32' ? '386' : process.arch;
    const providerDirectory = join(directory, '.terraform', 'providers', 'registry.terraform.io', 'example', 'test', '0.1.0', `${platform}_${architecture}`);
    mkdirSync(providerDirectory, { recursive: true });
    const fixture = fileURLToPath(new URL('./fixtures/action-provider.mjs', import.meta.url));
    const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
    const executable = join(providerDirectory, `terraform-provider-test_v0.1.0${process.platform === 'win32' ? '.exe' : ''}`);
    writeFileSync(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`, { mode: 0o755 });
    lockProviderFixture(directory, 'registry.terraform.io/example/test');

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
  } finally {
    if (previousDataDirectory === undefined) delete process.env.TF_DATA_DIR;
    else process.env.TF_DATA_DIR = previousDataDirectory;
    rmSync(directory, { recursive: true, force: true });
  }
});
