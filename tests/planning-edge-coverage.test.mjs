import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectVariables,
  collectLocals,
  buildExecutionPlanWithOutputs,
  expandBlockInstances,
  renderPlan,
  applySavedPlan,
  conditionScopeMetadata,
  importTerraformDataState,
  makeConditionOnlyOperation,
  applyTerraformDataCreatesToState,
  applyTerraformDataOperationToState,
  parseSavedPlan,
  parseVariableOverride,
  planVariableMetadata,
  outputsEqual,
  providerEphemeralAddress,
  resolveLocals,
  terraformDataAddress,
  evaluateOutputs,
  terraformDataResourceValues,
  validateOperationDependencyGraph,
  validateTerraformDataBlock,
  valueWithUnknownsAsNull,
} from '../dist/operations/planning.js';
import { parseHcl } from '../dist/hcl/parser.js';
import { parseHclJson } from '../dist/hcl/json.js';
import {
  boolType,
  booleanValue,
  dynamicType,
  listValue,
  mapValue,
  nullValue,
  numberValue,
  objectValue,
  setValue,
  stringValue,
  stringType,
  tupleValue,
  unknownValue,
  withEphemeral,
  withSensitive,
} from '../dist/runtime/value.js';
import { decodeDynamicValue, encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';
import { terraformDataType } from '../dist/state/terraform-data.js';

function blocks(source) {
  const parsed = parseHcl(source, 'planning-edge.tf');
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.body.items.filter((item) => item.kind === 'block');
}

function block(source) {
  const [result] = blocks(source);
  assert.ok(result);
  return result;
}

function variableScope(name, value) {
  return { var: objectValue(new Map([[name, value]])) };
}

test('validates variable override names and assignment boundaries', () => {
  assert.throws(() => parseVariableOverride('=value'), /Invalid variable assignment/);
  assert.throws(() => parseVariableOverride(' value=one'), /surrounding whitespace/);
  assert.throws(() => parseVariableOverride('bad name=one'), /Invalid variable name/);

  const missing = blocks('variable "value" {}');
  assert.throws(() => collectVariables(missing, new Map()), /is not set and has no default/);
  assert.equal(collectVariables(missing, new Map(), true).get('value').state, 'null');
  assert.throws(() => collectVariables(blocks('variable "value" {}\nvariable "value" {}'), new Map()), /declared more than once/);
  assert.throws(() => collectVariables([], new Map([['external', stringValue('one')]]), false, new Set(['external'])), /undeclared variable/);
  assert.throws(() => collectVariables(blocks('variable "value" {}'),
    new Map([['value', withEphemeral(stringValue('secret'), true)]])), /Ephemeral value cannot be assigned/);
  assert.throws(() => collectVariables(blocks(`variable "value" {
  nullable = false
  default = null
}`), new Map()), /does not accept a null/);
  assert.equal(collectVariables(blocks(`variable "value" {
  nullable = false
  default = null
}`), new Map(), true).get('value').state, 'null');

  let validated = false;
  const skippedValidation = collectVariables(blocks(`variable "value" {
  default = "ready"
  validation {
    condition = true
    error_message = "invalid"
  }
}`), new Map(), false, new Set(), undefined, undefined, () => { validated = true; }, () => false);
  assert.equal(skippedValidation.get('value').value, 'ready');
  assert.equal(validated, false);

  const nonliteralNullable = collectVariables(blocks(`variable "value" {
  default = "ready"
  nullable = var.nullable
}`), new Map());
  assert.equal(nonliteralNullable.get('value').value, 'ready');
});

test('compares saved-plan state, variable metadata, and output snapshots', () => {
  const currentStateResult = parseStateFile(emptyStateSource());
  assert.ok(currentStateResult.state);
  const currentState = currentStateResult.state;
  const plan = {
    workspace: 'blue',
    prior_serial: currentState.serial.toString(),
    prior_lineage: currentState.lineage,
    resulting_state: 'saved state',
  };
  assert.equal(applySavedPlan(plan, currentState, 'blue'), 'saved state');
  assert.throws(() => applySavedPlan(plan, currentState, 'default'), /belongs to workspace/);
  assert.throws(() => applySavedPlan({ ...plan, prior_serial: '1' }, currentState, 'blue'), /state changed/);

  const variableBlocks = blocks(`variable "plain" { default = "value" }
variable "token" { ephemeral = true }
`);
  const variables = new Map([
    ['plain', stringValue('value')],
    ['token', withEphemeral(stringValue('secret'), true)],
  ]);
  const metadata = planVariableMetadata(variableBlocks, variables, variables);
  assert.deepEqual(metadata.ephemeral_variables, ['token']);
  assert.deepEqual(metadata.apply_time_variables, ['token']);
  assert.equal(metadata.variable_blocks.length, 2);
  const plainMetadata = planVariableMetadata(blocks('variable "plain" {}'), new Map([['plain', stringValue('value')]]), new Map());
  assert.equal('ephemeral_variables' in plainMetadata, false);
  assert.equal('apply_time_variables' in plainMetadata, false);

  const previous = parseHclJson('{"value":{"value":"one","type":"string","sensitive":false}}').value;
  assert.ok(previous?.kind === 'object');
  const outputs = new Map([['value', { value: stringValue('one'), sensitive: false }]]);
  assert.equal(outputsEqual(previous, outputs), true);
  assert.equal(outputsEqual(previous, new Map()), false);
  const mismatchedType = parseHclJson('{"value":{"value":"one","type":"number","sensitive":false}}').value;
  assert.ok(mismatchedType?.kind === 'object');
  assert.equal(outputsEqual(mismatchedType, outputs), false);
  const invalidValue = parseHclJson('{"value":{"value":{},"type":"string","sensitive":false}}').value;
  assert.ok(invalidValue?.kind === 'object');
  assert.equal(outputsEqual(invalidValue, outputs), false);
  const mismatchedSensitivity = parseHclJson('{"value":{"value":"one","type":"string","sensitive":true}}').value;
  assert.ok(mismatchedSensitivity?.kind === 'object');
  assert.equal(outputsEqual(mismatchedSensitivity, outputs), false);
});

test('resolves local cycles and validates dependency graphs with provider steps', () => {
  const cyclicLocals = blocks(`locals {
  first = local.second
  second = local.first
}`);
  assert.throws(() => resolveLocals(collectLocals(cyclicLocals), {}), /unresolved reference or cycle/);

  assert.doesNotThrow(() => validateOperationDependencyGraph(
    [{ type_name: 'example_item', resource_name: 'first', dependencies: [] }],
    [{ type_name: 'example_lookup', data_name: 'second', dependencies: ['example_item.first'] }],
    [],
    [{ type_name: 'example_token', ephemeral_name: 'third', dependencies: ['data.example_lookup.second'] }],
  ));
  assert.throws(() => validateOperationDependencyGraph(
    [
      { type_name: 'example_item', resource_name: 'first', dependencies: ['example_item.second'] },
      { type_name: 'example_item', resource_name: 'second', dependencies: ['example_item.first'] },
    ],
    [],
    [],
  ), /dependency cycle/);
  assert.throws(() => validateOperationDependencyGraph(
    [
      { type_name: 'example_item', resource_name: 'first', dependencies: [] },
      { type_name: 'example_item', resource_name: 'first', dependencies: [] },
    ],
    [],
    [],
  ), /duplicate operation addresses/);
  assert.throws(() => parseSavedPlan('{}'), /unsupported format/);
});

test('rejects failed local evaluation and invalid terraform_data dependency graphs', () => {
  const resourceLocal = blocks('locals { value = terraform_data.item.output }');
  assert.throws(() => resolveLocals(collectLocals(resourceLocal), {}),
    /Local values that reference resources are not supported/);
  const invalidLocal = blocks('locals { value = 1 + "x" }');
  assert.throws(() => resolveLocals(collectLocals(invalidLocal), {}), /Expected a number, got string/);

  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const directory = '/tmp/terraform-planning-edge-coverage';
  const plan = (source) => {
    const parsed = parseHcl(source, 'dependency-edge.tf');
    assert.deepEqual(parsed.diagnostics, []);
    return buildExecutionPlanWithOutputs(directory, 'default', `${directory}/terraform.tfstate`, {
      directory,
      files: [{ filename: 'dependency-edge.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
      diagnostics: [],
    }, state);
  };

  assert.throws(() => plan('resource "terraform_data" "one" { depends_on = [terraform_data.missing] }'),
    /references undeclared terraform_data resource/);
  assert.throws(() => plan('resource "terraform_data" "one" { depends_on = [module.missing] }'),
    /depends on an undeclared module/);
  assert.throws(() => plan(`resource "terraform_data" "one" { depends_on = [terraform_data.two] }
resource "terraform_data" "two" { depends_on = [terraform_data.one] }
`), /Resource dependency cycle includes/);
});

test('rejects output declarations without labels during plan construction', () => {
  const directory = '/tmp/terraform-planning-output-label-coverage';
  const parsed = parseHcl('output "value" { value = "ready" }', 'output-label.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const output = parsed.body.items.find((item) => item.kind === 'block');
  assert.ok(output);
  output.labels = [];
  const configuration = {
    directory,
    files: [{ filename: 'output-label.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  };
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  assert.throws(() => buildExecutionPlanWithOutputs(
    directory, 'default', `${directory}/terraform.tfstate`, configuration, state,
  ), /Each output block requires a name label/);
});

test('plans root attributes, local dependencies, and an encoded execution scope', () => {
  const directory = '/tmp/terraform-planning-scope-coverage';
  const parsed = parseHcl(`ignored = true
resource "terraform_data" "seed" { input = "ready" }
resource "terraform_data" "child" { input = terraform_data.seed.output }
`, 'scope.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const configuration = {
    directory,
    files: [{ filename: 'scope.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  };
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const result = buildExecutionPlanWithOutputs(directory, 'default', `${directory}/terraform.tfstate`, configuration, state, {
    includeExecutionScope: true,
    serializeState: false,
  });
  assert.ok(result.plan.execution_scope);
  assert.equal(result.plan.changed, true);
  assert.deepEqual(JSON.parse(result.plan.resulting_state).resources, []);
});

test('execution scopes keep valid provider values and skip malformed addresses', () => {
  const directory = '/tmp/terraform-planning-provider-scope-coverage';
  const parsed = parseHcl('terraform {}\n', 'scope.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const result = buildExecutionPlanWithOutputs(directory, 'default', `${directory}/terraform.tfstate`, {
    directory,
    files: [{ filename: 'scope.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  }, state, {
    includeExecutionScope: true,
    providerResourceValues: new Map([
      ['malformed', stringValue('ignored')],
      ['terraform_data.seed', stringValue('provider-value')],
      ['example_item.current', stringValue('resource-value')],
    ]),
    providerDataValues: new Map([
      ['data.example_lookup.current', stringValue('data-value')],
      ['malformed', stringValue('ignored')],
      ['other.example_lookup.invalid', stringValue('ignored')],
      ['data.too.many.parts', stringValue('ignored')],
    ]),
    providerEphemeralValues: new Map([
      ['ephemeral.example_token.current', stringValue('ephemeral-value')],
      ['malformed', stringValue('ignored')],
      ['other.example_token.invalid', stringValue('ignored')],
      ['ephemeral.too.many.parts', stringValue('ignored')],
    ]),
  });
  assert.ok(result.plan.execution_scope);
  const scope = decodeDynamicValue({ msgpack: Buffer.from(result.plan.execution_scope, 'base64') }, dynamicType);
  assert.equal(scope.state, 'known');
  assert.equal(scope.value.get('example_item').value.get('current').value, 'resource-value');
  assert.equal(scope.value.get('data').value.get('example_lookup').value.get('current').value, 'data-value');
  assert.equal(scope.value.get('ephemeral').value.get('example_token').value.get('current').value, 'ephemeral-value');
  assert.equal(scope.value.get('terraform_data').value.get('seed').value, 'provider-value');
});

test('plans deposed terraform_data state with optional collection metadata', () => {
  const directory = '/tmp/terraform-planning-deposed-coverage';
  const initial = parseStateFile(emptyStateSource()).state;
  assert.ok(initial);
  const created = applyTerraformDataOperationToState(initial, {
    resource_name: 'item',
    action: 'create',
    resource_block: block('resource "terraform_data" "item" { input = "ready" }'),
    dependencies: [],
  }, {});
  const createdState = parseStateFile(created.source).state;
  assert.ok(createdState);
  const [resource] = createdState.resources;
  assert.ok(resource);
  const deposedState = {
    ...createdState,
    resources: [{
      ...resource,
      eachMode: 'list',
      instances: [...resource.instances, { ...resource.instances[0], deposed: 'old-instance' }],
    }],
  };
  const parsed = parseHcl('terraform {}\n', 'empty.tf');
  const result = buildExecutionPlanWithOutputs(directory, 'default', `${directory}/terraform.tfstate`, {
    directory,
    files: [{ filename: 'empty.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  }, deposedState, { destroy: true, serializeState: false });
  assert.ok(result.plan.terraform_data_operations?.some((operation) => operation.deposed_key === 'old-instance'));
});

test('replaces unknown values with null recursively while retaining null values', () => {
  const existingNull = nullValue();
  assert.equal(valueWithUnknownsAsNull(existingNull), existingNull);
  const unknown = unknownValue(boolType);
  const normalized = valueWithUnknownsAsNull(objectValue(new Map([
    ['single', unknown],
    ['list', listValue([unknown, nullValue()])],
    ['tuple', tupleValue([unknown])],
    ['map', mapValue(new Map([['entry', unknown]]))],
    ['set', setValue([unknown])],
  ])));
  assert.equal(normalized.value.get('single').state, 'null');
  assert.deepEqual(normalized.value.get('list').value.map((value) => value.state), ['null', 'null']);
  assert.equal(normalized.value.get('tuple').value[0].state, 'null');
  assert.equal(normalized.value.get('map').value.get('entry').state, 'null');
  assert.equal(normalized.value.get('set').value[0].state, 'null');
});

test('records incomplete variable validations and rejects invalid validation results', () => {
  const items = blocks(`variable "flag" {
  type = bool
  validation {
    condition = var.flag
    error_message = "The flag must be true."
  }
}`);
  const results = [];
  collectVariables(items, new Map([['flag', unknownValue(boolType)]]), false, new Set(), undefined,
    undefined, (address, status) => results.push([address, status]));
  assert.deepEqual(results, [['var.flag', 'unknown']]);

  assert.throws(() => collectVariables(blocks(`variable "flag" {
  default = true
  validation {
    condition = "invalid"
    error_message = "The flag must be true."
  }
}`), new Map()), /must evaluate to a known bool/);
  assert.throws(() => collectVariables(blocks(`variable "flag" {
  default = true
  validation {
    condition = null
    error_message = "The flag must be true."
  }
}`), new Map()), /must evaluate to a known bool/);
  assert.throws(() => collectVariables(blocks(`variable "flag" {
  default = false
  validation {
    condition = var.flag
    error_message = "The flag must be true."
  }
}`), new Map()), /The flag must be true/);

  assert.throws(() => collectVariables(blocks(`variable "flag" {
  default = true
  validation {}
}`), new Map()), /requires condition and error_message/);
  assert.throws(() => collectVariables(blocks(`variable "flag" {
  default = false
  validation {
    condition = var.flag
    error_message = 123
  }
}`), new Map()), /123/);
  assert.throws(() => collectVariables(blocks(`variable "flag" {
  default = false
  validation {
    condition = var.flag
    error_message = var.message
  }
}
variable "message" {
  default = "private"
  sensitive = true
}`), new Map()), (error) => {
    assert.match(error.message, /Validation for variable "flag" failed/);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
});

test('validates output values, sensitivity, ephemeral values, and apply-time checks', () => {
  const checked = [];
  const outputs = evaluateOutputs(blocks(`output "result" {
  value = "ready"
  sensitive = true
  precondition {
    condition = var.flag
    error_message = "The output is unavailable."
  }
  }`), variableScope('flag', booleanValue(true)), false, 'apply', [], 'module.child',
  (address) => checked.push(address));
  assert.deepEqual(checked, ['module.child.output.result']);
  assert.equal(outputs.get('result').sensitive, true);

  assert.throws(() => evaluateOutputs(blocks('output "missing" {}'), {}), /requires a value argument/);
  assert.throws(() => evaluateOutputs(blocks('output "same" { value = "one" }\noutput "same" { value = "two" }'), {}), /declared more than once/);
  assert.throws(() => evaluateOutputs(blocks(`output "typed" {
  value = 1
  type = bool
}`), {}), /Invalid value for output/);

  const ephemeral = withEphemeral(stringValue('temporary'), true);
  assert.throws(() => evaluateOutputs(blocks('output "secret" { value = var.secret }'), variableScope('secret', ephemeral)),
    /Ephemeral output values require the ephemeral argument/);
  assert.throws(() => evaluateOutputs(blocks(`output "secret" {
  value = var.secret
  ephemeral = true
}`), variableScope('secret', ephemeral)), /Root module outputs cannot be ephemeral/);
  assert.throws(() => evaluateOutputs(blocks(`output "secret" {
  value = "ordinary"
  ephemeral = true
}`), {}, true),
    /Ephemeral outputs must derive from an ephemeral value/);
  assert.equal(evaluateOutputs(blocks(`output "secret" {
  value = var.secret
  ephemeral = true
}`),
    variableScope('secret', ephemeral), true).get('secret').value.ephemeral, true);
  assert.throws(() => evaluateOutputs(blocks(`output "sensitive" {
  value = "ready"
  sensitive = "invalid"
}`), {}), /Argument "sensitive" must evaluate to a known bool/);
  assert.throws(() => evaluateOutputs(blocks(`output "sensitive" {
  value = "ready"
  sensitive = var.flag
}`), variableScope('flag', unknownValue(boolType)), false),
  /Argument "sensitive" must evaluate to a known bool/);
});

test('applies terraform_data operations and validates saved state metadata', () => {
  const initial = parseStateFile(emptyStateSource()).state;
  assert.ok(initial);
  const resourceBlock = block('resource "terraform_data" "item" { input = "ready" }');
  const create = { resource_name: 'item', action: 'create', resource_block: resourceBlock, dependencies: [] };
  const created = applyTerraformDataOperationToState(initial, create, {});
  assert.equal(created.value.value.get('input').value, 'ready');
  const createdState = parseStateFile(created.source).state;
  assert.ok(createdState);
  assert.equal(terraformDataResourceValues(createdState).get('terraform_data.item').value.get('input').value, 'ready');

  const deleted = applyTerraformDataOperationToState(createdState,
    { resource_name: 'item', action: 'delete', dependencies: [] }, {});
  assert.equal(parseStateFile(deleted.source).state.resources.length, 0);

  const overrideWire = encodeDynamicValue(objectValue(new Map([['values', objectValue(new Map([
    ['id', stringValue('test-override-id')], ['output', stringValue('test-override-output')],
  ]))]])), dynamicType).msgpack.toString('base64');
  const overridden = applyTerraformDataOperationToState(initial, {
    resource_name: 'item', action: 'create', resource_block: resourceBlock, dependencies: [], test_override: overrideWire,
  }, {});
  assert.equal(overridden.value.value.get('id').value, 'test-override-id');
  assert.equal(overridden.value.value.get('output').value, 'test-override-output');
  const invalidOverride = encodeDynamicValue(stringValue('invalid'), dynamicType).msgpack.toString('base64');
  assert.throws(() => applyTerraformDataOperationToState(initial, {
    resource_name: 'item', action: 'create', resource_block: resourceBlock, dependencies: [], test_override: invalidOverride,
  }, {}), /saved test override is invalid/);

  assert.throws(() => applyTerraformDataOperationToState(initial,
    { resource_name: 'item', action: 'create', dependencies: [] }, {}), /missing the configuration/);
  assert.throws(() => applyTerraformDataOperationToState(initial,
    { resource_name: 'item', action: 'create', resource_block: block('resource "example_item" "item" {}'), dependencies: [] }, {}),
  /invalid configuration/);
  const plannedValue = Buffer.from(encodeDynamicValue(created.value, terraformDataType).msgpack).toString('base64');
  assert.throws(() => applyTerraformDataOperationToState(initial, {
    resource_name: 'item', action: 'create',
    resource_block: block('resource "terraform_data" "item" { input = "changed" }'), dependencies: [],
    native_planned_value: plannedValue,
  }, {}), /inconsistent with the saved plan/);

  const deposed = {
    ...createdState,
    resources: createdState.resources.map((resource) => ({
      ...resource,
      instances: [...resource.instances, { ...resource.instances[0], deposed: 'old-instance' }],
    })),
  };
  const removed = applyTerraformDataOperationToState(deposed,
    { resource_name: 'item', action: 'delete', deposed_key: 'old-instance', dependencies: [] }, {});
  assert.equal(parseStateFile(removed.source).state.resources[0].instances.length, 1);

  assert.throws(() => applyTerraformDataOperationToState(initial, {
    resource_name: 'item',
    action: 'create',
    resource_block: block('resource "terraform_data" "item" { input = var.value }'),
    dependencies: [],
  }, variableScope('value', unknownValue(stringType))), /still contains unknown values during apply/);
  assert.throws(() => applyTerraformDataOperationToState(initial, {
    resource_name: 'item',
    action: 'create',
    resource_block: block('resource "terraform_data" "item" { input = var.value }'),
    dependencies: [],
  }, variableScope('value', withEphemeral(stringValue('temporary'), true))), /Ephemeral values cannot be stored/);
});

test('plans and applies terraform_data resources with all optional attributes omitted', () => {
  const directory = '/tmp/terraform-planning-empty-data-coverage';
  const initial = parseStateFile(emptyStateSource()).state;
  assert.ok(initial);
  const parsed = parseHcl('resource "terraform_data" "empty" {}\n', 'empty-data.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const configuration = {
    directory,
    files: [{ filename: 'empty-data.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  };
  const plan = buildExecutionPlanWithOutputs(directory, 'default', `${directory}/terraform.tfstate`, configuration, initial).plan;
  const operation = plan.terraform_data_operations?.[0];
  assert.equal(operation?.action, 'create');
  assert.ok(operation);

  const applied = applyTerraformDataOperationToState(initial, operation, {}).value;
  assert.equal(applied.value.get('input').state, 'null');
  assert.equal(applied.value.get('triggers_replace').state, 'null');
  assert.equal(applied.value.get('store').state, 'null');
});

test('plans terraform_data against legacy state with omitted optional attributes', () => {
  const directory = '/tmp/terraform-planning-legacy-data-coverage';
  const initial = parseStateFile(emptyStateSource()).state;
  assert.ok(initial);
  const original = applyTerraformDataOperationToState(initial, {
    resource_name: 'legacy',
    action: 'create',
    resource_block: block('resource "terraform_data" "legacy" { input = "old" }'),
    dependencies: [],
  }, {});
  const document = JSON.parse(original.source);
  const attributes = document.resources[0].instances[0].attributes;
  delete attributes.input;
  delete attributes.output;
  delete attributes.triggers_replace;
  delete attributes.store;
  const legacyState = parseStateFile(JSON.stringify(document)).state;
  assert.ok(legacyState);

  const operation = {
    resource_name: 'legacy',
    action: 'update',
    resource_block: block(`resource "terraform_data" "legacy" {
  input = "new"
  triggers_replace = ["new"]
  store { input = "new" }
  lifecycle { ignore_changes = all }
}`),
    dependencies: [],
  };
  const applied = applyTerraformDataOperationToState(legacyState, operation, {});
  assert.equal(applied.value?.value.get('input').state, 'null');
  assert.equal(applied.value?.value.get('triggers_replace').state, 'null');
  assert.equal(applied.value?.value.get('store').state, 'null');
});

test('addresses imported and conditional operations with module and instance metadata', () => {
  assert.equal(terraformDataAddress({ resource_name: 'item' }), 'terraform_data.item');
  assert.equal(terraformDataAddress({ resource_name: 'item', instance_key: { kind: 'number', value: 2 } }),
    'terraform_data.item[2]');
  assert.equal(terraformDataAddress({ module_address: 'module.child', resource_name: 'item',
    instance_key: { kind: 'string', value: 'blue' } }), 'module.child.terraform_data.item["blue"]');
  assert.equal(providerEphemeralAddress({ type_name: 'example_token', ephemeral_name: 'token' }),
    'ephemeral.example_token.token');
  assert.equal(providerEphemeralAddress({ module_address: 'module.child', type_name: 'example_token', ephemeral_name: 'token',
    instance_key: { kind: 'number', value: 0 } }), 'module.child.ephemeral.example_token.token[0]');

  assert.deepEqual(conditionScopeMetadata({}, stringValue('self-id')), {});
  const sensitiveScope = { var: objectValue(new Map([['token', withSensitive(stringValue('secret'), true)]])) };
  const metadata = conditionScopeMetadata(sensitiveScope, stringValue('self-id'));
  assert.equal(typeof metadata.condition_scope_paths, 'string');

  const conditionBlock = block(`resource "terraform_data" "item" {
  input = var.value
  lifecycle {
    precondition {
      condition = var.enabled
      error_message = "The value must be enabled."
    }
  }
}`);
  const operation = makeConditionOnlyOperation('terraform_data.item', conditionBlock, {
    var: objectValue(new Map([['enabled', booleanValue(true)], ['value', stringValue('ready')]])),
  }, stringValue('self-id'), ['terraform_data.seed'], 'module.child');
  assert.equal(operation.address, 'terraform_data.item');
  assert.equal(operation.module_address, 'module.child');
  assert.deepEqual(operation.dependencies, ['terraform_data.seed']);

  const initial = parseStateFile(emptyStateSource()).state;
  assert.ok(initial);
  const imported = parseStateFile(importTerraformDataState(initial, {
    resource_name: 'imported',
    module_address: 'module.child',
    instance_key: { kind: 'string', value: 'blue' },
    each_mode: 'map',
    dependencies: [],
  }, 'import-id')).state;
  assert.ok(imported);
  assert.equal(imported.resources[0]?.module, 'module.child');
  assert.equal(imported.resources[0]?.eachMode, 'map');
  assert.equal(imported.resources[0]?.instances[0]?.indexKey?.value, 'blue');
});

test('applies compatible terraform_data create batches and rejects invalid batch entries', () => {
  const initial = parseStateFile(emptyStateSource()).state;
  assert.ok(initial);
  const operation = (instanceKey, input, overrides = {}) => ({
    resource_name: 'item',
    action: 'create',
    resource_block: block(`resource "terraform_data" "item" { input = ${JSON.stringify(input)} }`),
    each_mode: 'map',
    instance_key: { kind: 'string', value: instanceKey },
    create_before_destroy: true,
    dependencies: [],
    ...overrides,
  });

  assert.throws(() => applyTerraformDataCreatesToState(initial, []), /batch must contain a create/u);
  const batch = applyTerraformDataCreatesToState(initial, [
    { operation: operation('east', 'east'), scope: {} },
    { operation: operation('west', 'west'), scope: {} },
  ]);
  const batchedState = parseStateFile(batch.source).state;
  assert.ok(batchedState);
  assert.equal(batch.values.length, 2);
  assert.equal(batchedState.resources[0]?.eachMode, 'map');
  assert.deepEqual(batchedState.resources[0]?.instances.map((instance) => ({
    kind: instance.indexKey?.kind,
    value: instance.indexKey?.value,
  })), [
    { kind: 'string', value: 'east' },
    { kind: 'string', value: 'west' },
  ]);
  assert.equal(batchedState.resources[0]?.instances.every((instance) => instance.createBeforeDestroy), true);

  const extendedBatch = applyTerraformDataCreatesToState(batchedState, [
    { operation: operation('north', 'north', { each_mode: undefined }), scope: {} },
  ]);
  const extendedState = parseStateFile(extendedBatch.source).state;
  assert.ok(extendedState);
  assert.equal(extendedState.resources[0]?.eachMode, 'map');
  assert.equal(extendedState.resources[0]?.instances.length, 3);

  const listState = parseStateFile(applyTerraformDataOperationToState(initial, {
    resource_name: 'item',
    action: 'create',
    resource_block: block('resource "terraform_data" "item" { input = "old" }'),
    each_mode: 'list',
    instance_key: { kind: 'number', value: 0 },
    dependencies: [],
  }, {}).source).state;
  assert.ok(listState);
  const changedMode = parseStateFile(applyTerraformDataCreatesToState(listState, [
    { operation: operation('east', 'new'), scope: {} },
  ]).source).state;
  assert.ok(changedMode);
  assert.equal(changedMode.resources[0]?.eachMode, 'map');
  assert.deepEqual(changedMode.resources[0]?.instances.map((instance) => instance.indexKey?.value), ['east']);

  assert.throws(() => applyTerraformDataCreatesToState(initial, [
    { operation: operation('east', 'east', { action: 'delete' }), scope: {} },
  ]), /Invalid terraform_data create batch/u);
  assert.throws(() => applyTerraformDataCreatesToState(initial, [
    { operation: operation('east', 'east', { deposed_key: 'old' }), scope: {} },
  ]), /Invalid terraform_data create batch/u);
  assert.throws(() => applyTerraformDataCreatesToState(initial, [
    { operation: operation('east', 'east', { module_address: 'module.child' }), scope: {} },
    { operation: { ...operation('west', 'west'), module_address: undefined }, scope: {} },
  ]), /Invalid terraform_data create batch/u);
});

test('renders plan change, refresh, output, action, and diagnostic variants', () => {
  const plan = {
    workspace: 'default',
    planning_mode: 'normal',
    changes: [
      { address: 'terraform_data.generated', action: 'create', generated_config: 'resource "example_item" "generated" {}' },
      { address: 'example_item.created', action: 'create' },
      { address: 'example_item.empty_details', action: 'create' },
      { address: 'example_item.imported', action: 'create', imported: true },
      { address: 'example_item.imported_update', action: 'update', imported: true },
      { address: 'example_item.imported_replace', action: 'replace', imported: true },
      { address: 'example_item.imported_delete', action: 'delete', imported: true },
      { address: 'example_item.updated', action: 'update', deposed_key: 'old' },
      { address: 'example_item.replaced', action: 'replace', create_before_destroy: true },
      { address: 'example_item.replaced_after', action: 'replace', create_before_destroy: false },
      { address: 'example_item.deleted', action: 'delete' },
      { address: 'example_item.forgotten', action: 'forget' },
    ],
    outputs_changed: true,
    changed: true,
    resulting_state: '{}',
    moved_addresses: [{ from: 'example_item.old', to: 'example_item.new' }],
    data_reads: ['data.example_lookup.detailed', 'data.example_lookup.empty_details', 'data.example_lookup.plain'],
    action_invocations: [{
      type_name: 'example_action', action_name: 'run',
      trigger: { kind: 'lifecycle', resource_address: 'example_item.created', event: 'after_create' },
    }, {
      type_name: 'example_action', action_name: 'manual',
      trigger: { kind: 'cli' },
    }],
    provider_operations: [
      { type_name: 'example_item', resource_name: 'removed', action: 'delete', refresh_only: true },
      { type_name: 'example_item', resource_name: 'refreshed', action: 'update', refresh_only: true },
      { module_address: 'module.child', type_name: 'example_item', resource_name: 'nested', action: 'update', refresh_only: true },
      { type_name: 'example_item', resource_name: 'bound', action: 'update', refresh_only: true, binding_only: true },
    ],
    condition_diagnostics: [{ severity: 'warning', summary: 'Condition warning', detail: 'condition detail' }],
    check_diagnostics: [{ severity: 'error', summary: 'Check error', detail: 'check detail' }],
  };
  const details = {
    headers: new Map([
      ['example_item.created', 'example_item'],
      ['example_item.empty_details', 'example_item'],
      ['example_item.updated#old', 'example_item'],
      ['data.example_lookup.detailed', 'example_lookup'],
      ['data.example_lookup.empty_details', 'example_lookup'],
    ]),
    resources: new Map([
      ['example_item.created', ['  name = "created"']],
      ['example_item.updated#old', ['  name = "updated"']],
      ['data.example_lookup.detailed', ['  name = "lookup"']],
    ]),
    outputs: [],
  };

  const output = renderPlan(plan, [
    { address: 'example_action.cli' },
    { address: 'example_action.resource', resource: 'example_item.created', event: 'after_create' },
  ], details, true);
  for (const expected of [
    'will be imported and updated in-place',
    'will be imported and replaced',
    'will be imported and destroyed',
    'will be imported',
    'will no longer be managed and will not be destroyed',
    '+/- example_item.replaced',
    '-/+ example_item.replaced_after',
    'data.example_lookup.detailed will be read during apply',
    'data.example_lookup.empty_details will be read during apply',
    'data.example_lookup.plain will be read during apply',
    'will be removed from state after provider refresh',
    'state will be refreshed from the provider',
    'Condition warning',
    'Check error',
    '4 to invoke',
  ]) assert.ok(output.includes(expected), expected);

  const withOutputDetails = renderPlan({ ...plan, moved_addresses: undefined }, [], {
    ...details,
    outputs: ['  result = "next"'],
  });
  assert.match(withOutputDetails, /Changes to Outputs:/u);
  assert.doesNotMatch(withOutputDetails, /root module outputs will be updated/u);

  const compact = renderPlan({
    ...plan,
    changes: [],
    data_reads: undefined,
    action_invocations: undefined,
    provider_operations: [{ type_name: 'example_item', resource_name: 'refreshed', action: 'update', refresh_only: true }],
    condition_diagnostics: [{ severity: 'warning', summary: 'One warning' }],
    check_diagnostics: undefined,
    outputs_changed: false,
  }, [], undefined, true);
  assert.match(compact, /1 provider resource state will be refreshed/u);
  assert.match(compact, /Warnings:/u);

  const unchanged = renderPlan({ ...plan, planning_mode: 'destroy', changed: false, changes: [], data_reads: undefined,
    action_invocations: undefined, provider_operations: undefined, condition_diagnostics: undefined, check_diagnostics: undefined });
  assert.match(unchanged, /No changes\. Your infrastructure matches the configuration/u);
  assert.doesNotMatch(unchanged, /has moved to/u);
});

test('rejects invalid terraform_data state keys and attribute shapes', () => {
  const base = parseStateFile(emptyStateSource()).state;
  assert.ok(base);
  const valid = parseStateFile(applyTerraformDataOperationToState(base, {
    resource_name: 'item',
    action: 'create',
    resource_block: block('resource "terraform_data" "item" { input = "ready" }'),
    dependencies: [],
  }, {}).source).state;
  assert.ok(valid);
  const resource = valid.resources[0];
  assert.ok(resource);

  const incompatible = {
    ...valid,
    resources: [
      { ...resource, eachMode: 'list', instances: [{ ...resource.instances[0], indexKey: { kind: 'string', value: 'west' } }] },
    ],
  };
  assert.throws(() => terraformDataResourceValues(incompatible), /incompatible with its list mode/);

  const missingAttributes = {
    ...valid,
    resources: [{ ...resource, instances: [{ ...resource.instances[0], attributes: undefined }] }],
  };
  assert.throws(() => terraformDataResourceValues(missingAttributes), /no object attributes/);

  const invalidKey = {
    ...valid,
    resources: [{ ...resource, instances: [{ ...resource.instances[0], indexKey: { kind: 'bool', value: true } }] }],
  };
  assert.throws(() => terraformDataResourceValues(invalidKey), /instance key that is neither a string nor a number/);

  const conflictingModes = {
    ...valid,
    resources: [
      { ...resource, eachMode: 'list' },
      { ...resource, eachMode: 'map' },
    ],
  };
  assert.throws(() => terraformDataResourceValues(conflictingModes), /conflicting instance modes/);
});

test('validates malformed declarations and terraform_data state entries', () => {
  const unnamedVariable = block('variable "value" {}');
  unnamedVariable.labels = [];
  assert.throws(() => collectVariables([unnamedVariable], new Map()), /requires a name label/);

  const duplicateLocals = block('locals { value = "one" }');
  const localValue = duplicateLocals.body.items.find((item) => item.kind === 'attribute');
  assert.ok(localValue);
  duplicateLocals.body.items.push(localValue);
  assert.throws(() => collectLocals([duplicateLocals]), /declared more than once/);

  const unnamedTerraformData = block('resource "terraform_data" "item" {}');
  unnamedTerraformData.labels = ['terraform_data'];
  assert.throws(() => validateTerraformDataBlock(unnamedTerraformData), /requires exactly two labels/);

  const initial = parseStateFile(emptyStateSource()).state;
  assert.ok(initial);
  const validState = parseStateFile(applyTerraformDataOperationToState(initial, {
    resource_name: 'item',
    action: 'create',
    resource_block: block('resource "terraform_data" "item" { input = "ready" }'),
    dependencies: [],
  }, {}).source).state;
  assert.ok(validState);
  const resource = validState.resources[0];
  assert.ok(resource);
  const instance = resource.instances[0];
  assert.ok(instance?.attributes?.kind === 'object');

  const missingId = {
    ...validState,
    resources: [{
      ...resource,
      instances: [{
        ...instance,
        attributes: {
          ...instance.attributes,
          properties: instance.attributes.properties.filter((property) => property.key !== 'id'),
        },
      }],
    }],
  };
  assert.throws(() => terraformDataResourceValues(missingId), /has no string id/);

  const duplicateState = { ...validState, resources: [resource, resource] };
  assert.throws(() => terraformDataResourceValues(duplicateState), /duplicate instance key/);

  const invalidNumericKey = {
    ...validState,
    resources: [{
      ...resource,
      instances: [{ ...instance, indexKey: { kind: 'number', raw: '-1' } }],
    }],
  };
  assert.throws(() => terraformDataResourceValues(invalidNumericKey), /invalid numeric instance key/);

  const emptyState = { ...validState, resources: [{ ...resource, instances: [] }] };
  assert.equal(terraformDataResourceValues(emptyState).get('terraform_data.item')?.state, 'null');
});

test('rejects saved plans with invalid persisted condition and check statuses', () => {
  const directory = '/tmp/terraform-planning-invalid-results-coverage';
  const initial = parseStateFile(emptyStateSource()).state;
  assert.ok(initial);
  const parsed = parseHcl('terraform {}\n', 'empty.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const configuration = {
    directory,
    files: [{ filename: 'empty.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  };
  const plan = buildExecutionPlanWithOutputs(
    directory, 'default', `${directory}/terraform.tfstate`, configuration, initial,
  ).plan;
  const condition = {
    kind: 'resource', config_address: 'terraform_data.item', status: 'pass',
    objects: [{ address: 'terraform_data.item', status: 'pass', problems: [] }],
  };
  assert.throws(() => parseSavedPlan(JSON.stringify({
    ...plan,
    native_condition_results: [{ ...condition, status: 'invalid' }],
  })), /unsupported format/u);
  assert.throws(() => parseSavedPlan(JSON.stringify({
    ...plan,
    planned_condition_results: [{ ...condition, objects: [{ ...condition.objects[0], status: 'invalid' }] }],
  })), /unsupported format/u);
  assert.throws(() => parseSavedPlan(JSON.stringify({
    ...plan,
    check_results: [{ address: 'check.item', config_address: 'check.item', status: 'invalid', problems: [] }],
  })), /unsupported format/u);
  const { status: _conditionStatus, ...missingGroupStatus } = condition;
  assert.throws(() => parseSavedPlan(JSON.stringify({
    ...plan,
    native_condition_results: [missingGroupStatus],
  })), /unsupported format/u);
  assert.throws(() => parseSavedPlan(JSON.stringify({
    ...plan,
    planned_condition_results: [{
      ...condition,
      objects: [{ address: 'terraform_data.item', problems: [] }],
    }],
  })), /unsupported format/u);
  assert.throws(() => parseSavedPlan(JSON.stringify({
    ...plan,
    check_results: [{ address: 'check.item', config_address: 'check.item', problems: [] }],
  })), /unsupported format/u);
});

test('checks module dependencies and dependencies on empty resource groups', () => {
  const directory = '/tmp/terraform-planning-dependency-edge-coverage';
  const initial = parseStateFile(emptyStateSource()).state;
  assert.ok(initial);
  const planSource = (source) => {
    const parsed = parseHcl(source, 'dependencies.tf');
    assert.deepEqual(parsed.diagnostics, []);
    const configuration = {
      directory,
      files: [{ filename: 'dependencies.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
      diagnostics: [],
    };
    return buildExecutionPlanWithOutputs(
      directory, 'default', `${directory}/terraform.tfstate`, configuration, initial,
    ).plan;
  };

  assert.throws(() => planSource(`resource "terraform_data" "item" {
  input = module.missing.value
}`), /depends on an undeclared module/u);

  const plan = planSource(`resource "terraform_data" "empty" {
  count = 0
}
resource "terraform_data" "dependent" {
  input = "ready"
  depends_on = [terraform_data.empty]
}`);
  const dependent = plan.terraform_data_operations?.find((operation) => operation.resource_name === 'dependent');
  assert.deepEqual(dependent?.dependencies, ['terraform_data.empty']);
});

test('expands local references once when collecting resource dependencies', () => {
  const directory = '/tmp/terraform-planning-repeated-local-coverage';
  const initial = parseStateFile(emptyStateSource()).state;
  assert.ok(initial);
  const parsed = parseHcl('locals { value = "ready" }\nresource "terraform_data" "item" { input = "${local.value}-${local.value}" }\n', 'locals.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const configuration = {
    directory,
    files: [{ filename: 'locals.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  };
  const plan = buildExecutionPlanWithOutputs(
    directory, 'default', `${directory}/terraform.tfstate`, configuration, initial,
  ).plan;
  assert.equal(plan.terraform_data_operations?.length, 1);
});

test('rejects ephemeral values used as output boolean settings', () => {
  const output = block(`output "value" {
  value = "ready"
  sensitive = var.flag
}`);
  const scope = {
    var: objectValue(new Map([['flag', withEphemeral(booleanValue(true), true)]])),
  };
  assert.throws(() => evaluateOutputs([output], scope), /Argument "sensitive" cannot be ephemeral/u);
});

test('compares saved output snapshots with optional fields', () => {
  const desired = new Map([['value', { value: stringValue('ready'), sensitive: false }]]);
  const withoutType = parseHclJson('{"value":{"value":"ready","sensitive":false}}').value;
  assert.ok(withoutType?.kind === 'object');
  assert.equal(outputsEqual(withoutType, desired), true);

  const withoutValue = parseHclJson('{"value":{"type":"string","sensitive":false}}').value;
  assert.ok(withoutValue?.kind === 'object');
  assert.equal(outputsEqual(withoutValue, desired), false);

  const withoutSensitivity = parseHclJson('{"value":{"value":"ready","type":"string"}}').value;
  assert.ok(withoutSensitivity?.kind === 'object');
  assert.equal(outputsEqual(withoutSensitivity, desired), true);
});

test('checks count values for conversion, marks, and index bounds', () => {
  const counted = block('resource "example_item" "item" { count = 2 }');
  const expanded = expandBlockInstances(counted, {});
  assert.deepEqual(expanded.map((instance) => instance.key), [
    { kind: 'number', value: 0 }, { kind: 'number', value: 1 },
  ]);
  assert.equal(expandBlockInstances(block('resource "example_item" "item" { count = 0 }'), {}).length, 0);
  assert.throws(() => expandBlockInstances(block(`resource "example_item" "item" {
  count = 1
  for_each = {}
}`), {}), /both count and for_each/);
  assert.throws(() => expandBlockInstances(block('resource "example_item" "item" { count = 1.5 }'), {}), /whole number/);
  assert.throws(() => expandBlockInstances(block('resource "example_item" "item" { count = -1 }'), {}), /must not be negative/);
  assert.throws(() => expandBlockInstances(block('resource "example_item" "item" { count = 9007199254740992 }'), {}), /supported instance index range/);
  assert.throws(() => expandBlockInstances(block('resource "example_item" "item" { count = var.count }'),
    variableScope('count', booleanValue(true))), /known whole number/);
  assert.throws(() => expandBlockInstances(block('resource "example_item" "item" { count = var.count }'),
    variableScope('count', unknownValue(boolType))), /known whole number/);
  assert.throws(() => expandBlockInstances(block('resource "example_item" "item" { count = var.count }'),
    variableScope('count', numberValue(1n, true))), /cannot be sensitive/);
  assert.throws(() => expandBlockInstances(block('resource "example_item" "item" { count = var.count }'),
    variableScope('count', withEphemeral(numberValue(1n), true))), /cannot be ephemeral/);
});

test('checks for_each values and orders map and set instances', () => {
  const forEach = block('resource "example_item" "item" { for_each = var.items }');
  const mapInstances = expandBlockInstances(forEach, variableScope('items', mapValue(new Map([
    ['west', stringValue('one')], ['east', stringValue('two')],
  ]))));
  assert.deepEqual(mapInstances.map((instance) => instance.key.value), ['east', 'west']);
  const setInstances = expandBlockInstances(forEach, variableScope('items', setValue([
    stringValue('west'), stringValue('east'),
  ])));
  assert.deepEqual(setInstances.map((instance) => instance.key.value), ['east', 'west']);
  const objectInstances = expandBlockInstances(forEach, variableScope('items', objectValue(new Map([
    ['west', stringValue('one')], ['east', stringValue('two')],
  ]))));
  assert.deepEqual(objectInstances.map((instance) => instance.key.value), ['east', 'west']);

  assert.throws(() => expandBlockInstances(forEach, variableScope('items', booleanValue(true))), /must be a map or a set/);
  assert.throws(() => expandBlockInstances(forEach, variableScope('items', unknownValue(boolType))), /must be known/);
  assert.throws(() => expandBlockInstances(forEach, variableScope('items', mapValue(new Map(), true))), /cannot be sensitive/);
  assert.throws(() => expandBlockInstances(forEach, variableScope('items', withEphemeral(mapValue(new Map()), true))), /cannot be ephemeral/);
  assert.throws(() => expandBlockInstances(forEach, variableScope('items', setValue([numberValue(1n)]))), /only known strings/);
  assert.throws(() => expandBlockInstances(forEach, variableScope('items', setValue([unknownValue({ kind: 'string' })]))), /only known strings/);
});

test('validates terraform_data blocks and operation graph integrity', () => {
  assert.throws(() => validateTerraformDataBlock(block('resource "terraform_data" "item" { unsupported = true }')),
    /not supported for terraform_data/);
  assert.throws(() => validateTerraformDataBlock(block(`resource "terraform_data" "item" {
  custom {}
}`)),
    /Nested block "custom" is not supported/);
  assert.throws(() => validateTerraformDataBlock(block(`resource "terraform_data" "item" {
  store {
    unsupported = true
  }
}`)),
    /not supported in terraform_data.store/);
  assert.throws(() => validateTerraformDataBlock(block(`resource "terraform_data" "item" {
  store {}
  store {}
}`)),
    /can have only one store block/);
  assert.throws(() => validateTerraformDataBlock(block(`resource "terraform_data" "item" {
  store {
    nested {}
  }
}`)), /Nested block "nested" is not supported in terraform_data.store/u);

  assert.throws(() => validateOperationDependencyGraph([
    { type_name: 'example_item', resource_name: 'same', dependencies: [] },
    { type_name: 'example_item', resource_name: 'same', dependencies: [] },
  ], [], []), /duplicate operation addresses/);
  assert.throws(() => validateOperationDependencyGraph([
    { type_name: 'example_item', resource_name: 'first', dependencies: ['example_item.second'] },
    { type_name: 'example_item', resource_name: 'second', dependencies: ['example_item.first'] },
  ], [], []), /dependency cycle/);
  assert.throws(() => parseSavedPlan('{ invalid'), /not a valid Terraform TypeScript plan file/);
});

test('plans terraform_data store updates, replacements, and ignored changes', () => {
  const directory = '/tmp/terraform-planning-store-coverage';
  const stateFile = `${directory}/terraform.tfstate`;
  const initial = parseStateFile(emptyStateSource()).state;
  assert.ok(initial);
  const configuration = (source) => {
    const parsed = parseHcl(source, 'store.tf');
    assert.deepEqual(parsed.diagnostics, []);
    return {
      directory,
      files: [{ filename: 'store.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
      diagnostics: [],
    };
  };
  const plan = (source, state) => buildExecutionPlanWithOutputs(
    directory, 'default', stateFile, configuration(source), state,
  ).plan;
  const apply = (state, operation) => {
    const result = applyTerraformDataOperationToState(state, operation, {});
    const parsed = parseStateFile(result.source);
    assert.deepEqual(parsed.diagnostics, []);
    assert.ok(parsed.state);
    return parsed.state;
  };

  const first = plan(`resource "terraform_data" "item" {
  store {
    input = "first"
    version = "one"
    sensitive = true
    replace = true
  }
}
`, initial);
  const create = first.terraform_data_operations?.[0];
  assert.equal(create?.action, 'create');
  assert.ok(create);
  const stored = apply(initial, create);

  const changed = plan(`resource "terraform_data" "item" {
  store {
    input = "second"
    version = "two"
    sensitive = true
    replace = true
  }
}
`, stored);
  const replace = changed.terraform_data_operations?.[0];
  assert.equal(replace?.action, 'replace');
  assert.deepEqual(changed.changes[0]?.replace_paths, [['store', 'input']]);

  const ignored = plan(`resource "terraform_data" "item" {
  lifecycle { ignore_changes = [store] }
  store {
    input = "ignored"
    version = "ignored"
    sensitive = true
    replace = true
  }
}
`, stored);
  assert.equal(ignored.changed, false);
  assert.deepEqual(ignored.terraform_data_operations ?? [], []);
});
