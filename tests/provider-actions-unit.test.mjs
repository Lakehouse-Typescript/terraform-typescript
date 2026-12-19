import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { planProviderActions } from '../dist/operations/provider-actions.js';
import { decodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { objectValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';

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

