import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { planProviderActions } from '../dist/operations/provider-actions.js';
import { decodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { listValue, objectValue, stringType, stringValue, unknownValue, withEphemeral } from '../dist/runtime/value.js';

const source = 'registry.terraform.io/example/test';
const schema = {
  version: 2,
  attributes: new Map([['message', {
    name: 'message', type: stringType, required: true, optional: false, computed: false, sensitive: true, writeOnly: false,
  }]]),
  nestedBlocks: new Map(),
  valueType: { kind: 'object', attributes: new Map([['message', stringType]]) },
};

function parse(lines) {
  const parsed = parseHcl(lines.join('\n') + '\n');
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.body.items;
}

function provider(overrides = {}) {
  return {
    fields: {
      source,
      provider_version: '0.1.0',
      protocol_version: 6,
      provider_local_name: 'test',
      provider_config: '',
      provider_config_explicit: false,
    },
    connection: { call: async () => ({}) },
    schema: new Map([['test_record', schema]]),
    ...overrides,
  };
}

function context(blocks, overrides = {}) {
  return {
    blocks,
    resources: [],
    scope: {},
    replay: true,
    providerFor: async () => provider(),
    encodeScope: (scope) => JSON.stringify(Object.keys(scope).sort()),
    checkDiagnostics: () => {},
    ...overrides,
  };
}

test('replays direct action invocations with saved schema and sensitive paths', async () => {
  const blocks = parse([
    'action "test_record" "run" {',
    '  config { message = "hello" }',
    '}',
  ]);
  const calls = [];
  const invocations = await planProviderActions(context(blocks, {
    invokeAction: 'action.test_record.run',
    providerFor: async () => {
      calls.push('provider');
      return provider();
    },
  }));

  assert.deepEqual(calls, ['provider']);
  assert.equal(invocations.length, 1);
  assert.equal(invocations[0].source, source);
  assert.equal(invocations[0].schema_version, 2);
  assert.deepEqual(invocations[0].trigger, { kind: 'invoke' });
  assert.ok(invocations[0].sensitive_paths);
  assert.equal(decodeDynamicValue({ msgpack: Buffer.from(invocations[0].config_value, 'base64') }, schema.valueType)
    .value.get('message').value, 'hello');
});

test('rejects unknown direct invocations and missing action schemas', async () => {
  const blocks = parse([
    'action "test_record" "run" {',
    '  config { message = value }',
    '}',
  ]);
  await assert.rejects(planProviderActions(context(blocks, {
    invokeAction: 'action.test_record.run',
    scope: { value: unknownValue(stringType) },
  })), /contains unknown values/);

  await assert.rejects(planProviderActions(context(blocks, {
    invokeAction: 'action.test_record.run',
    providerFor: async () => provider({ schema: new Map() }),
  })), /does not define action/);
});

test('plans lifecycle action events from a resource change', async () => {
  const blocks = parse([
    'action "test_record" "run" {',
    '  config { message = caller.input }',
    '}',
    'resource "terraform_data" "item" {',
    '  input = "after"',
    '  lifecycle {',
    '    action_trigger {',
    '      events = [before_update, after_update]',
    '      actions = [action.test_record.run]',
    '      on_failure = continue',
    '    }',
    '    action_trigger {',
    '      events = [after_update]',
    '      actions = [action.test_record.run]',
    '      condition = false',
    '    }',
    '  }',
    '}',
  ]);
  const actionBlock = blocks.find((item) => item.kind === 'block' && item.type === 'action');
  const resourceBlock = blocks.find((item) => item.kind === 'block' && item.type === 'resource');
  const before = objectValue(new Map([['input', stringValue('before')]]));
  const after = objectValue(new Map([['input', stringValue('after')]]));
  const invocations = await planProviderActions(context(blocks, {
    replay: false,
    resources: [{
      address: 'terraform_data.item', block: resourceBlock, action: 'update', scope: {}, before, after,
    }],
    providerFor: async () => provider(),
    checkDiagnostics: () => {},
  }));

  assert.equal(invocations.length, 2);
  assert.deepEqual(invocations.map((item) => item.trigger.event), ['before_update', 'after_update']);
  assert.deepEqual(invocations.map((item) => item.trigger.on_failure), ['continue', 'continue']);
  assert.equal(invocations[0].action_block, actionBlock);
});

test('validates and plans actions while distinguishing empty and deferred responses', async () => {
  const blocks = parse([
    'action "test_record" "run" {',
    '  config { message = "hello" }',
    '}',
  ]);
  const calls = [];
  const invocations = await planProviderActions(context(blocks, {
    replay: false,
    invokeAction: 'action.test_record.run',
    providerFor: async () => provider({
      connection: { call: async (method) => { calls.push(method); return {}; } },
    }),
  }));
  assert.equal(invocations.length, 1);
  assert.deepEqual(calls, ['validateActionConfig', 'validateActionConfig', 'planAction']);

  await assert.rejects(planProviderActions(context(blocks, {
    replay: false,
    invokeAction: 'action.test_record.run',
    providerFor: async () => provider({
      connection: { call: async (method) => method === 'planAction' ? { deferred: { reason: 'unknown' } } : {} },
    }),
  })), /Provider deferred action/);
});

test('rejects unknown and ephemeral destroy-action configurations', async () => {
  const blocks = parse([
    'action "test_record" "run" {',
    '  config { message = caller.input }',
    '}',
    'resource "terraform_data" "item" {',
    '  lifecycle {',
    '    action_trigger {',
    '      events = [before_destroy]',
    '      actions = [action.test_record.run]',
    '    }',
    '  }',
    '}',
  ]);
  const resourceBlock = blocks.find((item) => item.kind === 'block' && item.type === 'resource');
  const resource = {
    address: 'terraform_data.item',
    block: resourceBlock,
    action: 'delete',
    scope: {},
    before: objectValue(new Map([['input', unknownValue(stringType)]])),
    after: objectValue(new Map()),
  };
  await assert.rejects(planProviderActions(context(blocks, { resources: [resource] })),
    /Action configuration must be known to plan a destroy action/);

  resource.before = objectValue(new Map([['input', withEphemeral(stringValue('short-lived'), true)]]));
  const writeOnlySchema = {
    ...schema,
    attributes: new Map([['message', { ...schema.attributes.get('message'), writeOnly: true }]]),
  };
  await assert.rejects(planProviderActions(context(blocks, {
    resources: [resource],
    providerFor: async () => provider({ schema: new Map([['test_record', writeOnlySchema]]) }),
  })),
    /destroy action configuration cannot contain ephemeral values/);
});

test('rejects null conditions, undeclared actions, and invalid expanded action keys', async () => {
  const action = [
    'action "test_record" "run" {',
    '  count = 1',
    '  config { message = "hello" }',
    '}',
  ];
  const resource = (condition, reference) => [
    'resource "terraform_data" "item" {',
    '  lifecycle {',
    '    action_trigger {',
    '      events = [after_create]',
    `      actions = [${reference}]`,
    `      condition = ${condition}`,
    '    }',
    '  }',
    '}',
  ];
  const blocks = parse([...action, ...resource('null', 'action.test_record.run[0]')]);
  const resourceBlock = blocks.find((item) => item.kind === 'block' && item.type === 'resource');
  const resourceChange = {
    address: 'terraform_data.item', block: resourceBlock, action: 'create', scope: {},
    before: objectValue(new Map()), after: objectValue(new Map()),
  };
  await assert.rejects(planProviderActions(context(blocks, { resources: [resourceChange] })),
    /action trigger condition must be a boolean/);

  const missing = parse([
    'action "test_record" "run" {',
    '  config { message = "hello" }',
    '}',
    'resource "terraform_data" "item" {',
    '  lifecycle {',
    '    action_trigger {',
    '      events = [after_create]',
    '      actions = [action.test_record.missing]',
    '    }',
    '  }',
    '}',
  ]);
  await assert.rejects(planProviderActions(context(missing, { resources: [resourceChange] })), /is not declared/);

  const missingKey = parse([...action, ...resource('true', 'action.test_record.run')]);
  const missingKeyResource = missingKey.find((item) => item.kind === 'block' && item.type === 'resource');
  await assert.rejects(planProviderActions(context(missingKey, { resources: [{ ...resourceChange, block: missingKeyResource }] })),
    /expanded action requires an instance key/);

  const nonexistentKey = parse([...action, ...resource('true', 'action.test_record.run[2]')]);
  const nonexistentResource = nonexistentKey.find((item) => item.kind === 'block' && item.type === 'resource');
  await assert.rejects(planProviderActions(context(nonexistentKey, { resources: [{ ...resourceChange, block: nonexistentResource }] })),
    /Action instance .* does not exist/);
});

test('handles for_each provider actions, missing invoke callers, and keyed destroy fallbacks', async () => {
  const expanded = parse([
    'action "test_record" "run" {',
    '  for_each = { east = "east" }',
    '  config { message = "hello" }',
    '}',
  ]);
  const plannedExpanded = await planProviderActions(context(expanded, {
    replay: false,
    invokeAction: 'action.test_record.run["east"]',
  }));
  assert.equal(plannedExpanded.length, 1);
  assert.deepEqual(plannedExpanded[0].instance_key, { kind: 'string', value: 'east' });

  const callerBlocks = parse([
    'action "test_record" "run" {',
    '  config { message = caller.input }',
    '}',
    'resource "terraform_data" "item" {',
    '  lifecycle {',
    '    action_trigger {',
    '      events = [after_create]',
    '      actions = [action.test_record.run]',
    '    }',
    '  }',
    '}',
  ]);
  await assert.rejects(planProviderActions(context(callerBlocks, {
    invokeAction: 'action.test_record.run',
    existingCallers: [],
  })), /was not found for action/);

  const destroyBlocks = parse([
    'action "test_record" "run" {',
    '  config { message = "cleanup" }',
    '}',
    'resource "terraform_data" "item" {',
    '  lifecycle {',
    '    action_trigger {',
    '      events = [before_destroy]',
    '      actions = [action.test_record.run]',
    '    }',
    '  }',
    '}',
  ]);
  const destroyResource = destroyBlocks.find((item) => item.kind === 'block' && item.type === 'resource');
  const destroyed = await planProviderActions(context(destroyBlocks, {
    resources: [{
      address: 'terraform_data.item[2]',
      block: destroyResource,
      action: 'delete',
      scope: {},
      instanceKey: { kind: 'number', value: 2 },
      before: objectValue(new Map([['input', stringValue('cleanup')]])),
      after: objectValue(new Map()),
    }],
  }));
  assert.equal(destroyed.length, 1);
  assert.deepEqual(destroyed[0].trigger, {
    kind: 'lifecycle', resource_address: 'terraform_data.item[2]', event: 'before_destroy',
    block_index: 0, action_index: 0, on_failure: 'halt',
  });
});

test('rejects direct actions whose nested list configuration remains unknown', async () => {
  const listType = { kind: 'list', elementType: stringType };
  const listSchema = {
    ...schema,
    attributes: new Map([['message', {
      name: 'message', type: listType, required: true, optional: false, computed: false, sensitive: false, writeOnly: false,
    }]]),
    valueType: { kind: 'object', attributes: new Map([['message', listType]]) },
  };
  const blocks = parse([
    'action "test_record" "run" {',
    '  config { message = values }',
    '}',
  ]);
  await assert.rejects(planProviderActions(context(blocks, {
    invokeAction: 'action.test_record.run',
    scope: { values: unknownValue(listType) },
    providerFor: async () => provider({ schema: new Map([['test_record', listSchema]]) }),
  })), /contains unknown values/);

  await assert.rejects(planProviderActions(context(blocks, {
    invokeAction: 'action.test_record.run',
    scope: { values: listValue([unknownValue(stringType)]) },
    providerFor: async () => provider({ schema: new Map([['test_record', listSchema]]) }),
  })), /contains unknown values/);
});

