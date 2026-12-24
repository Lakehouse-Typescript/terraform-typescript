import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function run(directory, source, expected) {
  writeFileSync(join(directory, 'tests', 'options.tftest.hcl'), source);
  const result = spawnSync(process.execPath, [cli, 'test', '-json'], { cwd: directory, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, expected);
}

test('test command reports invalid provider mappings and plan option shapes', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-test-validation-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'tests'));
  writeFileSync(join(directory, 'main.tf'), 'terraform {}\n');

  const invalidRuns = [
    ['run "bad" { command = "execute" }', /command argument must be the unquoted keyword plan or apply/],
    ['run "bad" { providers = "example" }', /providers argument must be an object of provider references/],
    ['run "bad" { providers = { example = "example.west.extra" } }', /mapping value must be a provider configuration reference/],
    [`run "bad" {
      plan_options {
        mode = "normal"
      }
    }`, /Invalid plan mode/],
    [`run "bad" {
      plan_options {
        mode = immediate
      }
    }`, /Invalid plan mode/],
    [`run "bad" {
      plan_options {
        refresh = 1
      }
    }`, /refresh value must evaluate to a known boolean/],
    [`run "bad" {
      plan_options {
        replace = "terraform_data.example"
      }
    }`, /replace argument must be a list/],
    [`run "bad" {
      plan_options {
        target = "terraform_data.example"
      }
    }`, /target argument must be a list/],
    [`run "bad" {
      plan_options {
        target = [1]
      }
    }`, /must be a resource address reference/],
    [`run "bad" {
      plan_options {
        target = [terraform_data.example[*]]
      }
    }`, /does not accept splat/],
    [`run "bad" {
      plan_options {
        target = [terraform_data.example[var.key]]
      }
    }`, /indexes must be known strings or non-negative integers/],
    [`run "bad" {
      plan_options {
        replace = [data.terraform_remote_state.state]
      }
    }`, /requires a managed resource address/],
    [`run "bad" {
      plan_options {
        mode = refresh-only
        refresh = false
      }
    }`, /cannot be combined with refresh = false/],
    [`run "bad" {
      plan_options {
        mode = refresh-only
        replace = [terraform_data.example]
      }
    }`, /replace option cannot be used in refresh-only mode/],
  ];
  for (const [source, expected] of invalidRuns) run(directory, source, expected);
});

test('test command validates provider mocks and nested override blocks', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-test-mocks-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'tests'));
  writeFileSync(join(directory, 'main.tf'), 'terraform {}\n');

  const cases = [
    [`mock_provider "example" {
      alias = 1
    }
    run "check" {}`, /alias .* must evaluate to a known string/],
    [`mock_provider "example" {}
    mock_provider "example" {}
    run "check" {}`, /declared more than once/],
    [`mock_provider "example" {
      mock_resource "example_item" {
        defaults = 1
      }
    }
    run "check" {}`, /defaults argument .* must evaluate to a known object/],
    [`mock_provider "example" {
      override_during = "plan"
    }
    run "check" {}`, /Invalid override_during/],
    [`mock_provider "example" {
      mock_resource {}
    }
    run "check" {}`, /mock_resource block requires exactly one type label/],
    [`mock_provider "example" {
      mock_data "example_lookup" {
        override_during = "destroy"
      }
    }
    run "check" {}`, /Invalid override_during/],
  ];
  for (const [source, expected] of cases) run(directory, source, expected);
});

test('accepts literal mock-provider aliases and indexed plan option addresses', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-test-indexed-options-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'tests'));
  writeFileSync(join(directory, 'main.tf'), 'terraform {}\n');

  writeFileSync(join(directory, 'tests', 'options.tftest.hcl'), `mock_provider "example" {
  alias = "west"
}
run "ok" { command = plan }
`);
  const mocked = spawnSync(process.execPath, [cli, 'test'], { cwd: directory, encoding: 'utf8' });
  assert.ifError(mocked.error);
  assert.equal(mocked.status, 0, mocked.stdout + mocked.stderr);

  for (const address of ['terraform_data.item[0]', 'terraform_data.item["east"]']) {
    writeFileSync(join(directory, 'tests', 'options.tftest.hcl'), `run "replace" {
  plan_options { replace = [${address}] }
}
`);
    const result = spawnSync(process.execPath, [cli, 'test'], { cwd: directory, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /No configured managed resource instance matches replacement request/u);
  }
});

test('test command reports per-file parse errors in text and JSON output', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-test-parse-errors-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'tests'));
  writeFileSync(join(directory, 'main.tf'), 'terraform {}\n');

  writeFileSync(join(directory, 'tests', 'invalid.tftest.hcl'), 'run "broken" { assert { condition = true } }\n');
  const text = spawnSync(process.execPath, [cli, 'test'], { cwd: directory, encoding: 'utf8' });
  assert.ifError(text.error);
  assert.equal(text.status, 1);
  assert.match(text.stderr, /tests\/invalid\.tftest\.hcl:1:\d+: error: Argument definition required/u);

  writeFileSync(join(directory, 'tests', 'invalid.tftest.json'), '{');
  const json = spawnSync(process.execPath, [cli, 'test', '-json'], { cwd: directory, encoding: 'utf8' });
  assert.ifError(json.error);
  assert.equal(json.status, 1);
  assert.match(json.stdout, /Expected '\}' to close JSON object/u);
});

test('test command parses valid JSON files in JSON mode and reports setup errors as JSON events', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-test-json-events-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'tests'));
  writeFileSync(join(directory, 'main.tf'), 'terraform {}\n');

  writeFileSync(join(directory, 'tests', 'valid.tftest.json'), JSON.stringify({ run: { valid: { command: 'plan' } } }));
  const valid = spawnSync(process.execPath, [cli, 'test', '-json'], { cwd: directory, encoding: 'utf8' });
  assert.ifError(valid.error);
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  const validEvents = valid.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(validEvents.some((event) => event.test_abstract?.['tests/valid.tftest.json']?.includes('valid')));
  assert.equal(validEvents.at(-1).test_summary.status, 'pass');

  writeFileSync(join(directory, 'tests', 'broken.tftest.hcl'), 'run "broken" { module { source = "./missing-module" } }\n');
  const broken = spawnSync(process.execPath, [cli, 'test', '-json'], { cwd: directory, encoding: 'utf8' });
  assert.ifError(broken.error);
  assert.equal(broken.status, 1, broken.stdout + broken.stderr);
  const brokenEvents = broken.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(brokenEvents.some((event) => event.type === 'diagnostic' && event.diagnostic.severity === 'error'));
});

test('test command reports selected workspace read errors in text and JSON output', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-test-workspace-error-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'tests'));
  mkdirSync(join(directory, '.terraform', 'environment'), { recursive: true });
  writeFileSync(join(directory, 'main.tf'), 'terraform {}\n');
  writeFileSync(join(directory, 'tests', 'valid.tftest.hcl'), 'run "ok" { command = plan }\n');

  for (const args of [['test'], ['test', '-json']]) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: directory, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, /Error reading the selected workspace/u);
  }
});

test('test command rejects unsupported options before loading a workspace', () => {
  const result = spawnSync(process.execPath, [cli, 'test', '-not-supported'], { cwd: process.cwd(), encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Option "-not-supported" is not supported yet/u);
});
