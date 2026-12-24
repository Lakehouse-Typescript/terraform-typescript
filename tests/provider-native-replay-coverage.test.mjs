import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { arch, platform, tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { buildProviderExecutionPlan } from '../dist/operations/provider-planning.js';
import { readNativeApplyPlan } from '../dist/operations/terraform-native-apply.js';
import { readPlanMessage, readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { dynamicType, objectValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const provider = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));
const providerWithoutIdentity = fileURLToPath(new URL('./fixtures/ephemeral-provider.mjs', import.meta.url));
const nativePlanFixture = fileURLToPath(new URL('./fixtures/native-plans/create.plan', import.meta.url));
const skip = process.platform === 'win32';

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

function encodeMessage(fields) {
  const parts = [];
  for (const [field, values] of fields) {
    for (const value of values) {
      if (Buffer.isBuffer(value)) {
        parts.push(Buffer.from(varint((field << 3) | 2)), Buffer.from(varint(value.length)), value);
      } else {
        parts.push(Buffer.from(varint(field << 3)), Buffer.from(varint(value)));
      }
    }
  }
  return Buffer.concat(parts);
}

function providerArchive(archive, project, operation, stateSource) {
  const files = new Map(archive.files);
  files.set('tfconfig/m-/main.tf', readFileSync(join(project.directory, 'main.tf')));
  files.set('tfconfig/modules.json', Buffer.from(JSON.stringify([{ Key: '', Dir: '.' }])));
  files.delete('tfconfig/m-child/main.tf');
  files.set('.terraform.lock.hcl', readFileSync(join(project.directory, '.terraform.lock.hcl')));
  files.set('tfstate', Buffer.from(stateSource));
  files.set('tfstate-prev', Buffer.from(stateSource));

  const action = { create: 1n, update: 3n, replace: 6n, delete: 5n }[operation.action];
  assert.ok(action !== undefined);
  const values = operation.action === 'create' ? [operation.planned_state]
    : operation.action === 'delete' ? [operation.prior_state]
      : [operation.prior_state, operation.planned_state];
  const changeFields = [
    [1, [action]],
    [2, values.map((value) => encodeMessage([[1, [Buffer.from(value, 'base64')]]]))],
  ];
  if (operation.prior_identity) {
    changeFields.push([7, [encodeMessage([[1, [Buffer.from(operation.prior_identity, 'base64')]]])]]);
  }
  if (operation.planned_identity) {
    changeFields.push([8, [encodeMessage([[1, [Buffer.from(operation.planned_identity, 'base64')]]])]]);
  }
  const resourceFields = [
    [8, [Buffer.from(`provider[${JSON.stringify(operation.source)}]`)]],
    [9, [encodeMessage(changeFields)]],
    [13, [Buffer.from(`${operation.type_name}.${operation.resource_name}`)]],
  ];
  const privateState = Buffer.from(operation.prior_private, 'base64');
  if (privateState.length) resourceFields.push([10, [privateState]]);
  if (operation.prior_tainted) resourceFields.push([12, [1n]]);
  else if (operation.force_replace) resourceFields.push([12, [2n]]);

  const message = new Map(archive.message);
  message.set(2, []);
  message.set(3, [encodeMessage(resourceFields)]);
  message.set(4, []);
  message.set(19, []);
  message.set(25, [1n]);
  return { ...archive, files, message, state: stateSource };
}

function providerDataArchive(archive, project, operation, stateSource) {
  const files = new Map(archive.files);
  files.set('tfconfig/m-/main.tf', readFileSync(join(project.directory, 'main.tf')));
  files.set('tfconfig/modules.json', Buffer.from(JSON.stringify([{ Key: '', Dir: '.' }])));
  files.delete('tfconfig/m-child/main.tf');
  files.set('.terraform.lock.hcl', readFileSync(join(project.directory, '.terraform.lock.hcl')));
  files.set('tfstate', Buffer.from(stateSource));
  files.set('tfstate-prev', Buffer.from(stateSource));
  const value = Buffer.from(operation.planned_value, 'base64');
  const dynamic = encodeMessage([[1, [value]]]);
  const change = encodeMessage([[1, [2n]], [2, [dynamic, dynamic]]]);
  const resource = encodeMessage([
    [8, [Buffer.from(`provider[${JSON.stringify(operation.source)}]`)]],
    [9, [change]],
    [13, [Buffer.from(`data.${operation.type_name}.${operation.data_name}`)]],
  ]);
  const message = new Map(archive.message);
  message.set(2, []);
  message.set(3, [resource]);
  message.set(4, []);
  message.set(19, []);
  message.set(25, [1n]);
  return { ...archive, files, message, state: stateSource };
}

function fixture(t, source, providerExecutable = provider, extraEnvironment = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-native-replay-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const os = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const mirror = join(directory, 'mirror');
  const providerDirectory = join(mirror, 'registry.terraform.io', 'example', 'example', '0.1.0', `${os}_${architecture}`);
  mkdirSync(providerDirectory, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  const executable = `terraform-provider-example_v0.1.0${os === 'windows' ? '.exe' : ''}`;
  writeFileSync(join(providerDirectory, executable),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(providerExecutable)}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(directory, 'cli.tfrc'), '');
  writeFileSync(join(directory, 'main.tf'), `terraform {\n  required_providers { example = { source = "example/example", version = "0.1.0" } }\n}\n${source}`);
  const run = (args, expected = 0) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 90_000,
      env: {
        ...process.env,
        CHECKPOINT_DISABLE: '1',
        TF_CLI_CONFIG_FILE: join(directory, 'cli.tfrc'),
        TF_DATA_DIR: join(directory, '.terraform'),
        TF_IN_AUTOMATION: '1',
        NO_COLOR: '1',
        ...extraEnvironment,
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return result;
  };
  run(['init', '-input=false', `-plugin-dir=${mirror}`]);
  return {
    directory,
    run,
    updateSource: (next) => writeFileSync(join(directory, 'main.tf'),
      `terraform {\n  required_providers { example = { source = "example/example", version = "0.1.0" } }\n}\n${next}`),
    clearConfiguration: () => writeFileSync(join(directory, 'main.tf'), ''),
  };
}

function emptyState() {
  const parsed = parseStateFile(emptyStateSource());
  assert.ok(parsed.state);
  return parsed.state;
}

function planOptions(project, configuration, state, extra = {}) {
  return {
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state,
    ...extra,
  };
}

test('replays provider resource and data snapshots with their state metadata', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n');
  const state = emptyState();
  const configuration = await loadConfiguration(project.directory);
  const initial = await buildProviderExecutionPlan(planOptions(project, configuration, state));
  const create = initial.provider_operations?.find((operation) => operation.type_name === 'example_item');
  assert.ok(create);

  const providerAddress = `provider[${JSON.stringify(create.source)}]`;
  const savedCreate = {
    provider: providerAddress,
    action: create.action,
    after: Buffer.from(create.planned_state, 'base64'),
    privateState: Buffer.from(create.planned_private, 'base64'),
    sensitivePaths: [],
    forceReplace: false,
  };
  const replayedCreate = await buildProviderExecutionPlan(planOptions(project, configuration, state, {
    nativeResourceChanges: new Map([['example_item.item', savedCreate]]),
  }));
  assert.equal(replayedCreate.provider_operations?.[0]?.action, 'create');
  assert.equal(replayedCreate.changed, true);

  await assert.rejects(buildProviderExecutionPlan(planOptions(project, configuration, state, {
    nativeResourceChanges: new Map([['example_item.item', { ...savedCreate, provider: 'provider["invalid"]' }]]),
  })), /does not match its state or schema/u);
  await assert.rejects(buildProviderExecutionPlan(planOptions(project, configuration, state, {
    nativeResourceChanges: new Map([['example_item.item', { ...savedCreate, after: undefined }]]),
  })), /saved provider change has no planned state/u);
  await assert.rejects(buildProviderExecutionPlan(planOptions(project, configuration, state, {
    nativeResourceChanges: new Map([['example_item.item', {
      ...savedCreate,
      before: Buffer.from([1]),
    }]]),
  })), /saved creation for example_item\.item has prior state/u);
  await assert.rejects(buildProviderExecutionPlan(planOptions(project, configuration, state, {
    nativeResourceChanges: new Map([['example_item.item', {
      ...savedCreate,
      action: 'update',
      before: undefined,
    }]]),
  })), /saved prior state for example_item\.item does not match/u);

  project.updateSource('data "example_lookup" "item" { name = "one" }\n');
  const dataConfiguration = await loadConfiguration(project.directory);
  const dataPlan = await buildProviderExecutionPlan(planOptions(project, dataConfiguration, state));
  const dataOperation = dataPlan.provider_data_operations?.find((operation) => operation.type_name === 'example_lookup');
  assert.ok(dataOperation?.planned_value);
  const dataProviderAddress = `provider[${JSON.stringify(dataOperation.source)}]`;
  const planned = Buffer.from(dataOperation.planned_value, 'base64');
  const replayedData = await buildProviderExecutionPlan(planOptions(project, dataConfiguration, state, {
    nativeDataChanges: new Map([['data.example_lookup.item', {
      provider: dataProviderAddress,
      planned,
      deferred: false,
    sensitivePaths: [['id']],
    }]]),
  }));
  assert.deepEqual(replayedData.data_reads ?? [], []);
  assert.ok(replayedData.provider_data_operations?.length);

  await assert.rejects(buildProviderExecutionPlan(planOptions(project, dataConfiguration, state, {
    nativeDataChanges: new Map([['data.example_lookup.item', {
      provider: dataProviderAddress,
      planned: Buffer.from(encodeDynamicValue(objectValue(new Map([
        ['id', unknownValue(stringType)],
        ['name', stringValue('one')],
      ])), { kind: 'object', attributes: new Map([['id', stringType], ['name', stringType]]) }).msgpack ?? []),
      deferred: false,
      sensitivePaths: [],
    }]]),
  })), /saved data source value is incomplete/u);

  const stateWithData = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: 'provider-native-replay-valid-data',
    outputs: {},
    resources: [{
      mode: 'data',
      type: 'example_lookup',
      name: 'item',
      provider: dataProviderAddress,
      instances: [{ schema_version: dataOperation.schema_version ?? 0, attributes: { id: 'id-one', name: 'one' }, dependencies: [] }],
    }],
  }));
  assert.ok(stateWithData.state);
  const replayedStateData = await buildProviderExecutionPlan(planOptions(project, dataConfiguration, state, {
    nativeDataChanges: new Map([['data.example_lookup.item', {
      provider: dataProviderAddress,
      state: stateWithData.state.resources[0].instances[0],
      deferred: false,
      sensitivePaths: [],
    }]]),
  }));
  assert.deepEqual(replayedStateData.data_reads ?? [], []);

  const replayedDeferredData = await buildProviderExecutionPlan(planOptions(project, dataConfiguration, state, {
    nativeDataChanges: new Map([['data.example_lookup.item', {
      provider: dataProviderAddress,
      planned,
      deferred: true,
      sensitivePaths: [],
    }]]),
  }));
  assert.deepEqual(replayedDeferredData.data_reads, ['data.example_lookup.item']);

  const invalidState = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: 'provider-native-replay',
    outputs: {},
    resources: [{
      mode: 'data',
      type: 'example_lookup',
      name: 'item',
      provider: dataProviderAddress,
      instances: [{ schema_version: (dataOperation.schema_version ?? 0) + 1, attributes: { id: 'id-one', name: 'one' }, dependencies: [] }],
    }],
  }));
  assert.ok(invalidState.state);
  const wrongSchema = invalidState.state.resources[0].instances[0];
  await assert.rejects(buildProviderExecutionPlan(planOptions(project, dataConfiguration, state, {
    nativeDataChanges: new Map([['data.example_lookup.item', {
      provider: dataProviderAddress,
      state: wrongSchema,
      deferred: false,
      sensitivePaths: [],
    }]]),
  })), /saved data source state does not match its provider schema/u);
});

