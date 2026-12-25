import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readNativeApplyPlan, readNativePlanHeader } from '../dist/operations/terraform-native-apply.js';
import { readPlanMessage, readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';
import { inspectTerraformPlan } from '../dist/operations/terraform-plan-json.js';
import { REMOTE_STATE_SCHEMA } from '../dist/operations/remote-state.js';
import { decodeDynamicValue, encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { dynamicType, nullValue, objectValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';
import { terraformDataType } from '../dist/state/terraform-data.js';

const fixture = fileURLToPath(new URL('./fixtures/native-plans/create.plan', import.meta.url));

function varint(value) {
  const bytes = [];
  let remaining = BigInt(value);
  while (remaining > 0x7fn) {
    bytes.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return bytes;
}

function message(fields) {
  const parts = [];
  for (const [field, value] of fields) {
    if (Buffer.isBuffer(value)) {
      parts.push(Buffer.from(varint((field << 3) | 2)), Buffer.from(varint(value.length)), value);
    } else {
      parts.push(Buffer.from(varint(field << 3)), Buffer.from(varint(value)));
    }
  }
  return Buffer.concat(parts);
}

function withField(archive, field, values) {
  const fields = new Map(archive.message);
  fields.set(field, values);
  return { ...archive, message: fields };
}

function withFiles(archive, mutate) {
  const files = new Map(archive.files);
  mutate(files);
  return { ...archive, files };
}

function encodeMessage(fields) {
  return message([...fields].flatMap(([field, values]) => values.map((value) => [field, value])));
}

function nativeOutput(name, action, values, sensitive = false) {
  const change = new Map([[1, [BigInt(action)]], [2, values]]);
  return encodeMessage(new Map([
    [1, [Buffer.from(name)]],
    [2, [encodeMessage(change)]],
    ...(sensitive ? [[3, [1n]]] : []),
  ]));
}

test('rejects errored, deferred, and invalid direct-action plan headers', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const directory = '/tmp/native-plan-validation';

  assert.throws(() => readNativePlanHeader(withField(archive, 20, [1n]), directory), /errored plan/u);
  for (const field of [22, 27, 29, 31]) {
    assert.throws(() => readNativePlanHeader(withField(archive, field, [Buffer.alloc(0)]), directory), /deferred changes/u);
  }
  assert.throws(() => readNativePlanHeader(withField(archive, 32, [Buffer.from('not an action')]), directory), /invalid action target/u);
  assert.throws(() => readNativePlanHeader(withField(archive, 32, [Buffer.from('action.example.run')]), directory), /invalid direct action plan/u);
  assert.throws(() => readNativePlanHeader(withField(archive, 32, [
    Buffer.from('action.example.run'), Buffer.from('action.example.other'),
  ]), directory), /multiple direct action targets/u);

  const directArchive = withField(withField(withField(archive, 17, [2n]), 3, []), 4, []);
  const direct = readNativePlanHeader(withField(directArchive, 32, [Buffer.from('action.example.run')]), directory);
  assert.equal(direct.plan.invoke_action, 'action.example.run');
  assert.equal(direct.plan.planning_mode, 'normal');

  assert.throws(() => readNativePlanHeader(withField(archive, 28, [Buffer.from('undeclared')]), directory),
    /invalid or persisted ephemeral input variables/u);
  assert.throws(() => readNativePlanHeader(withField(archive, 28, [Buffer.from('duplicate'), Buffer.from('duplicate')]), directory),
    /invalid or persisted ephemeral input variables/u);
});

test('validates native resource actions and address selection', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const directory = '/tmp/native-plan-validation';
  const first = readPlanMessage(archive.message.get(3)[0]);
  const firstChange = readPlanMessage(first.get(9)[0]);

  const invalidAction = new Map(firstChange);
  invalidAction.set(1, [4n]);
  const invalidResource = new Map(first);
  invalidResource.set(9, [encodeMessage(invalidAction)]);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 3, [encodeMessage(invalidResource)]), directory),
    /a resource action/u);

  await assert.rejects(() => readNativeApplyPlan(withField(archive, 3, [archive.message.get(3)[0], archive.message.get(3)[0], ...archive.message.get(3).slice(1)]), directory),
    /duplicate or deposed resource objects/u);

  await assert.rejects(() => readNativeApplyPlan(withField(archive, 3, []), directory), /unrecorded resource changes/u);

  const noOpAction = new Map(firstChange);
  noOpAction.set(1, [0n]);
  const noOpResource = new Map(first);
  noOpResource.set(9, [encodeMessage(noOpAction)]);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 3, [encodeMessage(noOpResource), ...archive.message.get(3).slice(1)]), directory),
    /resource actions that differ/u);

  const missingValue = new Map(firstChange);
  missingValue.set(2, []);
  const missingValueResource = new Map(first);
  missingValueResource.set(9, [encodeMessage(missingValue)]);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 3, [encodeMessage(missingValueResource), ...archive.message.get(3).slice(1)]), directory),
    /missing a resource value/u);

  const originalDynamic = readPlanMessage(firstChange.get(2)[0]);
  const decoded = decodeDynamicValue({ msgpack: originalDynamic.get(1)[0] }, terraformDataType);
  const alteredFields = new Map(decoded.value);
  alteredFields.set('input', stringValue('different'));
  const alteredBytes = encodeDynamicValue({ ...decoded, value: alteredFields }, terraformDataType).msgpack;
  const alteredChange = new Map(firstChange);
  alteredChange.set(2, [encodeMessage([[1, [alteredBytes]]])]);
  const alteredResource = new Map(first);
  alteredResource.set(9, [encodeMessage(alteredChange)]);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 3, [encodeMessage(alteredResource), ...archive.message.get(3).slice(1)]), directory),
    /resource values that differ/u);

  const targeted = readNativePlanHeader(withField(archive, 5, [Buffer.from('terraform_data.main')]), directory);
  assert.equal(targeted.plan.targeted, true);
  assert.deepEqual(targeted.plan.target_addresses, ['terraform_data.main']);

  const targetedCheck = encodeMessage(new Map([
    [1, [3n]],
    [2, [Buffer.from('check.value')]],
    [3, [0n]],
  ]));
  const targetedPlan = await readNativeApplyPlan(
    withField(
      withField(
        withField(
          withField(archive, 5, [Buffer.from('terraform_data.main')]),
          3,
          [archive.message.get(3)[0]],
        ),
        4,
        [archive.message.get(4)[0]],
      ),
      19,
      [archive.message.get(19)[0], targetedCheck],
    ),
    directory,
  );
  assert.equal(targetedPlan.plan.targeted, true);
  assert.equal(targetedPlan.plan.changes.length, 1);

  const completedCheck = new Map(readPlanMessage(targetedCheck));
  completedCheck.set(3, [1n]);
  await assert.rejects(() => readNativeApplyPlan(
    withField(
      withField(
        withField(
          withField(archive, 5, [Buffer.from('terraform_data.main')]),
          3,
          [archive.message.get(3)[0]],
        ),
        4,
        [archive.message.get(4)[0]],
      ),
      19,
      [archive.message.get(19)[0], encodeMessage(completedCheck)],
    ),
    directory,
  ), /targeted check results/u);
});

