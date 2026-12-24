import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { parseHcl } from '../dist/hcl/parser.js';
import { buildExecutionPlanWithOutputs } from '../dist/operations/planning.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import {
  createPortableTerraformPlan,
  readEmbeddedTerraformPlan,
} from '../dist/operations/terraform-plan-write.js';
import { applySavedPlan } from '../dist/operations/planning.js';
import { readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';
import { dynamicType, objectValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';

async function portablePlan(
  t,
  source = 'output "answer" { value = 42 }\n',
  stateSource = emptyStateSource('portable-unit-lineage'),
  setup,
) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-plan-write-unit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), source);
  await setup?.(directory);
  const configuration = await loadConfiguration(directory, { includeSource: true });
  const state = parseStateFile(stateSource).state;
  assert.ok(state);
  const plan = buildExecutionPlanWithOutputs(
    directory,
    'default',
    join(directory, 'terraform.tfstate'),
    configuration,
    state,
  ).plan;
  const blocks = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .filter((item) => item.kind === 'block');
  return {
    ...plan,
    prior_state_snapshot: stateSource,
    configuration_snapshot: { address: '', name: 'root', source: '', directory, blocks, children: [] },
  };
}

test('validates portable plan snapshot features before writing an archive', async (t) => {
  const plan = await portablePlan(t);
  const cases = [
    [{ configuration_snapshot: undefined }, 'the plan lacks a complete snapshot'],
    [{ targeted: true, target_addresses: [] }, 'the target addresses are unavailable'],
    [{ target_addresses: ['not-a-target'] }, 'the target addresses are invalid'],
    [{ imported_state: '{}', changes: [{ address: 'terraform_data.item', imported: true, generated_config: 'resource {}', import_id: 'id' }] },
      'the resource imports cannot be represented completely'],
    [{ moved_addresses: [{ from: 'terraform_data.old', to: 'terraform_data.new' }] },
      'the resource moves cannot be represented completely'],
    [{ forgotten_state: '{}', changes: [{ address: 'terraform_data.old', action: 'forget' }] },
      'the forgotten resources cannot be represented completely'],
    [{ ephemeral_values_present: true }, 'the plan uses features outside the portable subset'],
    [{ lifecycle_state_updates: [{ address: 'terraform_data.item', create_before_destroy: true }] },
      'the plan uses features outside the portable subset'],
    [{ removed_provisioners: [{ address: 'terraform_data.old', type: 'local-exec' }] },
      'a removed provisioner has no matching resource deletion'],
    [{ condition_operations: [{ address: 'terraform_data.item' }] }, 'a condition operation is outside the portable subset'],
    [{ check_diagnostics: [{ address: 'check.health' }] }, 'the check results are outside the portable subset'],
    [{ planned_condition_results: [{ config_address: 'check.missing', kind: 'resource', status: 'pass', objects: [] }] },
      'the condition results are outside the portable subset'],
    [{ provider_operations: [{ source: 'registry.terraform.io/example/test', type_name: 'example_item', binding_only: true }] },
      'the plan contains provider operations outside the portable subset'],
    [{ provider_operations: [{ refresh_only: true }], invoke_action: 'action.example.run' },
      'the plan contains provider operations outside the portable subset'],
    [{ provider_operations: [{ deposed_key: '0' }] }, 'the plan contains provider operations outside the portable subset'],
    [{ provider_operations: [{ test_mock: {} }] }, 'the plan contains provider operations outside the portable subset'],
    [{ apply_time_variables: ['missing'] }, 'the plan uses features outside the portable subset'],
    [{ ephemeral_variables: ['token', 'token'] }, 'the plan uses features outside the portable subset'],
    [{ apply_time_variables: ['token', 'token'] }, 'the plan uses features outside the portable subset'],
    [{ planning_mode: 'refresh-only', terraform_data_operations: [{}] }, 'the plan uses features outside the portable subset'],
    [{ moved_state: '{}', moved_addresses: [{ from: 'invalid-address', to: 'terraform_data.new' }] },
      'the resource moves cannot be represented completely'],
    [{ moved_addresses: [
      { from: 'terraform_data.old', to: 'terraform_data.new' },
      { from: 'terraform_data.other', to: 'terraform_data.new' },
    ] }, 'the resource moves cannot be represented completely'],
    [{ forgotten_state: '{}', changes: [{ address: 'terraform_data.item', action: 'forget' }] },
      'the forgotten resources cannot be represented completely'],
    [{ state_file: join(plan.directory, 'custom.tfstate') }, 'the plan uses a configured state location'],
    [{ configuration_snapshot: { ...plan.configuration_snapshot, blocks: [{ type: 'unsupported', labels: [], body: { items: [] } }] } },
      'the configuration uses features outside the portable subset'],
  ];
  for (const [updates, reason] of cases) {
    const result = await createPortableTerraformPlan({ ...plan, ...updates });
    assert.equal(result.reason, reason, `${reason} for ${JSON.stringify(updates)}`);
  }

  const refreshOnlyCases = [
    { changes: [{ address: 'terraform_data.item', action: 'create' }] },
    { data_reads: ['data.terraform_remote_state.snapshot'] },
    {
      moved_state: plan.prior_state_snapshot,
      moved_addresses: [{ from: 'terraform_data.old', to: 'terraform_data.new' }],
    },
    {
      moved_state: plan.prior_state_snapshot,
      moved_addresses: [{ from: 'terraform_data.old', to: 'terraform_data.new' }],
      planning_mode: 'refresh-only',
    },
    {
      imported_state: plan.prior_state_snapshot,
      imported_addresses: ['terraform_data.item'],
      changes: [{ address: 'terraform_data.item', action: 'create', imported: true, import_id: 'item' }],
    },
    {
      forgotten_state: plan.prior_state_snapshot,
      forgotten_addresses: ['terraform_data.item'],
      changes: [{ address: 'terraform_data.item', action: 'forget' }],
    },
    { invoke_action: 'action.example.run' },
    { terraform_data_operations: [{}] },
  ];
  for (const updates of refreshOnlyCases) {
    assert.deepEqual(await createPortableTerraformPlan({ ...plan, planning_mode: 'refresh-only', ...updates }), {
      reason: 'the plan uses features outside the portable subset',
    }, JSON.stringify(updates));
  }
});