test('replays provider updates with matching prior identity snapshots', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n');
  project.run(['apply', '-auto-approve']);
  const statePath = join(project.directory, 'terraform.tfstate');
  const parsed = parseStateFile(readFileSync(statePath, 'utf8'));
  assert.ok(parsed.state);
  project.updateSource('resource "example_item" "item" { name = "two" }\n');
  const configuration = await loadConfiguration(project.directory);
  const options = planOptions(project, configuration, parsed.state);
  const initial = await buildProviderExecutionPlan(options);
  const update = initial.provider_operations?.find((operation) => operation.type_name === 'example_item');
  assert.ok(update);
  assert.equal(update.action, 'update');
  assert.ok(update.prior_identity);

  const nativeChange = {
    provider: `provider[${JSON.stringify(update.source)}]`,
    action: update.action,
    before: Buffer.from(update.prior_state, 'base64'),
    after: Buffer.from(update.planned_state, 'base64'),
    beforeIdentity: Buffer.from(update.prior_identity, 'base64'),
    ...(update.planned_identity ? { afterIdentity: Buffer.from(update.planned_identity, 'base64') } : {}),
    privateState: Buffer.from(update.planned_private, 'base64'),
    sensitivePaths: [],
    forceReplace: false,
  };
  const replayed = await buildProviderExecutionPlan({
    ...options,
    nativeResourceChanges: new Map([['example_item.item', nativeChange]]),
  });
  assert.equal(replayed.provider_operations?.[0]?.action, 'update');

  await assert.rejects(buildProviderExecutionPlan({
    ...options,
    nativeResourceChanges: new Map([['example_item.item', {
      ...nativeChange,
      before: Buffer.from(encodeDynamicValue(objectValue(new Map([
        ['id', stringValue('wrong')],
        ['name', stringValue('one')],
      ])), { kind: 'object', attributes: new Map([['id', stringType], ['name', stringType]]) }).msgpack ?? []),
    }]]),
  }), /saved prior state for example_item\.item does not match/u);

  await assert.rejects(buildProviderExecutionPlan({
    ...options,
    nativeResourceChanges: new Map([['example_item.item', {
      ...nativeChange,
      beforeIdentity: Buffer.from(encodeDynamicValue(objectValue(new Map([['id', stringValue('wrong')]])), {
        kind: 'object', attributes: new Map([['id', stringType]]),
      }).msgpack ?? []),
    }]]),
  }), /saved identity for example_item\.item does not match the state snapshot/u);

  const noIdentityProject = fixture(t, 'resource "example_item" "item" { name = "one" }\n', providerWithoutIdentity);
  const noIdentityConfiguration = await loadConfiguration(noIdentityProject.directory);
  const noIdentityPlan = await buildProviderExecutionPlan(planOptions(noIdentityProject, noIdentityConfiguration, emptyState()));
  const noIdentityOperation = noIdentityPlan.provider_operations?.find((operation) => operation.type_name === 'example_item');
  assert.ok(noIdentityOperation);
  await assert.rejects(buildProviderExecutionPlan(planOptions(noIdentityProject, noIdentityConfiguration, emptyState(), {
    nativeResourceChanges: new Map([['example_item.item', {
      provider: `provider[${JSON.stringify(noIdentityOperation.source)}]`,
      action: noIdentityOperation.action,
      after: Buffer.from(noIdentityOperation.planned_state, 'base64'),
      afterIdentity: Buffer.from([1]),
      privateState: Buffer.from(noIdentityOperation.planned_private, 'base64'),
      sensitivePaths: [],
      forceReplace: false,
    }]]),
  })), /saved resource identity has no provider schema/u);
});