test('replays no-op, update, and delete output actions and rejects incomplete output records', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const directory = '/tmp/native-plan-validation';
  const outputs = archive.message.get(4);
  const messageOutput = readPlanMessage(outputs[0]);
  const childOutput = readPlanMessage(outputs[1]);
  const messageValue = readPlanMessage(readPlanMessage(messageOutput.get(2)[0]).get(2)[0]);
  const childValue = readPlanMessage(readPlanMessage(childOutput.get(2)[0]).get(2)[0]);
  const messageValueBytes = encodeMessage(messageValue);
  const childValueBytes = encodeMessage(childValue);

  const noOp = await readNativeApplyPlan(withField(archive, 4, [
    nativeOutput('message', 0, [messageValueBytes]),
    nativeOutput('child', 0, [childValueBytes]),
  ]), directory);
  assert.equal(noOp.plan.outputs_changed, false);

  const update = await readNativeApplyPlan(withField(archive, 4, [
    nativeOutput('message', 3, [messageValueBytes, messageValueBytes]), outputs[1],
  ]), directory);
  assert.equal(update.plan.outputs_changed, true);

  const rootConfiguration = archive.files.get('tfconfig/m-/main.tf').toString();
  const withoutMessageOutput = rootConfiguration.replace(/output "message" \{[\s\S]*?\n\}\n/u, '');
  assert.notEqual(withoutMessageOutput, rootConfiguration);
  const deletedConfiguration = withFiles(archive, (files) => {
    files.set('tfconfig/m-/main.tf', Buffer.from(withoutMessageOutput));
  });
  const deleted = await readNativeApplyPlan(withField(deletedConfiguration, 4, [
    nativeOutput('message', 5, []), outputs[1],
  ]), directory);
  assert.equal(deleted.plan.native_planned_outputs.find((output) => output.name === 'message').value, undefined);

  await assert.rejects(() => readNativeApplyPlan(withField(archive, 4, [
    nativeOutput('message', 7, [messageValueBytes]), outputs[1],
  ]), directory), /an output action/u);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 4, [outputs[0], outputs[0], outputs[1]]), directory),
    /invalid outputs/u);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 4, [outputs[1]]), directory), /unrecorded outputs/u);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 4, [
    nativeOutput('message', 1, []), outputs[1],
  ]), directory), /outputs that differ/u);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 4, [
    nativeOutput('missing', 1, [messageValueBytes]), outputs[1],
  ]), directory), /outputs that differ/u);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 4, [
    nativeOutput('message', 5, []), outputs[1],
  ]), directory), /outputs that differ/u);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 4, [
    nativeOutput('message', 1, [messageValueBytes], true), outputs[1],
  ]), directory), /output values that differ/u);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 25, [0n]), directory), /changes that differ/u);
});

test('accepts empty normal and refresh-only native plans', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const directory = '/tmp/native-plan-validation';
  const empty = withFiles(archive, (files) => {
    files.set('tfconfig/m-/main.tf', Buffer.alloc(0));
    files.set('tfconfig/modules.json', Buffer.from(JSON.stringify([{ Key: '', Dir: '.' }])));
    files.delete('tfconfig/m-child/main.tf');
  });
  const emptyMessage = [
    [2, []], [3, []], [4, []], [5, []], [19, []], [25, [0n]],
  ].reduce((current, [field, values]) => withField(current, field, values), empty);
  const normal = await readNativeApplyPlan(emptyMessage, directory);
  assert.equal(normal.plan.changed, false);
  assert.deepEqual(normal.plan.changes, []);

  const refresh = await readNativeApplyPlan(withField(emptyMessage, 17, [2n]), directory);
  assert.equal(refresh.plan.planning_mode, 'refresh-only');
  assert.equal(refresh.plan.changed, false);
  assert.deepEqual(refresh.plan.provider_data_operations, []);
  assert.deepEqual(refresh.plan.provider_data_removals, []);

  const changedRefreshMessage = withField(withField(emptyMessage, 17, [2n]), 25, [1n]);
  const changedRefresh = await readNativeApplyPlan(changedRefreshMessage, directory);
  assert.equal(changedRefresh.plan.changed, true);
  assert.equal(changedRefresh.plan.native_refreshed_state, true);

  const destroy = await readNativeApplyPlan(withField(emptyMessage, 17, [1n]), directory);
  assert.equal(destroy.plan.planning_mode, 'destroy');
  assert.equal(destroy.plan.changed, false);
});

