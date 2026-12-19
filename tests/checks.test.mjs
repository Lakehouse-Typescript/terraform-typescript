import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-check-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function run(directory, args, reference = false, expected = 0) {
  const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath, reference ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stdout + result.stderr);
  return expected === 0 ? result.stdout : result.stdout + result.stderr;
}

function checks(directory, plan, reference) {
  return JSON.parse(run(directory, ['show', '-json', ...(plan ? [plan] : [])], reference)).checks;
}

const root = [
  'variable "ok" { default = false }',
  'resource "terraform_data" "item" { input = "hello" }',
  'check "health" {',
  '  assert {',
  '    condition = var.ok',
  '    error_message = "Service is unhealthy."',
  '  }',
  '  assert {',
  '    condition = resource.terraform_data.item.output == "hello"',
  '    error_message = "Output is missing."',
  '  }',
  '}',
].join('\n');

function rootChecks(t, reference) {
  const directory = fixture(t);
  writeFileSync(join(directory, 'main.tf'), root);
  run(directory, ['init', '-input=false'], reference);
  const planned = run(directory, ['plan', '-out=plan', '-no-color'], reference);
  assert.match(planned, /Check block assertion failed/);
  assert.match(planned, /Check block assertion known after apply/);
  assert.equal(checks(directory, 'plan', reference)[0].status, 'fail');
  const applied = run(directory, ['apply', '-no-color', 'plan'], reference);
  assert.match(applied, /Service is unhealthy/);
  const result = checks(directory, undefined, reference);
  assert.equal(result[0].status, 'fail');
  assert.deepEqual(result[0].instances[0].problems, [{ message: 'Service is unhealthy.' }]);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.check_results[0].status, 'fail');
  run(directory, ['plan', '-var=ok=true', '-out=next', '-no-color'], reference);
  assert.equal(checks(directory, 'next', reference)[0].status, 'pass');
  run(directory, ['apply', '-no-color', 'next'], reference);
  assert.equal(checks(directory, undefined, reference)[0].status, 'pass');
  run(directory, ['plan', '-destroy', '-out=destroy', '-no-color'], reference);
  const destroyed = checks(directory, 'destroy', reference)[0];
  assert.equal(destroyed.status, 'unknown');
  assert.equal(destroyed.instances, undefined);
  run(directory, ['apply', '-no-color', 'destroy'], reference);
}

test('checks warn and are reevaluated after apply', (t) => rootChecks(t, false));
test('check assertions match Terraform', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => rootChecks(t, true));

test('checks in keyed modules retain their instance addresses', (t) => {
  const directory = fixture(t);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'main.tf'), [
    'module "child" {', '  source = "./child"', '  for_each = toset(["a", "b"])', '}',
  ].join('\n'));
  writeFileSync(join(directory, 'child/main.tf'), [
    'variable "ok" { default = false }', 'check "health" {', '  assert {',
    '    condition = var.ok', '    error_message = "Unhealthy"', '  }', '}',
  ].join('\n'));
  run(directory, ['init', '-input=false']);
  run(directory, ['plan', '-out=plan']);
  const result = checks(directory, 'plan');
  assert.equal(result[0].address.to_display, 'module.child.check.health');
  assert.deepEqual(result[0].instances.map((item) => item.address.to_display), [
    'module.child["a"].check.health', 'module.child["b"].check.health',
  ]);
  run(directory, ['apply', 'plan']);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(state.check_results[0].objects.map((item) => item.status), ['fail', 'fail']);
});

test('invalid checks and references to scoped data are diagnosed', (t) => {
  const directory = fixture(t);
  writeFileSync(join(directory, 'main.tf'), [
    'check "empty" {}',
    'check "health" {',
    '  data "local_file" "status" { filename = "health.txt" }',
    '  assert { condition = true }',
    '}',
    'check "missing" {',
    '  assert {',
    '    condition = var.missing',
    '    error_message = "Missing"',
    '  }',
    '}',
    'output "leak" { value = data.local_file.status.content }',
  ].join('\n'));
  const output = run(directory, ['validate'], false, 1);
  assert.match(output, /Zero assert blocks/);
  assert.match(output, /Invalid assert block/);
  assert.match(output, /Invalid reference to check data/);
  assert.match(output, /Reference to undeclared object/);
});

test('check messages are validated and sensitive values stay private', (t) => {
  const directory = fixture(t);
  writeFileSync(join(directory, 'main.tf'), [
    'variable "ok" { default = true }',
    'variable "message" { sensitive = true }',
    'check "health" {', '  assert {', '    condition = var.ok',
    '    error_message = var.message', '  }', '}',
  ].join('\n'));
  run(directory, ['init', '-input=false']);
  const plan = run(directory, ['plan', '-var=message=private-value']);
  assert.match(plan, /Error message refers to sensitive values/);
  assert.doesNotMatch(plan, /private-value/);
  writeFileSync(join(directory, 'values.tfvars.json'), '{"message":null}');
  assert.match(run(directory, ['plan', '-var-file=values.tfvars.json'], false, 1), /Invalid error message/);
});