test('plans resource deletion through provider destroy planning', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', provider, {
    TF_IDENTITY_FIXTURE_PLAN_DESTROY: '1',
  });
  project.run(['apply', '-auto-approve']);
  const statePath = join(project.directory, 'terraform.tfstate');
  const parsed = parseStateFile(readFileSync(statePath, 'utf8'));
  assert.ok(parsed.state);
  project.clearConfiguration();
  project.run(['plan', '-out=delete']);
  const plan = JSON.parse(project.run(['show', '-json', 'delete']).stdout);
  const deletion = plan.resource_changes?.find((change) => change.type === 'example_item');
  assert.deepEqual(deletion?.change.actions, ['delete']);
});

test('rejects deferred and non-null provider destroy plans', { skip }, (t) => {
  for (const [flag, expected] of [
    ['TF_IDENTITY_FIXTURE_DESTROY_DEFERRED', /deferred planning.*deferred changes are not supported/u],
    ['TF_IDENTITY_FIXTURE_DESTROY_NON_NULL', /returned a non-null destroy plan/u],
  ]) {
    const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', provider, {
      TF_IDENTITY_FIXTURE_PLAN_DESTROY: '1',
      [flag]: '1',
    });
    project.run(['apply', '-auto-approve']);
    project.updateSource('');
    const result = project.run(['plan'], 1);
    assert.match(result.stdout + result.stderr, expected);
  }
});

