import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isTerraformPlanArchive, planInteger, planMessages, planString, readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';

const reference = process.env.TERRAFORM_REFERENCE;
const providers = process.env.TERRAFORM_TEST_PROVIDER_DIR;
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const options = { skip: !reference || !providers };

const configuration = `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "~> 2.5" } }
}
resource "terraform_data" "gate" { input = "input.txt" }
check "known" {
  data "local_file" "known" { filename = "input.txt" }
  assert {
    condition = data.local_file.known.content == "good"
    error_message = "Bad input."
  }
}
check "deferred" {
  data "local_file" "deferred" { filename = terraform_data.gate.output }
  assert {
    condition = data.local_file.deferred.content == "good"
    error_message = "Bad input."
  }
}
check "missing" {
  data "local_file" "missing" { filename = "missing.txt" }
  assert {
    condition = data.local_file.missing.content == "good"
    error_message = "Bad input."
  }
}
`;

function fixture(t, source = configuration) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-portable-check-data-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, '.terraform'));
  symlinkSync(join(providers, '.terraform/providers'), join(directory, '.terraform/providers'), 'dir');
  copyFileSync(join(providers, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  writeFileSync(join(directory, 'main.tf'), source);
  writeFileSync(join(directory, 'input.txt'), 'good');
  const run = (args, native = false, expected = 0) => {
    const result = spawnSync(native ? reference : process.execPath, native ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return result.stdout + (expected ? result.stderr : '');
  };
  const archive = async (name) => {
    const bytes = readFileSync(join(directory, name));
    assert.equal(isTerraformPlanArchive(bytes), true);
    return readTerraformPlanArchive(bytes);
  };
  const show = (name, native) => JSON.parse(run(['show', '-json', name], native));
  return { directory, run, archive, show };
}

for (const nativePlan of [false, true]) {
  test('exchanges scoped data plans from ' + (nativePlan ? 'Terraform' : 'TypeScript'), options, async (t) => {
    const { directory, run, archive, show } = fixture(t);
    run(['init', '-input=false'], true);
    run(['plan', '-out=reference'], true);
    run(['plan', '-out=saved'], nativePlan);
    const saved = await archive('saved');
    const reasons = Object.fromEntries(planMessages(saved.message, 3).map((resource) =>
      [planString(resource, 13), planInteger(resource, 12)]));
    assert.equal(reasons['data.local_file.known'], 13);
    assert.equal(reasons['data.local_file.missing'], 13);
    assert.equal(reasons['data.local_file.deferred'], 10);
    const expected = show('reference', true);
    const actual = show('saved', true);
    assert.deepEqual(actual.resource_changes, expected.resource_changes);
    assert.deepEqual(actual.checks, expected.checks);
    assert.deepEqual(actual.planned_values, expected.planned_values);
    assert.deepEqual(actual.prior_state, expected.prior_state);
    const local = show('saved', false);
    assert.deepEqual(local.resource_changes, expected.resource_changes);
    assert.deepEqual(local.checks, expected.checks);
    assert.deepEqual(local.planned_values, expected.planned_values);
    assert.deepEqual(local.prior_state, expected.prior_state);
    writeFileSync(join(directory, 'input.txt'), 'changed');
    writeFileSync(join(directory, 'missing.txt'), 'good');
    run(['apply', 'saved'], !nativePlan);
    const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
    const data = Object.fromEntries(state.resources.filter((resource) => resource.mode === 'data')
      .map((resource) => [resource.name, resource.instances[0].attributes.content]));
    assert.deepEqual(data, { known: 'changed', deferred: 'changed', missing: 'good' });
  });
}

test('records scoped data when resources already exist', options, async (t) => {
  const { directory, run, archive, show } = fixture(t);
  run(['init', '-input=false'], true);
  run(['apply', '-auto-approve'], true);
  writeFileSync(join(directory, 'main.tf'), configuration + String.fromCharCode(10) + 'resource "terraform_data" "extra" { input = "new" }');
  run(['plan', '-out=reference'], true);
  run(['plan', '-out=saved']);
  await archive('saved');
  assert.deepEqual(show('saved', true).resource_changes, show('reference', true).resource_changes);
  assert.deepEqual(show('saved', true).checks, show('reference', true).checks);
  run(['apply', 'saved'], true);
});

test('preserves dependency-pending reads in checks', options, async (t) => {
  const source = configuration + `
check "ordered" {
  data "local_file" "ordered" {
    filename = "input.txt"
    depends_on = [terraform_data.gate]
  }
  assert {
    condition = data.local_file.ordered.content == "good"
    error_message = "Bad input."
  }
}
`;
  const { run, archive, show } = fixture(t, source);
  run(['init', '-input=false'], true);
  run(['plan', '-out=reference'], true);
  run(['plan', '-out=saved']);
  const saved = await archive('saved');
  const ordered = planMessages(saved.message, 3).find((resource) => planString(resource, 13) === 'data.local_file.ordered');
  assert.equal(planInteger(ordered, 12), 11);
  assert.deepEqual(show('saved', true).resource_changes, show('reference', true).resource_changes);
  assert.deepEqual(show('saved', true).checks, show('reference', true).checks);
  run(['apply', 'saved'], true);
});

test('preserves scoped data in indexed child modules', options, async (t) => {
  const source = `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "~> 2.5" } }
}
resource "terraform_data" "gate" { input = "ready" }
module "child" {
  source = "./child"
  for_each = toset(["a", "b"])
  filename = "input.txt"
}
`;
  const { directory, run, archive, show } = fixture(t, source);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child/main.tf'), `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "~> 2.5" } }
}
variable "filename" { type = string }
check "health" {
  data "local_file" "status" { filename = var.filename }
  assert {
    condition = data.local_file.status.content == "good"
    error_message = "Bad input."
  }
}
`);
  run(['init', '-input=false'], true);
  run(['plan', '-out=reference'], true);
  run(['plan', '-out=saved']);
  await archive('saved');
  assert.deepEqual(show('saved', true).resource_changes, show('reference', true).resource_changes);
  assert.deepEqual(show('saved', true).checks, show('reference', true).checks);
  run(['apply', 'saved'], true);
});
