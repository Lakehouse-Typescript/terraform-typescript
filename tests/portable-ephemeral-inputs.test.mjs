import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { isTerraformPlanArchive, planBytes, planMessages, planString, readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';

const reference = process.env.TERRAFORM_REFERENCE;
const provider = process.env.TERRAFORM_TEST_ACTION_PROVIDER;
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const options = { skip: !reference || process.platform === 'win32' };

function fixture(t, source) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-portable-ephemeral-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), source);
  const run = (args, native = false, expected = 0, extraEnv = {}) => {
    const env = { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1', ...extraEnv };
    const result = spawnSync(native ? reference : process.execPath, native ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000, env,
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };
  const archive = async (name, secret) => {
    const bytes = readFileSync(join(directory, name));
    assert.equal(isTerraformPlanArchive(bytes), true);
    const result = await readTerraformPlanArchive(bytes);
    for (const [filename, contents] of result.files) {
      assert.equal(contents.includes(Buffer.from(secret)), false, filename);
    }
    const embedded = result.files.get('terraform-ts/plan.json');
    if (embedded) {
      const inspect = (value) => {
        if (typeof value === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(value) && value.length % 4 === 0) {
          assert.equal(Buffer.from(value, 'base64').includes(Buffer.from(secret)), false);
        } else if (Array.isArray(value)) value.forEach(inspect);
        else if (value && typeof value === 'object') Object.values(value).forEach(inspect);
      };
      inspect(JSON.parse(embedded.toString('utf8')));
    }
    return result;
  };
  return { directory, run, archive };
}

const variables = `
variable "token" {
  type = string
  sensitive = true
  ephemeral = true
}
variable "optional" {
  type = string
  ephemeral = true
  default = "default"
}
variable "fixed" { type = string }
`;

const provisioner = `
resource "terraform_data" "item" {
  provisioner "local-exec" {
    command = "printf '%s|%s|%s' \\"$TOKEN\\" \\"$OPTIONAL\\" \\"$FIXED\\" > marker"
    environment = { TOKEN = var.token, OPTIONAL = var.optional, FIXED = var.fixed }
  }
}
`;

for (const [planNative, applyNative] of [[false, true], [true, false], [false, false], [true, true]]) {
  test(`exchanges ephemeral provisioner inputs from ${planNative ? 'Terraform' : 'TypeScript'} to ${applyNative ? 'Terraform' : 'TypeScript'}`,
    options, async (t) => {
      const { directory, run, archive } = fixture(t, variables + provisioner);
      run(['init', '-input=false'], true);
      run(['plan', '-var=token=plan-secret-sentinel', '-var=fixed=planned', '-out=saved'], planNative);
      const saved = await archive('saved', 'plan-secret-sentinel');
      assert.deepEqual(planBytes(saved.message, 28).map((value) => value.toString('utf8')).sort(), ['token']);
      assert.deepEqual(planMessages(saved.message, 2).map((value) => planString(value, 1)).sort(), ['fixed']);
      assert.doesNotMatch(run(['show', '-json', 'saved'], applyNative), /plan-secret-sentinel/);
      assert.match(run(['apply', 'saved'], applyNative, 1), /ephemeral|variable/i);
      assert.match(run(['apply', '-var=token=apply-secret', '-var=optional=unexpected', 'saved'], applyNative, 1), /ephemeral|variable/i);
      assert.match(run(['apply', '-var=token=apply-secret', '-var=fixed=changed', 'saved'], applyNative, 1), /variable/i);
      assert.equal(existsSync(join(directory, 'marker')), false);
      writeFileSync(join(directory, 'apply.tfvars.json'), JSON.stringify({ token: 'apply-secret' }));
      run(['apply', '-var-file=apply.tfvars.json', 'saved'], applyNative);
      assert.equal(readFileSync(join(directory, 'marker'), 'utf8'), 'apply-secret|default|planned');
      assert.doesNotMatch(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'), /apply-secret|plan-secret-sentinel/);
    });
}

for (const planNative of [false, true]) {
  test(`uses saved ordinary values and refreshed automatic inputs with ${planNative ? 'Terraform' : 'TypeScript'} plans`,
    options, async (t) => {
      const { directory, run, archive } = fixture(t, variables + provisioner);
      const automatic = join(directory, 'terraform.tfvars.json');
      writeFileSync(automatic, JSON.stringify({ token: 'automatic-plan-secret', fixed: 'planned' }));
      run(['init', '-input=false'], true);
      run(['plan', '-out=saved'], planNative);
      await archive('saved', 'automatic-plan-secret');
      writeFileSync(automatic, JSON.stringify({ token: 'automatic-apply-secret', fixed: 'changed' }));
      run(['apply', 'saved'], !planNative);
      assert.equal(readFileSync(join(directory, 'marker'), 'utf8'), 'automatic-apply-secret|default|planned');
    });
}

for (const planNative of [false, true]) {
  test(`preserves an unset ephemeral default in ${planNative ? 'Terraform' : 'TypeScript'} plans`,
    options, async (t) => {
      const { directory, run, archive } = fixture(t, `
variable "option" {
  type = string
  ephemeral = true
  nullable = false
  default = "fallback"
}
resource "terraform_data" "item" {
  provisioner "local-exec" {
    command = "printf '%s' \\"$OPTION\\" > marker"
    environment = { OPTION = var.option }
  }
}
`);
      writeFileSync(join(directory, 'null.tfvars.json'), '{"option":null}');
      run(['init', '-input=false'], true);
      run(['plan', '-var-file=null.tfvars.json', '-out=saved'], planNative);
      const saved = await archive('saved', 'unused-secret');
      assert.equal(planBytes(saved.message, 28).length, 0);
      assert.match(run(['apply', '-var=option=unexpected', 'saved'], !planNative, 1), /ephemeral|variable/i);
      run(['apply', 'saved'], !planNative);
      assert.equal(readFileSync(join(directory, 'marker'), 'utf8'), 'fallback');
    });
}

for (const planNative of [false, true]) {
  test(`passes ephemeral inputs into child modules from ${planNative ? 'Terraform' : 'TypeScript'} plans`, options, async (t) => {
    const { directory, run, archive } = fixture(t, variables + `
module "child" {
  source = "./child"
  token = var.token
}
`);
    mkdirSync(join(directory, 'child'));
    writeFileSync(join(directory, 'child/main.tf'), `
variable "token" {
  type = string
  sensitive = true
  ephemeral = true
}
resource "terraform_data" "item" {
  provisioner "local-exec" {
    command = "printf '%s' \\"$TOKEN\\" > marker"
    environment = { TOKEN = var.token }
  }
}
`);
    run(['init', '-input=false'], true);
    run(['plan', '-var=token=child-plan-secret', '-var=fixed=planned', '-out=saved'], planNative);
    await archive('saved', 'child-plan-secret');
    run(['apply', 'saved'], !planNative, 1, { TF_VAR_token: undefined });
    run(['apply', 'saved'], !planNative, 0, { TF_VAR_token: 'child-apply-secret' });
    assert.equal(readFileSync(join(directory, 'marker'), 'utf8'), 'child-apply-secret');
  });
}

for (const planNative of [false, true]) {
  test(`re-supplies write-only store inputs from ${planNative ? 'Terraform' : 'TypeScript'} plans`, options, async (t) => {
    const { directory, run, archive } = fixture(t, variables + `
resource "terraform_data" "item" {
  store {
    input = { token = var.token }
    sensitive = true
    version = 1
  }
}
output "stored" {
  value = terraform_data.item.store.sensitive_output
  sensitive = true
}
`);
    run(['init', '-input=false'], true);
    run(['plan', '-var=token=store-plan-secret', '-var=fixed=planned', '-out=saved'], planNative);
    await archive('saved', 'store-plan-secret');
    run(['apply', '-var=token=store-apply-secret', 'saved'], !planNative);
    const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
    assert.deepEqual(state.outputs.stored.value, { token: 'store-apply-secret' });
    assert.equal(state.outputs.stored.sensitive, true);
    writeFileSync(join(directory, 'main.tf'), readFileSync(join(directory, 'main.tf'), 'utf8').replace('version = 1', 'version = 2'));
    run(['plan', '-var=token=store-update-plan-secret', '-var=fixed=planned', '-out=update'], planNative);
    await archive('update', 'store-update-plan-secret');
    run(['apply', '-var=token=store-update-apply-secret', 'update'], !planNative);
    assert.deepEqual(JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8')).outputs.stored.value,
      { token: 'store-update-apply-secret' });
  });
}

for (const planNative of [false, true]) {
  test(`reconfigures a provider with an ephemeral input from ${planNative ? 'Terraform' : 'TypeScript'} plans`,
    { skip: options.skip || !provider }, async (t) => {
      const { directory, run, archive } = fixture(t, `
terraform {
  required_providers { test = { source = "example/test", version = "0.1.0" } }
}
` + variables + `
provider "test" { token = var.token }
action "test_record" "run" {
  config {
    path = "events"
    message = var.fixed
  }
}
`);
      const mirror = join(directory, 'mirror');
      const bin = join(mirror, 'registry.terraform.io/example/test/0.1.0', `${process.platform}_${process.arch === 'x64' ? 'amd64' : process.arch}`);
      mkdirSync(bin, { recursive: true });
      const executable = join(bin, 'terraform-provider-test_v0.1.0');
      const providerPath = resolve(provider).replaceAll("'", "'\\''");
      const nodePath = process.execPath.replaceAll("'", "'\\''");
      writeFileSync(executable, `#!/bin/sh\nexec '${nodePath}' '${providerPath}' "$@"\n`, { mode: 0o755 });
      run(['init', '-input=false', `-plugin-dir=${mirror}`], true);
      run(['plan', '-invoke=action.test_record.run', '-var=token=provider-plan-secret', '-var=fixed=planned', '-out=saved'], planNative);
      await archive('saved', 'provider-plan-secret');
      run(['apply', '-var=token=provider-apply-secret', 'saved'], !planNative);
      assert.equal(readFileSync(join(directory, 'events'), 'utf8').trim(), 'provider-apply-secret');
    });
}
