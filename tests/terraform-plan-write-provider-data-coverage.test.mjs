import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { arch, platform, tmpdir } from 'node:os';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';
import { createPortableTerraformPlan, readEmbeddedTerraformPlan } from '../dist/operations/terraform-plan-write.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { dynamicType, objectValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const provider = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));

function run(directory, args, extraEnvironment = {}) {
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
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

test('writes provider resource refresh and data-source removal entries to portable plans', { skip: process.platform === 'win32' }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-plan-write-provider-data-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const os = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const mirror = join(directory, 'mirror', 'registry.terraform.io', 'example', 'example', '0.1.0', `${os}_${architecture}`);
  mkdirSync(mirror, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  writeFileSync(join(mirror, 'terraform-provider-example_v0.1.0'),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(provider)}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(directory, 'cli.tfrc'), '');
  writeFileSync(join(directory, 'main.tf'), `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
data "example_lookup" "item" { name = "one" }
output "id" { value = data.example_lookup.item.id }
resource "example_item" "item" { name = "one" }
check "health" {
  data "example_lookup" "checked" { name = "check" }
  assert {
    condition = data.example_lookup.checked.id != ""
    error_message = "The check data is available."
  }
}
`);

  run(directory, ['init', '-input=false', `-plugin-dir=${join(directory, 'mirror')}`]);
  run(directory, ['plan', '-out=first']);
  const firstArchive = await readTerraformPlanArchive(readFileSync(join(directory, 'first')));
  const firstPlan = readEmbeddedTerraformPlan(firstArchive);
  assert.equal(firstPlan.provider_data_operations?.length, 2);
  assert.ok(firstPlan.provider_data_operations?.[0]?.planned_value);
  assert.ok(firstPlan.provider_data_operations?.some((operation) => operation.check_name === 'health'));
  assert.equal(firstPlan.provider_operations?.length, 1);
  const unsupportedData = await createPortableTerraformPlan({
    ...firstPlan,
    provider_data_operations: firstPlan.provider_data_operations.map((operation) => ({
      ...operation,
      type_name: 'example_missing_lookup',
    })),
  });
  assert.deepEqual(unsupportedData, { reason: 'a data source is outside the portable subset' });
  const unavailableData = await createPortableTerraformPlan({
    ...firstPlan,
    provider_data_operations: firstPlan.provider_data_operations.map((operation) => ({ ...operation, planned_value: undefined })),
  });
  assert.deepEqual(unavailableData, { reason: 'a deferred data source cannot be represented completely' });
  const incompleteDataValue = Buffer.from(encodeDynamicValue(unknownValue(dynamicType), dynamicType).msgpack).toString('base64');
  const incompleteData = await createPortableTerraformPlan({
    ...firstPlan,
    provider_data_operations: firstPlan.provider_data_operations.map((operation) => ({
      ...operation,
      planned_value: incompleteDataValue,
    })),
  });
  assert.deepEqual(incompleteData, { reason: 'a data source value is incomplete' });
  const unknownResource = await createPortableTerraformPlan({
    ...firstPlan,
    provider_operations: firstPlan.provider_operations.map((operation) => ({ ...operation, type_name: 'missing_item' })),
  });
  assert.deepEqual(unknownResource, { reason: 'a provider resource schema is outside the portable subset' });
  const updateWithoutPrior = await createPortableTerraformPlan({
    ...firstPlan,
    changes: firstPlan.changes.map((change) => ({ ...change, action: 'update' })),
    provider_operations: firstPlan.provider_operations.map((operation) => ({ ...operation, action: 'update' })),
  });
  assert.deepEqual(updateWithoutPrior, { reason: 'a provider resource cannot be represented completely' });

  const missingSchemaDirectory = mkdtempSync(join(tmpdir(), 'terraform-plan-write-missing-schema-'));
  t.after(() => rmSync(missingSchemaDirectory, { recursive: true, force: true }));
  copyFileSync(join(directory, 'main.tf'), join(missingSchemaDirectory, 'main.tf'));
  copyFileSync(join(directory, '.terraform.lock.hcl'), join(missingSchemaDirectory, '.terraform.lock.hcl'));
  assert.deepEqual(await createPortableTerraformPlan({
    ...firstPlan,
    directory: missingSchemaDirectory,
    state_file: join(missingSchemaDirectory, 'terraform.tfstate'),
  }), {
    reason: 'the provider schemas are unavailable',
  });

  run(directory, ['apply', '-auto-approve', 'first']);

  writeFileSync(join(directory, 'main.tf'), `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
resource "example_item" "item" { name = "one" }
`);
  run(directory, ['plan', '-out=remove-data']);
  const removalArchive = await readTerraformPlanArchive(readFileSync(join(directory, 'remove-data')));
  const removalPlan = readEmbeddedTerraformPlan(removalArchive);
  assert.equal(removalPlan.provider_data_removals?.length, 2);
  const unsupportedResourceState = JSON.parse(removalPlan.prior_state_snapshot);
  unsupportedResourceState.resources.find((resource) => resource.mode === 'managed').type = 'missing_item';
  assert.deepEqual(await createPortableTerraformPlan({
    ...removalPlan,
    prior_state_snapshot: JSON.stringify(unsupportedResourceState),
  }), { reason: 'a resource schema or identity is outside the portable subset' });

  const unsupportedDataState = JSON.parse(removalPlan.prior_state_snapshot);
  unsupportedDataState.resources.find((resource) => resource.mode === 'data').type = 'missing_lookup';
  assert.deepEqual(await createPortableTerraformPlan({
    ...removalPlan,
    prior_state_snapshot: JSON.stringify(unsupportedDataState),
  }), { reason: 'a data source schema is outside the portable subset' });

  const unsupportedIdentityState = JSON.parse(removalPlan.prior_state_snapshot);
  unsupportedIdentityState.resources.find((resource) => resource.mode === 'managed').instances[0].identity_schema_version = 99;
  assert.deepEqual(await createPortableTerraformPlan({
    ...removalPlan,
    prior_state_snapshot: JSON.stringify(unsupportedIdentityState),
  }), { reason: 'a resource identity schema is outside the portable subset' });
  run(directory, ['apply', '-auto-approve', 'remove-data']);

  const refreshValue = join(directory, 'refresh-value.txt');
  writeFileSync(refreshValue, 'drifted');
  run(directory, ['plan', '-refresh-only', '-out=refresh'], { TERRAFORM_TEST_REFRESH_VALUE_FILE: refreshValue });
  const refreshArchive = await readTerraformPlanArchive(readFileSync(join(directory, 'refresh')));
  const refreshPlan = readEmbeddedTerraformPlan(refreshArchive);
  assert.equal(refreshPlan.planning_mode, 'refresh-only');
  const refreshedOperation = refreshPlan.provider_operations?.find((operation) => operation.refresh_only);
  assert.ok(refreshedOperation);
  const invalidRefreshOnly = await createPortableTerraformPlan({
    ...refreshPlan,
    provider_operations: refreshPlan.provider_operations.map((operation) => operation === refreshedOperation
      ? { ...operation, schema_version: operation.schema_version + 1 }
      : operation),
  });
  assert.deepEqual(invalidRefreshOnly, { reason: 'a refreshed resource cannot be represented completely' });

  const changedIdentity = Buffer.from(encodeDynamicValue(
    objectValue(new Map([['id', stringValue('different')]])),
    { kind: 'object', attributes: new Map([['id', stringType]]) },
  ).msgpack).toString('base64');
  const mismatchedIdentity = await createPortableTerraformPlan({
    ...refreshPlan,
    provider_operations: refreshPlan.provider_operations.map((operation) => operation === refreshedOperation
      ? { ...operation, planned_identity: changedIdentity }
      : operation),
  });
  assert.deepEqual(mismatchedIdentity, { reason: 'a refreshed resource identity changed' });

  const mismatchedRefresh = await createPortableTerraformPlan({
    ...refreshPlan,
    provider_operations: refreshPlan.provider_operations.map((operation) => operation === refreshedOperation
      ? { ...operation, prior_private: Buffer.from('different private state').toString('base64') }
      : operation),
  });
  assert.deepEqual(mismatchedRefresh, { reason: 'a refreshed resource does not match its prior state' });

  const normalRefreshPlan = { ...refreshPlan, planning_mode: 'normal' };
  const mismatchedBinding = await createPortableTerraformPlan({
    ...normalRefreshPlan,
    provider_operations: normalRefreshPlan.provider_operations.map((operation) => operation === refreshedOperation
      ? { ...operation, provider_alias: 'unconfigured' }
      : operation),
  });
  assert.deepEqual(mismatchedBinding, { reason: 'a refreshed resource binding or identity changed' });

  const mismatchedPrior = await createPortableTerraformPlan({
    ...normalRefreshPlan,
    provider_operations: normalRefreshPlan.provider_operations.map((operation) => operation === refreshedOperation
      ? { ...operation, prior_state: operation.planned_state }
      : operation),
  });
  assert.deepEqual(mismatchedPrior, { reason: 'a refreshed resource does not match its prior state' });

  const mismatchedAction = await createPortableTerraformPlan({
    ...normalRefreshPlan,
    provider_operations: normalRefreshPlan.provider_operations.map((operation) => operation === refreshedOperation
      ? { ...operation, action: 'delete' }
      : operation),
  });
  assert.deepEqual(mismatchedAction, { reason: 'a refreshed resource does not match its prior state' });

  const unknownRefreshValue = Buffer.from(encodeDynamicValue(unknownValue(dynamicType), dynamicType).msgpack).toString('base64');
  const incompleteRefresh = await createPortableTerraformPlan({
    ...normalRefreshPlan,
    provider_operations: normalRefreshPlan.provider_operations.map((operation) => operation === refreshedOperation
      ? { ...operation, planned_state: unknownRefreshValue }
      : operation),
  });
  assert.deepEqual(incompleteRefresh, { reason: 'a refreshed resource is incomplete' });

  const missingPrior = await createPortableTerraformPlan({
    ...normalRefreshPlan,
    provider_operations: normalRefreshPlan.provider_operations.map((operation) => operation === refreshedOperation
      ? { ...operation, resource_name: 'missing' }
      : operation),
  });
  assert.deepEqual(missingPrior, { reason: 'a refreshed resource has no prior state' });

  const refreshWithMove = await createPortableTerraformPlan({
    ...normalRefreshPlan,
    moved_state: normalRefreshPlan.prior_state_snapshot,
    moved_addresses: [{ from: 'example_item.old', to: 'example_item.new' }],
  });
  assert.deepEqual(refreshWithMove, { reason: 'resource refresh is combined with state migrations' });
});