test('validates saved-plan drift, target addresses, modes, and backend metadata', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const directory = '/tmp/native-plan-validation';

  const originalResource = readPlanMessage(archive.message.get(3)[0]);
  const drift = (address, action, previous) => encodeMessage(new Map([
    [8, [originalResource.get(8)[0]]],
    [9, [encodeMessage([[1, [BigInt(action)]]])]],
    [13, [Buffer.from(address)]],
    ...(previous ? [[14, [Buffer.from(previous)]]] : []),
  ]));
  assert.equal(readNativePlanHeader(withField(archive, 18, [drift('terraform_data.main', 3)]), directory).plan.planning_mode, 'normal');
  assert.equal(readNativePlanHeader(withField(archive, 18, [drift('terraform_data.main', 0, 'terraform_data.old')]), directory)
    .plan.planning_mode, 'normal');

  assert.throws(() => readNativePlanHeader(withField(archive, 18, [Buffer.alloc(0)]), directory), /resource drift/u);
  assert.throws(() => readNativePlanHeader(withField(archive, 18, [drift('invalid-address', 3)]), directory), /invalid resource address/u);
  assert.throws(() => readNativePlanHeader(withField(archive, 5, [Buffer.alloc(0)]), directory), /invalid target address/u);
  assert.throws(() => readNativePlanHeader(withField(archive, 17, [9n]), directory), /unknown planning mode/u);
  assert.throws(() => readNativePlanHeader(withField(archive, 13, [message([[1, Buffer.from('unknown')]])]), directory), /this backend/u);
  assert.throws(() => readNativePlanHeader(withField(archive, 13, [message([
    [1, Buffer.from('local')], [3, Buffer.from('default')],
  ])]), directory), /invalid backend/u);
  const invalidSettings = encodeDynamicValue(objectValue(new Map([['unsupported', stringValue('value')]])), dynamicType).msgpack;
  assert.throws(() => readNativePlanHeader(withField(archive, 13, [message([
    [1, Buffer.from('local')], [2, message([[1, invalidSettings]])], [3, Buffer.from('default')],
  ])]), directory), /invalid backend configuration/u);
  assert.throws(() => readNativePlanHeader({ ...archive, state: 'not JSON' }, directory), /invalid state snapshot/u);

  assert.equal(readNativePlanHeader(withField(archive, 17, [1n]), directory).plan.planning_mode, 'destroy');
  assert.equal(readNativePlanHeader(withField(archive, 17, [2n]), directory).plan.planning_mode, 'refresh-only');
});

test('rejects malformed variable metadata and unsupported ephemeral inputs', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const variable = archive.message.get(2)[0];
  assert.throws(() => readNativePlanHeader(withField(archive, 2, [variable, variable]), '/tmp/native-plan-validation'), /invalid variables/u);
  assert.throws(() => readNativePlanHeader(withField(archive, 28, [Buffer.from('value')]), '/tmp/native-plan-validation'), /ephemeral input variables/u);
});


test('preserves ephemeral apply-time variables in native plan headers', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const directory = '/tmp/native-plan-validation';
  const ephemeralConfiguration = withFiles(archive, (files) => {
    files.set('tfconfig/m-/main.tf', Buffer.from('variable "secret" {\n  type = string\n  ephemeral = true\n}'));
    files.set('tfconfig/modules.json', Buffer.from(JSON.stringify([{ Key: '', Dir: '.' }])));
    files.delete('tfconfig/m-child/main.tf');
  });
  const emptyValues = withField(ephemeralConfiguration, 2, []);
  const scrubbed = readNativePlanHeader(withField(emptyValues, 28, []), directory).plan;
  assert.deepEqual(scrubbed.ephemeral_variables, ['secret']);
  assert.equal(scrubbed.ephemeral_values_scrubbed, true);
  assert.equal(scrubbed.apply_time_variables, undefined);

  const applyTime = readNativePlanHeader(withField(emptyValues, 28, [Buffer.from('secret')]), directory).plan;
  assert.deepEqual(applyTime.apply_time_variables, ['secret']);
  assert.equal(applyTime.ephemeral_values_present, true);

  const encoded = encodeDynamicValue(stringValue('persisted'), dynamicType).msgpack;
  const persistedVariable = encodeMessage(new Map([
    [1, [Buffer.from('secret')]],
    [2, [encodeMessage([[1, [encoded]]])]],
  ]));
  await assert.throws(() => readNativePlanHeader(
    withField(withField(ephemeralConfiguration, 2, [persistedVariable]), 28, [Buffer.from('secret')]), directory,
  ), /ephemeral input variables/u);
  await assert.throws(() => readNativePlanHeader(
    withField(emptyValues, 28, [Buffer.from('secret'), Buffer.from('secret')]), directory,
  ), /ephemeral input variables/u);
});

test('rejects invalid native previous state, unsupported state, target, and apply-time values', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const directory = '/tmp/native-plan-validation';

  const invalidPrevious = withFiles(archive, (files) => files.set('tfstate-prev', Buffer.from('{')));
  await assert.rejects(() => readNativeApplyPlan(invalidPrevious, directory), /invalid previous state/u);

  const state = JSON.parse(archive.state);
  state.resources = [{
    mode: 'managed',
    type: 'terraform_data',
    name: 'deposed',
    provider: 'provider["registry.terraform.io/hashicorp/terraform"]',
    instances: [{ schema_version: 0, attributes: { id: 'old' }, sensitive_attributes: [], deposed: 'old-object' }],
  }];
  await assert.rejects(() => readNativeApplyPlan({ ...archive, state: JSON.stringify(state) }, directory),
    /state outside the supported resource subset/u);

  const inconsistentModules = withFiles(archive, (files) => {
    files.set('tfconfig/m-/main.tf', Buffer.from('terraform {}'));
  });
  await assert.rejects(() => readNativeApplyPlan(withField(inconsistentModules, 19, []), directory),
    /inconsistent module snapshot/u);

  await assert.rejects(() => readNativeApplyPlan(
    withField(archive, 5, [Buffer.from('terraform_data.items["beta"]')]), directory,
  ), /a resource outside the target selection/u);

  const ephemeralConfiguration = withFiles(archive, (files) => {
    const source = files.get('tfconfig/m-/main.tf').toString('utf8');
    files.set('tfconfig/m-/main.tf', Buffer.from(`${source}\nvariable "secret" {\n  type = string\n  ephemeral = true\n}`));
  });
  const applyTime = withField(ephemeralConfiguration, 28, [Buffer.from('secret')]);
  await assert.rejects(() => readNativeApplyPlan(applyTime, directory), /must be set again when applying/u);
});

