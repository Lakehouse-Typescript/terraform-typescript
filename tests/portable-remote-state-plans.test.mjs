import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { isTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

test('exchanges known and deferred remote state reads in saved plans', { skip: !reference }, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-remote-state-plans-'));
  const upstream = join(directory, 'upstream'), consumer = join(directory, 'consumer');
  mkdirSync(upstream); mkdirSync(consumer);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = { ...process.env, CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1' };
  delete env.TF_WORKSPACE; delete env.TF_DATA_DIR;
  const run = (cwd, args, native = false) => {
    const result = spawnSync(native ? reference : process.execPath, native ? args : [cli, ...args],
      { cwd, env, encoding: 'utf8', timeout: 60000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const publish = (value) => {
    writeFileSync(join(upstream, 'main.tf'), 'output "value" { value = ' + JSON.stringify(value) + ' }\n');
    run(upstream, ['apply', '-auto-approve']);
  };
  const path = JSON.stringify(join(upstream, 'terraform.tfstate'));
  const missingPath = JSON.stringify(join(upstream, 'missing.tfstate'));
  const config = `
data "terraform_remote_state" "known" {
  backend = "local"
  config = { path = ${path} }
}
resource "terraform_data" "path" { input = ${path} }
data "terraform_remote_state" "deferred" {
  backend = "local"
  config = { path = terraform_data.path.output }
}
check "remote" {
  data "terraform_remote_state" "read" {
    backend = "local"
    config = { path = ${path} }
  }
  assert {
    condition = data.terraform_remote_state.read.outputs.value != ""
    error_message = "The remote value must be set."
  }
}
check "missing" {
  data "terraform_remote_state" "unavailable" {
    backend = "local"
    config = { path = ${missingPath} }
  }
  assert {
    condition = try(data.terraform_remote_state.unavailable.outputs.value, "") == "ready"
    error_message = "The remote state must be available."
  }
}
output "known" { value = data.terraform_remote_state.known.outputs.value }
output "deferred" { value = data.terraform_remote_state.deferred.outputs.value }
`;
  writeFileSync(join(consumer, 'main.tf'), config);
  run(upstream, ['init']); publish('before');
  run(consumer, ['init']);
  run(consumer, ['plan', '-out=typescript.plan']);
  const plan = join(consumer, 'typescript.plan');
  assert.equal(isTerraformPlanArchive(readFileSync(plan)), true);
  const shown = JSON.parse(run(consumer, ['show', '-json', 'typescript.plan'], true));
  assert.ok(shown.resource_changes.some((change) => change.address === 'data.terraform_remote_state.deferred'));
  publish('after');
  run(consumer, ['apply', 'typescript.plan'], true);
  const outputs = () => JSON.parse(run(consumer, ['output', '-json'], true));
  assert.equal(outputs().known.value, 'before');
  assert.equal(outputs().deferred.value, 'after');

  run(consumer, ['plan', '-replace=terraform_data.path', '-out=native.plan'], true);
  publish('latest');
  run(consumer, ['apply', 'native.plan']);
  assert.equal(outputs().known.value, 'after');
  assert.equal(outputs().deferred.value, 'latest');

  writeFileSync(join(consumer, 'main.tf'), 'resource "terraform_data" "path" { input = ' + path + ' }\n');
  run(consumer, ['plan', '-out=remove.plan']);
  assert.equal(isTerraformPlanArchive(readFileSync(join(consumer, 'remove.plan'))), true);
  run(consumer, ['apply', 'remove.plan'], true);
  const state = JSON.parse(readFileSync(join(consumer, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.resources.some((resource) => resource.type === 'terraform_remote_state'), false);
});
