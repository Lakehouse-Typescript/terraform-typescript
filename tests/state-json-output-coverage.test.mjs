import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclJson } from '../dist/hcl/json.js';
import {
  renderSensitiveValuesJson,
  renderStateJsonOutput,
  renderStateRepresentation,
  renderStateValues,
  renderTerraformDataSensitiveValuesJson,
  renderTerraformDataUnknownValuesJson,
  renderTerraformSensitiveValuesJson,
  renderTerraformUnknownValuesJson,
  renderTerraformValueJson,
} from '../dist/state/json-output.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';
import {
  booleanValue,
  dynamicType,
  listValue,
  mapValue,
  nullValue,
  numberValue,
  objectValue,
  setValue,
  stringType,
  stringValue,
  tupleValue,
  unknownValue,
} from '../dist/runtime/value.js';

function parsedJson(source) {
  const parsed = parseHclJson(source);
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.value);
  return parsed.value;
}

function populatedState() {
  const source = JSON.parse(emptyStateSource('state-json-coverage'));
  source.outputs = {
    answer: { sensitive: false, value: 42, type: 'number' },
    partial: { sensitive: true },
    malformed: 'not-an-output-object',
  };
  source.check_results = [{
    object_kind: 'check',
    config_addr: 'check.readiness',
    status: 'fail',
    objects: [
      { object_addr: 'check.readiness', status: 'fail', failure_messages: ['not ready', 42] },
      { object_addr: 'module.child.check.readiness', status: 'pass' },
    ],
  }];
  source.resources = [
    {
      module: 'module.parent.module.child',
      mode: 'managed',
      type: 'test_resource',
      name: 'item',
      provider: 'provider["registry.terraform.io/hashicorp/test"]',
      instances: [
        {
          index_key: 'alpha',
          schema_version: 0,
          status: 'tainted',
          attributes: { id: 'one', secret: 'hidden' },
          sensitive_attributes: [[{ type: 'get_attr', value: 'secret' }]],
          dependencies: ['module.parent.module.child.test_resource.other', 'module.external.test_resource.outside'],
          identity: { key: 'one' },
          identity_schema_version: 1,
        },
        {
          index_key: 0,
          schema_version: 0,
          deposed: 'old-key',
          attributes: { id: 'old' },
          identity: '{"key":"old"}',
          identity_schema_version: 2,
        },
      ],
    },
    {
      mode: 'data',
      type: 'terraform_remote_state',
      name: 'remote',
      provider: 'provider["registry.terraform.io/hashicorp/terraform"]',
      instances: [{
        schema_version: 0,
        attributes: { config: { type: 'object', value: {} }, outputs: { answer: 42 }, serial: 1 },
        dependencies: [],
      }],
    },
    {
      mode: 'ephemeral',
      type: 'test_ephemeral',
      name: 'token',
      provider: 'provider["registry.terraform.io/hashicorp/test"]',
      instances: [{
        schema_version: 0,
        index_key: true,
        attributes: { value: 'secret' },
        dependencies: [],
        identity: '{"key":"parsed"}',
        identity_schema_version: 1,
      }],
    },
    {
      mode: 'managed',
      type: 'test_resource',
      name: 'without_attributes',
      provider: 'provider["registry.terraform.io/hashicorp/test"]',
      instances: [{ schema_version: 0, dependencies: [] }],
    },
    {
      mode: 'managed',
      type: 'test_resource',
      name: 'invalid_identity',
      provider: 'provider["registry.terraform.io/hashicorp/test"]',
      instances: [{ schema_version: 0, attributes: { id: 'invalid' }, identity: 'not-json', dependencies: [] }],
    },
    {
      mode: 'managed',
      type: 'test_resource',
      name: 'scalar_identity',
      provider: 'provider["registry.terraform.io/hashicorp/test"]',
      instances: [{ schema_version: 0, attributes: { id: 'scalar' }, identity: 42, dependencies: [] }],
    },
  ];
  const parsed = parseStateFile(JSON.stringify(source));
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.state);
  return parsed.state;
}

