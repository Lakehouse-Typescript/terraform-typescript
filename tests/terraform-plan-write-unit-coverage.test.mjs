import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { buildExecutionPlanWithOutputs } from '../dist/operations/planning.js';
import {
  createPortableTerraformPlan,
  readEmbeddedTerraformPlan,
} from '../dist/operations/terraform-plan-write.js';
import { applySavedPlan } from '../dist/operations/planning.js';
import { readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';

async function portablePlan(t, source = 'output "answer" { value = 42 }\n', stateSource = emptyStateSource('portable-unit-lineage')) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-plan-write-unit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), source);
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
