import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { parseHcl } from '../dist/hcl/parser.js';
import { applyProviderExecutionPlan, throwProviderDiagnostics } from '../dist/operations/provider-apply.js';
import { buildExecutionPlanWithOutputs } from '../dist/operations/planning.js';
import { buildProviderExecutionPlan } from '../dist/operations/provider-planning.js';
import { finishRemovedBlocks, prepareRemovedBlocks } from '../dist/operations/removed-blocks.js';
import { decodeDynamicValue, encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';
import { dynamicType, objectValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';

const source = 'registry.terraform.io/example/example';
const provider = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));
const actionProvider = fileURLToPath(new URL('./fixtures/action-provider.mjs', import.meta.url));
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

test('applies a sparse empty provider plan without optional plan sections', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-apply-sparse-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const initial = parseStateFile(emptyStateSource()).state;
  assert.ok(initial);

  const writes = [];
  const result = await applyProviderExecutionPlan({
    directory,
    state_file: join(directory, 'terraform.tfstate'),
  }, initial, async (value) => writes.push(value));

  assert.equal(JSON.parse(result).serial, Number(initial.serial));
  assert.equal(JSON.parse(result).resources.length, 0);
  assert.deepEqual(writes, []);
});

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

test('formats provider warnings and reports malformed provider diagnostics', () => {
  const writes = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => {
    writes.push(String(chunk));
    return true;
  };
  try {
    throwProviderDiagnostics(undefined, 'example');
    throwProviderDiagnostics([], 'example');
    throwProviderDiagnostics([
      { severity: 'WARNING', summary: 'Heads up', detail: 'first detail' },
    ], 'example', 'example_item.item');
    throwProviderDiagnostics([{ severity: 'warning', summary: 'Without address' }], 'example');
  } finally {
    process.stderr.write = originalWrite;
  }

  assert.deepEqual(writes, [
    'Warning from provider example for example_item.item: Heads up: first detail\n',
    'Warning from provider example: Without address\n',
  ]);
  assert.throws(() => throwProviderDiagnostics([null], 'example'), /returned an invalid diagnostic/u);
  assert.throws(() => throwProviderDiagnostics([
    { severity: 1, summary: 2, detail: 3 },
  ], 'example'), /Provider example: Provider error/u);
  assert.throws(() => throwProviderDiagnostics([
    { severity: 'ERROR', summary: 'Rejected', detail: 'bad value' },
  ], 'example', 'example_item.item'), /Provider example for example_item\.item: Rejected: bad value/u);
});

test('rejects a saved provider operation scope that is not an object', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t);
    const operation = project.plan.provider_operations[0];
    const resourceScope = Buffer.from(encodeDynamicValue(stringValue('invalid scope'), dynamicType).msgpack).toString('base64');
    const plan = {
      ...project.plan,
      provider_operations: [{ ...operation, resource_scope: resourceScope }],
    };

    await assert.rejects(applyProviderExecutionPlan(plan, project.initialState, async () => {}),
      /Saved expression scope is not a known object/u);
  });
});

test('rejects provider resource configuration that remains unknown during apply', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t, `variable "name" { type = string }
resource "example_item" "item" { name = var.name }
`, provider, { variables: new Map([['name', unknownValue(stringType)]]) });

    await assert.rejects(applyProviderExecutionPlan(project.plan, project.initialState, async () => {}),
      /still has unknown configuration values during apply/u);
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

    const missingProvider = await createPlan(t);
    rmSync(join(missingProvider.directory, '.terraform', 'providers'), { recursive: true, force: true });
    await assert.rejects(applyProviderExecutionPlan(missingProvider.plan, missingProvider.initialState, async () => {}),
      /is not installed for this platform/u);
  });
});