test('renders known, null, unknown, collection, and sensitive Terraform values', () => {
  const unknown = unknownValue(stringType);
  const nested = objectValue(new Map([
    ['name', stringValue('service')],
    ['unknown', unknown],
    ['sequence', tupleValue([numberValue('1'), unknown])],
  ]));
  assert.equal(renderTerraformValueJson(unknown), undefined);
  assert.equal(renderTerraformValueJson(nullValue()), 'null');
  assert.equal(renderTerraformValueJson(stringValue('hello')), '"hello"');
  assert.equal(renderTerraformValueJson(booleanValue(true)), 'true');
  assert.equal(renderTerraformValueJson(numberValue('9007199254740993')), '9007199254740993');
  assert.equal(renderTerraformValueJson({ type: dynamicType, state: 'known', value: undefined, sensitive: false }), 'null');
  assert.equal(renderTerraformValueJson(nested), '{"name":"service","sequence":[1,null]}');
  assert.equal(renderTerraformValueJson(mapValue(new Map([['one', stringValue('1')]]))), '{"one":"1"}');
  assert.equal(renderTerraformValueJson(listValue([stringValue('one'), unknown])), '["one",null]');
  assert.equal(renderTerraformValueJson(setValue([stringValue('one')])), '["one"]');
  assert.equal(renderTerraformValueJson(unknownValue()), undefined);

  assert.equal(renderTerraformUnknownValuesJson(stringValue('known')), '{}');
  assert.equal(renderTerraformUnknownValuesJson(unknown), 'true');
  assert.equal(renderTerraformUnknownValuesJson(unknownValue({
    kind: 'object', attributes: new Map([['name', stringType], ['count', { kind: 'number' }]]),
  })), '{"name":true,"count":true}');
  assert.equal(renderTerraformUnknownValuesJson(nested), '{"unknown":true,"sequence":[false,true]}');
  assert.equal(renderTerraformUnknownValuesJson(tupleValue([numberValue('1'), unknown])), '[false,true]');

  const sensitive = objectValue(new Map([
    ['plain', stringValue('visible')],
    ['secret', stringValue('hidden', true)],
    ['values', listValue([stringValue('visible'), stringValue('hidden', true)])],
  ]));
  assert.equal(renderTerraformSensitiveValuesJson(sensitive), '{"secret":true,"values":[false,true]}');
  assert.equal(renderTerraformSensitiveValuesJson(sensitive, true), '{"secret":true,"values":[false,true]}');
  assert.equal(renderTerraformSensitiveValuesJson(listValue([stringValue('plain')]), false), undefined);
  assert.equal(renderTerraformSensitiveValuesJson(objectValue(new Map([['plain', stringValue('visible')]]))), undefined);
  assert.equal(renderTerraformSensitiveValuesJson(unknownValue({ kind: 'list', elementType: stringType }), true), '[]');
  assert.equal(renderTerraformSensitiveValuesJson(unknownValue({ kind: 'object', attributes: new Map([['value', stringType]]) }), true), '{}');
  assert.equal(renderTerraformSensitiveValuesJson(nullValue(), true), undefined);
});

