import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

function fixture(t, files = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-test-json-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) writeFileSync(join(directory, name), source);
  return directory;
}

function run(directory, args, useReference, status = 0) {
  const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

function events(directory, args, useReference, status) {
  const result = run(directory, ['test', '-json', ...args], useReference, status);
  assert.equal(result.stderr, '');
  return result.stdout.trim().split('\n').map((line) => JSON.parse(line));
}

function lifecycle(t, useReference) {
  const directory = fixture(t, {
    'main.tf': `
resource "terraform_data" "example" { input = "hello" }
output "value" { value = terraform_data.example.output }
`,
    'example.tftest.hcl': `
run "apply" {
  assert {
    condition = output.value == "hello"
    error_message = "wrong value"
  }
}
run "fail" {
  command = plan
  assert {
    condition = output.value == "wrong"
    error_message = "wrong value"
  }
}
`,
  });
  run(directory, ['init', '-no-color'], useReference);
  const output = events(directory, ['-verbose'], useReference, 1);
  assert.equal(output[0].type, 'version');
  assert.equal(output[0].ui, '1.3');
  assert.deepEqual(output[1].test_abstract, { 'example.tftest.hcl': ['apply', 'fail'] });
  const runs = output.filter((event) => event.type === 'test_run' && event.test_run.progress === 'complete');
  assert.deepEqual(runs.map((event) => [event.test_run.run, event.test_run.status]), [['apply', 'pass'], ['fail', 'fail']]);
  assert.ok(runs.every((event) => event['@testfile'] === 'example.tftest.hcl' && event['@testrun'] === event.test_run.run));
  const state = output.find((event) => event.type === 'test_state').test_state;
  assert.equal(state.state_format_version, '1.0');
  assert.equal(state.outputs.value.value, 'hello');
  assert.equal(state.root_module.resources[0].address, 'terraform_data.example');
  assert.ok(state.provider_schemas['terraform.io/builtin/terraform']);
  const plan = output.find((event) => event.type === 'test_plan').test_plan;
  assert.equal(plan.plan_format_version, '1.2');
  assert.ok(plan.resource_changes.length);
  const diagnostic = output.find((event) => event.type === 'diagnostic');
  assert.equal(diagnostic.diagnostic.summary, 'Test assertion failed');
  assert.equal(diagnostic.diagnostic.detail, 'wrong value');
  assert.equal(diagnostic.diagnostic.range.filename, 'example.tftest.hcl');
  assert.equal(diagnostic['@testrun'], 'fail');
  assert.deepEqual(output.at(-1).test_summary, { status: 'fail', passed: 1, failed: 1, errored: 0, skipped: 0 });
}

function empty(t, useReference) {
  const output = events(fixture(t), [], useReference, 0);
  assert.deepEqual(output.map((event) => event.type), ['version', 'test_abstract', 'test_summary']);
  assert.deepEqual(output.at(-1).test_summary, { status: 'pass', passed: 0, failed: 0, errored: 0, skipped: 0 });
}

function invalid(t, useReference) {
  const directory = fixture(t, { 'bad.tftest.hcl': 'run "bad" { command = "plan" }\n' });
  const output = events(directory, [], useReference, 1);
  assert.equal(output[0].type, 'version');
  assert.ok(output.some((event) => event.type === 'diagnostic' && event.diagnostic.severity === 'error'));
}

function experimentalFeatures(t, useReference) {
  for (const [filename, source, summary] of [
    ['backend.tftest.hcl', 'run "example" {\n backend "local" {}\n}\n', 'Invalid block'],
    ['backend.tftest.json', JSON.stringify({ run: { example: { backend: { local: {} } } } }), 'Invalid block'],
    ['cleanup.tftest.hcl', 'run "example" { skip_cleanup = true }\n', 'Invalid attribute'],
  ]) {
    const directory = fixture(t, { [filename]: source });
    const validation = JSON.parse(run(directory, ['validate', '-json'], useReference, 1).stdout);
    assert.ok(validation.diagnostics.some((diagnostic) => diagnostic.summary === summary), filename);
    const output = events(directory, [], useReference, 1);
    assert.ok(output.some((event) => event.diagnostic?.summary === summary), filename);
  }
}

function assertionValidation(t, useReference) {
  const emptyFile = fixture(t, { 'empty.tftest.hcl': 'variables { unused = 1 }\n' });
  const output = events(emptyFile, [], useReference, 0);
  assert.equal(output.at(-1).test_summary.passed, 0);
  const constant = fixture(t, {
    'constant.tftest.hcl': `
run "example" {
  assert {
    condition = length([]) == 0
    error_message = "constant"
  }
}
`,
  });
  const validation = JSON.parse(run(constant, ['validate', '-json'], useReference, 1).stdout);
  assert.ok(validation.diagnostics.some((diagnostic) => diagnostic.summary === 'Invalid assert expression'));
  assert.ok(events(constant, [], useReference, 1).some((event) => event.diagnostic?.summary === 'Invalid assert expression'));
}

for (const useReference of [false, true]) {
  const suffix = useReference ? ' with Terraform' : '';
  const options = { skip: useReference && !reference };
  test('emits structured test events and verbose results' + suffix, options, (t) => lifecycle(t, useReference));
  test('reports an empty test suite' + suffix, options, (t) => empty(t, useReference));
  test('reports test validation diagnostics as JSON' + suffix, options, (t) => invalid(t, useReference));
  test('reports experimental test features during validation' + suffix, options, (t) => experimentalFeatures(t, useReference));
  test('validates assertions and accepts files without runs' + suffix, options, (t) => assertionValidation(t, useReference));
}