test('taints a created resource when its saved action condition fails during apply', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t, `action "example_record" "run" {
  config { message = "called" }
}
resource "terraform_data" "item" {
  input = "ready"
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.example_record.run]
      condition = true
      on_failure = taint
    }
  }
}
`, actionProvider);
    const parsed = parseHcl('output "invalid" { value = 1 }', 'invalid-condition.tf');
    assert.deepEqual(parsed.diagnostics, []);
    const output = parsed.body.items.find((item) => item.kind === 'block' && item.type === 'output');
    assert.ok(output && output.kind === 'block');
    const attribute = output.body.items.find((item) => item.kind === 'attribute' && item.name === 'value');
    assert.ok(attribute && attribute.kind === 'attribute');
    const plan = {
      ...project.plan,
      action_invocations: project.plan.action_invocations.map((operation) => ({
        ...operation,
        trigger: { ...operation.trigger, condition: attribute.value },
      })),
    };
    const writes = [];

    await assert.rejects(applyProviderExecutionPlan(plan, project.initialState, async (value) => writes.push(value)), /converted to bool/u);
    assert.equal(JSON.parse(writes.at(-1)).resources[0].instances[0].status, 'tainted');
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

    await assert.rejects(apply({ TF_EPHEMERAL_FIXTURE_OMIT_SCHEMA: '1' }), /no longer defines ephemeral resource/u);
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
    const replacementPlan = {
      ...plannedReplacement,
      provider_operations: plannedReplacement.provider_operations.map((operation) => ({ ...operation, create_before_destroy: true })),
    };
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
    await assert.rejects(withEnvironment({ TF_IDENTITY_FIXTURE_NON_NULL_DELETE: '1' }, () => applyProviderExecutionPlan(
      replacementPlan,
      created.state,
      async () => {},
    )), /returned a non-null state while destroying example_item\.item/u);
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

test('rejects an apply-time provider replacement missing from the saved plan', { skip }, async (t) => {
  await withEnvironment({ ...fixtureEnvironment, TF_IDENTITY_FIXTURE_REPLACE_ON_NAME: '1' }, async () => {
    const project = await createPlan(t);
    const created = parseStateFile(await applyProviderExecutionPlan(project.plan, project.initialState, async () => {}));
    assert.ok(created.state);
    const main = join(project.directory, 'main.tf');
    writeFileSync(main, readFileSync(main, 'utf8').replace('name = "one"', 'name = "two"'));
    const configuration = await loadConfiguration(project.directory);
    const planned = await buildProviderExecutionPlan({
      directory: project.directory,
      workspace: 'default',
      stateFile: join(project.directory, 'terraform.tfstate'),
      configuration,
      state: created.state,
    });
    assert.equal(planned.provider_operations[0].action, 'replace');
    const stale = {
      ...planned,
      provider_operations: planned.provider_operations.map((operation) => ({ ...operation, action: 'update' })),
    };

    await assert.rejects(applyProviderExecutionPlan(stale, created.state, async () => {}),
      /requires replacing example_item\.item during apply planning/u);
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
    const invalidSensitivePaths = {
      ...create.plan,
      provider_operations: create.plan.provider_operations.map((operation) => ({ ...operation, sensitive_paths: '{invalid' })),
    };
    await assert.rejects(applyProviderExecutionPlan(invalidSensitivePaths, create.initialState, async () => {}),
      /Saved plan sensitive paths are invalid/u);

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

test('rejects provider results that change known planned resource values', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t);
    const operation = project.plan.provider_operations[0];
    const resourceType = { kind: 'object', attributes: new Map([['id', stringType], ['name', stringType]]) };
    const planned = decodeDynamicValue({ msgpack: Buffer.from(operation.planned_state, 'base64') }, resourceType);
    assert.equal(planned.type.kind, 'object');
    const changed = objectValue(new Map([...(planned.value), ['name', stringValue('stale-plan')]]));
    const plannedState = Buffer.from(encodeDynamicValue(changed, planned.type).msgpack).toString('base64');
    const stale = {
      ...project.plan,
      provider_operations: [{ ...operation, planned_state: plannedState }],
    };

    await assert.rejects(applyProviderExecutionPlan(stale, project.initialState, async () => {}),
      /changed a known planned value at example_item\.item\.name during apply planning/u);
  });
});

