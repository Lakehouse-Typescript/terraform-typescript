import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const reference = process.env.TERRAFORM_REFERENCE;
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const provider = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));

for (const native of [false, true]) {
  test(`exchanges ${native ? 'Terraform' : 'TypeScript'} provider moves and forgotten resources`,
    { skip: !reference || process.platform === 'win32' }, (t) => {
      const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-refactor-'));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const platform = `${process.platform}_${process.arch === 'x64' ? 'amd64' : process.arch}`;
      const mirror = join(directory, 'mirror');
      const bin = join(mirror, 'registry.terraform.io/example/example/0.1.0', platform);
      mkdirSync(bin, { recursive: true });
      const quote = (value) => value.replaceAll("'", "'\\''");
      writeFileSync(join(bin, 'terraform-provider-example_v0.1.0'),
        `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(provider)}' "$@"\n`, { mode: 0o755 });
      const configure = (text) => writeFileSync(join(directory, 'main.tf'), `
terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
${text}`);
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
resource "example_item" "old" { name = "one" }
resource "example_item" "legacy" { name = "legacy" }
`);
      run(['init', '-plugin-dir=' + mirror], true);
      run(['apply', '-auto-approve'], true);
      configure(`
resource "example_item" "new" { name = "two" }
moved {
  from = example_item.old
  to = example_item.new
}
removed {
  from = example_item.legacy
  lifecycle { destroy = false }
}
`);
      run(['plan', '-out=saved'], native);
      const changes = JSON.parse(run(['show', '-json', 'saved'], true)).resource_changes;
      assert.equal(changes.find((change) => change.address === 'example_item.new').previous_address, 'example_item.old');
      assert.deepEqual(changes.find((change) => change.address === 'example_item.legacy').change.actions, ['forget']);
      run(['apply', 'saved'], !native);
      const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
      assert.deepEqual(state.resources.map((resource) => resource.name), ['new']);
      assert.deepEqual(state.resources[0].instances[0].identity, { id: 'id-one' });
      assert.equal(state.resources[0].instances[0].attributes.name, 'two');
    });
}