test('reads embedded plans and rejects malformed, unsupported, and altered data', async (t) => {
  const plan = await portablePlan(t);
  const result = await createPortableTerraformPlan(plan);
  assert.ok('archive' in result);
  const archive = await readTerraformPlanArchive(result.archive);
  assert.equal(readEmbeddedTerraformPlan({ files: new Map() }), undefined);
  assert.throws(() => readEmbeddedTerraformPlan({
    files: new Map([['terraform-ts/plan.json', Buffer.from('{')]]),
  }), /invalid TypeScript plan data/);
  assert.throws(() => readEmbeddedTerraformPlan({
    files: new Map([['terraform-ts/plan.json', Buffer.from(JSON.stringify({ version: 2 }))]]),
  }), /unsupported TypeScript plan data/);

  const alteredFiles = new Map(archive.files);
  const key = 'terraform-ts/plan.json';
  const envelope = JSON.parse(alteredFiles.get(key).toString('utf8'));
  alteredFiles.set(key, Buffer.from(JSON.stringify({ ...envelope, digest: '0'.repeat(64) })));
  assert.throws(() => readEmbeddedTerraformPlan({ files: alteredFiles }), /integrity check/);
});

test('writes and reads a portable built-in resource plan with its planned output', async (t) => {
  const plan = await portablePlan(t, `resource "terraform_data" "item" { input = "hello" }
output "answer" { value = terraform_data.item.output }
`);
  assert.equal(plan.terraform_data_operations?.length, 1);
  const result = await createPortableTerraformPlan(plan);
  assert.ok('archive' in result, result.reason);

  const archive = await readTerraformPlanArchive(result.archive);
  const embedded = readEmbeddedTerraformPlan(archive);
  assert.equal(embedded?.terraform_data_operations?.length, 1);
  assert.equal(embedded?.planned_outputs?.length, 1);
  assert.ok(archive.files.get('tfplan')?.length);
});