test('replays variable-validation and output-precondition results', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const directory = '/tmp/native-plan-validation';
  const configuration = withFiles(archive, (files) => {
    files.set('tfconfig/m-/main.tf', Buffer.from(`variable "value" {
  type = string
  default = "one"
  validation {
    condition = var.value == "one"
    error_message = "value must be one"
  }
}
output "value" {
  value = var.value
  precondition {
    condition = var.value == "one"
    error_message = "output must be one"
  }
}
`));
    files.set('tfconfig/modules.json', Buffer.from(JSON.stringify([{ Key: '', Dir: '.' }])));
    files.delete('tfconfig/m-child/main.tf');
  });
  const condition = (kind, address) => encodeMessage(new Map([
    [1, [BigInt(kind)]],
    [2, [Buffer.from(address)]],
    [3, [1n]],
    [4, [encodeMessage([[1, [Buffer.from(address)]], [2, [1n]]])]],
  ]));
  const outputValue = Buffer.from(encodeDynamicValue(stringValue('one'), dynamicType).msgpack ?? []);
  const replayed = await readNativeApplyPlan(
    withField(
      withField(
        withField(
          withField(configuration, 2, []),
          3,
          [],
        ),
        4,
        [nativeOutput('value', 1, [encodeMessage([[1, [outputValue]]])])],
      ),
      19,
      [condition(4, 'var.value'), condition(2, 'output.value')],
    ),
    directory,
  );
  assert.deepEqual(replayed.plan.native_condition_results.map((result) => [result.kind, result.config_address]), [
    ['var', 'var.value'], ['output', 'output.value'],
  ]);
});

test('rejects refresh-only plans that still contain resource actions', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 17, [2n]), '/tmp/native-plan-validation'), /resource actions in a refresh-only plan/u);
});

test('rejects malformed, duplicate, and unrecorded saved action invocations', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const directory = '/tmp/native-plan-validation';
  const invalid = message([[7, message([[1, Buffer.from('terraform_data.main')]])]]);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 30, [invalid]), directory), /invalid action invocation/u);

  const invalidLifecycle = message([
    [1, Buffer.from('action.example.run')],
    [6, message([[1, Buffer.from('terraform_data.main')], [2, 99n], [5, 0n]])],
  ]);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 30, [invalidLifecycle]), directory), /invalid lifecycle action trigger/u);

  const invocation = message([[1, Buffer.from('terraform_data.main')]]);
  const action = message([[1, Buffer.from('action.example.run')], [7, invocation]]);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 30, [action, action]), directory), /duplicate action invocations/u);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 30, [action]), directory), /unrecorded action invocations/u);
});

test('validates saved data-source delete and read actions', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const directory = '/tmp/native-plan-validation';
  const original = archive.message.get(3)?.[0];
  assert.ok(Buffer.isBuffer(original));
  const resource = readPlanMessage(original);
  const originalChange = resource.get(9)?.[0];
  assert.ok(Buffer.isBuffer(originalChange));
  const makeDataAction = (action, includeValue = true) => {
    const nextResource = new Map(resource);
    nextResource.set(8, [Buffer.from('provider["registry.terraform.io/example/example"]')]);
    nextResource.set(13, [Buffer.from('data.example_lookup.item')]);
    const nextChange = new Map(readPlanMessage(originalChange));
    nextChange.set(1, [BigInt(action)]);
    if (!includeValue) nextChange.set(2, []);
    nextResource.set(9, [encodeMessage(nextChange)]);
    return withField(archive, 3, [encodeMessage(nextResource)]);
  };

  await assert.rejects(() => readNativeApplyPlan(makeDataAction(3), directory), /data source action/u);
  await assert.rejects(() => readNativeApplyPlan(makeDataAction(2, false), directory), /no planned value/u);
  await assert.rejects(() => readNativeApplyPlan(makeDataAction(5), directory), /unrecorded resource changes/u);
});

test('rejects malformed provider resource records before provider replay', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const directory = '/tmp/native-plan-validation';
  const original = archive.message.get(3)?.[0];
  assert.ok(Buffer.isBuffer(original));
  const resource = readPlanMessage(original);
  const originalChange = resource.get(9)?.[0];
  assert.ok(Buffer.isBuffer(originalChange));
  const makeResource = (mutateResource = () => {}, mutateChange = () => {}) => {
    const nextResource = new Map(resource);
    const nextChange = new Map(readPlanMessage(originalChange));
    mutateResource(nextResource);
    mutateChange(nextChange);
    nextResource.set(9, [encodeMessage(nextChange)]);
    return encodeMessage(nextResource);
  };
  const makeProviderResource = (address, action) => makeResource(
    (next) => {
      next.set(8, [Buffer.from('provider["registry.terraform.io/example/example"]')]);
      next.set(13, [Buffer.from(address)]);
    },
    (change) => change.set(1, [BigInt(action)]),
  );
  const planWithResources = (...resources) => withField(archive, 3, resources);
  const provider = 'provider["registry.terraform.io/example/example"]';
  const address = 'example_resource.main';

  await assert.rejects(() => readNativeApplyPlan(planWithResources(makeResource((next) => next.set(8, [Buffer.from('invalid')]))), directory), /invalid or deposed resource objects/u);
  await assert.rejects(() => readNativeApplyPlan(planWithResources(makeResource((next) => next.set(9, []))), directory), /unrecorded resource changes/u);
  await assert.rejects(() => readNativeApplyPlan(planWithResources(makeResource((next) => next.set(7, [Buffer.from('old')]))), directory), /invalid or deposed resource objects/u);
  await assert.rejects(() => readNativeApplyPlan(planWithResources(makeResource(
    (next) => next.set(8, [Buffer.from(`${provider}.module.invalid`)]),
  )), directory), /invalid or deposed resource objects/u);

  const identity = encodeMessage(new Map([[1, [Buffer.from('identity')]]]));
  await assert.rejects(() => readNativeApplyPlan(planWithResources(makeResource(
    () => {}, (change) => change.set(7, [identity, identity]),
  )), directory), /duplicate resource identities/u);
  const emptyIdentity = encodeMessage(new Map([[1, [Buffer.alloc(0)]]]));
  await assert.rejects(() => readNativeApplyPlan(planWithResources(makeResource(
    () => {}, (change) => change.set(7, [emptyIdentity]),
  )), directory), /invalid resource identity/u);

  await assert.rejects(() => readNativeApplyPlan(planWithResources(makeResource(
    (next) => next.set(14, [Buffer.from('terraform_data.main')]),
  )), directory), /this kind of resource move/u);
  await assert.rejects(() => readNativeApplyPlan(planWithResources(makeProviderResource(address, 8)), directory), /this kind of forgotten resource/u);
  await assert.rejects(() => readNativeApplyPlan(planWithResources(makeProviderResource(address, 2)), directory), /a provider resource action/u);
  await assert.rejects(() => readNativeApplyPlan(planWithResources(
    makeProviderResource(address, 1), makeProviderResource(address, 1),
  ), directory), /a provider resource action/u);

  const data = (action) => makeResource(
    (next) => {
      next.set(8, [Buffer.from(provider)]);
      next.set(13, [Buffer.from('data.example_lookup.item')]);
    },
    (change) => change.set(1, [BigInt(action)]),
  );
  await assert.rejects(() => readNativeApplyPlan(planWithResources(data(5), data(5)), directory), /duplicate data source action/u);
});

