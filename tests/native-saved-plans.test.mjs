import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { referenceProviderVersion } from './reference-provider-versions.mjs';
import { planBytes, planMessages, readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';
import { readNativeApplyPlan } from '../dist/operations/terraform-native-apply.js';

const reference = process.env.TERRAFORM_REFERENCE;
const providers = process.env.TERRAFORM_TEST_PROVIDER_DIR;
const privateProvider = process.env.TERRAFORM_TEST_PRIVATE_PROVIDER;
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const options = { skip: !reference };

function fixture(t, configuration) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-native-plan-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const configure = (source) => writeFileSync(join(directory, 'main.tf'), source);
  configure(configuration);
  const run = (args, native = false, expected = 0, extraEnv = {}) => {
    const result = spawnSync(native ? reference : process.execPath, native ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1', ...extraEnv },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };
  return { directory, configure, run };
}

const basic = `
variable "message" { type = string }
resource "terraform_data" "first" { input = var.message }
resource "terraform_data" "second" { input = terraform_data.first.output }
output "message" { value = terraform_data.second.output }
`;

test('apply Terraform-generated create, update, replace and destroy plans', options, (t) => {
  const { directory, run } = fixture(t, basic);
  run(['init'], true);
  run(['plan', '-var=message=one', '-out=create'], true);
  run(['apply', 'create']);
  const output = () => JSON.parse(run(['output', '-json'], true)).message.value;
  assert.equal(output(), 'one');
  run(['plan', '-var=message=two', '-out=update'], true);
  run(['apply', 'update']);
  assert.equal(output(), 'two');
  const before = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  run(['plan', '-var=message=two', '-replace=terraform_data.first', '-out=replace'], true);
  run(['apply', 'replace']);
  const after = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  const id = (state, name) => state.resources.find((resource) => resource.name === name).instances[0].attributes.id;
  assert.notEqual(id(before, 'first'), id(after, 'first'));
  assert.equal(output(), 'two');
  assert.match(run(['apply', 'replace'], false, 1), /stale|lineage|serial/i);
  run(['plan', '-destroy', '-var=message=two', '-out=destroy'], true);
  run(['apply', 'destroy']);
  assert.deepEqual(JSON.parse(run(['output', '-json'], true)), {});
});

test('apply uses the saved configuration and variables after local edits', options, (t) => {
  const { directory, configure, run } = fixture(t, basic);
  run(['init'], true);
  writeFileSync(join(directory, 'terraform.tfvars'), 'message = "original"\n');
  run(['plan', '-out=saved'], true);
  configure('this is invalid {');
  writeFileSync(join(directory, 'terraform.tfvars'), 'message = "changed"\n');
  assert.match(run(['apply', '-var=message=override', 'saved'], false, 1), /variable/i);
  assert.equal(existsSync(join(directory, 'terraform.tfstate')), false);
  run(['apply', 'saved']);
  configure(basic);
  assert.equal(JSON.parse(run(['output', '-json'], true)).message.value, 'original');
});

test('apply preserves indexed instances and create-before-destroy', options, (t) => {
  const { directory, run } = fixture(t, `
variable "names" { type = list(string) }
resource "terraform_data" "item" {
  for_each = toset(var.names)
  input = each.key
  lifecycle { create_before_destroy = true }
}
output "items" { value = { for key, item in terraform_data.item : key => item.output } }
`);
  run(['init'], true);
  run(['plan', '-var=names=["a","b"]', '-out=create'], true);
  run(['apply', 'create']);
  run(['plan', '-var=names=["a","b"]', '-replace=terraform_data.item["a"]', '-out=replace'], true);
  run(['apply', 'replace']);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(state.resources[0].instances.map((instance) => instance.index_key).sort(), ['a', 'b']);
  assert.deepEqual(JSON.parse(run(['output', '-json'], true)).items.value, { a: 'a', b: 'b' });
});

test('native plans use the saved local backend and workspace', options, (t) => {
  const { directory, configure, run } = fixture(t, `
terraform {
  backend "local" { path = "configured.tfstate" }
}
resource "terraform_data" "item" { input = "ready" }
output "value" { value = terraform_data.item.output }
`);
  run(['init'], true);
  run(['workspace', 'new', 'blue'], true);
  run(['plan', '-out=saved'], true);
  run(['workspace', 'select', 'default'], true);
  assert.match(run(['apply', 'saved'], false, 1), /workspace|backend|state/i);
  run(['workspace', 'select', 'blue'], true);
  configure('invalid {');
  run(['apply', 'saved']);
  assert.equal(existsSync(join(directory, 'terraform.tfstate.d/blue/terraform.tfstate')), true);
  assert.equal(existsSync(join(directory, 'configured.tfstate')), false);
});

test('applies native targeted plans without creating unrelated resources', options, (t) => {
  const { directory, run } = fixture(t, basic);
  run(['init'], true);
  run(['plan', '-var=message=one', '-target=terraform_data.first', '-out=targeted'], true);
  run(['apply', 'targeted']);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(state.resources.map((resource) => resource.name), ['first']);
  assert.deepEqual(state.outputs, {});
});

test('unsupported native functions are rejected before writing state', options, (t) => {
  const { directory, run } = fixture(t, 'resource "terraform_data" "item" { input = timestamp() }\n');
  run(['init'], true);
  run(['plan', '-out=saved'], true);
  assert.match(run(['apply', 'saved'], false, 1), /supported|features|configuration/i);
  assert.equal(existsSync(join(directory, 'terraform.tfstate')), false);
});

test('rejects impure functions inside saved templates before writing state', options, (t) => {
  const { directory, run } = fixture(t, 'resource "terraform_data" "item" { input = "value: ${file("payload.txt")}" }\n');
  writeFileSync(join(directory, 'payload.txt'), 'planned');
  run(['init'], true);
  run(['plan', '-out=saved'], true);
  writeFileSync(join(directory, 'payload.txt'), 'changed');
  assert.match(run(['apply', 'saved'], false, 1), /supported|features|configuration/i);
  assert.equal(existsSync(join(directory, 'terraform.tfstate')), false);
});

test('replays recorded provider changes and outputs', {
  skip: !reference || !providers || process.platform === 'win32',
}, (t) => {
  const { directory, run } = fixture(t, `
terraform {
  required_providers {
    local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" }
    random = { source = "hashicorp/random", version = "${referenceProviderVersion('random')}" }
  }
}
variable "content" { type = string }
provider "local" { alias = "alternate" }
resource "local_file" "item" {
  provider = local.alternate
  for_each = toset(["a", "b"])
  filename = format("managed-%s-%s.txt", each.key, var.content)
  content = var.content
  lifecycle { create_before_destroy = true }
}
resource "random_id" "item" { byte_length = 4 }
resource "terraform_data" "summary" { input = local_file.item["a"].content }
output "content" { value = terraform_data.summary.output }
`);
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['plan', '-var=content=one', '-out=create'], true);
  run(['apply', 'create']);
  assert.equal(readFileSync(join(directory, 'managed-a-one.txt'), 'utf8'), 'one');
  assert.equal(JSON.parse(run(['output', '-json'], true)).content.value, 'one');
  run(['plan', '-var=content=two', '-out=update'], true);
  run(['apply', 'update']);
  assert.equal(readFileSync(join(directory, 'managed-b-two.txt'), 'utf8'), 'two');
  assert.equal(JSON.parse(run(['output', '-json'], true)).content.value, 'two');
  run(['plan', '-var=content=two', '-replace=random_id.item', '-out=replace'], true);
  run(['apply', 'replace']);
  assert.equal(readFileSync(join(directory, 'managed-a-two.txt'), 'utf8'), 'two');
  run(['plan', '-var=content=two', '-out=noop'], true);
  run(['apply', 'noop']);
  run(['plan', '-destroy', '-var=content=two', '-out=destroy'], true);
  run(['apply', 'destroy']);
  assert.equal(existsSync(join(directory, 'managed-a-two.txt')), false);
  assert.deepEqual(JSON.parse(run(['output', '-json'], true)), {});
});

test('applies known output changes from a native plan', options, (t) => {
  const { run } = fixture(t, 'variable "value" { type = string }\noutput "value" { value = var.value }\n');
  run(['init'], true);
  run(['plan', '-var=value=first', '-out=first'], true);
  run(['apply', 'first']);
  assert.equal(JSON.parse(run(['output', '-json'], true)).value.value, 'first');
  run(['plan', '-var=value=second', '-out=second'], true);
  run(['apply', 'second']);
  assert.equal(JSON.parse(run(['output', '-json'], true)).value.value, 'second');
});

test('preserves opaque provider plan data', {
  skip: !reference || !privateProvider || process.platform === 'win32',
}, async (t) => {
  const { directory, run } = fixture(t, `
terraform {
  required_providers { example = { source = "acme/example", version = "1.0.0" } }
}
variable "name" { type = string }
resource "example_private" "item" { name = var.name }
output "id" { value = example_private.item.id }
`);
  const mirror = join(directory, 'mirror');
  const platform = process.platform + '_' + (process.arch === 'x64' ? 'amd64' : process.arch);
  const bin = join(mirror, 'registry.terraform.io/acme/example/1.0.0', platform);
  mkdirSync(bin, { recursive: true });
  const provider = join(bin, 'terraform-provider-example_v1.0.0');
  copyFileSync(privateProvider, provider);
  chmodSync(provider, 0o755);
  run(['init', '-plugin-dir=' + mirror], true);
  run(['plan', '-var=name=one', '-out=create'], true);
  run(['apply', 'create']);
  run(['plan', '-var=name=two', '-out=update'], true);
  const archive = await readTerraformPlanArchive(readFileSync(join(directory, 'update')));
  const resource = planMessages(archive.message, 3)[0];
  const saved = planBytes(resource, 10)[0];
  assert.ok(saved?.length);
  const { plan } = await readNativeApplyPlan(archive, directory);
  assert.equal(plan.provider_operations[0].planned_private, saved.toString('base64'));
  run(['apply', 'update']);
  assert.equal(JSON.parse(run(['output', '-json'], true)).id.value, 'id-two');
  run(['plan', '-var=name=two', '-detailed-exitcode'], true);
  run(['plan', '-var=name=three', '-replace=example_private.item', '-out=replace'], true);
  run(['apply', 'replace']);
  assert.equal(JSON.parse(run(['output', '-json'], true)).id.value, 'id-three');
  run(['plan', '-destroy', '-var=name=three', '-out=destroy'], true);
  run(['apply', 'destroy']);
});

test('replays known data and resolves deferred data during apply', {
  skip: !reference || !providers || process.platform === 'win32',
}, (t) => {
  const { directory, run } = fixture(t, `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
resource "terraform_data" "path" { input = "deferred.txt" }
data "local_file" "known" { filename = "known.txt" }
data "local_file" "deferred" { filename = terraform_data.path.output }
output "known" { value = data.local_file.known.content }
output "deferred" { value = data.local_file.deferred.content }
`);
  writeFileSync(join(directory, 'known.txt'), 'planned');
  writeFileSync(join(directory, 'deferred.txt'), 'before');
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['plan', '-out=saved'], true);
  writeFileSync(join(directory, 'known.txt'), 'changed');
  writeFileSync(join(directory, 'deferred.txt'), 'at apply');
  run(['apply', 'saved']);
  const outputs = JSON.parse(run(['output', '-json'], true));
  assert.equal(outputs.known.value, 'planned');
  assert.equal(outputs.deferred.value, 'at apply');
  run(['plan', '-out=next'], true);
  run(['apply', 'next']);
  assert.equal(JSON.parse(run(['output', '-json'], true)).known.value, 'changed');
  run(['plan', '-detailed-exitcode'], true);
  run(['plan', '-destroy', '-out=destroy'], true);
  run(['apply', 'destroy']);
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8')).resources, []);
});