test('records provider state that disappeared during refresh', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n');
  project.run(['apply', '-auto-approve']);
  const statePath = join(project.directory, 'terraform.tfstate');
  const parsed = parseStateFile(readFileSync(statePath, 'utf8'));
  assert.ok(parsed.state);
  project.updateSource('');
  const configuration = await loadConfiguration(project.directory);
  const originalMode = process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE;
  process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE = 'read-null-state';
  let plan;
  try {
    plan = await buildProviderExecutionPlan(planOptions(project, configuration, parsed.state));
  } finally {
    if (originalMode === undefined) delete process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE;
    else process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE = originalMode;
  }
  const operation = plan.provider_operations?.find((candidate) => candidate.type_name === 'example_item');
  assert.equal(operation?.action, 'delete');
  assert.equal(operation?.refresh_only, true);
});

test('records a keyed provider binding change on an otherwise unchanged resource', { skip }, async (t) => {
  const project = fixture(t, `
provider "example" { alias = "secondary" }
resource "example_item" "keyed" {
  provider = example.secondary
  for_each = { east = "one" }
  name = each.value
}
`);
  project.run(['apply', '-auto-approve']);
  const stateDocument = JSON.parse(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(stateDocument.resources.length, 1);
  stateDocument.resources[0].provider = 'provider["registry.terraform.io/example/example"]';
  const parsed = parseStateFile(JSON.stringify(stateDocument));
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.state);

  const configuration = await loadConfiguration(project.directory);
  const plan = await buildProviderExecutionPlan(planOptions(project, configuration, parsed.state));
  const operation = plan.provider_operations?.find((candidate) => candidate.type_name === 'example_item');

  assert.equal(operation?.action, 'update');
  assert.equal(operation?.refresh_only, true);
  assert.equal(operation?.binding_only, true);
  assert.equal(operation?.provider_alias, 'secondary');
  assert.equal(operation?.each_mode, 'map');
  assert.deepEqual(operation?.instance_key, { kind: 'string', value: 'east' });
});