test('retains removed provider data instances with singleton, list, map, and module addresses', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const directory = '/tmp/native-plan-validation';
  const original = JSON.parse(archive.files.get('tfstate-prev').toString('utf8'));
  const provider = 'provider["registry.terraform.io/example/example"]';

  for (const scenario of [
    { label: 'singleton', index_key: undefined, module: undefined, expected: {} },
    { label: 'list', index_key: 0, module: undefined, expected: { instance_key: { kind: 'number', value: 0 }, each_mode: 'list' } },
    { label: 'map', index_key: 'west', module: undefined, expected: { instance_key: { kind: 'string', value: 'west' }, each_mode: 'map' } },
    { label: 'module', index_key: 'blue', module: 'module.child', expected: { module_address: 'module.child', instance_key: { kind: 'string', value: 'blue' }, each_mode: 'map' } },
  ]) {
    const previous = structuredClone(original);
    previous.resources.push({
      mode: 'data',
      type: 'example_lookup',
      name: scenario.label,
      provider,
      ...(scenario.module ? { module: scenario.module } : {}),
      instances: [{
        schema_version: 0,
        ...(scenario.index_key === undefined ? {} : { index_key: scenario.index_key }),
        attributes: { id: scenario.label },
        sensitive_attributes: [],
      }],
    });
    const changed = withFiles(archive, (files) => files.set('tfstate-prev', Buffer.from(JSON.stringify(previous))));
    const result = await readNativeApplyPlan(changed, directory);
    assert.deepEqual(result.plan.provider_data_removals?.find((item) => item.data_name === scenario.label), {
      type_name: 'example_lookup',
      data_name: scenario.label,
      ...scenario.expected,
    });
  }
});

test('skips targeted data removals and rejects deposed removed data instances', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const directory = '/tmp/native-plan-validation';
  const original = JSON.parse(archive.files.get('tfstate-prev').toString('utf8'));
  const resource = {
    mode: 'data',
    type: 'example_lookup',
    name: 'legacy',
    provider: 'provider["registry.terraform.io/example/example"]',
    instances: [{ schema_version: 0, attributes: { id: 'legacy' }, sensitive_attributes: [] }],
  };
  const previous = structuredClone(original);
  previous.resources.push(resource);
  const changed = withFiles(archive, (files) => files.set('tfstate-prev', Buffer.from(JSON.stringify(previous))));
  const targetAddresses = [
    Buffer.from('terraform_data.main'),
    Buffer.from('terraform_data.items'),
    Buffer.from('module.child'),
  ];
  const targetedChecks = (archive.message.get(19) ?? []).map((raw) => {
    const check = new Map(readPlanMessage(raw));
    check.set(3, [0n]);
    check.set(4, []);
    return encodeMessage(check);
  });
  const targetedArchive = withField(withField(changed, 5, targetAddresses), 19, targetedChecks);
  const targeted = await readNativeApplyPlan(targetedArchive, directory);
  assert.equal(targeted.plan.provider_data_removals?.some((item) => item.data_name === 'legacy') ?? false, false);

  const deposed = structuredClone(original);
  deposed.resources.push({
    ...resource,
    instances: [{ ...resource.instances[0], deposed: 'old-object' }],
  });
  const deposedArchive = withFiles(archive, (files) => files.set('tfstate-prev', Buffer.from(JSON.stringify(deposed))));
  await assert.rejects(() => readNativeApplyPlan(deposedArchive, directory), /deposed data source objects/u);

  for (const indexKey of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const invalidKey = structuredClone(original);
    invalidKey.resources.push({
      ...resource,
      instances: [{ ...resource.instances[0], index_key: indexKey }],
    });
    const invalidKeyArchive = withFiles(archive, (files) => files.set('tfstate-prev', Buffer.from(JSON.stringify(invalidKey))));
    await assert.rejects(() => readNativeApplyPlan(invalidKeyArchive, directory), /invalid data source instance key/u);
  }
});

test('rejects malformed native condition results and missing configured conditions', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const directory = '/tmp/native-plan-validation';

  await assert.rejects(() => readNativeApplyPlan(withField(archive, 19, []), directory), /unrecorded conditions/u);
  const invalidKind = message([
    [1, 99n], [2, Buffer.from('terraform_data.main')], [3, 1n],
  ]);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 19, [invalidKind]), directory), /check results outside/u);

  const wrongConfiguration = message([
    [1, 1n], [2, Buffer.from('terraform_data.missing')], [3, 1n],
  ]);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 19, [wrongConfiguration]), directory), /check results outside/u);

  const invalidStatus = message([
    [1, 1n], [2, Buffer.from('terraform_data.main')], [3, 99n],
  ]);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 19, [invalidStatus]), directory), /check results outside/u);

  const invalidObject = message([
    [1, 1n], [2, Buffer.from('terraform_data.main')], [3, 1n], [4, Buffer.alloc(0)],
  ]);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 19, [invalidObject]), directory), /invalid condition result/u);

  const invalidProblem = message([
    [1, 1n], [2, Buffer.from('terraform_data.main')], [3, 1n],
    [4, message([[1, Buffer.from('terraform_data.main')], [2, 1n], [3, 1n]])],
  ]);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 19, [invalidProblem]), directory), /invalid condition result/u);

  const invalidProblemType = new Map(readPlanMessage(archive.message.get(19)[0]));
  const invalidProblemObject = new Map(readPlanMessage(invalidProblemType.get(4)[0]));
  invalidProblemObject.set(3, [1n]);
  invalidProblemType.set(4, [encodeMessage(invalidProblemObject)]);
  await assert.rejects(() => readNativeApplyPlan(
    withField(archive, 19, [encodeMessage(invalidProblemType), archive.message.get(19)[1]]), directory,
  ), /invalid condition result/u);

  const validProblemType = new Map(readPlanMessage(archive.message.get(19)[0]));
  const validProblemObject = new Map(readPlanMessage(validProblemType.get(4)[0]));
  validProblemObject.set(3, [Buffer.from('condition detail')]);
  validProblemType.set(4, [encodeMessage(validProblemObject)]);
  const validProblemPlan = await readNativeApplyPlan(
    withField(archive, 19, [encodeMessage(validProblemType), archive.message.get(19)[1]]), directory,
  );
  assert.equal(validProblemPlan.plan.native_condition_results[0].objects[0].problems[0], 'condition detail');

  const condition = archive.message.get(19)[0];
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 19, [condition, condition]), directory), /check results outside/u);
});

