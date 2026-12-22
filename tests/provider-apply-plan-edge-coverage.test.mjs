import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { applyProviderExecutionPlan } from '../dist/operations/provider-apply.js';
import { buildProviderExecutionPlan } from '../dist/operations/provider-planning.js';
import { decodeDynamicValue, encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';
import { dynamicType, objectValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';

const source = 'registry.terraform.io/example/example';
const provider = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));
const ephemeralProvider = fileURLToPath(new URL('./fixtures/ephemeral-provider.mjs', import.meta.url));
const skip = process.platform === 'win32';

function executablePath(directory, providerExecutable = provider) {
  const os = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const providerDirectory = join(directory, '.terraform', 'providers', ...source.split('/'), '0.1.0', `${os}_${architecture}`);
  mkdirSync(providerDirectory, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  const executable = join(providerDirectory, `terraform-provider-example_v0.1.0${os === 'windows' ? '.exe' : ''}`);
  writeFileSync(executable, `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(providerExecutable)}' "$@"\n`, { mode: 0o755 });
  lockProviderFixture(directory, source);
  return executable;
}

async function withEnvironment(values, callback) {
  const previous = new Map(Object.keys(values).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await callback();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function createPlan(t, body = 'resource "example_item" "item" { name = "one" }\n', providerExecutable = provider, planOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-apply-plan-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  executablePath(directory, providerExecutable);
  writeFileSync(join(directory, 'main.tf'), `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
${body}`);
  const parsedState = parseStateFile(emptyStateSource());
  assert.ok(parsedState.state);
  const configuration = await loadConfiguration(directory);
  const plan = await buildProviderExecutionPlan({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration,
    state: parsedState.state,
    ...planOptions,
  });
  return { directory, initialState: parsedState.state, plan };
}

const fixtureEnvironment = {
  TF_DATA_DIR: '.terraform',
  TF_IDENTITY_FIXTURE_APPLY_DIAGNOSTIC: undefined,
  TF_IDENTITY_FIXTURE_NON_NULL_DELETE: undefined,
  TF_IDENTITY_FIXTURE_UNKNOWN_APPLY_STATE: undefined,
  TF_IDENTITY_FIXTURE_DATA_DEFERRED: undefined,
  TF_IDENTITY_FIXTURE_DATA_EMPTY_STATE: undefined,
  TF_IDENTITY_FIXTURE_DATA_INCOMPLETE: undefined,
  TF_IDENTITY_FIXTURE_DATA_MISSING_STATE: undefined,
  TF_IDENTITY_FIXTURE_IDENTITY_RPC_ERROR: undefined,
  TF_IDENTITY_FIXTURE_IDENTITY_RPC_UNIMPLEMENTED: undefined,
  TF_IDENTITY_FIXTURE_NULL_APPLY_STATE: undefined,
  TF_IDENTITY_FIXTURE_OMIT_ITEM: undefined,
  TF_IDENTITY_FIXTURE_PROVIDER_CONFIGURATION_ERROR: undefined,
  TF_IDENTITY_FIXTURE_VERSION: undefined,
  TF_EPHEMERAL_FIXTURE_CLOSE_ERROR: undefined,
  TF_EPHEMERAL_FIXTURE_DEFER_OPEN: undefined,
  TF_EPHEMERAL_FIXTURE_INCOMPLETE_RESULT: undefined,
  TF_EPHEMERAL_FIXTURE_OMIT_SCHEMA: undefined,
  TF_EPHEMERAL_FIXTURE_VERSION: undefined,
  TERRAFORM_EPHEMERAL_EVENTS: undefined,
};

test('applies a provider plan directly and persists the resulting state', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t, `resource "example_item" "item" { name = "one" }
output "resource_id" { value = example_item.item.id }
`);
    const writes = [];
    const result = await applyProviderExecutionPlan(project.plan, project.initialState, async (value) => writes.push(value));
    const state = JSON.parse(result);
    assert.equal(writes.length, 2);
    assert.equal(state.resources[0].instances[0].attributes.id, 'id-one');
    assert.equal(state.outputs.resource_id.value, 'id-one');
  });
});