test('persists and removes data-only state for native no-change plans', {
  skip: !reference || !providers || process.platform === 'win32',
}, (t) => {
  const { directory, configure, run } = fixture(t, `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
data "local_file" "known" { filename = "known.txt" }
`);
  writeFileSync(join(directory, 'known.txt'), 'planned');
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['plan', '-out=first'], true);
  writeFileSync(join(directory, 'known.txt'), 'changed');
  run(['apply', 'first']);
  const state = () => JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state().resources[0].instances[0].attributes.content, 'planned');
  configure(`terraform {\n  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }\n}\n`);
  run(['plan', '-out=remove'], true);
  run(['apply', 'remove']);
  assert.deepEqual(state().resources, []);
});

test('replays a saved remote state read', options, (t) => {
  const { directory, run } = fixture(t, `
data "terraform_remote_state" "upstream" {
  backend = "local"
  config = { path = "upstream/terraform.tfstate" }
}
resource "terraform_data" "path" { input = "upstream/terraform.tfstate" }
data "terraform_remote_state" "deferred" {
  backend = "local"
  config = { path = terraform_data.path.output }
}
output "value" { value = data.terraform_remote_state.upstream.outputs.value }
output "deferred" { value = data.terraform_remote_state.deferred.outputs.value }
`);
  const upstream = join(directory, 'upstream');
  mkdirSync(upstream);
  const source = (value) => writeFileSync(join(upstream, 'main.tf'), 'output "value" { value = "' + value + '" }\n');
  source('planned');
  run(['-chdir=upstream', 'init'], true);
  run(['-chdir=upstream', 'apply', '-auto-approve'], true);
  run(['init'], true);
  run(['plan', '-out=saved'], true);
  source('changed');
  run(['-chdir=upstream', 'apply', '-auto-approve'], true);
  run(['apply', 'saved']);
  const outputs = JSON.parse(run(['output', '-json'], true));
  assert.equal(outputs.value.value, 'planned');
  assert.equal(outputs.deferred.value, 'changed');
});

