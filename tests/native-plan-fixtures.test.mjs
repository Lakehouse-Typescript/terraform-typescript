import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readNativeApplyPlan, readNativePlanHeader } from '../dist/operations/terraform-native-apply.js';
import { readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';
import { inspectTerraformPlan } from '../dist/operations/terraform-plan-json.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fixture = (name) => fileURLToPath(new URL(`./fixtures/native-plans/${name}.plan`, import.meta.url));

const cases = [
  ['create', 'normal', [
    ['module.child.terraform_data.child', 'create'],
    ['terraform_data.items["alpha"]', 'create'], ['terraform_data.items["beta"]', 'create'],
    ['terraform_data.main', 'create'],
  ]],
  ['replace', 'normal', [['module.child.terraform_data.child', 'update'], ['terraform_data.main', 'replace']]],
  ['target', 'normal', []],
  ['destroy', 'destroy', [
    ['module.child.terraform_data.child', 'delete'],
    ['terraform_data.items["alpha"]', 'delete'], ['terraform_data.items["beta"]', 'delete'],
    ['terraform_data.main', 'delete'],
  ]],
];

for (const [name, mode, changes] of cases) {
  test(`reads and applies the saved ${name} plan`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-native-plan-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const archive = await readTerraformPlanArchive(readFileSync(fixture(name)));
    const header = readNativePlanHeader(archive, directory);
    assert.equal(header.plan.planning_mode, mode);
    assert.deepEqual(header.plan.target_addresses, name === 'target' ? ['terraform_data.main'] : undefined);
    const { plan } = await readNativeApplyPlan(archive, directory);
    assert.deepEqual(plan.changes.map(({ address, action }) => [address, action]), changes);
    const inspected = await inspectTerraformPlan(archive, directory);
    assert.equal(inspected.workspace, 'default');
    assert.equal(inspected.applyable, name !== 'target');
    writeFileSync(join(directory, 'terraform.tfstate'), archive.state);
    const result = spawnSync(process.execPath, [cli, 'apply', fixture(name)], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
    if (name === 'destroy') assert.deepEqual(state.resources, []);
    else if (name === 'create' || name === 'replace') {
      assert.equal(state.outputs.message.value, name === 'create' ? 'ONE' : 'TWO');
      assert.equal(state.outputs.child.value, name === 'create' ? 'ONE' : 'TWO');
    }
  });
}