test('renders terraform_data-specific masks and serialized sensitive paths', () => {
  const withoutUnknown = objectValue(new Map([
    ['input', stringValue('input')],
    ['store', objectValue(new Map([['output', stringValue('stored')]]))],
  ]));
  assert.equal(renderTerraformDataUnknownValuesJson(withoutUnknown), '{}');
  assert.equal(renderTerraformDataSensitiveValuesJson(stringValue('not an object')), undefined);
  const withUnknown = objectValue(new Map([
    ['input', unknownValue(stringType)],
    ['output', unknownValue({ kind: 'object', attributes: new Map([['nested', stringType]]) })],
    ['store', objectValue(new Map([['output', unknownValue(stringType)]]))],
  ]));
  assert.match(renderTerraformDataUnknownValuesJson(withUnknown), /"input":true/u);
  assert.match(renderTerraformDataUnknownValuesJson(withUnknown), /"store":/u);
  assert.equal(renderTerraformDataSensitiveValuesJson(withUnknown), '{"output":{},"store":{}}');
  assert.equal(renderTerraformDataSensitiveValuesJson(objectValue(new Map([
    ['triggers_replace', unknownValue({ kind: 'list', elementType: stringType })],
  ]))), '{"triggers_replace":[]}');

  const attributes = parsedJson('{"object":{"secret":"x","visible":"y"},"items":[{"name":"one"},{"name":"two"}]}');
  const paths = parsedJson(`[
    [{"type":"get_attr","value":"object"},{"type":"get_attr","value":"secret"}],
    [{"type":"get_attr","value":"items"},{"type":"index","value":1},{"type":"get_attr","value":"name"}]
  ]`);
  assert.equal(renderSensitiveValuesJson(attributes, paths), '{"object":{"secret":true},"items":[false,{"name":true}]}');
  assert.equal(renderSensitiveValuesJson(undefined, paths), undefined);
  assert.equal(renderSensitiveValuesJson(attributes, parsedJson('[]')), undefined);
  assert.equal(renderSensitiveValuesJson(attributes, parsedJson('[42, [{"type":"unknown","value":"x"}]]')), undefined);
  assert.equal(renderSensitiveValuesJson(attributes, parsedJson('[[{"type":"get_attr","value":"object"}]]')), '{"object":true}');
  const stringIndexAttributes = parsedJson('{"mapping":{"named":"hidden","visible":"shown"}}');
  assert.equal(renderSensitiveValuesJson(stringIndexAttributes, parsedJson('[[{"type":"get_attr","value":"mapping"},{"type":"index","value":"named"}]]')), '{"mapping":{"named":true}}');
  const typedIndexAttributes = parsedJson('{"items":["first","second"]}');
  assert.equal(renderSensitiveValuesJson(typedIndexAttributes, parsedJson('[[{"type":"get_attr","value":"items"},{"type":"index","value":{"type":"number","value":1}}]]')), '{"items":[false,true]}');
  assert.equal(renderSensitiveValuesJson(parsedJson('{"value":"plain"}'), parsedJson('[[{"type":"get_attr","value":"value"},{"type":"get_attr","value":"nested"}]]')), undefined);
  assert.equal(renderSensitiveValuesJson(parsedJson('{"items":["first"]}'), parsedJson('[[{"type":"get_attr","value":"items"},{"type":"index","value":4}]]')), '{"items":true}');
  assert.equal(renderSensitiveValuesJson(parsedJson('{"items":[1,1]}'), parsedJson('[[{"type":"get_attr","value":"items"},{"type":"index","value":1}]]')), '{"items":true}');
  assert.equal(renderSensitiveValuesJson(parsedJson('{"items":["first","second"]}'), parsedJson('[[{"type":"get_attr","value":"items"},{"type":"index","value":0}]]')), '{"items":[true,false]}');
  for (const path of [
    '[[42]]',
    '[[{"type":"get_attr"}]]',
    '[[{"type":"get_attr","value":"missing"}]]',
    '[[{"type":"index","value":"not-an-array-index"}]]',
    '[[{"type":"index","value":true}]]',
    '[[{"type":"unknown","value":"items"}]]',
  ]) {
    assert.equal(renderSensitiveValuesJson(parsedJson('{"items":["first","second"],"value":"plain"}'), parsedJson(path)), undefined, path);
  }
  assert.equal(renderSensitiveValuesJson(parsedJson('{"items":["first","second"]}'),
    parsedJson('[[{"type":"get_attr","value":"items"},{"type":"index","value":"not-an-array-index"}]]')), '{"items":true}');
  assert.equal(renderSensitiveValuesJson(parsedJson('{"items":["first","second"]}'),
    parsedJson('[[{"type":"get_attr","value":"items"},{"type":"index","value":{"type":"string"}}]]')), '{"items":true}');
  assert.equal(renderSensitiveValuesJson(parsedJson('{"value":"plain"}'),
    parsedJson('[[{"type":"get_attr","value":"value"},{"type":"index","value":"missing"}]]')), undefined);
  assert.equal(renderSensitiveValuesJson(parsedJson('{"items":[{"name":"plain"}]}'),
    parsedJson('[[{"type":"get_attr","value":"items"},{"type":"index","value":0},{"type":"get_attr","value":"missing"}]]')), undefined);
});

