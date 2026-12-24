import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { applyProviderExecutionPlan } from '../dist/operations/provider-apply.js';
import { buildProviderExecutionPlan } from '../dist/operations/provider-planning.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';

test('pure built-in creates checkpoint in batches and preserve outputs', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-data-batches-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), `
resource "terraform_data" "item" {
  count = 130
  input = count.index
}
output "last" { value = terraform_data.item[129].output }
`);
  const state = parseStateFile(emptyStateSource()).state;
  const plan = await buildProviderExecutionPlan({
    directory, workspace: 'default', stateFile: join(directory, 'terraform.tfstate'),
    configuration: await loadConfiguration(directory), state,
  });
  const checkpoints = [];
  const source = await applyProviderExecutionPlan(plan, state, async (value) => checkpoints.push(JSON.parse(value)));
  const result = JSON.parse(source);
  assert.equal(checkpoints[0].resources[0].instances.length, 128);
  assert.equal(result.resources[0].instances.length, 130);
  assert.equal(result.resources[0].instances[129].attributes.output.value, 129);
  assert.equal(result.outputs.last.value, 129);
});
