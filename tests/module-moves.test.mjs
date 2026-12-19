import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function run(directory, args, reference) {
  const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath, reference ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

function checkMove(t, reference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-module-move-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'main.tf'), `module "child" {
  source = "./child"
  for_each = toset(["a", "b"])
}
`);
  const child = join(directory, 'child/main.tf');
  writeFileSync(child, 'resource "terraform_data" "old" { input = "ready" }\n');
  run(directory, ['init', '-input=false'], reference);
  run(directory, ['apply', '-auto-approve'], reference);
  const readIds = () => Object.fromEntries(JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8')).resources
    .flatMap((resource) => resource.instances.map((instance) => [resource.module, instance.attributes.id])));
  const original = readIds();
  writeFileSync(child, `resource "terraform_data" "new" { input = "ready" }
moved {
  from = terraform_data.old
  to = terraform_data.new
}
`);
  run(directory, ['plan', '-out=plan'], reference);
  const changes = JSON.parse(run(directory, ['show', '-json', 'plan'], reference)).resource_changes;
  for (const key of ['a', 'b']) {
    const prefix = 'module.child[' + JSON.stringify(key) + '].terraform_data.';
    const change = changes.find((entry) => entry.address === prefix + 'new');
    assert.equal(change?.previous_address, prefix + 'old');
    assert.deepEqual(change?.change.actions, ['no-op']);
  }
  run(directory, ['apply', 'plan'], reference);
  assert.deepEqual(readIds(), original);
}

test('moves resources within each module instance', (t) => checkMove(t, false));
test('matches reference module moves', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => checkMove(t, true));