test('renders planned state values, deleted instances, and empty state representations', () => {
  const empty = parseStateFile(emptyStateSource());
  assert.deepEqual(empty.diagnostics, []);
  assert.ok(empty.state);
  assert.equal(renderStateJsonOutput(empty.state), '{"format_version":"1.0"}');
  const planned = {
    address: 'module.child.terraform_data.item',
    moduleAddress: 'module.child',
    mode: 'managed',
    type: 'terraform_data',
    name: 'item',
    providerName: 'terraform.io/builtin/terraform',
    schemaVersion: 0,
    dependencies: ['module.child.terraform_data.parent'],
    value: objectValue(new Map([['id', stringValue('item')]])),
  };
  const values = renderStateValues(empty.state, new Map([
    [planned.address, planned],
    ['terraform_data.removed', null],
  ]), undefined, false);
  assert.match(values, /module\.child\.terraform_data\.item/u);
  assert.match(values, /"depends_on":\["terraform_data\.parent"\]/u);
  assert.doesNotMatch(values, /terraform_data\.removed/u);
  const plannedWithoutOutputs = renderStateValues(empty.state, new Map([[planned.address, planned]]), '{}');
  assert.match(plannedWithoutOutputs, /"root_module":\{"child_modules":/u);
  assert.doesNotMatch(plannedWithoutOutputs, /"outputs"/u);
  const plannedWithOutputs = renderStateValues(empty.state, new Map([[planned.address, planned]]), '{"answer":{"sensitive":false,"value":42,"type":"number"}}');
  assert.match(plannedWithOutputs, /"outputs":\{"answer":\{"sensitive":false,"value":42,"type":"number"\}\}/u);
  assert.match(plannedWithOutputs, /"root_module":\{"child_modules":/u);
  assert.equal(renderStateRepresentation(empty.state, new Map(), null), '{"format_version":"1.0","values":{"root_module":{}},"terraform_version":"1.17.3"}');
  const withChecks = JSON.parse(renderStateRepresentation(populatedState(), new Map(), null));
  assert.equal(withChecks.checks[0].status, 'fail');
  const noChecksSource = JSON.parse(emptyStateSource());
  noChecksSource.outputs = { answer: { value: 'ready', type: 'string' } };
  const noChecksWithOutput = parseStateFile(JSON.stringify(noChecksSource));
  assert.deepEqual(noChecksWithOutput.diagnostics, []);
  assert.ok(noChecksWithOutput.state);
  assert.equal(JSON.parse(renderStateJsonOutput(noChecksWithOutput.state)).values.outputs.answer.sensitive, false);
});

test('renders saved resources, module trees, outputs, checks, and planned state overrides', () => {
  const state = populatedState();
  const rendered = renderStateJsonOutput(state);
  assert.match(rendered, /"outputs":\{"answer":\{"sensitive":false,"value":42,"type":"number"\},"partial":\{"sensitive":true\},"malformed":\{\}\}/u);
  assert.match(rendered, /"partial":\{"sensitive":true\}/u);
  assert.match(rendered, /"checks":\[\{"address":\{"kind":"check","name":"readiness","to_display":"check\.readiness"\},"status":"fail"/u);
  assert.ok(rendered.includes('module.parent.module.child.test_resource.item[\\"alpha\\"]'));
  assert.match(rendered, /"sensitive_values":\{"secret":true\}/u);
  assert.match(rendered, /"depends_on":\["test_resource\.other","module\.external\.test_resource\.outside"\]/u);
  assert.match(rendered, /"tainted":true/u);
  assert.match(rendered, /"deposed_key":"old-key"/u);
  assert.match(rendered, /"identity_schema_version":2,"identity":\{\s*"key": "old"\s*\}/u);
  assert.match(rendered, /"address":"data\.terraform_remote_state\.remote"/u);
  assert.match(rendered, /"address":"ephemeral\.test_ephemeral\.token","mode":"ephemeral"/u);
  assert.match(rendered, /"identity_schema_version":1,"identity":\{\s*"key": "parsed"\s*\}/u);
  assert.match(rendered, /"name":"without_attributes","provider_name":"registry\.terraform\.io\/hashicorp\/test","schema_version":0\}/u);
  assert.doesNotMatch(rendered, /"identity_schema_version":0,"identity":"not-json"/u);
  assert.doesNotMatch(rendered, /"identity":42/u);

  const unknownStateValue = renderStateValues(state, undefined, undefined, false,
    new Map([[state.resources[0].instances[0], unknownValue(stringType)]]));
  assert.equal(JSON.parse(unknownStateValue).root_module.child_modules[0].child_modules[0].resources[0].values, undefined);

  const resourceInstance = state.resources[0].instances[0];
  const overrideValue = objectValue(new Map([
    ['id', stringValue('state-override')],
    ['secret', stringValue('override-secret', true)],
  ]));
  const overridden = renderStateValues(state, undefined, undefined, false, new Map([[resourceInstance, overrideValue]]));
  assert.match(overridden, /"id":"state-override"/u);
  assert.match(overridden, /"sensitive_values":\{"secret":true\}/u);

  const plannedExisting = {
    address: 'module.parent.module.child.test_resource.item["alpha"]',
    moduleAddress: 'module.parent.module.child',
    mode: 'managed',
    type: 'test_resource',
    name: 'item',
    index: { kind: 'string', value: 'alpha' },
    providerName: 'registry.terraform.io/hashicorp/test',
    schemaVersion: 1,
    dependencies: ['module.parent.module.child.test_resource.other', 'module.external.test_resource.outside'],
    value: objectValue(new Map([['id', stringValue('planned')]])),
  };
  const unknownPlanned = {
    address: 'module.new.terraform_data.future',
    moduleAddress: 'module.new',
    mode: 'managed',
    type: 'terraform_data',
    name: 'future',
    providerName: 'terraform.io/builtin/terraform',
    schemaVersion: 0,
    dependencies: ['terraform_data.parent'],
    value: objectValue(new Map([['output', unknownValue(stringType)]])),
  };
  const indexedPlanned = {
    ...unknownPlanned,
    address: 'terraform_data.indexed["blue"]',
    moduleAddress: undefined,
    index: { kind: 'string', value: 'blue' },
  };
  const planned = renderStateValues(state, new Map([
    [plannedExisting.address, plannedExisting],
    ['module.parent.module.child.test_resource.item[0]', null],
    [unknownPlanned.address, unknownPlanned],
    [indexedPlanned.address, indexedPlanned],
  ]), '{}');
  assert.match(planned, /"id":"planned"/u);
  assert.doesNotMatch(planned, /"deposed_key"/u);
  assert.match(planned, /"address":"module\.new\.terraform_data\.future"/u);
  assert.equal(JSON.parse(planned).root_module.resources.find((resource) => resource.address === 'terraform_data.indexed["blue"]').index, 'blue');
  assert.match(planned, /"depends_on":\["terraform_data\.parent"\]/u);
  assert.match(planned, /"sensitive_values":\{\}/u);
  assert.match(planned, /"values":\{\},"sensitive_values":\{\},"depends_on":\["terraform_data\.parent"\]/u);

  const planView = renderStateValues(state, new Map([[unknownPlanned.address, unknownPlanned]]), null, true);
  assert.doesNotMatch(planView, /"depends_on"/u);
  const planViewJson = JSON.parse(planView);
  assert.equal(planViewJson.outputs, undefined);
  const newModule = planViewJson.root_module.child_modules.find((module) => module.address === 'module.new');
  assert.ok(newModule);
  assert.equal(newModule.resources[0].values, undefined);

  const invalidProvider = JSON.parse(emptyStateSource());
  invalidProvider.resources = [{
    mode: 'managed', type: 'test_resource', name: 'invalid', provider: 'not-a-provider-address',
    instances: [{ schema_version: 0, dependencies: [] }],
  }];
  const invalidState = parseStateFile(JSON.stringify(invalidProvider)).state;
  assert.ok(invalidState);
  assert.throws(() => renderStateValues(invalidState), /State provider address .* is invalid\./u);
});