test('plans cleanup of deposed provider state without configured requirements', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n');
  project.run(['apply', '-auto-approve']);
  const parsed = parseStateFile(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8'));
  assert.ok(parsed.state);
  const state = {
    ...parsed.state,
    resources: parsed.state.resources.map((resource) => ({
      ...resource,
      instances: resource.instances.map((instance) => ({ ...instance, deposed: 'old-object' })),
    })),
  };
  project.clearConfiguration();
  const configuration = await loadConfiguration(project.directory);
  const plan = await buildProviderExecutionPlan(planOptions(project, configuration, state));
  const operation = plan.provider_operations?.find((candidate) => candidate.type_name === 'example_item');
  assert.equal(operation?.action, 'delete');
  assert.equal(operation?.deposed_key, 'old-object');
});

test('restores the count index when planning a removed provider instance', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" {\n'
    + '  count = 2\n  name = tostring(count.index)\n}\n');
  project.run(['apply', '-auto-approve']);
  const parsed = parseStateFile(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8'));
  assert.ok(parsed.state);
  project.updateSource('resource "example_item" "item" {\n'
    + '  count = 1\n  name = tostring(count.index)\n}\n');
  const configuration = await loadConfiguration(project.directory);
  const plan = await buildProviderExecutionPlan(planOptions(project, configuration, parsed.state));
  const removed = plan.provider_operations?.find((operation) => operation.instance_key?.kind === 'number'
    && operation.instance_key.value === 1);
  assert.equal(removed?.action, 'delete');
  assert.ok(removed?.resource_scope);
});

