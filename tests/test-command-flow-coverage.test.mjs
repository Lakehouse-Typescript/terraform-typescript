import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function project(t, configuration, testSource) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-test-flow-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'tests'));
  writeFileSync(join(directory, 'main.tf'), configuration);
  writeFileSync(join(directory, 'tests', 'flow.tftest.hcl'), testSource);
  return directory;
}

function run(directory, ...args) {
  const result = spawnSync(process.execPath, [cli, 'test', ...args], { cwd: directory, encoding: 'utf8', timeout: 90_000 });
  assert.ifError(result.error);
  return result;
}

test('reports invalid run variables and skips their dependent runs in JSON output', async (t) => {
  const directory = project(t, 'variable "amount" { type = number }\noutput "value" { value = var.amount }\n', `run "invalid_variables" {
  command = plan
  variables { amount = "not-a-number" }
}
run "depends_on_invalid" {
  command = plan
  variables { amount = run.invalid_variables.value }
}
`);
  const output = run(directory, '-json');
  assert.equal(output.status, 1, output.stdout + output.stderr);
  assert.equal(output.stderr, '');
  const records = output.stdout.trim().split('\n').map(JSON.parse);
  assert.ok(records.some((record) => record.type === 'test_run' && record.test_run.run === 'invalid_variables'
    && record.test_run.status === 'error'));
  assert.ok(records.some((record) => record.type === 'test_run' && record.test_run.run === 'depends_on_invalid'
    && record.test_run.status === 'skip'));
  assert.equal(records.at(-1).test_summary.errored, 1);
  assert.equal(records.at(-1).test_summary.skipped, 1);
});

test('keeps and reports test state when cleanup cannot destroy an applied resource', async (t) => {
  const directory = project(t,
    'resource "terraform_data" "protected" {\n  input = "ready"\n  lifecycle { prevent_destroy = true }\n}\n',
    'run "apply" { command = apply }\n');
  const output = run(directory);
  assert.equal(output.status, 1, output.stdout + output.stderr);
  const combined = output.stdout + output.stderr;
  assert.match(combined, /Test state is available at /);
  const statePath = /Test state is available at (.+)\./.exec(combined)?.[1];
  assert.ok(statePath);
  rmSync(dirname(statePath), { recursive: true, force: true });
});

test('reports unknown assertions and assertion-message evaluation errors', (t) => {
  const unknown = project(t,
    `variable "flag" {
  type = bool
  nullable = true
  default = null
}
`,
    `run "unknown" {
  assert {
    condition = var.flag
    error_message = "The identifier is unavailable during planning."
  }
}
`);
  const unknownResult = run(unknown);
  assert.equal(unknownResult.status, 1, unknownResult.stdout + unknownResult.stderr);
  assert.match(unknownResult.stdout + unknownResult.stderr, /did not evaluate to a known bool/u);

  const invalidMessage = project(t, `variable "flag" {
  type = bool
  default = true
}
`, `run "invalid_message" {
  assert {
    condition = var.flag == false
    error_message = unsupported_function()
  }
}
`);
  const invalidMessageResult = run(invalidMessage);
  assert.equal(invalidMessageResult.status, 1, invalidMessageResult.stdout + invalidMessageResult.stderr);
  assert.match(invalidMessageResult.stdout + invalidMessageResult.stderr, /unsupported_function/u);
});
