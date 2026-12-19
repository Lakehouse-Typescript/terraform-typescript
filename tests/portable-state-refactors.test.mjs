import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const reference = process.env.TERRAFORM_REFERENCE;
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

for (const native of [false, true]) for (const update of [false, true]) {
  test(`exchanges ${native ? 'Terraform' : 'TypeScript'} ${update ? 'updated' : 'unchanged'} moves and forgotten resources`,
    { skip: !reference }, (t) => {
      const directory = mkdtempSync(join(tmpdir(), 'terraform-portable-refactor-'));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const configure = (text) => writeFileSync(join(directory, 'main.tf'), text);
      const run = (args, useReference) => {
        const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
          cwd: directory, encoding: 'utf8', timeout: 90_000,
          env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
        });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        return result.stdout;
      };
      configure(`
resource "terraform_data" "old" { input = "one" }
resource "terraform_data" "legacy" { input = "legacy" }
resource "terraform_data" "kept" { input = "kept" }
`);
      run(['init'], true);
      run(['apply', '-auto-approve'], true);
      const readState = () => JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
      const before = readState();
      const oldId = before.resources.find((resource) => resource.name === 'old').instances[0].attributes.id;
      configure(`
resource "terraform_data" "new" { input = "${update ? 'two' : 'one'}" }
resource "terraform_data" "kept" { input = "kept" }
moved {
  from = terraform_data.old
  to = terraform_data.new
}
removed {
  from = terraform_data.legacy
  lifecycle { destroy = false }
}
`);
      run(['plan', '-out=saved'], native);
      const changes = JSON.parse(run(['show', '-json', 'saved'], true)).resource_changes;
      const moved = changes.find((change) => change.address === 'terraform_data.new');
      assert.equal(moved.previous_address, 'terraform_data.old');
      assert.deepEqual(moved.change.actions, [update ? 'update' : 'no-op']);
      assert.deepEqual(changes.find((change) => change.address === 'terraform_data.legacy').change.actions, ['forget']);
      run(['apply', 'saved'], !native);
      const after = readState();
      assert.equal(after.lineage, before.lineage);
      assert.deepEqual(after.resources.map((resource) => resource.name).sort(), ['kept', 'new']);
      assert.equal(after.resources.find((resource) => resource.name === 'new').instances[0].attributes.id, oldId);
      run(['plan', '-detailed-exitcode'], true);
    });
}