test('applies and removes terraform_data state through a provider execution plan', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t, 'resource "terraform_data" "item" { input = "one" }\n');
    const createdSource = await applyProviderExecutionPlan(project.plan, project.initialState, async () => {});
    const created = parseStateFile(createdSource);
    assert.ok(created.state);
    assert.equal(created.state.resources[0]?.type, 'terraform_data');

    const configuration = await loadConfiguration(project.directory);
    const destroyPlan = await buildProviderExecutionPlan({
      directory: project.directory,
      workspace: 'default',
      stateFile: join(project.directory, 'terraform.tfstate'),
      configuration,
      state: created.state,
      destroy: true,
    });
    const destroyedSource = await applyProviderExecutionPlan(destroyPlan, created.state, async () => {});
    assert.deepEqual(parseStateFile(destroyedSource).state?.resources, []);
  });
});

test('removes provider data state when its data source is removed', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t, 'data "example_lookup" "item" { name = "one" }\n');
    const createdSource = await applyProviderExecutionPlan(project.plan, project.initialState, async () => {});
    const created = parseStateFile(createdSource);
    assert.ok(created.state);
    assert.equal(created.state.resources[0]?.mode, 'data');

    writeFileSync(join(project.directory, 'main.tf'), [
      'terraform {',
      '  required_providers { example = { source = "example/example", version = "0.1.0" } }',
      '}',
      '',
    ].join('\n'));
    const configuration = await loadConfiguration(project.directory);
    const removalPlan = await buildProviderExecutionPlan({
      directory: project.directory,
      workspace: 'default',
      stateFile: join(project.directory, 'terraform.tfstate'),
      configuration,
      state: created.state,
    });
    assert.equal(removalPlan.provider_data_removals?.length, 1);
    const removedSource = await applyProviderExecutionPlan(removalPlan, created.state, async () => {});
    assert.deepEqual(parseStateFile(removedSource).state?.resources, []);
  });
});

test('rejects provider runtime, schema, configuration, and apply failures', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t);
    const operation = project.plan.provider_operations[0];
    const apply = (updates = {}, environment = {}) => withEnvironment(environment, () => applyProviderExecutionPlan({
      ...project.plan,
      ...updates,
      provider_operations: project.plan.provider_operations.map((item) => ({ ...item, ...updates.operation })),
    }, project.initialState, async () => {}));

    await assert.rejects(apply({ operation: { protocol_version: operation.protocol_version + 1 } }),
      /started protocol .* saved plan requires/u);
    await assert.rejects(apply({ operation: { schema_version: operation.schema_version + 1 } }),
      /schema for example_item is version .* saved plan requires/u);
    await assert.rejects(apply({}, { TF_IDENTITY_FIXTURE_IDENTITY_RPC_UNIMPLEMENTED: '1' }),
      /Provider identity schema for example_item has changed since planning/u);
    await assert.rejects(apply({}, { TF_IDENTITY_FIXTURE_IDENTITY_RPC_ERROR: '1' }), /identity schemas failed/u);
    await assert.rejects(apply({}, { TF_IDENTITY_FIXTURE_OMIT_ITEM: '1' }), /no longer defines resource/u);
    await assert.rejects(apply({}, { TF_IDENTITY_FIXTURE_PROVIDER_CONFIGURATION_ERROR: '1' }), /Provider configuration failed in fixture/u);
    await assert.rejects(apply({}, { TF_IDENTITY_FIXTURE_APPLY_DIAGNOSTIC: '1' }), /Apply rejected by fixture/u);
    await assert.rejects(apply({}, { TF_IDENTITY_FIXTURE_PLAN_DEFERRED: '1' }), /deferred planning example_item\.item during apply/u);
    await assert.rejects(apply({}, { TF_IDENTITY_FIXTURE_PLAN_MISSING_STATE: '1' }), /no final planned state for example_item\.item/u);
  });
});