test('writes portable built-in resource update and deletion plans', async (t) => {
  const created = await portablePlan(t, 'resource "terraform_data" "item" { input = "first" }\n');
  const initialState = parseStateFile(created.prior_state_snapshot).state;
  assert.ok(initialState);
  const createdState = applySavedPlan(created, initialState, 'default');

  const updated = await portablePlan(t, 'resource "terraform_data" "item" { input = "second" }\n', createdState);
  assert.equal(updated.terraform_data_operations?.[0]?.action, 'update');
  const updateArchive = await createPortableTerraformPlan(updated);
  assert.ok('archive' in updateArchive, updateArchive.reason);
  const updatedStateSource = applySavedPlan(updated, parseStateFile(createdState).state, 'default');
  const updatedState = parseStateFile(updatedStateSource).state;
  assert.ok(updatedState);

  const deleted = await portablePlan(t, 'output "answer" { value = 42 }\n', updatedStateSource);
  assert.equal(deleted.terraform_data_operations?.[0]?.action, 'delete');
  const deleteArchive = await createPortableTerraformPlan(deleted);
  assert.ok('archive' in deleteArchive, deleteArchive.reason);
});

test('writes portable replacement paths for built-in resources', async (t) => {
  const initial = await portablePlan(t, [
    'resource "terraform_data" "item" {',
    '  input = "hello"',
    '  triggers_replace = "first"',
    '}',
  ].join('\n'));
  const initialState = parseStateFile(initial.prior_state_snapshot).state;
  assert.ok(initialState);
  const stateSource = applySavedPlan(initial, initialState, 'default');
  const replacement = await portablePlan(t, [
    'resource "terraform_data" "item" {',
    '  input = "hello"',
    '  triggers_replace = "second"',
    '}',
  ].join('\n'), stateSource);

  assert.deepEqual(replacement.changes?.[0]?.replace_paths, [['triggers_replace']]);
  const result = await createPortableTerraformPlan(replacement);
  assert.ok('archive' in result, result.reason);
});

test('encodes nested replacement paths through collections and scalar values', async (t) => {
  const plan = await portablePlan(t, 'resource "terraform_data" "item" { input = { values = ["one"] } }\n');
  const withNestedPaths = {
    ...plan,
    changes: plan.changes.map((change) => ({
      ...change,
      replace_paths: [['input', 'values', 0], ['input', 'values', 0, 'nested']],
    })),
  };

  const result = await createPortableTerraformPlan(withNestedPaths);
  assert.ok('archive' in result, result.reason);
});

test('rejects built-in operations with malformed planned values', async (t) => {
  const plan = await portablePlan(t, 'resource "terraform_data" "item" { input = "one" }\n');
  const operation = plan.terraform_data_operations[0];
  assert.ok(operation);
  const wrongWrapper = encodeDynamicValue(stringValue('wrong wrapper type'), stringType);
  assert.ok(wrongWrapper.msgpack);
  await assert.rejects(createPortableTerraformPlan({
    ...plan,
    terraform_data_operations: [{ ...operation, planned_value: wrongWrapper.msgpack.toString('base64') }],
  }), /invalid dynamic value/u);

  const missingValue = encodeDynamicValue(objectValue(new Map()), dynamicType);
  assert.ok(missingValue.msgpack);
  assert.deepEqual(await createPortableTerraformPlan({
    ...plan,
    terraform_data_operations: [{ ...operation, planned_value: missingValue.msgpack.toString('base64') }],
  }), { reason: 'a planned resource value is unavailable' });

  const unknownValueBytes = encodeDynamicValue(unknownValue(dynamicType), dynamicType);
  assert.ok(unknownValueBytes.msgpack);
  assert.deepEqual(await createPortableTerraformPlan({
    ...plan,
    terraform_data_operations: [{ ...operation, planned_value: unknownValueBytes.msgpack.toString('base64') }],
  }), { reason: 'a planned resource value is unavailable' });
});