test('rejects a provider identity that disagrees with the saved plan', { skip }, async (t) => {
  await withEnvironment({ ...fixtureEnvironment, TF_IDENTITY_FIXTURE_KNOWN_PLAN: '1' }, async () => {
    const project = await createPlan(t);
    const operation = project.plan.provider_operations[0];
    const identityType = { kind: 'object', attributes: new Map([['id', stringType]]) };
    const staleIdentity = Buffer.from(encodeDynamicValue(
      objectValue(new Map([['id', stringValue('stale-id')]])), identityType,
    ).msgpack).toString('base64');
    const plan = {
      ...project.plan,
      provider_operations: [{ ...operation, planned_identity: staleIdentity }],
    };

    await assert.rejects(applyProviderExecutionPlan(plan, project.initialState, async () => {}),
      /inconsistent planned identity for example_item\.item/u);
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

test('rejects a non-null provider result while removing a saved deposed instance', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t);
    const created = JSON.parse(await applyProviderExecutionPlan(project.plan, project.initialState, async () => {}));
    const deposedResource = structuredClone(created.resources[0]);
    deposedResource.name = 'old';
    deposedResource.instances = deposedResource.instances.map((instance) => ({ ...instance, deposed: 'old-object' }));
    created.resources.push(deposedResource);
    const state = parseStateFile(JSON.stringify(created)).state;
    assert.ok(state);

    const configuration = await loadConfiguration(project.directory);
    const plan = await buildProviderExecutionPlan({
      directory: project.directory,
      workspace: 'default',
      stateFile: join(project.directory, 'terraform.tfstate'),
      configuration,
      state,
      refresh: false,
    });
    const deposedOperation = plan.provider_operations.find((operation) => operation.deposed_key === 'old-object');
    assert.ok(deposedOperation);
    const deposedPlan = { ...plan, provider_operations: [deposedOperation] };
    const cleaned = parseStateFile(await applyProviderExecutionPlan(deposedPlan, state, async () => {})).state;
    assert.ok(cleaned);
    assert.equal(cleaned.resources.some((resource) => resource.name === 'old'), false);
    await assert.rejects(withEnvironment({ TF_IDENTITY_FIXTURE_NON_NULL_DELETE: '1' }, () => applyProviderExecutionPlan({
      ...deposedPlan,
    }, state, async () => {})), /returned a non-null state while destroying a deposed object/u);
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
    await assert.rejects(apply({}, { TF_IDENTITY_FIXTURE_OMIT_DATA: '1' }),
      /Provider schema for data source example_lookup is unavailable/u);
    await assert.rejects(apply({}, { TF_IDENTITY_FIXTURE_DATA_DEFERRED: '1' }), /deferred data source data\.example_lookup\.item during apply/u);
    await assert.rejects(apply({}, { TF_IDENTITY_FIXTURE_DATA_MISSING_STATE: '1' }), /Provider returned no state for data\.example_lookup\.item/u);
    await assert.rejects(apply({}, { TF_IDENTITY_FIXTURE_DATA_INCOMPLETE: '1' }), /unknown value at data\.example_lookup\.item\.id/u);
  });
});

test('applies known provider data defaults from a mock provider', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t, 'data "example_lookup" "item" { name = "one" }\n', provider, {
      testMockProviders: new Map([['example|', {
        overrideDuring: 'plan',
        resources: new Map(),
        dataSources: new Map([['example_lookup', { defaults: new Map([['id', stringValue('mocked-id')]]) }]]),
      }]]),
    });
    assert.ok(project.plan.provider_data_operations?.[0]?.test_mock);
    const source = await applyProviderExecutionPlan(project.plan, project.initialState, async () => {});
    const saved = JSON.parse(source);

    assert.equal(saved.resources[0].instances[0].attributes.id, 'mocked-id');
  });
});