test('applies ephemeral operations, rejects deferred or unknown inputs, and reports lease close failures', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const unknownProject = await createPlan(t, `variable "seed" { type = string }
ephemeral "example_token" "session" { seed = var.seed }
`, ephemeralProvider, { variables: new Map([['seed', unknownValue(stringType)]]) });
    await assert.rejects(applyProviderExecutionPlan(unknownProject.plan, unknownProject.initialState, async () => {}),
      /Ephemeral resource example_token\.session still has unknown configuration during apply/u);

    const project = await createPlan(t, `ephemeral "example_token" "session" { seed = "apply-seed" }
locals { temporary_token = ephemeral.example_token.session.result }
`, ephemeralProvider, { deferEphemeralResources: true });
    const eventsPath = join(project.directory, 'ephemeral-events.jsonl');
    const apply = (environment = {}) => withEnvironment({ TERRAFORM_EPHEMERAL_EVENTS: eventsPath, ...environment }, () =>
      applyProviderExecutionPlan(project.plan, project.initialState, async () => {}));
    const readLeaseEvents = () => readFileSync(eventsPath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
      .filter((event) => event.type === 'open' || event.type === 'close');

    await apply();
    assert.deepEqual(readLeaseEvents().map((event) => event.type), ['open', 'close']);

    await assert.rejects(apply({ TF_EPHEMERAL_FIXTURE_DEFER_OPEN: '1' }),
      /Provider registry\.terraform\.io\/example\/example deferred opening ephemeral\.example_token\.session during apply/u);
    assert.deepEqual(readLeaseEvents().map((event) => event.type), ['open', 'close', 'open']);

    await assert.rejects(apply({ TF_EPHEMERAL_FIXTURE_CLOSE_ERROR: '1' }), (error) => {
      assert.ok(error instanceof AggregateError, String(error));
      assert.equal(error.errors.length, 1);
      assert.match(error.errors[0].message, /Fixture could not close the ephemeral resource/u);
      return true;
    });
    assert.deepEqual(readLeaseEvents().map((event) => event.type), ['open', 'close', 'open', 'open', 'close']);
  });
});

test('taints a provider resource when its create provisioner fails', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t, `resource "example_item" "item" {
  name = "one"
  provisioner "local-exec" {
    command = "false"
  }
}
`);
    const writes = [];
    await assert.rejects(applyProviderExecutionPlan(project.plan, project.initialState, async (value) => writes.push(value)),
      /Resource local-exec provisioner for example_item\.item failed/u);
    const finalState = JSON.parse(writes.at(-1));
    assert.equal(finalState.resources[0].instances[0].status, 'tainted');
  });
});

test('deletes a provider resource from its applied state', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t);
    const created = await applyProviderExecutionPlan(project.plan, project.initialState, async () => {});
    const parsed = parseStateFile(created);
    assert.ok(parsed.state);
    const configuration = await loadConfiguration(project.directory);
    const destroyPlan = await buildProviderExecutionPlan({
      directory: project.directory,
      workspace: 'default',
      stateFile: join(project.directory, 'terraform.tfstate'),
      configuration,
      state: parsed.state,
      destroy: true,
    });
    assert.equal(destroyPlan.provider_operations[0].action, 'delete');
    const destroyed = await applyProviderExecutionPlan(destroyPlan, parsed.state, async () => {});
    assert.deepEqual(JSON.parse(destroyed).resources, []);
  });
});

