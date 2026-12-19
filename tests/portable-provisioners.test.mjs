import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { isTerraformPlanArchive, readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';

const reference = process.env.TERRAFORM_REFERENCE;
const providers = process.env.TERRAFORM_TEST_PROVIDER_DIR;
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const options = { skip: !reference || process.platform === 'win32' };

const configuration = `
variable "value" { default = "one" }
resource "terraform_data" "item" {
  input = var.value
  triggers_replace = var.value
  provisioner "local-exec" {
    command = "printf 'create:%s|' '\${self.input}' >> marker.txt"
    interpreter = ["sh", "-c"]
  }
  provisioner "local-exec" {
    when = destroy
    command = "printf 'destroy:%s|' '\${self.input}' >> marker.txt"
  }
}
`;

function fixture(t, source = configuration, withProvider = false) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-portable-provisioners-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  if (withProvider) {
    mkdirSync(join(directory, '.terraform'));
    symlinkSync(join(providers, '.terraform/providers'), join(directory, '.terraform/providers'), 'dir');
    copyFileSync(join(providers, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  }
  const configure = (value) => writeFileSync(join(directory, 'main.tf'), value);
  configure(source);
  const run = (args, native = false, expected = 0) => {
    const result = spawnSync(native ? reference : process.execPath, native ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return result.stdout + (expected ? result.stderr : '');
  };
  const archive = async (name) => {
    const bytes = readFileSync(join(directory, name));
    assert.equal(isTerraformPlanArchive(bytes), true);
    return readTerraformPlanArchive(bytes);
  };
  const marker = () => readFileSync(join(directory, 'marker.txt'), 'utf8');
  return { directory, configure, run, archive, marker };
}

for (const nativePlan of [false, true]) {
  test('exchanges provisioner create, replace and destroy plans from ' + (nativePlan ? 'Terraform' : 'TypeScript'), options, async (t) => {
    const { directory, configure, run, archive, marker } = fixture(t);
    run(['init', '-input=false'], true);
    run(['plan', '-out=create'], nativePlan);
    await archive('create');
    assert.equal(existsSync(join(directory, 'marker.txt')), false);
    configure('invalid {');
    run(['apply', 'create'], !nativePlan);
    assert.equal(marker(), 'create:one|');
    configure(configuration);
    run(['plan', '-var=value=two', '-out=replace'], nativePlan);
    await archive('replace');
    run(['apply', 'replace'], !nativePlan);
    assert.equal(marker(), 'create:one|destroy:one|create:two|');
    run(['plan', '-destroy', '-var=value=two', '-out=destroy'], nativePlan);
    await archive('destroy');
    run(['apply', 'destroy'], !nativePlan);
    assert.equal(marker(), 'create:one|destroy:one|create:two|destroy:two|');
  });
}

for (const nativeRecovery of [false, true]) {
test('preserves taint after a provisioner fails with ' + (nativeRecovery ? 'Terraform' : 'TypeScript') + ' recovery', options, async (t) => {
  const source = `
variable "fail" { default = true }
resource "terraform_data" "item" {
  input = "ready"
  provisioner "local-exec" {
    command = var.fail ? "exit 7" : "printf recovered >> marker.txt"
  }
}
`;
  const { directory, run, archive, marker } = fixture(t, source);
  run(['init', '-input=false'], true);
  run(['plan', '-out=fail']);
  await archive('fail');
  run(['apply', 'fail'], true, 1);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.resources[0].instances[0].status, 'tainted');
  run(['plan', '-var=fail=false', '-out=recover'], nativeRecovery);
  await archive('recover');
  run(['apply', 'recover'], !nativeRecovery);
  assert.equal(marker(), 'recovered');
});
}

test('preserves provider resource provisioners', { skip: options.skip || !providers }, async (t) => {
  const source = `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "~> 2.5" } }
}
resource "local_file" "item" {
  filename = "created.txt"
  content = "ready"
  provisioner "local-exec" { command = "printf create >> marker.txt" }
  provisioner "local-exec" {
    when = destroy
    command = "printf destroy >> marker.txt"
  }
}
`;
  const { directory, run, archive, marker } = fixture(t, source, true);
  run(['init', '-input=false'], true);
  run(['plan', '-out=create']);
  await archive('create');
  run(['apply', 'create'], true);
  assert.equal(readFileSync(join(directory, 'created.txt'), 'utf8'), 'ready');
  assert.equal(marker(), 'create');
  run(['plan', '-destroy', '-out=destroy']);
  await archive('destroy');
  run(['apply', 'destroy'], true);
  assert.equal(marker(), 'createdestroy');
});

for (const nativeRecovery of [false, true]) {
  test('recovers tainted provider resources with ' + (nativeRecovery ? 'Terraform' : 'TypeScript') + ' plans',
    { skip: options.skip || !providers }, async (t) => {
      const source = `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "~> 2.5" } }
}
variable "fail" { default = true }
resource "local_file" "item" {
  filename = "created.txt"
  content = "ready"
  provisioner "local-exec" {
    command = var.fail ? "exit 7" : "printf recovered >> marker.txt"
  }
}
`;
      const { directory, run, archive, marker } = fixture(t, source, true);
      run(['init', '-input=false'], true);
      run(['apply', '-auto-approve'], true, 1);
      const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
      assert.equal(state.resources[0].instances[0].status, 'tainted');
      run(['plan', '-var=fail=false', '-out=recover'], nativeRecovery);
      await archive('recover');
      run(['apply', 'recover'], !nativeRecovery);
      assert.equal(marker(), 'recovered');
    });
}

for (const nativePlan of [false, true]) {
  test('exchanges removed-block provisioners from ' + (nativePlan ? 'Terraform' : 'TypeScript'), options, async (t) => {
    const module = `
module "child" {
  source = "./child"
  for_each = toset(["a", "b"])
  value = each.key
}
`;
    const { directory, configure, run, archive, marker } = fixture(t,
      module + '\nresource "terraform_data" "root" { input = "root" }\n');
    mkdirSync(join(directory, 'child'));
    const child = join(directory, 'child/main.tf');
    writeFileSync(child, 'variable "value" { type = string }\nresource "terraform_data" "item" { input = var.value }\n');
    run(['init', '-input=false'], true);
    run(['apply', '-auto-approve'], true);
    configure(module + `
removed {
  from = terraform_data.root
  provisioner "local-exec" {
    when = destroy
    command = "printf 'root|' >> marker.txt"
  }
}
`);
    writeFileSync(child, `
variable "value" { type = string }
removed {
  from = terraform_data.item
  provisioner "local-exec" {
    when = destroy
    command = "printf '%s|' '\${self.input}' >> marker.txt"
  }
}
`);
    run(['plan', '-out=reference'], true);
    run(['plan', '-out=remove'], nativePlan);
    await archive('remove');
    const changes = (name, native) => JSON.parse(run(['show', '-json', name], native)).resource_changes;
    assert.deepEqual(changes('remove', true), changes('reference', true));
    assert.deepEqual(changes('remove', false), changes('reference', true));
    assert.equal(existsSync(join(directory, 'marker.txt')), false);
    run(['apply', 'remove'], !nativePlan);
    assert.equal(marker(), 'root|');
  });
}

for (const nativePlan of [false, true]) {
  test('deletes tainted provider resources from ' + (nativePlan ? 'Terraform' : 'TypeScript') + ' plans',
    { skip: options.skip || !providers }, async (t) => {
      const source = `
terraform {
  required_providers { local = { source = "hashicorp/local", version = "~> 2.5" } }
}
resource "local_file" "item" {
  filename = "created.txt"
  content = "ready"
  provisioner "local-exec" { command = "exit 7" }
}
`;
      const { directory, run, archive } = fixture(t, source, true);
      run(['init', '-input=false'], true);
      run(['apply', '-auto-approve'], true, 1);
      run(['plan', '-destroy', '-out=destroy'], nativePlan);
      await archive('destroy');
      run(['apply', 'destroy'], !nativePlan);
      const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
      assert.equal(state.resources.length, 0);
      assert.equal(existsSync(join(directory, 'created.txt')), false);
    });
}