test('replays archived nested and indexed modules with inherited providers', {
  skip: !reference || !providers || process.platform === 'win32',
}, (t) => {
  const { directory, configure, run } = fixture(t, `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
provider "local" { alias = "primary" }
variable "message" { type = string }
module "child" {
  source = "./child"
  for_each = toset(["a", "b"])
  providers = { local = local.primary }
  name = each.key
  message = var.message
}
output "values" { value = { for key, child in module.child : key => child.value } }
`);
  mkdirSync(join(directory, 'child', 'nested'), { recursive: true });
  const childFile = join(directory, 'child', 'main.tf');
  const child = `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
variable "name" { type = string }
variable "message" { type = string }
resource "local_file" "file" {
  filename = "\${path.root}/\${var.name}.txt"
  content = var.message
}
data "local_file" "file" {
  filename = local_file.file.filename
  depends_on = [local_file.file]
}
module "nested" {
  source = "./nested"
  value = data.local_file.file.content
}
output "value" { value = "\${var.name}-\${module.nested.value}" }
`;
  writeFileSync(childFile, child);
  writeFileSync(join(directory, 'child', 'nested', 'main.tf'), `
variable "value" { type = string }
resource "terraform_data" "item" { input = var.value }
output "value" { value = terraform_data.item.output }
`);
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['plan', '-var=message=one', '-out=create'], true);
  const root = readFileSync(join(directory, 'main.tf'), 'utf8');
  configure('invalid {');
  writeFileSync(childFile, 'invalid {');
  run(['apply', 'create']);
  configure(root);
  writeFileSync(childFile, child);
  assert.deepEqual(JSON.parse(run(['output', '-json'], true)).values.value, { a: 'a-one', b: 'b-one' });
  run(['plan', '-var=message=two', '-out=update'], true);
  run(['apply', 'update']);
  assert.deepEqual(JSON.parse(run(['output', '-json'], true)).values.value, { a: 'a-two', b: 'b-two' });
  run(['plan', '-var=message=two', '-replace=module.child["a"].local_file.file', '-out=replace'], true);
  run(['apply', 'replace']);
  run(['plan', '-destroy', '-var=message=two', '-out=destroy'], true);
  run(['apply', 'destroy']);
  assert.deepEqual(JSON.parse(run(['output', '-json'], true)), {});
});