test('applies deferred provider data with apply-time mock defaults', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t, 'data "example_lookup" "item" { name = "one" }\n', provider, {
      testMockProviders: new Map([['example|', {
        overrideDuring: 'apply',
        resources: new Map(),
        dataSources: new Map([['example_lookup', { defaults: new Map([['id', stringValue('mocked-id')]]) }]]),
      }]]),
    });

    assert.equal(project.plan.provider_data_operations?.[0]?.planned_value, undefined);
    assert.ok(project.plan.provider_data_operations?.[0]?.test_mock);
    const source = await applyProviderExecutionPlan(project.plan, project.initialState, async () => {});
    const saved = JSON.parse(source);
    assert.equal(saved.resources[0].instances[0].attributes.id, 'mocked-id');
  });
});

test('reapplies test mock defaults when replacing a mocked provider resource', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const testMockProviders = new Map([['example|', {
      overrideDuring: 'plan',
      resources: new Map([['example_item', { defaults: new Map([['id', stringValue('mocked-id')]]) }]]),
      dataSources: new Map(),
    }]]);
    const project = await createPlan(t, 'resource "example_item" "item" { name = "one" }\n', provider, { testMockProviders });
    const created = parseStateFile(await applyProviderExecutionPlan(project.plan, project.initialState, async () => {}));
    assert.ok(created.state);
    const configuration = await loadConfiguration(project.directory);
    const planned = await buildProviderExecutionPlan({
      directory: project.directory,
      workspace: 'default',
      stateFile: join(project.directory, 'terraform.tfstate'),
      configuration,
      state: created.state,
      forceReplaceAddresses: ['example_item.item'],
      testMockProviders,
    });
    const replacement = {
      ...planned,
      provider_operations: planned.provider_operations.map((operation) => ({ ...operation, create_before_destroy: true })),
    };

    const source = await applyProviderExecutionPlan(replacement, created.state, async () => {});
    assert.equal(JSON.parse(source).resources[0].instances.find((instance) => !instance.deposed).attributes.id, 'mocked-id');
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

test('applies saved state-only updates and empty native condition results', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t);
    const createdSource = await applyProviderExecutionPlan(project.plan, project.initialState, async () => {});
    const created = parseStateFile(createdSource).state;
    assert.ok(created);

    const stateOnlyPlan = {
      ...project.plan,
      provider_operations: [],
      provider_data_operations: [],
      provider_data_removals: [],
      provider_ephemeral_operations: [],
      condition_operations: [],
      terraform_data_operations: [],
      action_invocations: [],
      provider_outputs: undefined,
      provider_module_inputs: [],
      provider_module_outputs: [],
      provider_module_groups: [],
      removed_provisioners: [],
      lifecycle_state_updates: [{ address: 'example_item.item', create_before_destroy: true }],
      dependency_state_updates: [{ address: 'example_item.item', dependencies: ['terraform_data.seed'] }],
      native_condition_results: [],
    };
    const writes = [];
    const result = await applyProviderExecutionPlan(stateOnlyPlan, created, async (value) => writes.push(value));
    const updated = JSON.parse(result).resources[0].instances[0];
    assert.equal(updated.create_before_destroy, true);
    assert.deepEqual(updated.dependencies, ['terraform_data.seed']);
    assert.equal(writes.length, 2);
    assert.equal(JSON.parse(writes.at(-1)).check_results, undefined);

    const stateDocument = JSON.parse(createdSource);
    stateDocument.check_results = [{
      object_kind: 'resource',
      config_addr: 'example_item.item',
      status: 'pass',
      objects: [{ object_addr: 'example_item.item', status: 'pass' }],
    }];
    const stateWithOldConditions = parseStateFile(JSON.stringify(stateDocument)).state;
    assert.ok(stateWithOldConditions);
    const conditionWrites = [];
    const cleared = await applyProviderExecutionPlan(stateOnlyPlan, stateWithOldConditions,
      async (value) => conditionWrites.push(value));
    assert.equal(JSON.parse(cleared).check_results, undefined);
    assert.equal(conditionWrites.length, 3);
  });
});

