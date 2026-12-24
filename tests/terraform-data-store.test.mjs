import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readDynamicAttribute, writeFields } from '../dist/state/terraform-data.js';
import { parseHclJson } from '../dist/hcl/json.js';
import { readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';
import { stringType, unknownValue } from '../dist/runtime/value.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-store-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const resources = {
    plain: 'input = var.value',
    secret: 'input = var.value\n sensitive = true',
    flip: 'input = var.value\n sensitive = var.flag',
    versioned: 'input = var.value\n version = var.revision',
    force: 'input = var.value\n replace = true',
    nothing: 'input = null\n version = var.revision\n replace = true',
    marked: 'input = sensitive(var.value)',
    nullable: 'input = var.value\n sensitive = null\n replace = null',
    complex: 'input = { public = var.value, private = sensitive("hidden") }',
  };
  writeFileSync(join(directory, 'main.tf'), `
variable "value" { default = "one" }
variable "revision" { default = "one" }
variable "flag" { default = false }
${Object.entries(resources).map(([name, body]) =>
    `resource "terraform_data" "${name}" {\n store {\n ${body}\n }\n}\n`).join('')}
output "plain" { value = terraform_data.marked.store.output }
`);
  return directory;
}

function run(directory, args, executable) {
  const result = spawnSync(executable ?? process.execPath, executable ? args : [cli, ...args], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

function plan(directory, args, executable) {
  run(directory, ['plan', '-out=plan', ...args], executable);
  return JSON.parse(run(directory, ['show', '-json', 'plan'], executable)).resource_changes.map((resource) => {
    const change = resource.change;
    if (change.before) delete change.before.id;
    if (change.after) delete change.after.id;
    return { address: resource.address, reason: resource.action_reason, change };
  });
}

test('store writes stay unknown in plans and retain sensitivity in state', (t) => {
  const directory = fixture(t);
  run(directory, ['init']);
  let changes = new Map(plan(directory, []).map((resource) => [resource.address, resource]));
  const secret = changes.get('terraform_data.secret').change;
  assert.equal(secret.after.store.input, null);
  assert.equal(secret.after.store.sensitive_output, undefined);
  assert.equal(secret.after_unknown.store.sensitive_output, true);
  assert.equal(secret.after_sensitive.store.sensitive_output, true);
  run(directory, ['apply', '-auto-approve']);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.outputs.plain.sensitive, false);
  const marked = state.resources.find((resource) => resource.name === 'marked').instances[0];
  assert.equal(marked.attributes.store.input, null);
  assert.deepEqual(marked.sensitive_attributes.map((path) => path.map((step) => step.value)), [
    ['store', 'input'], ['store', 'sensitive_output'],
  ]);
  changes = new Map(plan(directory, ['-var=value=two']).map((resource) => [resource.address, resource]));
  assert.equal(changes.get('terraform_data.plain').change.after_unknown.store.output, true);
  assert.deepEqual(changes.get('terraform_data.force').change.actions, ['delete', 'create']);
  assert.deepEqual(changes.get('terraform_data.force').change.replace_paths, [['store', 'input']]);
  assert.deepEqual(changes.get('terraform_data.versioned').change.actions, ['no-op']);
  changes = new Map(plan(directory, ['-var=revision=two']).map((resource) => [resource.address, resource]));
  assert.deepEqual(changes.get('terraform_data.nothing').change.actions, ['update']);
  assert.equal(changes.get('terraform_data.nothing').change.after_unknown.store, undefined);
  run(directory, ['apply', 'plan']);
  run(directory, ['plan', '-detailed-exitcode', '-var=revision=two']);
  if (reference) run(directory, ['plan', '-detailed-exitcode', '-var=revision=two'], reference);
});

test('reads older untyped dynamic state attributes after invalid type metadata', () => {
  const parsed = parseHclJson('{"type":"not-a-terraform-type","value":"legacy"}');
  assert.deepEqual(parsed.diagnostics, []);
  const value = readDynamicAttribute(parsed.value);
  assert.equal(value.state, 'known');
  assert.equal(value.type.kind, 'object');
});

test('writes unknown dynamic terraform data fields as null', () => {
  assert.equal(writeFields(new Map([['input', unknownValue(stringType)]]), new Set(['input']), false), '{"input":null}');
});

test('store plans match Terraform for updates, replacements and sensitivity changes', { skip: !reference }, (t) => {
  const results = [undefined, reference].map((executable) => {
    const directory = fixture(t);
    run(directory, ['init'], executable);
    const plans = [[], ['-var=value=two'], ['-var=revision=two'], ['-var=flag=true'],
      ['-var=value=two', '-var=revision=two']].map((args, index) => {
      const result = plan(directory, args, executable);
      if (index === 0) run(directory, ['apply', '-auto-approve'], executable);
      return result;
    });
    return plans;
  });
  assert.deepEqual(results[0], results[1]);
});

test('write-only store inputs can be ephemeral and are supplied again for apply', async (t) => {
  const check = async (executable) => {
    const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-ephemeral-store-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    writeFileSync(join(directory, 'main.tf'), `
variable "secret" {
  type = string
  sensitive = true
  ephemeral = true
}
variable "revision" { default = 1 }
resource "terraform_data" "example" {
  store {
    input = { token = var.secret, scope = "service" }
    sensitive = true
    version = var.revision
  }
}
output "stored" {
  value = terraform_data.example.store.sensitive_output
  sensitive = true
}
`);
    run(directory, ['init'], executable);
    const create = plan(directory, ['-var=secret=plan-secret'], executable)[0].change;
    assert.equal(create.after_unknown.store.sensitive_output, true);
    if (!executable) {
      const archive = await readTerraformPlanArchive(readFileSync(join(directory, 'plan')));
      for (const contents of archive.files.values()) assert.ok(!contents.includes(Buffer.from('plan-secret')));
      const document = JSON.parse(archive.files.get('terraform-ts/plan.json').toString('utf8')).plan;
      for (const value of [
        document.variable_values,
        document.execution_scope,
        ...document.terraform_data_operations.flatMap((operation) => [operation.resource_scope, operation.planned_value]),
      ]) {
        if (value) assert.ok(!Buffer.from(value, 'base64').includes(Buffer.from('plan-secret')));
      }
    }
    run(directory, ['apply', '-var=secret=apply-secret', 'plan'], executable);
    const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
    assert.deepEqual(state.outputs.stored.value, { token: 'apply-secret', scope: 'service' });
    assert.equal(state.outputs.stored.sensitive, true);
    assert.deepEqual(plan(directory, ['-var=secret=other-secret'], executable)[0].change.actions, ['no-op']);
    const update = plan(directory, ['-var=secret=other-secret', '-var=revision=2'], executable)[0].change;
    assert.deepEqual(update.actions, ['update']);
    assert.equal(update.after_unknown.store.sensitive_output, true);
    run(directory, ['apply', '-var=secret=updated-secret', 'plan'], executable);
    return JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8')).outputs.stored.value;
  };
  assert.deepEqual(await check(), { token: 'updated-secret', scope: 'service' });
  if (reference) assert.deepEqual(await check(reference), { token: 'updated-secret', scope: 'service' });
});

test('store receives ephemeral provider results during apply', {
  skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR || process.platform === 'win32',
}, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-ephemeral-provider-store-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  mkdirSync(join(directory, '.terraform'));
  symlinkSync(join(installed, '.terraform', 'providers'), join(directory, '.terraform', 'providers'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  writeFileSync(join(directory, 'main.tf'), `
terraform {
  required_providers { random = { source = "hashicorp/random" } }
}
ephemeral "random_password" "secret" { length = 16 }
resource "terraform_data" "example" {
  store {
    input = ephemeral.random_password.secret.result
    sensitive = true
  }
}
output "stored" {
  value = terraform_data.example.store.sensitive_output
  sensitive = true
}
`);
  run(directory, ['init']);
  run(directory, ['plan', '-out=plan']);
  run(directory, ['apply', 'plan']);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.outputs.stored.value.length, 16);
  assert.equal(state.outputs.stored.sensitive, true);
  assert.equal(state.resources[0].instances[0].attributes.store.input, null);
});
