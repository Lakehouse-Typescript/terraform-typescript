import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fixtureProvider = fileURLToPath(new URL('./fixtures/concurrent-provider.mjs', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;
const moveProvider = process.env.TERRAFORM_TEST_MOVE_PROVIDER;

function fixture(t, files, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-mock-data-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'ia32' ? '386' : process.arch;
  const mirror = join(directory, 'mirror');
  const platform = join(mirror, 'registry.terraform.io', 'acme', 'example', '1.0.0', `${process.platform}_${arch}`);
  mkdirSync(platform, { recursive: true });
  const executable = useReference ? `"${moveProvider}"` : `"${process.execPath}" "${fixtureProvider}"`;
  writeFileSync(join(platform, 'terraform-provider-example_v1.0.0'), `#!/bin/sh\nexec ${executable} "$@"\n`, { mode: 0o755 });
  const config = join(directory, 'cli.tfrc');
  writeFileSync(config, `provider_installation {\n  filesystem_mirror { path = ${JSON.stringify(mirror)} }\n}\n`);
  for (const [name, source] of Object.entries(files)) {
    const path = join(directory, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
  }
  return { directory, config };
}

function run({ directory, config }, args, useReference, status = 0) {
  const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, TF_CLI_CONFIG_FILE: config, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

function externalMocks(t, useReference, json) {
  const mockFile = json ? {
    'mocks/defaults.tfmock.json': JSON.stringify({
      mock_resource: { example_item: { defaults: { id: 'external-default' } } },
      mock_data: { example_lookup: { defaults: { id: 'external-data' } } },
      override_resource: [{ target: 'example_item.b', values: { id: 'external-override' } }],
    }),
  } : {
    'mocks/defaults.tfmock.hcl': `
mock_resource "example_item" { defaults = { id = "external-default" } }
mock_data "example_lookup" { defaults = { id = "external-data" } }
override_resource {
  target = example_item.b
  values = { id = "external-override" }
}
`,
  };
  const project = fixture(t, {
    'main.tf': `
terraform {
  required_providers { example = { source = "acme/example" } }
}
resource "example_item" "a" { name = "a" }
resource "example_item" "b" { name = "b" }
resource "example_item" "c" { name = "c" }
data "example_lookup" "a" { name = "lookup" }
output "values" { value = [example_item.a.id, example_item.b.id, example_item.c.id, data.example_lookup.a.id] }
`,
    'example.tftest.hcl': `
mock_provider "example" {
  source = "./mocks"
  override_during = plan
  mock_resource "example_item" { defaults = { id = "inline-default" } }
  override_resource {
    target = example_item.a
    values = { id = "inline-override" }
  }
}
run "plan" {
  command = plan
  assert {
    condition = output.values == ["inline-override", "external-override", "inline-default", "external-data"]
    error_message = "mock data should follow precedence"
  }
}
run "apply" {
  override_resource {
    target = example_item.a
    override_during = plan
    values = { id = "run-override" }
  }
  assert {
    condition = output.values == ["run-override", "external-override", "inline-default", "external-data"]
    error_message = "run overrides should take precedence"
  }
}
`,
    ...mockFile,
  }, useReference);
  run(project, ['init', '-no-color'], useReference);
  assert.match(run(project, ['test', '-no-color'], useReference).stdout, /2 passed, 0 failed/u);
}

for (const useReference of [false, true]) {
  const suffix = useReference ? ' with Terraform' : '';
  const skip = process.platform === 'win32' || useReference && (!reference || !moveProvider);
  for (const json of [false, true]) {
    test(`loads external ${json ? 'JSON' : 'HCL'} mock data` + suffix, { skip }, (t) => externalMocks(t, useReference, json));
  }
}