test('rejects saved provider changes with unknown provider configuration', { skip }, async (t) => {
  const project = fixture(t, 'variable "token" { type = string }\n'
    + 'provider "example" { token = var.token }\n'
    + 'resource "example_item" "item" { name = "one" }\n');
  const configuration = await loadConfiguration(project.directory);
  await assert.rejects(buildProviderExecutionPlan(planOptions(project, configuration, emptyState(), {
    variables: new Map([['token', unknownValue(stringType)]]),
    nativeResourceChanges: new Map(),
  })), /saved plan has unknown configuration for provider/u);
});

test('replays a provider resource from an archived native plan', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n');
  const configuration = await loadConfiguration(project.directory);
  const operation = (await buildProviderExecutionPlan(planOptions(project, configuration, emptyState())))
    .provider_operations?.find((item) => item.type_name === 'example_item');
  assert.ok(operation);
  const archive = await readTerraformPlanArchive(readFileSync(nativePlanFixture));
  const replayed = await readNativeApplyPlan(providerArchive(archive, project, operation, emptyStateSource()), project.directory);
  const planned = replayed.plan.provider_operations?.find((item) => item.type_name === 'example_item');
  assert.equal(planned?.action, 'create');
  assert.equal(replayed.plan.changed, true);
});

test('replays a provider update from an archived native plan', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n');
  project.run(['apply', '-auto-approve']);
  const stateSource = readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8');
  const parsed = parseStateFile(stateSource);
  assert.ok(parsed.state);
  project.updateSource('resource "example_item" "item" { name = "two" }\n');
  const configuration = await loadConfiguration(project.directory);
  const operation = (await buildProviderExecutionPlan(planOptions(project, configuration, parsed.state)))
    .provider_operations?.find((item) => item.type_name === 'example_item');
  assert.equal(operation?.action, 'update');
  assert.ok(operation);
  const archive = await readTerraformPlanArchive(readFileSync(nativePlanFixture));
  const replayed = await readNativeApplyPlan(providerArchive(archive, project, operation, stateSource), project.directory);
  const planned = replayed.plan.provider_operations?.find((item) => item.type_name === 'example_item');
  assert.equal(planned?.action, 'update');
  assert.equal(replayed.plan.changed, true);
});

test('replays a provider deletion from an archived native plan', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n');
  project.run(['apply', '-auto-approve']);
  const stateSource = readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8');
  const parsed = parseStateFile(stateSource);
  assert.ok(parsed.state);
  project.clearConfiguration();
  const configuration = await loadConfiguration(project.directory);
  const operation = (await buildProviderExecutionPlan(planOptions(project, configuration, parsed.state)))
    .provider_operations?.find((item) => item.type_name === 'example_item');
  assert.equal(operation?.action, 'delete');
  assert.ok(operation);
  const archive = await readTerraformPlanArchive(readFileSync(nativePlanFixture));
  const replayed = await readNativeApplyPlan(providerArchive(archive, project, operation, stateSource), project.directory);
  const planned = replayed.plan.provider_operations?.find((item) => item.type_name === 'example_item');
  assert.equal(planned?.action, 'delete');
  assert.equal(replayed.plan.changed, true);
});

test('rejects provider imports when the saved state has no matching resource', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n');
  const configuration = await loadConfiguration(project.directory);
  const operation = (await buildProviderExecutionPlan(planOptions(project, configuration, emptyState())))
    .provider_operations?.find((item) => item.type_name === 'example_item');
  assert.ok(operation);
  const archive = await readTerraformPlanArchive(readFileSync(nativePlanFixture));
  const synthetic = providerArchive(archive, project, operation, emptyStateSource());
  const resource = readPlanMessage(synthetic.message.get(3)[0]);
  const change = readPlanMessage(resource.get(9)[0]);
  change.set(5, [encodeMessage([[1, [Buffer.from('imported-id')]]])]);
  resource.set(9, [encodeMessage([...change])]);
  const message = new Map(synthetic.message);
  message.set(3, [encodeMessage([...resource])]);

  await assert.rejects(() => readNativeApplyPlan({ ...synthetic, message }, project.directory), /this kind of resource import/u);
});

