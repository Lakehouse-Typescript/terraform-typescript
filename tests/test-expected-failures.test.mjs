import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

function execute(t, main, tests, useReference, status = 0, filename = 'case.tftest.hcl') {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-expected-failures-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), main);
  writeFileSync(join(directory, filename), tests);
  const run = (args) => {
    const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
    assert.ifError(result.error);
    return result;
  };
  const init = run(['init', '-no-color']);
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const result = run(['test', '-no-color']);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

const variable = `
variable "value" {
  type = number
  default = 2
  validation {
    condition = var.value % 2 == 0
    error_message = "value must be even"
  }
}
output "value" { value = var.value }
`;

function variableValidation(t, useReference) {
  const result = execute(t, variable, `
run "invalid" {
  command = plan
  variables { value = 1 }
  expect_failures = [var.value]
  assert {
    condition = var.value == 1
    error_message = "the invalid value should be visible"
  }
}
run "valid" {
  command = plan
  assert {
    condition = output.value == 2
    error_message = "the default should be valid"
  }
}
`, useReference);
  assert.match(result.stdout, /2 passed, 0 failed/u);
}

function resourceAndOutput(t, useReference) {
  const result = execute(t, `
variable "value" { default = 1 }
variable "check_output" { default = false }
resource "terraform_data" "example" {
  input = var.value
  lifecycle {
    precondition {
      condition = var.value > 5 || var.check_output
      error_message = "value must exceed five"
    }
  }
}
output "example" {
  value = var.value
  precondition {
    condition = !var.check_output || var.value > 5
    error_message = "value must exceed five"
  }
}
`, `
run "resource" {
  command = plan
  expect_failures = [terraform_data.example]
}
run "output" {
  command = plan
  variables { check_output = true }
  expect_failures = [output.example]
}
`, useReference);
  assert.match(result.stdout, /2 passed, 0 failed/u);
}

function applyPostcondition(t, useReference) {
  const result = execute(t, `
resource "terraform_data" "example" {
  input = "actual"
  lifecycle {
    postcondition {
      condition = self.output == "expected"
      error_message = "unexpected output"
    }
  }
}
`, `
run "apply" {
  expect_failures = [terraform_data.example]
}
`, useReference);
  assert.match(result.stdout, /1 passed, 0 failed/u);
}

function missingAndInvalid(t, useReference) {
  const missing = execute(t, variable, `
run "missing" {
  command = plan
  expect_failures = [var.value]
}
`, useReference, 1);
  assert.match(missing.stdout + missing.stderr, /expected to report an error|Missing expected failure/u);
  const invalid = execute(t, variable, `
run "invalid" {
  command = plan
  variables { value = "not a number" }
  expect_failures = [var.value]
}
`, useReference, 1);
  assert.match(invalid.stdout + invalid.stderr, /number|number is required/u);
  const apply = execute(t, variable, `
run "apply" {
  variables { value = 1 }
  expect_failures = [var.value]
}
`, useReference, 1);
  assert.match(apply.stdout + apply.stderr, /even/u);
}

function json(t, useReference) {
  const result = execute(t, variable, JSON.stringify({
    run: { invalid: { command: 'plan', variables: { value: 1 }, expect_failures: ['var.value'] } },
  }), useReference, 0, 'case.tftest.json');
  assert.match(result.stdout, /1 passed, 0 failed/u);
}

for (const useReference of [false, true]) {
  const suffix = useReference ? ' with Terraform' : '';
  const options = { skip: useReference && !reference };
  test('expects variable validation failures' + suffix, options, (t) => variableValidation(t, useReference));
  test('expects resource and output precondition failures' + suffix, options, (t) => resourceAndOutput(t, useReference));
  test('expects apply-time postcondition failures' + suffix, options, (t) => applyPostcondition(t, useReference));
  test('rejects missing and non-condition failures' + suffix, options, (t) => missingAndInvalid(t, useReference));
  test('expects failures in JSON test files' + suffix, options, (t) => json(t, useReference));
}
