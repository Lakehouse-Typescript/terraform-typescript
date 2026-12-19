import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { isTerraformPlanArchive, readTerraformPlanArchive, planInteger, planMessages, planString } from '../dist/operations/terraform-plan-archive.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

function fixture(t, source, child, environment = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-portable-conditions-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), source);
  if (child) {
    mkdirSync(join(directory, 'child'));
    writeFileSync(join(directory, 'child/main.tf'), child);
  }
  const run = (args, native = false, expected = 0) => {
    const result = spawnSync(native ? reference : process.execPath, native ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1', ...environment },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return expected ? result.stdout + result.stderr : result.stdout;
  };
  const archive = async (name) => {
    const bytes = readFileSync(join(directory, name));
    assert.equal(isTerraformPlanArchive(bytes), true);
    return readTerraformPlanArchive(bytes);
  };
  const checks = (name, native = false) => JSON.parse(run(['show', '-json', name], native)).checks;
  return { directory, run, archive, checks, state: () => JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8')) };
}

const root = `
variable "allowed" {
  default = true
  validation {
    condition = var.allowed
    error_message = "Access is required."
  }
}
variable "value" { default = "good" }
module "children" {
  source = "./child"
  for_each = toset(["a", "b"])
}
module "disabled" {
  source = "./child"
  count = 0
}
resource "terraform_data" "item" {
  count = 2
  input = var.value
  lifecycle {
    precondition {
      condition = var.allowed
      error_message = "Access is required."
    }
    postcondition {
      condition = self.output == "good"
      error_message = "Output must be good."
    }
  }
}
resource "terraform_data" "empty" {
  count = 0
  lifecycle {
    precondition {
      condition = var.allowed
      error_message = "Access is required."
    }
  }
}
output "result" {
  value = terraform_data.item[0].output
  precondition {
    condition = terraform_data.item[0].output == "good"
    error_message = "Result must be good."
  }
}
`;
const child = `
variable "value" {
  default = "ok"
  validation {
    condition = var.value == "ok"
    error_message = "Value must be ok."
  }
}
resource "terraform_data" "item" {
  input = var.value
  lifecycle {
    precondition {
      condition = var.value == "ok"
      error_message = "Value must be ok."
    }
    postcondition {
      condition = self.input == "ok"
      error_message = "Input must be ok."
    }
  }
}
output "result" {
  value = terraform_data.item.input
  precondition {
    condition = var.value == "ok"
    error_message = "Value must be ok."
  }
}
`;

test('records conditions, instances, and empty expansions in portable plans', async (t) => {
  const { run, archive, checks, state } = fixture(t, root, child);
  run(['init', '-input=false']);
  run(['plan', '-out=saved']);
  const plan = await archive('saved');
  const conditions = new Map(planMessages(plan.message, 19).map((group) => [planString(group, 2), group]));
  assert.equal(planInteger(conditions.get('var.allowed'), 3), 1);
  assert.equal(planInteger(conditions.get('terraform_data.item'), 3), 0);
  assert.equal(planMessages(conditions.get('terraform_data.item'), 4).length, 2);
  assert.equal(planInteger(conditions.get('terraform_data.empty'), 3), 1);
  assert.equal(planMessages(conditions.get('terraform_data.empty'), 4).length, 0);
  assert.equal(planMessages(conditions.get('module.children.var.value'), 4).length, 2);
  assert.equal(planMessages(conditions.get('module.disabled.var.value'), 4).length, 0);
  assert.equal(checks('saved').find((item) => item.address.to_display === 'output.result').status, 'unknown');
  run(['apply', 'saved']);
  assert.equal(state().outputs.result.value, 'good');
});

test('exchanges condition results and applies saved plans with Terraform', { skip: !reference }, (t) => {
  const { run, checks, state } = fixture(t, root, child);
  run(['init', '-input=false']);
  run(['plan', '-out=saved']);
  assert.deepEqual(checks('saved'), checks('saved', true));
  run(['plan', '-out=native'], true);
  assert.deepEqual(checks('saved', true), checks('native', true));
  run(['apply', 'saved'], true);
  assert.equal(state().outputs.result.value, 'good');
  run(['plan', '-out=noop'], true);
  run(['apply', 'noop']);
  run(['plan', '-out=destroy', '-destroy']);
  run(['apply', 'destroy'], true);
  assert.equal(state().resources.length, 0);
});

for (const native of [false, true]) {
  test(`preserves a failing deferred condition in a ${native ? 'Terraform' : 'TypeScript'} plan`, { skip: !reference }, (t) => {
    const { run, state } = fixture(t, `
resource "terraform_data" "first" {
  input = "bad"
  lifecycle {
    postcondition {
      condition = self.output == "good"
      error_message = "Output must be good."
    }
  }
}

resource "terraform_data" "next" { input = terraform_data.first.output }
`);
    run(['init', '-input=false'], native);
    run(['plan', '-out=saved'], native);
    assert.match(run(['apply', 'saved'], !native, 1), /postcondition failed/i);
    assert.deepEqual(state().resources.map((resource) => resource.name), ['first']);
    assert.equal(state().check_results[0].status, 'fail');
  });
}

test('retains unknown conditions for untargeted objects', { skip: !reference }, async (t) => {
  const { run, archive, checks } = fixture(t, `
variable "value" {
  default = "ok"
  validation {
    condition = var.value == "ok"
    error_message = "Value must be ok."
  }
}
${['a', 'b'].map((name) => `
resource "terraform_data" "${name}" {
  input = var.value
  lifecycle {
    precondition {
      condition = var.value == "ok"
      error_message = "Value must be ok."
    }
  }
}
output "${name}" {
  value = terraform_data.${name}.output
  precondition {
    condition = var.value == "ok"
    error_message = "Value must be ok."
  }
}`).join('\n')}`);
  run(['init', '-input=false']);
  run(['plan', '-target=terraform_data.a', '-out=saved']);
  run(['plan', '-target=terraform_data.a', '-out=native'], true);
  assert.deepEqual(checks('saved'), checks('native', true));
  assert.deepEqual(checks('saved', true), checks('native', true));
  const plan = await archive('saved');
  const group = planMessages(plan.message, 19).find((item) => planString(item, 2) === 'terraform_data.b');
  assert.equal(planInteger(group, 3), 0);
  assert.equal(planMessages(group, 4).length, 0);
});

test('records targeted empty resources and modules', { skip: !reference }, (t) => {
  const { run, checks } = fixture(t, root, child);
  run(['init', '-input=false']);
  for (const [index, target] of ['terraform_data.empty', 'module.disabled', 'module.disabled.terraform_data.item'].entries()) {
    const saved = 'saved' + index;
    const native = 'native' + index;
    run(['plan', '-target=' + target, '-out=' + saved]);
    run(['plan', '-target=' + target, '-out=' + native], true);
    assert.deepEqual(checks(saved), checks(native, true), target);
    assert.deepEqual(checks(saved, true), checks(native, true), target);
  }
});

test('validates only variables used by a targeted plan', { skip: !reference }, (t) => {
  const { run, checks } = fixture(t, `
variable "used" {
  default = "ok"
  validation {
    condition = var.used == "ok"
    error_message = "Used value must be ok."
  }
}
variable "unused" {
  default = "bad"
  validation {
    condition = var.unused == "ok"
    error_message = "Unused value must be ok."
  }
}
locals { value = var.used }
resource "terraform_data" "selected" { input = local.value }
resource "terraform_data" "other" { input = var.unused }
`);
  run(['init', '-input=false']);
  run(['plan', '-target=terraform_data.selected', '-out=saved']);
  run(['plan', '-target=terraform_data.selected', '-out=native'], true);
  assert.deepEqual(checks('saved'), checks('native', true));
  assert.equal(checks('saved').find((item) => item.address.to_display === 'var.unused').status, 'unknown');
  assert.match(run(['plan'], false, 1), /Unused value must be ok/);
});

test('exchanges provider resource and data conditions', { skip: !reference || process.platform === 'win32' }, (t) => {
  const { directory, run, checks, state } = fixture(t, `
terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
variable "name" { default = "one" }
resource "example_item" "item" {
  name = var.name
  lifecycle {
    precondition {
      condition = var.name != ""
      error_message = "Name is required."
    }
    postcondition {
      condition = self.id == "id-one"
      error_message = "Unexpected resource ID."
    }
  }
}
data "example_lookup" "item" {
  name = var.name
  lifecycle {
    postcondition {
      condition = self.id == "id-one"
      error_message = "Unexpected lookup ID."
    }
  }
}
resource "terraform_data" "gate" { input = var.name }
data "example_lookup" "later" {
  name = terraform_data.gate.output
  lifecycle {
    postcondition {
      condition = self.id == "id-one"
      error_message = "Unexpected deferred ID."
    }
  }
}
`, undefined, { TF_IDENTITY_FIXTURE_KNOWN_PLAN: '1' });
  const platform = `${process.platform}_${process.arch === 'x64' ? 'amd64' : process.arch}`;
  const mirror = join(directory, 'mirror');
  const bin = join(mirror, 'registry.terraform.io/example/example/0.1.0', platform);
  mkdirSync(bin, { recursive: true });
  const provider = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));
  const quote = (value) => value.replaceAll("'", "'\\''");
  writeFileSync(join(bin, 'terraform-provider-example_v0.1.0'),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(provider)}' "$@"\n`, { mode: 0o755 });
  run(['init', '-plugin-dir=' + mirror], true);
  run(['plan', '-out=saved']);
  run(['plan', '-out=native'], true);
  assert.deepEqual(checks('saved'), checks('native', true));
  assert.deepEqual(checks('saved', true), checks('native', true));
  run(['apply', 'saved'], true);
  assert.ok(state().resources.some((resource) => resource.name === 'later'));
  run(['plan', '-out=noop'], true);
  run(['apply', 'noop']);
});