test('replays removal of indexed and deleted modules', {
  skip: !reference || !providers || process.platform === 'win32',
}, (t) => {
  const root = `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
variable "names" { type = set(string) }
module "child" {
  source = "./child"
  for_each = var.names
  name = each.key
}
output "names" { value = keys(module.child) }
`;
  const { directory, configure, run } = fixture(t, root);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child', 'main.tf'), `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
variable "name" { type = string }
resource "local_file" "file" {
  filename = "\${path.root}/\${var.name}.txt"
  content = var.name
}
resource "terraform_data" "item" { input = var.name }
`);
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['plan', '-var=names=["a","b"]', '-out=create'], true);
  run(['apply', 'create']);
  run(['plan', '-var=names=["b"]', '-out=shrink'], true);
  run(['apply', 'shrink']);
  assert.equal(existsSync(join(directory, 'a.txt')), false);
  assert.equal(existsSync(join(directory, 'b.txt')), true);
  configure(root.slice(0, root.indexOf('module "child"')));
  run(['plan', '-var=names=["b"]', '-out=remove'], true);
  run(['apply', 'remove']);
  assert.equal(existsSync(join(directory, 'b.txt')), false);
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8')).resources, []);
});

test('preserves typed module output collections in native plans', options, (t) => {
  const { directory, run } = fixture(t, `
module "counted" {
  source = "./child"
  count = 2
  name = count.index
}
module "keyed" {
  source = "./child"
  for_each = toset(["a", "b"])
  name = each.key
}
module "empty" {
  source = "./child"
  for_each = toset([])
  name = each.key
}
output "counted" { value = module.counted }
output "keyed" { value = module.keyed }
output "empty" { value = module.empty }
output "names" { value = keys(module.keyed) }
output "values" { value = values(module.keyed) }
`);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child', 'main.tf'), `
variable "name" { type = string }
output "name" {
  type = string
  value = var.name
}
`);
  run(['init'], true);
  run(['plan', '-out=saved'], true);
  const planned = JSON.parse(run(['show', '-json', 'saved'], true)).planned_values.outputs;
  run(['apply', 'saved']);
  const outputs = JSON.parse(run(['output', '-json'], true));
  for (const name of ['counted', 'keyed', 'empty', 'names', 'values']) {
    assert.deepEqual(outputs[name].type, planned[name].type, name);
    assert.deepEqual(outputs[name].value, planned[name].value, name);
  }
});

test('applies recorded drift before planned changes and persists drift alone', {
  skip: !reference || !providers || process.platform === 'win32',
}, (t) => {
  const base = `terraform {\n  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }\n}\n`;
  const { directory, configure, run } = fixture(t, base + `
resource "local_file" "item" {
  filename = "item.txt"
  content = "planned"
}
`);
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['apply', '-auto-approve'], true);
  const path = join(directory, 'item.txt');
  rmSync(path);
  run(['plan', '-out=recreate'], true);
  writeFileSync(path, 'external change after planning');
  run(['apply', 'recreate']);
  assert.equal(readFileSync(path, 'utf8'), 'planned');
  const before = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  rmSync(path);
  configure(base);
  run(['plan', '-out=drift-only'], true);
  run(['apply', 'drift-only']);
  const after = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(after.resources, []);
  assert.ok(after.serial > before.serial);
  assert.match(run(['apply', 'drift-only'], false, 1), /stale|serial|lineage/i);
});

test('applies refresh-only snapshots without rereading providers', {
  skip: !reference || !providers || process.platform === 'win32',
}, (t) => {
  const { directory, run } = fixture(t, `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
resource "local_file" "item" {
  filename = "item.txt"
  content = "planned"
}
data "local_file" "input" { filename = "input.txt" }
output "resource" { value = local_file.item.content }
output "data" { value = data.local_file.input.content }
`);
  const input = join(directory, 'input.txt');
  writeFileSync(input, 'first');
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['apply', '-auto-approve'], true);
  rmSync(join(directory, 'item.txt'));
  writeFileSync(input, 'second');
  run(['plan', '-refresh-only', '-out=refresh'], true);
  writeFileSync(input, 'third');
  run(['apply', 'refresh']);
  const outputs = JSON.parse(run(['output', '-json'], true));
  assert.equal(outputs.data.value, 'second');
  assert.equal(outputs.resource.value, null);
  assert.equal(outputs.resource.type, 'dynamic');
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(state.resources.map((resource) => resource.mode), ['data']);
  assert.equal(state.resources[0].instances[0].attributes.content, 'second');
  assert.equal(existsSync(join(directory, 'item.txt')), false);
  run(['plan', '-refresh-only', '-out=next'], true);
  writeFileSync(input, 'fourth');
  run(['apply', 'next']);
  assert.equal(JSON.parse(run(['output', '-json'], true)).data.value, 'third');
});

test('checks saved provider selections before applying', {
  skip: !reference || !providers || process.platform === 'win32',
}, (t) => {
  const { directory, run } = fixture(t, `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
resource "local_file" "item" {
  filename = "item.txt"
  content = "planned"
}
`);
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['plan', '-out=saved'], true);
  const lock = join(directory, '.terraform.lock.hcl');
  const original = readFileSync(lock, 'utf8');
  const modified = original.replace(/h1:[^"]+/, 'h1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=');
  assert.notEqual(modified, original);
  writeFileSync(lock, modified);
  assert.match(run(['apply', 'saved'], false, 1), /checksum|selection/i);
  assert.equal(existsSync(join(directory, 'terraform.tfstate')), false);
  assert.equal(existsSync(join(directory, 'item.txt')), false);
  writeFileSync(lock, original);
  run(['apply', 'saved']);
  assert.equal(readFileSync(join(directory, 'item.txt'), 'utf8'), 'planned');
});

test('refresh-only keeps unchanged managed resources when configuration changes', {
  skip: !reference || !providers || process.platform === 'win32',
}, (t) => {
  const configuration = `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
resource "local_file" "item" {
  filename = "item.txt"
  content = "original"
}
data "local_file" "input" { filename = "input.txt" }
output "resource" { value = local_file.item.content }
output "data" { value = data.local_file.input.content }
`;
  const { directory, configure, run } = fixture(t, configuration);
  const input = join(directory, 'input.txt');
  writeFileSync(input, 'first');
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['apply', '-auto-approve'], true);
  configure(configuration.replace('original', 'updated'));
  writeFileSync(input, 'second');
  run(['plan', '-refresh-only', '-out=refresh'], true);
  writeFileSync(input, 'third');
  run(['apply', 'refresh']);
  const outputs = JSON.parse(run(['output', '-json'], true));
  assert.equal(outputs.resource.value, 'original');
  assert.equal(outputs.data.value, 'second');
  assert.equal(readFileSync(join(directory, 'item.txt'), 'utf8'), 'original');
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.resources.find((resource) => resource.mode === 'managed').instances[0].attributes.content, 'original');
});

test('replays check assertions in root and indexed modules', options, (t) => {
  const { directory, run } = fixture(t, `
variable "ok" { default = false }
resource "terraform_data" "item" { input = "hello" }
check "health" {
  assert {
    condition = var.ok
    error_message = "Unhealthy."
  }
  assert {
    condition = terraform_data.item.output == "different"
    error_message = "Unexpected."
  }
}
module "child" {
  source = "./child"
  for_each = toset(["a", "b"])
  value = each.key
}
module "empty" {
  source = "./child"
  count = 0
  value = "a"
}
`);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child', 'main.tf'), `
variable "value" { type = string }
check "healthy" {
  assert {
    condition = var.value == "a"
    error_message = "Unhealthy child."
  }
}
`);
  run(['init'], true);
  run(['plan', '-out=create'], true);
  const planned = JSON.parse(run(['show', '-json', 'create'], true)).checks;
  const applied = run(['apply', 'create']);
  assert.match(applied, /Unhealthy\./);
  assert.match(applied, /Unexpected\./);
  const checks = JSON.parse(run(['show', '-json'], true)).checks;
  assert.equal(checks.find((item) => item.address.to_display === 'check.health').status, 'fail');
  assert.deepEqual(checks.find((item) => item.address.to_display === 'module.child.check.healthy'),
    planned.find((item) => item.address.to_display === 'module.child.check.healthy'));
  run(['plan', '-var=ok=true', '-out=next'], true);
  run(['apply', 'next']);
  run(['plan', '-destroy', '-out=destroy'], true);
  run(['apply', 'destroy']);
});

test('applies check-only native plans with no resource changes', options, (t) => {
  const { directory, run } = fixture(t, `
variable "ok" { default = false }
check "health" {
  assert {
    condition = var.ok
    error_message = "Unhealthy."
  }
}
`);
  run(['init'], true);
  run(['plan', '-out=first'], true);
  run(['apply', 'first']);
  run(['plan', '-var=ok=true', '-out=next'], true);
  run(['apply', 'next']);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.check_results[0].status, 'pass');
});

test('rereads check-scoped data and reports its current result', {
  skip: !reference || !providers || process.platform === 'win32',
}, (t) => {
  const { directory, run } = fixture(t, `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
check "health" {
  data "local_file" "input" { filename = "input.txt" }
  assert {
    condition = data.local_file.input.content == "good"
    error_message = "Bad input."
  }
}
`);
  const input = join(directory, 'input.txt');
  writeFileSync(input, 'good');
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['plan', '-out=known'], true);
  writeFileSync(input, 'bad');
  assert.match(run(['apply', 'known']), /Bad input\./);
  let state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.resources[0].instances[0].attributes.content, 'bad');
  assert.equal(state.check_results[0].status, 'fail');
  rmSync(input);
  run(['plan', '-out=missing'], true);
  writeFileSync(input, 'good');
  run(['apply', 'missing']);
  state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.resources[0].instances[0].attributes.content, 'good');
  assert.equal(state.check_results[0].status, 'pass');
  run(['plan', '-out=read-failure'], true);
  rmSync(input);
  assert.match(run(['apply', 'read-failure']), /Read local file data source error/);
  state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.check_results[0].status, 'fail');
});

test('evaluates check-scoped data after its dependencies', {
  skip: !reference || !providers || process.platform === 'win32',
}, (t) => {
  const { directory, run } = fixture(t, `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
resource "terraform_data" "file" { input = "input.txt" }
check "health" {
  data "local_file" "input" { filename = terraform_data.file.output }
  assert {
    condition = data.local_file.input.content == "good"
    error_message = "Bad input."
  }
}
`);
  writeFileSync(join(directory, 'input.txt'), 'good');
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['plan', '-out=saved'], true);
  run(['apply', 'saved']);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.check_results[0].status, 'pass');
  assert.equal(state.resources.find((resource) => resource.mode === 'data').instances[0].attributes.content, 'good');
});

test('replays lifecycle and output conditions with indexed modules', options, (t) => {
  const { directory, configure, run } = fixture(t, `
resource "terraform_data" "item" {
  count = 2
  input = count.index
  lifecycle {
    precondition {
      condition = length(var.names) == 2
      error_message = "Bad names."
    }
    postcondition {
      condition = self.output == count.index
      error_message = "Bad output."
    }
  }
}
variable "names" { default = ["a", "b"] }
module "child" {
  source = "./child"
  for_each = toset(var.names)
  name = each.key
}
output "items" {
  value = terraform_data.item[*].output
  precondition {
    condition = length(terraform_data.item) == 2
    error_message = "Bad length."
  }
}
`);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child', 'main.tf'), `
variable "name" { type = string }
resource "terraform_data" "item" {
  input = var.name
  lifecycle {
    postcondition {
      condition = self.output == var.name
      error_message = "Bad child output."
    }
  }
}
output "name" {
  value = terraform_data.item.output
  precondition {
    condition = terraform_data.item.output == var.name
    error_message = "Bad child name."
  }
}
`);
  run(['init'], true);
  run(['plan', '-out=create'], true);
  run(['apply', 'create']);
  const state = () => JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state().check_results.length, 4);
  assert.ok(state().check_results.every((group) => group.status === 'pass'
    && group.objects.every((object) => object.status === 'pass')));
  run(['plan', '-out=noop'], true);
  run(['apply', 'noop']);
  run(['plan', '-destroy', '-out=destroy'], true);
  run(['apply', 'destroy']);
  assert.deepEqual(state().resources, []);
  assert.ok(state().check_results.every((group) => group.status === 'unknown'));
  configure('');
  run(['plan', '-out=removed'], true);
  run(['apply', 'removed']);
  assert.equal(state().check_results, undefined);
});

test('persists failed and pending lifecycle conditions during saved apply', options, (t) => {
  const { directory, run } = fixture(t, `
resource "terraform_data" "first" {
  input = "bad"
  lifecycle {
    postcondition {
      condition = self.output == "good"
      error_message = "Wrong."
    }
  }
}
resource "terraform_data" "second" {
  input = terraform_data.first.output
  lifecycle {
    precondition {
      condition = terraform_data.first.output == "good"
      error_message = "Blocked."
    }
  }
}
output "result" {
  value = terraform_data.second.output
  precondition {
    condition = terraform_data.second.output == "good"
    error_message = "Output blocked."
  }
}
`);
  run(['init'], true);
  run(['plan', '-out=saved'], true);
  assert.match(run(['apply', 'saved'], false, 1), /Wrong\./);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  const checks = new Map(state.check_results.map((group) => [group.config_addr, group]));
  assert.equal(checks.get('terraform_data.first').status, 'fail');
  assert.deepEqual(checks.get('terraform_data.first').objects[0].failure_messages, ['Wrong.']);
  assert.equal(checks.get('terraform_data.second').status, 'unknown');
  assert.equal(checks.get('output.result').status, 'unknown');
  assert.deepEqual(state.resources.map((resource) => resource.name), ['first']);
});

test('replays provider resource and data source conditions', {
  skip: !reference || !providers || process.platform === 'win32',
}, (t) => {
  const { directory, run } = fixture(t, `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
resource "local_file" "item" {
  filename = "item.txt"
  content = "ready"
  lifecycle {
    postcondition {
      condition = length(self.id) > 0
      error_message = "Missing file ID."
    }
  }
}
data "local_file" "item" {
  filename = local_file.item.filename
  depends_on = [local_file.item]
  lifecycle {
    postcondition {
      condition = self.content == local_file.item.content
      error_message = "Unexpected file content."
    }
  }
}
output "content" { value = data.local_file.item.content }
`);
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['plan', '-out=create'], true);
  run(['apply', 'create']);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.outputs.content.value, 'ready');
  assert.equal(state.check_results.length, 2);
  assert.ok(state.check_results.every((group) => group.status === 'pass'));
  run(['plan', '-out=noop'], true);
  run(['apply', 'noop']);
});

test('replays variable validations when module inputs become known', options, (t) => {
  const { directory, run } = fixture(t, `
variable "prefix" {
  default = "ready"
  validation {
    condition = length(var.prefix) > 0
    error_message = "Prefix required."
  }
}
resource "terraform_data" "item" { input = var.prefix }
module "child" {
  source = "./child"
  name = terraform_data.item.output
}
output "name" { value = module.child.name }
`);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child', 'main.tf'), `
variable "name" {
  type = string
  validation {
    condition = var.name == "ready"
    error_message = "Name must be ready."
  }
}
output "name" { value = var.name }
`);
  run(['init'], true);
  run(['plan', '-out=create'], true);
  run(['apply', 'create']);
  let state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.outputs.name.value, 'ready');
  assert.ok(state.check_results.filter((group) => group.object_kind === 'var')
    .every((group) => group.status === 'pass'));
  run(['plan', '-var=prefix=wrong', '-out=invalid'], true);
  assert.match(run(['apply', 'invalid'], false, 1), /Name must be ready/);
  state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.check_results.find((group) => group.config_addr === 'module.child.var.name').status, 'fail');
});

test('persists failed child output preconditions', options, (t) => {
  const { directory, run } = fixture(t, `
module "child" { source = "./child" }
output "result" { value = module.child.result }
`);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child', 'main.tf'), `
resource "terraform_data" "item" { input = "bad" }
output "result" {
  value = terraform_data.item.output
  precondition {
    condition = terraform_data.item.output == "good"
    error_message = "Output is blocked."
  }
}
`);
  run(['init'], true);
  run(['plan', '-out=saved'], true);
  assert.match(run(['apply', 'saved'], false, 1), /Output is blocked/);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  const check = state.check_results.find((group) => group.config_addr === 'module.child.output.result');
  assert.equal(check.status, 'fail');
  assert.deepEqual(check.objects[0].failure_messages, ['Output is blocked.']);
});

test('replays replacement triggers for indexed instances', options, (t) => {
  const { directory, run } = fixture(t, `
variable "value" { default = "old" }
resource "terraform_data" "source" {
  for_each = toset(["a", "b"])
  input = each.key == "a" ? var.value : "stable"
}
resource "terraform_data" "target" {
  for_each = toset(["a", "b"])
  input = each.key
  lifecycle { replace_triggered_by = [terraform_data.source[each.key].input] }
}
`);
  run(['init'], true);
  run(['plan', '-out=create'], true);
  run(['apply', 'create']);
  const ids = () => {
    const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
    const target = state.resources.find((resource) => resource.name === 'target');
    return Object.fromEntries(target.instances.map((instance) => [instance.index_key, instance.attributes.id]));
  };
  const before = ids();
  run(['plan', '-var=value=new', '-out=update'], true);
  run(['apply', 'update']);
  const after = ids();
  assert.notEqual(after.a, before.a);
  assert.equal(after.b, before.b);
});

test('replays provisioners from the saved configuration', {
  skip: !reference || process.platform === 'win32',
}, (t) => {
  const { directory, configure, run } = fixture(t, `
resource "terraform_data" "item" {
  input = "ready"
  provisioner "local-exec" { command = "printf create >> marker.txt" }
  provisioner "local-exec" {
    when = destroy
    command = "printf destroy >> marker.txt"
  }
}
`);
  run(['init'], true);
  run(['plan', '-out=create'], true);
  const original = readFileSync(join(directory, 'main.tf'), 'utf8');
  configure('invalid {');
  run(['apply', 'create']);
  assert.equal(readFileSync(join(directory, 'marker.txt'), 'utf8'), 'create');
  configure(original);
  run(['plan', '-destroy', '-out=destroy'], true);
  run(['apply', 'destroy']);
  assert.equal(readFileSync(join(directory, 'marker.txt'), 'utf8'), 'createdestroy');
});

test('replays terraform_data store values and sensitivity', options, (t) => {
  const { directory, run } = fixture(t, `
variable "value" { default = "one" }
resource "terraform_data" "item" {
  store {
    input = var.value
    sensitive = true
  }
}
output "value" {
  value = terraform_data.item.store.sensitive_output
  sensitive = true
}
`);
  run(['init'], true);
  run(['plan', '-out=create'], true);
  run(['apply', 'create']);
  assert.equal(JSON.parse(run(['output', '-json'], true)).value.value, 'one');
  run(['plan', '-var=value=two', '-out=update'], true);
  run(['apply', 'update']);
  const output = JSON.parse(run(['output', '-json'], true)).value;
  assert.equal(output.value, 'two');
  assert.equal(output.sensitive, true);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.ok(state.resources[0].instances[0].sensitive_attributes.length > 0);
});

test('applies recorded resource moves and implied count moves', options, (t) => {
  const { directory, configure, run } = fixture(t, `
resource "terraform_data" "old" { input = "ready" }
resource "terraform_data" "counted" { input = "counted" }
`);
  run(['init'], true);
  run(['apply', '-auto-approve'], true);
  const ids = () => {
    const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
    return Object.fromEntries(state.resources.map((resource) =>
      [resource.name, resource.instances.map((instance) => instance.attributes.id)]));
  };
  const before = ids();
  configure(`
resource "terraform_data" "new" { input = "updated" }
resource "terraform_data" "counted" {
  count = 1
  input = "counted"
}
moved {
  from = terraform_data.old
  to = terraform_data.new
}
`);
  run(['plan', '-out=moved'], true);
  run(['apply', 'moved']);
  const after = ids();
  assert.deepEqual(after.new, before.old);
  assert.deepEqual(after.counted, before.counted);
  assert.equal(after.old, undefined);
  assert.match(run(['apply', 'moved'], false, 1), /stale|serial|lineage/i);
});

test('applies native module moves with provider resources', {
  skip: !reference || !providers || process.platform === 'win32',
}, (t) => {
  const base = `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
`;
  const { directory, configure, run } = fixture(t, base + `
module "old" {
  source = "./child"
  for_each = toset(["a", "b"])
  name = each.key
}
`);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child', 'main.tf'), `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "${referenceProviderVersion('local')}" } }
}
variable "name" { type = string }
resource "local_file" "item" {
  filename = "\${path.root}/\${var.name}.txt"
  content = var.name
}
`);
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['apply', '-auto-approve'], true);
  const before = ['a', 'b'].map((name) => readFileSync(join(directory, name + '.txt'), 'utf8'));
  configure(base + `
module "new" {
  source = "./child"
  for_each = toset(["a", "b"])
  name = each.key
}
moved {
  from = module.old
  to = module.new
}
`);
  run(['init', '-plugin-dir=' + join(providers, '.terraform/providers')], true);
  run(['plan', '-out=moved'], true);
  run(['apply', 'moved']);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.ok(state.resources.every((resource) => resource.module.startsWith('module.new[')));
  assert.deepEqual(['a', 'b'].map((name) => readFileSync(join(directory, name + '.txt'), 'utf8')), before);
});