test('applies threshold-sized independent terraform_data creates in one batch', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const resources = Array.from({ length: 32 }, (_, index) =>
      `resource "terraform_data" "item_${index}" { input = ${JSON.stringify(`value-${index}`)} }`).join('\n');
    const project = await createPlan(t, resources);
    assert.equal(project.plan.terraform_data_operations?.length, 32);
    const writes = [];
    const result = await applyProviderExecutionPlan(project.plan, project.initialState, async (value) => writes.push(value));
    assert.equal(JSON.parse(result).resources.length, 32);
    assert.equal(writes.length, 1);
  });
});

test('applies a direct provider action invocation', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const source = ['action "example_record" "run" {', '  config { message = "direct invocation" }', '}'].join('\n');
    const project = await createPlan(t, source, actionProvider, { invokeAction: 'action.example_record.run' });
    assert.equal(project.plan.action_invocations?.length, 1);
    const events = [];
    const result = await applyProviderExecutionPlan({
      ...project.plan,
      invoke_action: 'action.example_record.run',
    }, project.initialState, async () => {}, undefined, undefined, (event) => events.push(event));
    assert.deepEqual(events.map((event) => event.phase), ['start', 'progress', 'complete']);
    assert.equal(JSON.parse(result).resources?.length ?? 0, 0);

    const action = project.plan.action_invocations[0];
    assert.ok(action);
    await assert.rejects(applyProviderExecutionPlan({
      ...project.plan,
      invoke_action: 'action.example_record.run',
      action_invocations: [action, { ...action, type_name: 'example_missing' }],
    }, project.initialState, async () => {}), /Provider schema for action action\.example_missing\.run has changed/u);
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

test('runs removed-block destroy provisioners during apply', { skip }, async (t) => {
  await withEnvironment(fixtureEnvironment, async () => {
    const project = await createPlan(t, 'resource "terraform_data" "item" { input = "saved-value" }\n');
    const createdSource = await applyProviderExecutionPlan(project.plan, project.initialState, async () => {});
    const created = parseStateFile(createdSource);
    assert.ok(created.state);

    writeFileSync(join(project.directory, 'main.tf'), `variable "marker" { default = "saved-scope" }
removed {
  from = terraform_data.item
  provisioner "local-exec" {
    when = destroy
    command = "printf '%s' \\"\${var.marker}\\" > removed.txt"
  }
}
`);
    const configuration = await loadConfiguration(project.directory);
    const planned = buildExecutionPlanWithOutputs(
      project.directory,
      'default',
      join(project.directory, 'terraform.tfstate'),
      configuration,
      created.state,
    );
    const removalPlan = finishRemovedBlocks(
      planned.plan,
      prepareRemovedBlocks(configuration, created.state, false),
      created.state,
    );
    assert.equal(removalPlan.removed_provisioners?.length, 1);
    const savedScope = decodeDynamicValue({
      msgpack: Buffer.from(removalPlan.removed_provisioners[0].scope, 'base64'),
    }, dynamicType);
    assert.equal(savedScope.state, 'known');
    assert.equal(savedScope.value.get('var')?.value.get('marker')?.value, 'saved-scope');

    const removedSource = await applyProviderExecutionPlan(removalPlan, created.state, async () => {});
    assert.equal(readFileSync(join(project.directory, 'removed.txt'), 'utf8'), 'saved-scope');
    assert.deepEqual(parseStateFile(removedSource).state?.resources, []);
  });
});