test('validates saved check block results against the recorded objects', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const directory = '/tmp/native-plan-validation';
  const condition = archive.message.get(19)[0];
  const check = readPlanMessage(archive.message.get(19)[1]);
  const withCheck = (value) => withField(archive, 19, [condition, encodeMessage(value)]);

  const wrongAggregate = new Map(check);
  wrongAggregate.set(3, [0n]);
  await assert.rejects(() => readNativeApplyPlan(withCheck(wrongAggregate), directory), /checks that differ/u);

  const missingObjects = new Map(check);
  missingObjects.set(4, []);
  await assert.rejects(() => readNativeApplyPlan(withCheck(missingObjects), directory), /checks that differ/u);

  const object = readPlanMessage(check.get(4)[0]);
  const wrongObjectStatus = new Map(object);
  wrongObjectStatus.set(2, [2n]);
  const mismatchedObject = new Map(check);
  mismatchedObject.set(4, [encodeMessage(wrongObjectStatus)]);
  await assert.rejects(() => readNativeApplyPlan(withCheck(mismatchedObject), directory), /checks that differ/u);

  const wrongProblems = new Map(object);
  wrongProblems.set(3, [Buffer.from('unexpected problem')]);
  const mismatchedProblems = new Map(check);
  mismatchedProblems.set(4, [encodeMessage(wrongProblems)]);
  await assert.rejects(() => readNativeApplyPlan(withCheck(mismatchedProblems), directory), /checks that differ/u);

  const wrongProblemType = new Map(object);
  wrongProblemType.set(3, [1n]);
  const mismatchedProblemType = new Map(check);
  mismatchedProblemType.set(4, [encodeMessage(wrongProblemType)]);
  await assert.rejects(() => readNativeApplyPlan(withCheck(mismatchedProblemType), directory), /checks that differ/u);

  await assert.rejects(() => readNativeApplyPlan(withField(archive, 19, [condition]), directory), /unrecorded checks/u);
  await assert.rejects(() => readNativeApplyPlan(withField(archive, 19, [condition, encodeMessage(check), encodeMessage(check)]), directory),
    /check results outside/u);
});

test('rejects configuration features outside the saved-plan apply subset', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const unsupportedConfigurations = [
    `terraform {
      backend "unknown" {}
    }`,
    `locals {
      ephemeral = true
    }`,
    `moved {
      from = terraform_data.old
      to = terraform_data.new
      extra = true
    }`,
    `removed {
      from = terraform_data.old
      lifecycle {
        destroy = false
        extra = true
      }
    }`,
    `import {
      to = terraform_data.main
      id = "one"
      invalid = true
    }`,
    `variable "value" {
      validation {
        condition = true
        error_message = "ok"
      }
      other {}
    }`,
    `output "value" {
      value = "one"
      precondition {
        condition = true
        error_message = "ok"
      }
      other {}
    }`,
    `output "value" { value = timestamp() }`,
    `output "value" { value = "created at ${'${'}timestamp()}" }`,
    `resource "terraform_data" "main" {
      lifecycle {
        action_trigger {
          events = []
          actions = [action.example.run]
        }
      }
    }`,
    `resource "example_item" "main" {
      lifecycle {
        unknown = true
      }
    }`,
    `data "example_item" "main" {
      provisioner "local-exec" {
        command = "true"
      }
    }`,
    `ephemeral "example_token" "main" {
      provisioner "local-exec" {
        command = "true"
      }
    }`,
    `check "example" {
      assert {
        condition = true
        error_message = "ok"
      }
      unknown {}
    }`,
    `action "example" "run" {
      unknown {}
    }`,
    'unrecognized "block" {}',
  ];

  for (const source of unsupportedConfigurations) {
    const changed = withFiles(archive, (files) => files.set('tfconfig/m-/main.tf', Buffer.from(source)));
    await assert.rejects(() => readNativeApplyPlan(changed, '/tmp/native-plan-validation'), /outside the supported resource subset/u, source);
  }

  const supportedConfigurations = [
    `terraform {
      required_providers {
        example = {
          source = "example/example"
          version = "0.1.0"
        }
      }
    }`,
    `moved {
      from = terraform_data.old
      to = terraform_data.new
    }`,
    `removed {
      from = terraform_data.old
    }`,
    `import {
      to = terraform_data.main
      id = "one"
    }`,
    `variable "value" {
      validation {
        condition = true
        error_message = "ok"
      }
    }`,
    `output "value" {
      value = "one"
      precondition {
        condition = true
        error_message = "ok"
      }
    }`,
    `output "value" { value = upper("one") }`,
    `removed {
      from = terraform_data.legacy
      lifecycle { destroy = false }
      provisioner "local-exec" { command = "true" }
      connection { type = "ssh" }
    }`,
    `resource "terraform_data" "main" {
      input = "one"
      store {
        input = { key = "value" }
        sensitive = true
        version = "v1"
        replace = false
      }
      lifecycle {
        ignore_changes = [input]
        replace_triggered_by = [terraform_data.other]
        create_before_destroy = true
        prevent_destroy = false
        precondition { condition = true error_message = "ok" }
        postcondition { condition = true error_message = "ok" }
        action_trigger {
          events = [before_create, after_update]
          actions = [action.example.run]
          on_failure = continue
        }
      }
      provisioner "local-exec" { command = "true" }
      connection { type = "ssh" }
    }`,
    `provider "example" {
      token = "one"
      nested { value = "one" }
    }`,
    `action "example" "run" {
      config {
        message = "one"
      }
    }`,
    `ephemeral "example_token" "main" {
      lifecycle {
        precondition {
          condition = true
          error_message = "ok"
        }
      }
    }`,
    `data "example_lookup" "main" {
      lifecycle {
        precondition {
          condition = true
          error_message = "ok"
        }
      }
    }`,
    `check "example" {
      assert {
        condition = true
        error_message = "ok"
      }
    }`,
    `check "example" {
      assert {
        condition = true
        error_message = "ok"
      }
      data "example_lookup" "main" {
        name = "one"
      }
    }`,
  ];

  for (const source of supportedConfigurations) {
    const changed = withFiles(archive, (files) => files.set('tfconfig/m-/main.tf', Buffer.from(source)));
    await assert.rejects(() => readNativeApplyPlan(changed, '/tmp/native-plan-validation'));
  }
});