test('validates portable operation coverage for data reads, no-op resources, and moved resources', async (t) => {
  const plan = await portablePlan(t);
  const remoteStateRead = {
    builtin: 'terraform_remote_state',
    source: 'terraform.io/builtin/terraform',
    provider_version: '0.0.0',
    protocol_version: 6,
    provider_local_name: 'terraform',
    type_name: 'terraform_remote_state',
    data_name: 'snapshot',
    schema_version: 0,
    provider_config: '',
    data_block: parseHcl('data "terraform_remote_state" "snapshot" { backend = "local" }').body.items[0],
    data_scope: Buffer.from(encodeDynamicValue(objectValue(new Map()), dynamicType).msgpack).toString('base64'),
    dependencies: ['data.terraform_remote_state.snapshot'],
  };

  const dataPlan = {
    ...plan,
    provider_data_operations: [remoteStateRead],
    data_reads: ['data.terraform_remote_state.snapshot'],
  };
  const portableDataPlan = await createPortableTerraformPlan(dataPlan);
  assert.ok('archive' in portableDataPlan, portableDataPlan.reason);
  assert.deepEqual(await createPortableTerraformPlan({ ...plan, data_reads: ['data.terraform_remote_state.snapshot'] }), {
    reason: 'the plan does not cover every data source',
  });
  assert.deepEqual(await createPortableTerraformPlan({
    ...dataPlan,
    provider_data_operations: [remoteStateRead, remoteStateRead],
  }), { reason: 'a data source is outside the portable subset' });

  assert.deepEqual(await createPortableTerraformPlan({
    ...plan,
    changes: [],
    terraform_data_operations: [],
    no_op_addresses: ['terraform_data.missing'],
  }), { reason: 'a no-op resource is missing from the state snapshot' });
  assert.deepEqual(await createPortableTerraformPlan({
    ...plan,
    changes: [{ address: 'terraform_data.missing', action: 'create' }],
    terraform_data_operations: [],
  }), { reason: 'some changes have no portable resource operation' });
  assert.deepEqual(await createPortableTerraformPlan({
    ...plan,
    changes: [{ address: 'terraform_data.missing', action: 'forget' }],
    terraform_data_operations: [],
    forgotten_state: plan.prior_state_snapshot,
    forgotten_addresses: ['terraform_data.missing'],
  }), { reason: 'a forgotten resource is missing from the state snapshot' });
  assert.deepEqual(await createPortableTerraformPlan({
    ...plan,
    changes: [],
    terraform_data_operations: [],
    moved_state: plan.prior_state_snapshot,
    moved_addresses: [{ from: 'terraform_data.old', to: 'terraform_data.new' }],
  }), { reason: 'a moved resource is missing from the plan' });
});

test('rejects malformed state providers and non-file lock paths', async (t) => {
  const plan = await portablePlan(t);
  const state = JSON.parse(plan.prior_state_snapshot);
  state.resources.push({
    mode: 'managed',
    type: 'example_item',
    name: 'item',
    provider: 'invalid-provider-address',
    instances: [{ schema_version: 0, attributes: { id: 'item' }, sensitive_attributes: [] }],
  });
  assert.deepEqual(await createPortableTerraformPlan({ ...plan, prior_state_snapshot: JSON.stringify(state) }), {
    reason: 'a state provider is missing from the lock file',
  });

  const lockPath = join(plan.directory, '.terraform.lock.hcl');
  mkdirSync(lockPath);
  await assert.rejects(createPortableTerraformPlan(plan), { code: 'EISDIR' });
  rmSync(lockPath, { recursive: true, force: true });
});

test('rejects unavailable input values in portable plans', async (t) => {
  const plan = await portablePlan(t);
  const unavailable = encodeDynamicValue(unknownValue(dynamicType), dynamicType);
  assert.ok(unavailable.msgpack);
  assert.deepEqual(await createPortableTerraformPlan({
    ...plan,
    variable_values: unavailable.msgpack.toString('base64'),
  }), { reason: 'the input values are unavailable' });
});