test('replays a provider import with a matching saved resource', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n');
  project.run(['apply', '-auto-approve']);
  const stateSource = readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8');
  const parsed = parseStateFile(stateSource);
  assert.ok(parsed.state);
  project.updateSource('resource "example_item" "item" { name = "two" }\n');
  const changedConfiguration = await loadConfiguration(project.directory);
  const changedOperation = (await buildProviderExecutionPlan(planOptions(project, changedConfiguration, parsed.state)))
    .provider_operations?.find((item) => item.type_name === 'example_item');
  assert.ok(changedOperation);
  project.updateSource('resource "example_item" "item" { name = "one" }\n');
  const archive = await readTerraformPlanArchive(readFileSync(nativePlanFixture));
  const operation = {
    ...changedOperation,
    action: 'update',
    planned_state: changedOperation.prior_state,
    planned_identity: changedOperation.prior_identity,
  };
  const synthetic = providerArchive(archive, project, operation, stateSource);
  const resource = readPlanMessage(synthetic.message.get(3)[0]);
  const change = readPlanMessage(resource.get(9)[0]);
  const prior = Buffer.from(operation.prior_state, 'base64');
  change.set(1, [0n]);
  change.set(2, [encodeMessage([[1, [prior]]])]);
  change.set(5, [encodeMessage([[1, [Buffer.from('imported-id')]]])]);
  resource.set(9, [encodeMessage([...change])]);
  const message = new Map(synthetic.message);
  message.set(3, [encodeMessage([...resource])]);

  const replayed = await readNativeApplyPlan({ ...synthetic, message }, project.directory);
  const imported = replayed.plan.changes.find((item) => item.address === 'example_item.item');
  assert.equal(imported?.imported, true);
  assert.equal(imported?.import_id, 'imported-id');

  assert.ok(operation.prior_identity);
  const identitySynthetic = providerArchive(archive, project, operation, stateSource);
  const identityResource = readPlanMessage(identitySynthetic.message.get(3)[0]);
  const identityChange = readPlanMessage(identityResource.get(9)[0]);
  identityChange.set(1, [0n]);
  identityChange.set(2, [encodeMessage([[1, [prior]]])]);
  identityChange.set(5, [encodeMessage([[3, [encodeMessage([[1, [Buffer.from(operation.prior_identity, 'base64')]]])]]])]);
  identityResource.set(9, [encodeMessage([...identityChange])]);
  const identityMessage = new Map(identitySynthetic.message);
  identityMessage.set(3, [encodeMessage([...identityResource])]);
  const replayedIdentity = await readNativeApplyPlan({ ...identitySynthetic, message: identityMessage }, project.directory);
  const identityImported = replayedIdentity.plan.changes.find((item) => item.address === 'example_item.item');
  assert.equal(identityImported?.imported, true);
  assert.equal(identityImported?.import_identity, '{"id":"id-one"}');
});

test('rejects saved provider updates for tainted resources without replacement', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n');
  project.run(['apply', '-auto-approve']);
  const originalState = JSON.parse(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8'));
  originalState.resources[0].instances[0].status = 'tainted';
  const stateSource = JSON.stringify(originalState);
  project.updateSource('resource "example_item" "item" { name = "two" }\n');
  const configuration = await loadConfiguration(project.directory);
  const parsed = parseStateFile(stateSource);
  assert.ok(parsed.state);
  const operation = (await buildProviderExecutionPlan(planOptions(project, configuration, parsed.state)))
    .provider_operations?.find((item) => item.type_name === 'example_item');
  assert.equal(operation?.action, 'replace');
  assert.ok(operation);
  const archive = await readTerraformPlanArchive(readFileSync(nativePlanFixture));
  const synthetic = providerArchive(archive, project, operation, stateSource);
  const resource = readPlanMessage(synthetic.message.get(3)[0]);
  const change = readPlanMessage(resource.get(9)[0]);
  change.set(1, [3n]);
  resource.set(9, [encodeMessage([...change])]);
  const message = new Map(synthetic.message);
  message.set(3, [encodeMessage([...resource])]);
  await assert.rejects(() => readNativeApplyPlan({ ...synthetic, message }, project.directory),
    /tainted resource without a matching replacement/u);
});

