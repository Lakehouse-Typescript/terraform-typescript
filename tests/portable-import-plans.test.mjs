import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const reference = process.env.TERRAFORM_REFERENCE;
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

for (const native of [false, true]) {
  test(`exchanges a ${native ? 'Terraform' : 'TypeScript'} plan with built-in imports`, { skip: !reference }, (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'terraform-portable-import-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const run = (args, useReference) => {
      const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
        cwd: directory, encoding: 'utf8', timeout: 90_000,
        env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return result.stdout;
    };
    const configure = (text) => writeFileSync(join(directory, 'main.tf'), text);
    configure('resource "terraform_data" "existing" { input = "kept" }\n');
    run(['init'], true);
    run(['apply', '-auto-approve'], true);
    const prior = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
    configure(`
resource "terraform_data" "existing" { input = "kept" }
resource "terraform_data" "unchanged" {}
resource "terraform_data" "updated" { input = "ready" }
import {
  to = terraform_data.unchanged
  id = "unchanged-id"
}
import {
  to = terraform_data.updated
  id = "updated-id"
}
`);
    run(['plan', '-out=saved'], native);
    const changes = JSON.parse(run(['show', '-json', 'saved'], true)).resource_changes;
    assert.deepEqual(changes.filter((change) => change.change.importing).map((change) =>
      [change.address, change.change.importing.id, change.change.actions]), [
      ['terraform_data.unchanged', 'unchanged-id', ['no-op']],
      ['terraform_data.updated', 'updated-id', ['update']],
    ]);
    run(['apply', 'saved'], !native);
    const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
    assert.equal(state.lineage, prior.lineage);
    const instances = Object.fromEntries(state.resources.map((resource) => [resource.name, resource.instances[0].attributes]));
    assert.equal(instances.existing.id, prior.resources[0].instances[0].attributes.id);
    assert.equal(instances.unchanged.id, 'unchanged-id');
    assert.equal(instances.updated.id, 'updated-id');
    assert.deepEqual(instances.updated.output, { value: 'ready', type: 'string' });
  });
}