test('renders known and unknown deferred plan reasons', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const resource = archive.message.get(3)?.[0];
  assert.ok(resource);
  const reasons = new Map([
    [1, 'instance_count_unknown'], [2, 'resource_config_unknown'], [3, 'provider_config_unknown'],
    [4, 'absent_prereq'], [5, 'deferred_prereq'], [99, 'unknown'],
  ]);

  for (const [code, expected] of reasons) {
    const deferred = message([[1, message([[1, BigInt(code)]])], [2, resource]]);
    const inspected = await inspectTerraformPlan(withField(archive, 27, [deferred]), '/tmp/native-plan-validation');
    assert.equal(JSON.parse(inspected.json).deferred_changes[0].reason, expected);
  }
});

test('rejects malformed resource, output, variable, and deferred plan messages', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const directory = '/tmp/native-plan-validation';
  const resourceBytes = archive.message.get(3)?.[0];
  assert.ok(Buffer.isBuffer(resourceBytes));
  const resource = readPlanMessage(resourceBytes);
  const originalChangeBytes = resource.get(9)?.[0];
  assert.ok(Buffer.isBuffer(originalChangeBytes));
  const change = readPlanMessage(originalChangeBytes);

  const replaceResourceChange = (nextChange, mutateResource = (fields) => fields) => {
    const resourceFields = mutateResource(new Map(resource));
    resourceFields.set(9, [encodeMessage(nextChange)]);
    return withField(archive, 3, [encodeMessage(resourceFields)]);
  };

  const unsupportedAction = new Map(change);
  unsupportedAction.set(1, [99n]);
  await assert.rejects(() => inspectTerraformPlan(replaceResourceChange(unsupportedAction), directory), /unsupported change action/u);

  const missingChangeValue = new Map(change);
  missingChangeValue.set(1, [1n]);
  missingChangeValue.set(2, []);
  await assert.rejects(() => inspectTerraformPlan(replaceResourceChange(missingChangeValue), directory), /change without its value/u);

  const missingProvider = replaceResourceChange(change, (fields) => {
    fields.set(8, [Buffer.from('invalid-provider-address')]);
    return fields;
  });
  await assert.rejects(() => inspectTerraformPlan(missingProvider, directory), /invalid provider address/u);

  await assert.rejects(() => inspectTerraformPlan(withField(archive, 4, [message([[2, message([])]])]), directory), /invalid output change/u);
  await assert.rejects(() => inspectTerraformPlan(withField(archive, 2, [message([[2, message([])]])]), directory), /invalid variable/u);
  const malformedDeferred = message([[1, message([[1, 1n]])]]);
  await assert.rejects(() => inspectTerraformPlan(withField(archive, 27, [malformedDeferred]), directory), /invalid deferred change/u);

  const invalidAction = message([[1, Buffer.from('action.example.publish')], [2, Buffer.from('invalid-provider-address')]]);
  await assert.rejects(() => inspectTerraformPlan(withField(archive, 30, [invalidAction]), directory), /invalid action provider address/u);
  await assert.rejects(() => inspectTerraformPlan({ ...archive, state: 'not JSON' }, directory), /invalid state snapshot/u);

  const unlockedAction = message([
    [1, Buffer.from('action.example.publish')],
    [2, Buffer.from('provider["registry.terraform.io/example/unlocked"]')],
  ]);
  await assert.rejects(() => inspectTerraformPlan(withField(archive, 30, [unlockedAction]), directory),
    /no installed or locked version for provider/u);
});

test('inspects every supported Terraform resource action', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const resourceBytes = archive.message.get(3)?.[0];
  assert.ok(Buffer.isBuffer(resourceBytes));
  const resource = readPlanMessage(resourceBytes);
  const changeBytes = resource.get(9)?.[0];
  assert.ok(Buffer.isBuffer(changeBytes));
  const originalChange = readPlanMessage(changeBytes);
  const value = originalChange.get(2)?.[0];
  assert.ok(Buffer.isBuffer(value));
  const actionCases = [
    [0, ['no-op']], [1, ['create']], [2, ['read']], [3, ['update']], [5, ['delete']],
    [6, ['delete', 'create']], [7, ['create', 'delete']], [8, ['forget']],
    [9, ['create', 'forget']], [10, ['forget', 'create']],
  ];

  for (const [action, expected] of actionCases) {
    const change = new Map(originalChange);
    change.set(1, [BigInt(action)]);
    change.set(2, action === 2 || action === 3 || action >= 6 ? [value, value] : [value]);
    const resourceFields = new Map(resource);
    resourceFields.set(9, [encodeMessage(change)]);
    const changedArchive = withField(archive, 3, [encodeMessage(resourceFields)]);
    const inspected = await inspectTerraformPlan(changedArchive, '/tmp/native-plan-validation');
    assert.deepEqual(inspected.changes[0]?.actions, expected, `action ${action}`);
  }
});

test('renders import identities, previous addresses, and action reasons', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const resourceBytes = archive.message.get(3)?.[0];
  assert.ok(Buffer.isBuffer(resourceBytes));
  const resource = readPlanMessage(resourceBytes);
  const changeBytes = resource.get(9)?.[0];
  assert.ok(Buffer.isBuffer(changeBytes));
  const originalChange = readPlanMessage(changeBytes);
  const value = originalChange.get(2)?.[0];
  assert.ok(Buffer.isBuffer(value));

  for (const [importFields, expected] of [
    [message([[1, Buffer.from('imported-id')]]), { id: 'imported-id' }],
    [message([[2, 1n]]), { unknown: true }],
  ]) {
    const change = new Map(originalChange);
    change.set(1, [1n]);
    change.set(2, [value]);
    change.set(5, [importFields]);
    const resourceFields = new Map(resource);
    resourceFields.set(7, [Buffer.from('old-object')]);
    resourceFields.set(9, [encodeMessage(change)]);
    resourceFields.set(12, [9n]);
    resourceFields.set(14, [Buffer.from('terraform_data.previous')]);
    const inspected = await inspectTerraformPlan(withField(archive, 3, [encodeMessage(resourceFields)]), '/tmp/native-plan-validation');
    const rendered = JSON.parse(inspected.resourceChanges)[0];
    assert.deepEqual(rendered.change.importing, expected);
    assert.equal(rendered.deposed, 'old-object');
    assert.equal(rendered.previous_address, 'terraform_data.previous');
    assert.equal(rendered.action_reason, 'replace_by_triggers');
  }

  const invalidImport = new Map(originalChange);
  invalidImport.set(1, [1n]);
  invalidImport.set(2, [value]);
  invalidImport.set(5, [message([[3, message([])]])]);
  const resourceFields = new Map(resource);
  resourceFields.set(9, [encodeMessage(invalidImport)]);
  await assert.rejects(() => inspectTerraformPlan(withField(archive, 3, [encodeMessage(resourceFields)]), '/tmp/native-plan-validation'),
    /invalid import identity/u);
});

