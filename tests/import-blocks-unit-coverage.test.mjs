import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { PlanningError } from '../dist/operations/planning-error.js';
import { planImportBlocks } from '../dist/operations/import-blocks.js';
import {
  evaluateImportId,
  evaluateImportIdentity,
  optionalAttribute,
  requiredAttribute,
  resourceAddress,
  validateImportBlock,
} from '../dist/operations/import-blocks.js';
import { parseStateFile } from '../dist/state/statefile.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import {
  dynamicType,
  mapValue,
  objectValue,
  numberValue,
  stringValue,
  unknownValue,
  withEphemeral,
  withSensitive,
} from '../dist/runtime/value.js';

function block(source) {
  const parsed = parseHcl(source, 'import-unit.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const result = parsed.body.items.find((item) => item.kind === 'block' && item.type === 'import');
  assert.ok(result);
  return result;
}

function attribute(source, name) {
  const result = block(`import {\n  ${name} = ${source}\n}`);
  return result.body.items.find((item) => item.kind === 'attribute' && item.name === name);
}

function duplicateAttribute(source, name) {
  const result = block(source);
  const original = result.body.items.find((item) => item.kind === 'attribute' && item.name === name);
  assert.ok(original);
  return {
    ...result,
    body: { ...result.body, items: [...result.body.items, { ...original }] },
  };
}

function variableScope(values) {
  return { var: objectValue(new Map(Object.entries(values))) };
}

function expectPlanningError(operation, message) {
  assert.throws(operation, (error) => error instanceof PlanningError && error.message.includes(message));
}

test('validates import block arguments and attribute lookup', () => {
  const valid = block(`import {
    to = terraform_data.item
    id = "record-1"
  }`);
  assert.doesNotThrow(() => validateImportBlock(valid));
  assert.equal(optionalAttribute(valid, 'id')?.name, 'id');
  assert.equal(optionalAttribute(valid, 'missing'), undefined);
  expectPlanningError(() => requiredAttribute(valid, 'identity'), 'requires the "identity" argument');

  expectPlanningError(() => validateImportBlock(block(`import {
    count = 1
    to = terraform_data.item
    id = "record-1"
  }`)), 'support for_each but not count');
  expectPlanningError(() => validateImportBlock(duplicateAttribute(`import {
    to = terraform_data.item
    id = "one"
  }`, 'id')), 'specified more than once');
  expectPlanningError(() => validateImportBlock(block(`import {
    to = terraform_data.item
    id = "record-1"
    unsupported = true
  }`)), 'Unsupported import block argument');
  expectPlanningError(() => validateImportBlock(block(`import {
    to = terraform_data.item
    id = "record-1"
    lifecycle {}
  }`)), 'Nested "lifecycle" blocks are not supported');
  expectPlanningError(() => optionalAttribute(duplicateAttribute(`import {
    id = "one"
  }`, 'id'), 'id'), 'specified more than once');
});

test('evaluates known import IDs and rejects invalid, sensitive, and ephemeral IDs', () => {
  assert.equal(evaluateImportId(attribute('"static-id"', 'id'), {}), 'static-id');
  assert.equal(evaluateImportId(attribute('var.id', 'id'), variableScope({ id: stringValue('variable-id') })), 'variable-id');
  expectPlanningError(() => evaluateImportId(attribute('var.id', 'id'), variableScope({ id: unknownValue() })), 'known string');
  expectPlanningError(() => evaluateImportId(attribute('var.id', 'id'), variableScope({ id: numberValue(1) })), 'known string');
  expectPlanningError(() => evaluateImportId(attribute('var.id', 'id'), variableScope({ id: withSensitive(stringValue('hidden'), true) })), 'sensitive or ephemeral');
  expectPlanningError(() => evaluateImportId(attribute('var.id', 'id'), variableScope({ id: withEphemeral(stringValue('short-lived'), true) })), 'sensitive or ephemeral');
  expectPlanningError(() => evaluateImportId(attribute('""', 'id'), {}), 'non-empty string');
});

test('evaluates object and map import identities with mark checks', () => {
  assert.equal(evaluateImportIdentity(attribute('{ id = "record-1" }', 'identity'), {}).type.kind, 'object');
  assert.equal(evaluateImportIdentity(attribute('var.identity', 'identity'), variableScope({
    identity: mapValue(new Map([['id', stringValue('record-2')]])),
  })).type.kind, 'map');
  expectPlanningError(() => evaluateImportIdentity(attribute('var.identity', 'identity'), variableScope({
    identity: unknownValue({ kind: 'object', attributes: new Map() }),
  })), 'known object');
  expectPlanningError(() => evaluateImportIdentity(attribute('[]', 'identity'), {}), 'known object');
  expectPlanningError(() => evaluateImportIdentity(attribute('var.identity', 'identity'), variableScope({
    identity: withSensitive(objectValue(new Map([['id', stringValue('hidden')]])), true),
  })), 'sensitive or ephemeral');
  expectPlanningError(() => evaluateImportIdentity(attribute('var.identity', 'identity'), variableScope({
    identity: withEphemeral(objectValue(new Map([['id', stringValue('temporary')]])), true),
  })), 'sensitive or ephemeral');
});

test('constructs resource addresses for attributes, grouping, literal and scoped keys', () => {
  assert.equal(resourceAddress(attribute('terraform_data.item', 'to').value, {}), 'terraform_data.item');
  assert.equal(resourceAddress(attribute('(terraform_data.item)', 'to').value, {}), 'terraform_data.item');
  const base = attribute('terraform_data.item', 'to').value;
  const index = attribute('0', 'to').value;
  assert.equal(resourceAddress({
    kind: 'access',
    expression: base,
    steps: [{ kind: 'index', expression: index }],
    range: base.range,
  }, {}), 'terraform_data.item[0]');
  assert.equal(resourceAddress(attribute('terraform_data.item[0]', 'to').value, {}), 'terraform_data.item[0]');
  assert.equal(resourceAddress(attribute('terraform_data.item["blue"]', 'to').value, {}), 'terraform_data.item["blue"]');
  assert.equal(resourceAddress(attribute('terraform_data.item[var.key]', 'to').value, variableScope({ key: stringValue('blue') })), 'terraform_data.item["blue"]');
  assert.equal(resourceAddress(attribute('terraform_data.item[var.key]', 'to').value, variableScope({ key: numberValue('7') })), 'terraform_data.item[7]');
  expectPlanningError(() => resourceAddress(attribute('"not-an-address"', 'to').value, {}), 'must be a resource address');
  expectPlanningError(() => resourceAddress(attribute('terraform_data.item[*]', 'to').value, {}), 'Splat expressions');
});

test('rejects unknown, marked, invalid, fractional, negative, and oversized address keys', () => {
  const expression = (value) => attribute(`terraform_data.item[${value}]`, 'to').value;
  expectPlanningError(() => resourceAddress(expression('var.key'), variableScope({ key: unknownValue() })), 'known and non-sensitive');
  expectPlanningError(() => resourceAddress(expression('var.key'), variableScope({ key: withSensitive(stringValue('secret'), true) })), 'known and non-sensitive');
  expectPlanningError(() => resourceAddress(expression('var.key'), variableScope({ key: numberValue('1.5') })), 'whole numbers or strings');
  expectPlanningError(() => resourceAddress(expression('-1'), {}), 'outside the supported range');
  expectPlanningError(() => resourceAddress(expression('9007199254740992'), {}), 'outside the supported range');
  expectPlanningError(() => resourceAddress(expression('true'), {}), 'numbers or strings');
});

test('checks explicit provider references and formats provider operation addresses', async () => {
  const scope = Buffer.from(encodeDynamicValue(objectValue(new Map()), dynamicType).msgpack).toString('base64');
  const stateResult = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: 'import-blocks-unit',
    outputs: {},
    resources: [],
  }));
  assert.equal(stateResult.diagnostics.length, 0);
  const state = stateResult.state;
  assert.ok(state);
  const basePlan = {
    format_version: 1,
    terraform_version: '1.17.3',
    directory: '/tmp',
    workspace: 'default',
    state_file: '/tmp/terraform.tfstate',
    prior_serial: '1',
    prior_lineage: 'import-blocks-unit',
    changes: [],
    outputs_changed: false,
    changed: false,
    resulting_state: '{}',
    provider_outputs: { blocks: [], scope },
    provider_operations: [
      { type_name: 'example_item', resource_name: 'first', action: 'no-op', dependencies: [] },
      { module_address: 'module.child', type_name: 'example_item', resource_name: 'second',
        instance_key: { kind: 'number', value: 0 }, action: 'no-op', dependencies: [] },
      { type_name: 'example_item', resource_name: 'third',
        instance_key: { kind: 'string', value: 'blue' }, action: 'no-op', dependencies: [] },
    ],
  };
  const configuration = (source) => ({
    directory: '/tmp',
    files: [{ filename: 'main.tf', parseResult: parseHcl(source, 'main.tf') }],
  });
  await assert.rejects(planImportBlocks({
    configuration: configuration(`import {
      to = terraform_data.item
      id = "record"
    }`),
    directory: '/tmp',
    state,
    plan: basePlan,
    rebuild: async (current) => basePlan,
  }), /does not match a configured resource instance/);

  await assert.rejects(planImportBlocks({
    configuration: configuration(`resource "terraform_data" "item" {
      provider = example.other
    }
    import {
      to = terraform_data.item
      id = "record"
      provider = example.alias
    }`),
    directory: '/tmp',
    state,
    plan: { ...basePlan, provider_operations: [] },
    rebuild: async (current) => basePlan,
  }), /must match the explicit provider/);

  const importConfiguration = configuration(`import {
    to = terraform_data.item
    id = "record"
  }`);
  await assert.rejects(planImportBlocks({
    configuration: importConfiguration,
    directory: '/tmp',
    state,
    plan: { ...basePlan, provider_outputs: undefined },
    rebuild: async (current) => basePlan,
  }), /configured resource target/);
  await assert.rejects(planImportBlocks({
    configuration: importConfiguration,
    directory: '/tmp',
    state,
    plan: { ...basePlan, provider_outputs: { blocks: [], scope: '' } },
    rebuild: async (current) => basePlan,
  }), /scope is unavailable/);
  const unknownScope = Buffer.from(encodeDynamicValue(unknownValue(dynamicType), dynamicType).msgpack).toString('base64');
  await assert.rejects(planImportBlocks({
    configuration: importConfiguration,
    directory: '/tmp',
    state,
    plan: { ...basePlan, provider_outputs: { blocks: [], scope: unknownScope } },
    rebuild: async (current) => basePlan,
  }), /scope is not a known object/);
  await assert.rejects(planImportBlocks({
    configuration: configuration(`import {
      to = terraform_data.item
    }`),
    directory: '/tmp',
    state,
    plan: basePlan,
    rebuild: async (current) => basePlan,
  }), /exactly one of id or identity/);
  await assert.rejects(planImportBlocks({
    configuration: configuration(`import {
      to = terraform_data.item
      id = "record"
      identity = { key = "record" }
    }`),
    directory: '/tmp',
    state,
    plan: basePlan,
    rebuild: async (current) => basePlan,
  }), /exactly one of id or identity/);
  const notSelected = await planImportBlocks({
    configuration: importConfiguration,
    directory: '/tmp',
    state,
    plan: basePlan,
    targetSelection: { allowsAddress: () => false },
    rebuild: async (current) => basePlan,
  });
  assert.strictEqual(notSelected, basePlan);
  await assert.rejects(planImportBlocks({
    configuration: configuration(`resource "terraform_data" "item" {
      provider = example.other
    }
    import {
      to = terraform_data.item
      id = "record"
      provider = example.alias
    }`),
    directory: '/tmp',
    state,
    plan: { ...basePlan, provider_operations: [], generatedAddresses: undefined },
    generatedAddresses: new Set(['terraform_data.item']),
    rebuild: async (current) => basePlan,
  }), /does not match a configured resource instance/);
  const identityImport = configuration(`import {
    to = terraform_data.item
    identity = { key = "record" }
  }`);
  await assert.rejects(planImportBlocks({
    configuration: identityImport,
    directory: '/tmp',
    state,
    plan: {
      ...basePlan,
      terraform_data_operations: [{ resource_name: 'item', action: 'no-op', dependencies: [] }],
    },
    rebuild: async (current) => basePlan,
  }), /does not support identity imports/);
});