test('uses provider destroy planning during replacement and rejects deferred or non-null plans', { skip }, async (t) => {
  await withEnvironment({ ...fixtureEnvironment, TF_IDENTITY_FIXTURE_PLAN_DESTROY: '1' }, async () => {
    const project = await createPlan(t);
    const created = parseStateFile(await applyProviderExecutionPlan(project.plan, project.initialState, async () => {}));
    assert.ok(created.state);
    const configuration = await loadConfiguration(project.directory);
    const replacementPlan = await buildProviderExecutionPlan({
      directory: project.directory,
      workspace: 'default',
      stateFile: join(project.directory, 'terraform.tfstate'),
      configuration,
      state: created.state,
      forceReplaceAddresses: ['example_item.item'],
    });
    assert.equal(replacementPlan.provider_operations[0].action, 'replace');
    const replaced = await applyProviderExecutionPlan(replacementPlan, created.state, async () => {});
    assert.equal(JSON.parse(replaced).resources[0].instances.length, 1);

    await assert.rejects(withEnvironment({ TF_IDENTITY_FIXTURE_DESTROY_DEFERRED: '1' }, () => applyProviderExecutionPlan(
      replacementPlan,
      created.state,
      async () => {},
    )), /deferred destroying example_item\.item/u);
    await assert.rejects(withEnvironment({ TF_IDENTITY_FIXTURE_DESTROY_NON_NULL: '1' }, () => applyProviderExecutionPlan(
      replacementPlan,
      created.state,
      async () => {},
    )), /planned a non-null state while destroying example_item\.item/u);
  });
});

test('keeps a planned replacement when an upstream value resolves unchanged', { skip }, async (t) => {
  await withEnvironment({ ...fixtureEnvironment, TF_IDENTITY_FIXTURE_REPLACE_ON_NAME: '1' }, async () => {
    const project = await createPlan(t, `resource "terraform_data" "source" {
  input = "unchanged"
  triggers_replace = "one"
}
resource "example_item" "item" { name = terraform_data.source.output }
`);
    const created = parseStateFile(await applyProviderExecutionPlan(project.plan, project.initialState, async () => {}));
    assert.ok(created.state);
    const main = join(project.directory, 'main.tf');
    writeFileSync(main, readFileSync(main, 'utf8').replace('triggers_replace = "one"', 'triggers_replace = "two"'));
    const configuration = await loadConfiguration(project.directory);
    const replacement = await buildProviderExecutionPlan({
      directory: project.directory,
      workspace: 'default',
      stateFile: join(project.directory, 'terraform.tfstate'),
      configuration,
      state: created.state,
    });
    assert.equal(replacement.provider_operations[0].action, 'replace');
    const applied = JSON.parse(await applyProviderExecutionPlan(replacement, created.state, async () => {}));
    assert.equal(applied.resources.find((resource) => resource.type === 'example_item')?.instances[0]?.attributes.name, 'unchanged');
  });
});

test('saves only referenced provider resources in expression scopes', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t, `locals { selected = example_item.source.id }
resource "example_item" "source" { name = "source" }
resource "example_item" "unused" { name = "unused" }
resource "example_item" "consumer" { name = local.selected }
`);
    const consumer = project.plan.provider_operations.find((operation) => operation.resource_name === 'consumer');
    assert.ok(consumer);
    const scope = decodeDynamicValue({ msgpack: Buffer.from(consumer.resource_scope, 'base64') }, { kind: 'dynamic' }).value;
    assert.deepEqual([...scope.get('example_item').value.keys()], ['source']);
    assert.equal(consumer.provider_config_scope, undefined);
    const applied = JSON.parse(await applyProviderExecutionPlan(JSON.parse(JSON.stringify(project.plan)), project.initialState, async () => {}));
    assert.equal(applied.resources.find((resource) => resource.name === 'consumer').instances[0].attributes.name, 'id-source');
  });
});