test('renders resource, output, check, and variable result addresses', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const checks = [
    message([
      [1, 1n], [2, Buffer.from('module.child.terraform_data.items[0]')], [3, 2n],
      [4, message([[1, Buffer.from('module.child.terraform_data.items[0]')], [2, 3n], [3, Buffer.from('condition failed')]])],
    ]),
    message([[1, 2n], [2, Buffer.from('module.child.output.value')], [3, 1n]]),
    message([[1, 3n], [2, Buffer.from('module.child.check.assertion')], [3, 2n]]),
    message([[1, 4n], [2, Buffer.from('var.region')], [3, 3n]]),
  ];
  const inspected = await inspectTerraformPlan(withField(archive, 19, checks), '/tmp/native-plan-validation');
  const rendered = JSON.parse(inspected.json).checks;
  assert.equal(rendered.length, 4);
  const resourceResult = rendered.find((item) => item.address.kind === 'resource');
  assert.ok(resourceResult);
  assert.equal(resourceResult.instances[0].address.instance_key, 0);
  assert.deepEqual(resourceResult.instances[0].problems, [{ message: 'condition failed' }]);
  assert.deepEqual(rendered.map((item) => item.address.kind), ['check', 'output_value', 'resource', 'var']);
  assert.deepEqual(rendered.map((item) => item.status), ['fail', 'pass', 'fail', 'error']);

  for (const malformed of [
    message([[1, 5n], [2, Buffer.from('output.value')]]),
    message([[1, 2n], [2, Buffer.from('invalid-address')]]),
  ]) {
    await assert.rejects(() => inspectTerraformPlan(withField(archive, 19, [malformed]), '/tmp/native-plan-validation'),
      /invalid check address/u);
  }
});

test('renders planned outputs, variables, timestamps, and workspaces', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const value = encodeDynamicValue(stringValue('ready'), dynamicType).msgpack;
  assert.ok(value);
  const encodedValue = message([[1, value]]);
  const outputChange = message([[1, 1n], [2, encodedValue]]);
  const output = message([[1, Buffer.from('message')], [2, outputChange], [3, 1n]]);
  const variable = message([[1, Buffer.from('region')], [2, encodedValue]]);
  const changedArchive = withField(withField(withField(withField(archive, 4, [output]), 2, [variable]), 21,
    [Buffer.from('2026-01-01T00:00:00Z')]), 13, [message([[3, Buffer.from('blue')]])]);

  const inspected = await inspectTerraformPlan(changedArchive, '/tmp/native-plan-validation');
  const json = JSON.parse(inspected.json);
  assert.equal(inspected.workspace, 'blue');
  assert.equal(inspected.outputsChanged, true);
  assert.equal(json.output_changes.message.after, 'ready');
  assert.equal(json.variables.region.value, 'ready');
  assert.equal(json.timestamp, '2026-01-01T00:00:00Z');
});

test('renders unknown and deleted output values', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const unknownBytes = encodeDynamicValue(unknownValue(stringType), dynamicType).msgpack;
  const beforeBytes = encodeDynamicValue(stringValue('previous'), dynamicType).msgpack;
  assert.ok(unknownBytes);
  assert.ok(beforeBytes);
  const unknownOutput = message([
    [1, Buffer.from('pending')],
    [2, message([[1, 1n], [2, message([[1, unknownBytes]])]])],
  ]);
  const deletedOutput = message([
    [1, Buffer.from('removed')],
    [2, message([[1, 5n], [2, message([[1, beforeBytes]])]])],
  ]);
  const inspected = await inspectTerraformPlan(withField(archive, 4, [unknownOutput, deletedOutput]), '/tmp/native-plan-validation');
  const outputs = JSON.parse(inspected.json).output_changes;
  assert.equal(outputs.pending.after_unknown, true);
  assert.equal('type' in JSON.parse(inspected.json).planned_values.outputs.pending, false);
  assert.equal(outputs.removed.after, null);
  assert.equal(outputs.removed.actions[0], 'delete');
});

test('omits deleted remote-state data sources from resource changes', async () => {
  const archive = await readTerraformPlanArchive(readFileSync(fixture));
  const resourceBytes = archive.message.get(3)?.[0];
  assert.ok(Buffer.isBuffer(resourceBytes));
  const resource = readPlanMessage(resourceBytes);
  const remoteState = objectValue(new Map([
    ['backend', stringValue('local')], ['config', nullValue(dynamicType)], ['defaults', nullValue(dynamicType)],
    ['outputs', objectValue(new Map())], ['workspace', stringValue('default')],
  ]));
  const encoded = encodeDynamicValue(remoteState, REMOTE_STATE_SCHEMA.valueType).msgpack;
  assert.ok(encoded);
  const change = message([[1, 5n], [2, message([[1, encoded]])]]);
  const resourceFields = new Map(resource);
  resourceFields.set(8, [Buffer.from('provider["terraform.io/builtin/terraform"]')]);
  resourceFields.set(9, [change]);
  resourceFields.set(13, [Buffer.from('data.terraform_remote_state.old')]);
  const inspected = await inspectTerraformPlan(withField(archive, 3, [encodeMessage(resourceFields)]), '/tmp/native-plan-validation');
  assert.deepEqual(inspected.changes, []);
  assert.deepEqual(JSON.parse(inspected.resourceChanges), []);
});
