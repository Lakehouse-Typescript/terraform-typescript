import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function run(directory, args, reference) {
  const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath, reference ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

function checkRemovals(t, reference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-module-removed-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'child'));
  const root = join(directory, 'main.tf');
  const child = join(directory, 'child/main.tf');
  const moduleBlock = `
module "child" {
  source   = "./child"
  for_each = toset(["a", "b"])
  key      = each.key
}
`;
  writeFileSync(root, moduleBlock + 'resource "terraform_data" "root" { input = "root" }\n'
    + 'resource "terraform_data" "root_destroy" { input = "root" }\n');
  writeFileSync(child, `
variable "key" { type = string }
resource "terraform_data" "keep" { input = var.key }
resource "terraform_data" "remove" { input = var.key }
`);
  run(directory, ['init', '-input=false'], reference);
  run(directory, ['apply', '-auto-approve'], reference);
  writeFileSync(root, moduleBlock + `
removed {
  from = terraform_data.root
  lifecycle { destroy = false }
}
removed {
  from = terraform_data.root_destroy
  provisioner "local-exec" {
    when    = destroy
    command = "echo \${self.input} >> root-destroyed.txt"
  }
}
`);
  writeFileSync(child, `
variable "key" { type = string }
removed {
  from = terraform_data.keep
  lifecycle { destroy = false }
}
removed {
  from = terraform_data.remove
  provisioner "local-exec" {
    when    = destroy
    command = "echo \${self.input} >> child-destroyed.txt"
  }
}
`);
  run(directory, ['plan', '-out=plan'], reference);
  const changes = JSON.parse(run(directory, ['show', '-json', 'plan'], reference)).resource_changes;
  const actions = new Map(changes.map((change) => [change.address, change.change.actions]));
  assert.deepEqual(actions.get('terraform_data.root'), ['forget']);
  assert.deepEqual(actions.get('terraform_data.root_destroy'), ['delete']);
  for (const key of ['a', 'b']) {
    const prefix = `module.child["${key}"].terraform_data.`;
    assert.deepEqual(actions.get(prefix + 'keep'), ['forget']);
    assert.deepEqual(actions.get(prefix + 'remove'), ['delete']);
  }
  run(directory, ['apply', 'plan'], reference);
  assert.equal(readFileSync(join(directory, 'root-destroyed.txt'), 'utf8').trim(), 'root');
  assert.equal(existsSync(join(directory, 'child-destroyed.txt')), false);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.resources.length, 0);
  run(directory, ['plan', '-out=next'], reference);
  assert.ok(!(JSON.parse(run(directory, ['show', '-json', 'next'], reference)).resource_changes ?? []).length);
}

test('removes resources within each module instance', (t) => checkRemovals(t, false));
test('child removals match Terraform', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => checkRemovals(t, true));