test('rejects unknown apply results and non-null resource deletion results', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const create = await createPlan(t);
    await assert.rejects(withEnvironment({ TF_IDENTITY_FIXTURE_UNKNOWN_APPLY_STATE: '1' }, () => applyProviderExecutionPlan(
      create.plan,
      create.initialState,
      async () => {},
    )), /returned unknown value at example_item\.item\.id/u);
    await assert.rejects(withEnvironment({ TF_IDENTITY_FIXTURE_NULL_APPLY_STATE: '1' }, () => applyProviderExecutionPlan(
      create.plan,
      create.initialState,
      async () => {},
    )), /changed a known planned value at example_item\.item during apply planning/u);

    const project = await createPlan(t);
    const created = parseStateFile(await applyProviderExecutionPlan(project.plan, project.initialState, async () => {}));
    assert.ok(created.state);
    const configuration = await loadConfiguration(project.directory);
    const destroyPlan = await buildProviderExecutionPlan({
      directory: project.directory,
      workspace: 'default',
      stateFile: join(project.directory, 'terraform.tfstate'),
      configuration,
      state: created.state,
      destroy: true,
    });
    await assert.rejects(withEnvironment({ TF_IDENTITY_FIXTURE_NON_NULL_DELETE: '1' }, () => applyProviderExecutionPlan(
      destroyPlan,
      created.state,
      async () => {},
    )), /returned a non-null state while deleting/u);
  });
});

test('replaces provider resources with create-before-destroy state cleanup', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t, `resource "example_item" "item" {
  name = "one"
  lifecycle { create_before_destroy = true }
}
`);
    const created = parseStateFile(await applyProviderExecutionPlan(project.plan, project.initialState, async () => {}));
    assert.ok(created.state);
    const configuration = await loadConfiguration(project.directory);
    const plannedReplacement = await buildProviderExecutionPlan({
      directory: project.directory,
      workspace: 'default',
      stateFile: join(project.directory, 'terraform.tfstate'),
      configuration,
      state: created.state,
      forceReplaceAddresses: ['example_item.item'],
    });
    const replacement = {
      ...plannedReplacement,
      provider_operations: plannedReplacement.provider_operations.map((operation) => ({ ...operation, create_before_destroy: true })),
    };
    assert.equal(replacement.provider_operations[0].action, 'replace');
    assert.equal(replacement.provider_operations[0].create_before_destroy, true);
    const replaced = parseStateFile(await applyProviderExecutionPlan(replacement, created.state, async () => {}));
    assert.ok(replaced.state);
    assert.equal(replaced.state.resources[0].instances.filter((instance) => !instance.deposed).length, 1);
    assert.equal(replaced.state.resources[0].instances.some((instance) => instance.deposed), false);
  });
});

test('applies provider data and rejects deferred or incomplete data replies', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t, `resource "example_item" "source" { name = "one" }
data "example_lookup" "item" { name = example_item.source.id }
output "lookup_id" { value = data.example_lookup.item.id }
`);
    const writes = [];
    const result = await applyProviderExecutionPlan(project.plan, project.initialState, async (value) => writes.push(value));
    const state = JSON.parse(result);
    assert.equal(writes.length, 3);
    assert.equal(state.resources.find((resource) => resource.mode === 'data').instances[0].attributes.id, 'id-id-one');
    assert.equal(state.outputs.lookup_id.value, 'id-id-one');

    const operation = project.plan.provider_data_operations[0];
    const apply = (operationUpdates = {}, environment = {}) => withEnvironment(environment, () => applyProviderExecutionPlan({
      ...project.plan,
      provider_data_operations: project.plan.provider_data_operations.map((item) => ({ ...item, ...operationUpdates })),
    }, project.initialState, async () => {}));
    await assert.rejects(apply({ schema_version: operation.schema_version + 1 }),
      /data source schema for example_lookup is version .* saved plan requires/u);
    await assert.rejects(apply({}, { TF_IDENTITY_FIXTURE_DATA_DEFERRED: '1' }), /deferred data source data\.example_lookup\.item during apply/u);
    await assert.rejects(apply({}, { TF_IDENTITY_FIXTURE_DATA_MISSING_STATE: '1' }), /Provider returned no state for data\.example_lookup\.item/u);
    await assert.rejects(apply({}, { TF_IDENTITY_FIXTURE_DATA_INCOMPLETE: '1' }), /unknown value at data\.example_lookup\.item\.id/u);
  });
});

