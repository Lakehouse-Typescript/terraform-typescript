import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isTerraformPlanArchive } from '../../dist/operations/terraform-plan-archive.js';

export function checkPortableBackendPlans(fixture) {
  const { root, native, run } = fixture;
  run(root, ['init']);
  run(native, ['init'], true);
  run(root, ['plan', '-out=typescript.plan']);
  const written = join(root, 'typescript.plan');
  assert.equal(isTerraformPlanArchive(readFileSync(written)), true, 'Expected a Terraform plan archive.');
  const shown = JSON.parse(run(native, ['show', '-json', written], true).stdout);
  assert.ok(shown.resource_changes.some((change) => change.address === 'terraform_data.example'));
  run(native, ['apply', written], true);
  assert.equal(run(root, ['output', '-raw', 'value']).stdout, 'one');
  run(native, ['plan', '-out=native.plan', '-var=value=native'], true);
  run(root, ['apply', join(native, 'native.plan')]);
  assert.equal(run(root, ['output', '-raw', 'value']).stdout, 'native');
}