test('rejects portable plans that omit a state resource operation', async (t) => {
  const initial = await portablePlan(t, 'resource "terraform_data" "item" { input = "one" }\n');
  const initialState = parseStateFile(initial.prior_state_snapshot).state;
  assert.ok(initialState);
  const stateSource = applySavedPlan(initial, initialState, 'default');
  const deletion = await portablePlan(t, '', stateSource);

  assert.deepEqual(await createPortableTerraformPlan({
    ...deletion,
    changes: [],
    terraform_data_operations: [],
  }), { reason: 'the plan does not cover every state resource' });
});

test('reports unavailable child module metadata and invalid state snapshots', async (t) => {
  const plan = await portablePlan(t);
  const child = {
    address: 'module.child', name: 'child', source: './child', directory: join(plan.directory, 'child'),
    blocks: [], children: [],
  };
  assert.deepEqual(await createPortableTerraformPlan({
    ...plan,
    configuration_snapshot: { ...plan.configuration_snapshot, children: [child] },
  }), { reason: 'the configuration changed or uses provider functions' });

  assert.deepEqual(await createPortableTerraformPlan({ ...plan, prior_state_snapshot: '{' }), {
    reason: 'the state snapshot is unavailable',
  });
  assert.deepEqual(await createPortableTerraformPlan({
    ...plan,
    imported_state: '{}',
    imported_addresses: ['terraform_data.item'],
    changes: [{ address: 'terraform_data.item', action: 'create', imported: true, import_id: 'item' }],
  }), { reason: 'the state snapshot is unavailable' });
});

test('writes portable configuration files for installed child modules', async (t) => {
  const plan = await portablePlan(t, 'module "child" { source = "./child" }\n', undefined, (directory) => {
    mkdirSync(join(directory, 'child'), { recursive: true });
    writeFileSync(join(directory, 'child', 'main.tf'), '');
    mkdirSync(join(directory, '.terraform', 'modules'), { recursive: true });
    writeFileSync(join(directory, '.terraform', 'modules', 'modules.json'), JSON.stringify({ Modules: [
      { Key: '', Dir: '.' }, { Key: 'child', Dir: 'child', Source: './child' },
    ] }));
  });
  const child = {
    address: 'module.child', name: 'child', source: './child', directory: join(plan.directory, 'child'),
    blocks: [], children: [],
  };
  const result = await createPortableTerraformPlan({
    ...plan,
    configuration_snapshot: { ...plan.configuration_snapshot, children: [child] },
  });
  assert.ok('archive' in result, result.reason);
  const archive = await readTerraformPlanArchive(result.archive);
  assert.equal(archive.files.get('tfconfig/modules.json')?.toString('utf8'), JSON.stringify([
    { Key: '', Dir: '.' }, { Key: 'child', Dir: 'child', Source: './child' },
  ]));
  assert.equal(archive.files.get('tfconfig/m-child/main.tf')?.toString('utf8'), '');
});

test('rejects configuration shapes outside the portable plan subset', async (t) => {
  const plan = await portablePlan(t);
  const configurations = [
    `import {
  to = terraform_data.item
  id = "one"
  unexpected = true
}`,
    `moved {
  from = terraform_data.old
  to = terraform_data.new
  unexpected = true
}`,
    `removed {
  from = terraform_data.old
  unexpected = true
}`,
    `terraform {
  backend "unsupported" {}
}`,
    `action "example" "run" {
  lifecycle {}
}`,
    `check "health" {
  assert {
    condition = true
    error_message = "ok"
    nested {}
  }
}`,
    `check "health" {
  data "example_lookup" "item" {
    lifecycle { prevent_destroy = true }
  }
}`,
    `variable "value" {
  dynamic "item" {
    for_each = []
    content {}
  }
}`,
    `output "value" {
  postcondition {
    condition = true
    error_message = "bad"
  }
}`,
    `data "example_lookup" "item" {
  provisioner "local-exec" { command = "true" }
}`,
    `ephemeral "example_token" "session" {
  provisioner "local-exec" { command = "true" }
}`,
    `module "child" {
  source = "./child"
  unsupported {}
}`,
  ];
  for (const source of configurations) {
    const parsed = parseHcl(source, 'portable-configuration.tf');
    assert.deepEqual(parsed.diagnostics, [], source);
    const blocks = parsed.body.items.filter((item) => item.kind === 'block');
    assert.deepEqual(await createPortableTerraformPlan({
      ...plan,
      configuration_snapshot: { ...plan.configuration_snapshot, blocks },
    }), { reason: 'the configuration uses features outside the portable subset' }, source);
  }
});