test('JSON check blocks follow the same evaluation rules', (t) => {
  const directory = fixture(t);
  writeFileSync(join(directory, 'main.tf.json'), JSON.stringify({
    variable: { ok: { default: false } },
    check: { health: { assert: [{ condition: '${var.ok}', error_message: 'Unhealthy' }] } },
  }));
  run(directory, ['init', '-input=false']);
  run(directory, ['plan', '-out=plan']);
  assert.equal(checks(directory, 'plan')[0].status, 'fail');
  assert.match(run(directory, ['apply', 'plan']), /Unhealthy/);
  const direct = run(directory, ['apply', '-auto-approve']);
  assert.equal((direct.match(/Check block assertion failed/g) ?? []).length, 1);
});

function testCheckFailures(t, reference) {
  const directory = fixture(t);
  writeFileSync(join(directory, 'main.tf'), [
    'variable "ok" { default = false }', 'check "health" {', '  assert {',
    '    condition = var.ok', '    error_message = "Unhealthy"', '  }', '}',
  ].join('\n'));
  const tests = join(directory, 'main.tftest.hcl');
  run(directory, ['init', '-input=false'], reference);
  writeFileSync(tests, 'run "expected" {\n command = plan\n expect_failures = [check.health]\n}\n');
  assert.match(run(directory, ['test', '-no-color'], reference), /1 passed/);
  writeFileSync(tests, 'run "unexpected" { command = plan }\n');
  assert.match(run(directory, ['test', '-no-color'], reference, 1), /Unhealthy/);
  writeFileSync(tests, 'run "missing" {\n command = plan\n variables { ok = true }\n expect_failures = [check.health]\n}\n');
  assert.match(run(directory, ['test', '-no-color'], reference, 1), /expected to report an error/);
}

test('test runs enforce and can expect check failures', (t) => testCheckFailures(t, false));
test('test check failures match Terraform', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => testCheckFailures(t, true));

function scopedDataChecks(t, reference) {
  const directory = fixture(t);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  mkdirSync(join(directory, '.terraform'));
  symlinkSync(join(installed, '.terraform/providers'), join(directory, '.terraform/providers'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  writeFileSync(join(directory, 'main.tf'), [
    'terraform {', '  required_providers {',
    '    local = { source = "hashicorp/local", version = "~> 2.5" }', '  }', '}',
    'check "health" {',
    '  data "local_file" "status" { filename = "health.txt" }',
    '  assert {',
    '    condition = data.local_file.status.content == "healthy"',
    '    error_message = "Unhealthy"',
    '  }',
    '}',
  ].join('\n'));
  const health = join(directory, 'health.txt');
  writeFileSync(health, 'healthy');
  run(directory, ['init', '-input=false', ...(reference ? ['-plugin-dir=' + join(installed, '.terraform/providers')] : [])], reference);
  run(directory, ['validate', '-no-color'], reference);
  run(directory, ['plan', '-out=plan'], reference);
  assert.equal(checks(directory, 'plan', reference)[0].status, 'pass');
  writeFileSync(health, 'unhealthy');
  assert.match(run(directory, ['apply', 'plan'], reference), /Unhealthy/);
  assert.equal(checks(directory, undefined, reference)[0].status, 'fail');
  run(directory, ['plan', '-out=missing'], reference);
  rmSync(health);
  const applied = run(directory, ['apply', 'missing'], reference);
  assert.match(applied, /Read local file data source error/);
  assert.equal(checks(directory, undefined, reference)[0].status, 'fail');
  const planned = run(directory, ['plan', '-out=failed'], reference);
  assert.match(planned, /Read local file data source error/);
  assert.equal(checks(directory, 'failed', reference)[0].status, 'fail');
}

test('scoped data is reread at apply and provider errors remain warnings',
  { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR }, (t) => scopedDataChecks(t, false));
test('scoped data checks match Terraform',
  { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR || !process.env.TERRAFORM_REFERENCE }, (t) => scopedDataChecks(t, true));

test('check data waits for changed dependencies and reads unchanged ones during planning',
  { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR }, (t) => {
    const directory = fixture(t);
    const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
    mkdirSync(join(directory, '.terraform'));
    symlinkSync(join(installed, '.terraform/providers'), join(directory, '.terraform/providers'), 'dir');
    copyFileSync(join(installed, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
    writeFileSync(join(directory, 'health.txt'), 'healthy');
    writeFileSync(join(directory, 'main.tf'), [
      'terraform {', '  required_providers {',
      '    local = { source = "hashicorp/local", version = "~> 2.5" }', '  }', '}',
      'resource "terraform_data" "path" { input = "health.txt" }',
      'check "health" {',
      '  data "local_file" "status" { filename = resource.terraform_data.path.output }',
      '  assert {', '    condition = data.local_file.status.content == "healthy"',
      '    error_message = "Unhealthy"', '  }', '}',
    ].join('\n'));
    run(directory, ['init', '-input=false']);
    run(directory, ['plan', '-out=first']);
    assert.equal(checks(directory, 'first')[0].status, 'unknown');
    run(directory, ['apply', 'first']);
    run(directory, ['plan', '-out=second']);
    assert.equal(checks(directory, 'second')[0].status, 'pass');
  });