test('rejects saved provider plans with invalid addresses, identities, or values', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n');
  const configuration = await loadConfiguration(project.directory);
  const operation = (await buildProviderExecutionPlan(planOptions(project, configuration, emptyState())))
    .provider_operations?.find((item) => item.type_name === 'example_item');
  assert.ok(operation);
  const archive = await readTerraformPlanArchive(readFileSync(nativePlanFixture));
  const synthetic = providerArchive(archive, project, operation, emptyStateSource());

  const withAddress = (address, omitValues = false) => {
    const resource = readPlanMessage(synthetic.message.get(3)[0]);
    const change = readPlanMessage(resource.get(9)[0]);
    resource.set(13, [Buffer.from(address)]);
    if (omitValues) change.set(2, []);
    resource.set(9, [encodeMessage([...change])]);
    const message = new Map(synthetic.message);
    message.set(3, [encodeMessage([...resource])]);
    return { ...synthetic, message };
  };

  await assert.rejects(() => readNativeApplyPlan(withAddress('invalid-address'), project.directory), /invalid resource address/u);
  if (operation.planned_identity) {
    await assert.rejects(() => readNativeApplyPlan(withAddress('data.example_lookup.item'), project.directory),
      /identities on resources without provider identity schemas/u);
  }
  await assert.rejects(() => readNativeApplyPlan(withAddress('example_item.item', true), project.directory), /missing a provider resource value/u);
});

test('replays a deferred provider data read from an archived native plan', { skip }, async (t) => {
  const project = fixture(t, 'data "example_lookup" "item" { name = "one" }\n');
  const configuration = await loadConfiguration(project.directory);
  const operation = (await buildProviderExecutionPlan(planOptions(project, configuration, emptyState())))
    .provider_data_operations?.find((item) => item.type_name === 'example_lookup');
  assert.ok(operation?.planned_value);
  const archive = await readTerraformPlanArchive(readFileSync(nativePlanFixture));
  const replayed = await readNativeApplyPlan(providerDataArchive(archive, project, operation, emptyStateSource()), project.directory);
  assert.deepEqual(replayed.plan.data_reads, ['data.example_lookup.item']);
  assert.ok(replayed.plan.provider_data_operations?.[0]?.planned_partial_value);
});

test('validates provider-backed outputs in an archived native plan', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n'
    + 'output "name" { value = example_item.item.name }\n');
  const configuration = await loadConfiguration(project.directory);
  const operation = (await buildProviderExecutionPlan(planOptions(project, configuration, emptyState())))
    .provider_operations?.find((item) => item.type_name === 'example_item');
  assert.ok(operation);
  const archive = await readTerraformPlanArchive(readFileSync(nativePlanFixture));
  const synthetic = providerArchive(archive, project, operation, emptyStateSource());
  const outputValue = Buffer.from(encodeDynamicValue(stringValue('one'), dynamicType).msgpack ?? []);
  const outputChange = encodeMessage([[1, [1n]], [2, [encodeMessage([[1, [outputValue]]])]]]);
  const output = encodeMessage([[1, [Buffer.from('name')]], [2, [outputChange]], [3, [0n]]]);
  const message = new Map(synthetic.message);
  message.set(4, [output]);
  const replayed = await readNativeApplyPlan({ ...synthetic, message }, project.directory);
  assert.equal(replayed.plan.native_planned_outputs?.[0]?.name, 'name');

  const wrongOutput = encodeMessage([[1, [Buffer.from('name')]], [2, [encodeMessage([
    [1, [1n]], [2, [encodeMessage([[1, [Buffer.from(encodeDynamicValue(stringValue('wrong'), dynamicType).msgpack ?? [])]]])]],
  ])]], [3, [0n]]]);
  const wrongMessage = new Map(synthetic.message);
  wrongMessage.set(4, [wrongOutput]);
  await assert.rejects(() => readNativeApplyPlan({ ...synthetic, message: wrongMessage }, project.directory),
    /output values that differ from the recorded plan/u);
});