test('writes targeted plans with supported checks and resource lifecycle settings', async (t) => {
  const source = `resource "terraform_data" "item" {
  input = "ready"
  lifecycle {
    create_before_destroy = true
  }
}
`;
  const plan = await portablePlan(t, source);
  const configuredSource = source + `check "health" {
  assert {
    condition = terraform_data.item.output == "ready"
    error_message = "The configuration is valid."
  }
}
`;
  writeFileSync(join(plan.directory, 'main.tf'), configuredSource);
  const blocks = parseHcl(configuredSource, 'main.tf').body.items.filter((item) => item.kind === 'block');
  const result = await createPortableTerraformPlan({
    ...plan,
    configuration_snapshot: { ...plan.configuration_snapshot, blocks },
    targeted: true,
    target_addresses: ['terraform_data.item'],
  });
  assert.ok('archive' in result, result.reason);
  const embedded = readEmbeddedTerraformPlan(await readTerraformPlanArchive(result.archive));
  assert.equal(embedded?.targeted, true);
  assert.deepEqual(embedded?.target_addresses, ['terraform_data.item']);
});

test('rejects state instances outside the portable subset', async (t) => {
  const plan = await portablePlan(t, 'resource "terraform_data" "item" { input = "one" }\n');
  const parsed = parseStateFile(plan.prior_state_snapshot);
  assert.ok(parsed.state);
  const applied = applySavedPlan(plan, parsed.state, 'default');
  const state = JSON.parse(applied);
  const baseResource = state.resources[0];

  for (const [label, mutate] of [
    ['deposed instance', (value) => { value.resources[0].instances[0].deposed = 'old'; }],
    ['non-tainted status', (value) => { value.resources[0].instances[0].status = 'ready'; }],
    ['missing attributes', (value) => { delete value.resources[0].instances[0].attributes; }],
    ['unsupported resource mode', (value) => { value.resources[0].mode = 'other'; }],
  ]) {
    const changed = structuredClone(state);
    mutate(changed);
    assert.deepEqual(await createPortableTerraformPlan({
      ...plan,
      prior_state_snapshot: JSON.stringify(changed),
    }), { reason: 'the state contains resources outside the portable subset' }, label);
  }

  assert.equal(baseResource.type, 'terraform_data');
});

test('requires a provider lock for external provider configuration and rejects malformed locks', async (t) => {
  const providerPlan = await portablePlan(t, `terraform {
  required_providers { example = { source = "example/test", version = "1.0.0" } }
}
provider "example" {}
`);
  assert.deepEqual(await createPortableTerraformPlan(providerPlan), {
    reason: 'the provider lock file is unavailable',
  });

  const malformedLockPlan = await portablePlan(t);
  writeFileSync(join(malformedLockPlan.directory, '.terraform.lock.hcl'), 'provider "[" {\n');
  assert.deepEqual(await createPortableTerraformPlan(malformedLockPlan), {
    reason: 'the provider lock file cannot be normalized',
  });
});

test('rejects unsupported initialized backends for portable plans', async (t) => {
  const plan = await portablePlan(t);
  mkdirSync(join(plan.directory, '.terraform'), { recursive: true });
  writeFileSync(join(plan.directory, '.terraform', 'terraform.tfstate'), JSON.stringify({
    backend: { type: 'unsupported', config: {} },
  }));

  assert.deepEqual(await createPortableTerraformPlan(plan), {
    reason: 'the plan uses an unsupported backend configuration',
  });
});
