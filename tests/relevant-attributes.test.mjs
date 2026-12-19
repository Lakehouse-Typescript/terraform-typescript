import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'terraform-ts-relevant-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function run(path, args, executable) {
  const result = spawnSync(executable ?? process.execPath, executable ? args : [cli, ...args], {
    cwd: path, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

function attributes(path, args, executable) {
  run(path, ['plan', '-out=plan', ...args], executable);
  const plan = JSON.parse(run(path, ['show', '-json', 'plan'], executable));
  return (plan.relevant_attributes ?? []).map((entry) => JSON.stringify(entry)).sort();
}

test('relevant attributes follow resources through locals and retain instance paths', (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'main.tf'), `
variable "value" { default = "one" }
resource "terraform_data" "source" {
  count = 2
  input = var.value
}
locals { selected = terraform_data.source[1].output }
resource "terraform_data" "target" {
  input = [local.selected, terraform_data.source[0].id]
}
output "result" { value = terraform_data.target.id }
`);
  run(path, ['init']);
  const expected = [
    { resource: 'terraform_data.source[1]', attribute: ['output'] },
    { resource: 'terraform_data.source[0]', attribute: ['id'] },
    { resource: 'terraform_data.target', attribute: ['id'] },
  ].map((entry) => JSON.stringify(entry)).sort();
  assert.deepEqual(attributes(path, []), expected);
  run(path, ['apply', '-auto-approve']);
  assert.deepEqual(attributes(path, []), []);
  if (reference) {
    for (const args of [[], ['-var=value=two'], ['-destroy'], ['-refresh-only'], ['-target=terraform_data.source']]) {
      assert.deepEqual(attributes(path, args), attributes(path, args, reference), args.join(' '));
    }
  }
});

test('relevant attributes follow module outputs and inputs', { skip: !reference }, (t) => {
  const path = directory(t);
  mkdirSync(join(path, 'child'));
  writeFileSync(join(path, 'main.tf'), `
resource "terraform_data" "source" { input = "value" }
module "child" {
  source = "./child"
  for_each = toset(["a", "b"])
  value = terraform_data.source.output
}
resource "terraform_data" "target" { input = module.child["a"].value }
output "children" { value = module.child }
`);
  writeFileSync(join(path, 'child', 'main.tf'), `
variable "value" {}
resource "terraform_data" "item" { input = var.value }
output "value" { value = terraform_data.item.id }
`);
  run(path, ['init']);
  run(path, ['init'], reference);
  assert.deepEqual(attributes(path, []), attributes(path, [], reference));
  run(path, ['apply', '-auto-approve']);
  assert.deepEqual(attributes(path, []), attributes(path, [], reference));
});

test('relevant attributes use provider schemas', {
  skip: !reference || !process.env.TERRAFORM_TEST_PROVIDER_DIR || process.platform === 'win32',
}, (t) => {
  const path = directory(t);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  mkdirSync(join(path, '.terraform'));
  symlinkSync(join(installed, '.terraform', 'providers'), join(path, '.terraform', 'providers'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(path, '.terraform.lock.hcl'));
  writeFileSync(join(path, 'main.tf'), `
terraform {
  required_providers { random = { source = "hashicorp/random" } }
}
variable "value" { default = "one" }
resource "random_id" "source" { byte_length = 4 }
resource "terraform_data" "target" {
  input = [random_id.source.hex, random_id.source.b64_url]
}
output "hex" { value = join("-", [random_id.source.hex, var.value]) }
`);
  run(path, ['init']);
  assert.deepEqual(attributes(path, []), attributes(path, [], reference));
  run(path, ['apply', '-auto-approve']);
  assert.deepEqual(attributes(path, ['-var=value=two']), attributes(path, ['-var=value=two'], reference));
});