test('rejects provider data values that disagree with the saved plan', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t, `resource "example_item" "source" { name = "one" }
data "example_lookup" "item" { name = example_item.source.id }
`);
    const operation = project.plan.provider_data_operations[0];
    const expectedType = { kind: 'object', attributes: new Map([['id', stringType], ['name', stringType]]) };
    const plannedPartial = encodeDynamicValue(objectValue(new Map([
      ['id', stringValue('different')],
      ['name', stringValue('one')],
    ])), expectedType).msgpack.toString('base64');
    const plan = {
      ...project.plan,
      provider_data_operations: [{ ...operation, planned_partial_value: plannedPartial }],
    };
    await assert.rejects(applyProviderExecutionPlan(plan, project.initialState, async () => {}),
      /returned a value inconsistent with the saved plan/u);
  });
});

test('records checked data-source failures as check warnings during apply', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t, `check "lookup" {
  data "example_lookup" "item" { name = "one" }
  assert {
    condition = true
    error_message = "Lookup failed."
  }
}
`);
    const diagnostics = [];
    const result = await withEnvironment({ TF_IDENTITY_FIXTURE_DATA_MISSING_STATE: '1' }, () => applyProviderExecutionPlan(
      project.plan,
      project.initialState,
      async () => {},
      undefined,
      (diagnostic) => diagnostics.push(diagnostic),
    ));
    assert.match(result, /check\.lookup/u);
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].severity, 'warning');
  });
});

test('persists passing and failing native condition outcomes', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const makeConditions = (status = 'unknown') => [{
      kind: 'resource',
      config_address: 'example_item.item',
      status,
      objects: [{ address: 'example_item.item', status, problems: [] }],
    }];
    const passingProject = await createPlan(t);
    const passWrites = [];
    const passResult = await applyProviderExecutionPlan({
      ...passingProject.plan,
      native_condition_results: makeConditions(),
    }, passingProject.initialState, async (value) => passWrites.push(value));
    assert.equal(JSON.parse(passResult).check_results[0].status, 'pass');
    assert.equal(passWrites.length, 2);

    const failingProject = await createPlan(t, `resource "example_item" "item" {
  name = "one"
  lifecycle {
    postcondition {
      condition = self.id == "unavailable"
      error_message = "Provider identity was rejected."
    }
  }
}
`);
    const failWrites = [];
    await assert.rejects(applyProviderExecutionPlan({
      ...failingProject.plan,
      native_condition_results: makeConditions(),
    }, failingProject.initialState, async (value) => failWrites.push(value)), /Provider identity was rejected/u);
    assert.equal(JSON.parse(failWrites.at(-1)).check_results[0].status, 'fail');
    assert.deepEqual(JSON.parse(failWrites.at(-1)).check_results[0].objects[0].failure_messages,
      ['Provider identity was rejected.']);
  });
});

test('validates migrated state and planned outputs before saving them', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t, `resource "example_item" "item" { name = "one" }
output "resource_id" { value = example_item.item.id }
`);
    await assert.rejects(applyProviderExecutionPlan({ ...project.plan, forgotten_state: '{' }, project.initialState, async () => {}),
      /Saved migrated state is invalid/u);

    const wrongOutput = encodeDynamicValue(stringValue('unexpected'), dynamicType).msgpack.toString('base64');
    await assert.rejects(applyProviderExecutionPlan({
      ...project.plan,
      native_planned_outputs: [{ name: 'resource_id', value: wrongOutput }],
    }, project.initialState, async () => {}), /produced a value inconsistent with the saved plan/u);

    await assert.rejects(applyProviderExecutionPlan(project.plan, project.initialState, async () => {
      throw new Error('fixture state write failed');
    }), /fixture state write failed/u);
  });
});
