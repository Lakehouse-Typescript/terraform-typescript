import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function directory(t, prefix) {
  const path = mkdtempSync(join(tmpdir(), prefix));
  writeFileSync(join(path, 'cli.tfrc'), '');
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function run(path, args) {
  const result = spawnSync(process.execPath, [cli, 'import', ...args], {
    cwd: path,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      CHECKPOINT_DISABLE: '1',
      TF_CLI_CONFIG_FILE: join(path, 'cli.tfrc'),
      TF_DATA_DIR: join(path, '.terraform'),
      TF_IN_AUTOMATION: '1',
      NO_COLOR: '1',
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  return result.stderr;
}

function runSuccess(path, args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: path,
    encoding: 'utf8',
    timeout: 90_000,
    env: {
      ...process.env,
      CHECKPOINT_DISABLE: '1',
      TF_CLI_CONFIG_FILE: join(path, 'cli.tfrc'),
      TF_DATA_DIR: join(path, '.terraform'),
      TF_IN_AUTOMATION: '1',
      NO_COLOR: '1',
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

test('reports import configuration, state configuration, and state parse failures', (t) => {
  const invalidConfiguration = directory(t, 'terraform-import-invalid-config-');
  writeFileSync(join(invalidConfiguration, 'main.tf'), 'resource {\n');
  assert.match(run(invalidConfiguration, ['-lock=false', 'terraform_data.item', 'record']), /Expected closing brace/);

  const configurationDirectory = directory(t, 'terraform-import-config-root-');
  writeFileSync(join(configurationDirectory, 'main.tf'), 'resource "terraform_data" "item" { input = "ready" }\n');
  const stateDirectory = directory(t, 'terraform-import-state-config-');
  writeFileSync(join(stateDirectory, 'main.tf'), 'resource {\n');
  assert.match(run(stateDirectory, [
    '-chdir', stateDirectory, '-config', configurationDirectory, '-lock=false', 'terraform_data.item', 'record',
  ]), /Expected closing brace/);

  const malformedState = directory(t, 'terraform-import-malformed-state-');
  writeFileSync(join(malformedState, 'main.tf'), 'resource "terraform_data" "item" { input = "ready" }\n');
  writeFileSync(join(malformedState, 'broken.tfstate'), '{');
  assert.match(run(malformedState, ['-lock=false', '-state=broken.tfstate', 'terraform_data.item', 'record']), /JSON|parse|state/i);
});

test('rejects an address that has no provider-managed configuration instance', (t) => {
  const path = directory(t, 'terraform-import-unmatched-resource-');
  writeFileSync(join(path, 'main.tf'), 'resource "terraform_data" "item" { input = "ready" }\n');
  assert.match(run(path, ['-lock=false', 'terraform_data.missing', 'record']), /No configured provider-managed resource instance matches address/);
});

test('plans imports for installed module trees and indexed provider resources', { skip: process.platform === 'win32' }, (t) => {
  const modulePath = directory(t, 'terraform-import-module-coverage-');
  mkdirSync(join(modulePath, 'child'));
  writeFileSync(join(modulePath, 'main.tf'), 'module "child" { source = "./child" }\n');
  writeFileSync(join(modulePath, 'child', 'main.tf'), 'resource "terraform_data" "item" { input = "ready" }\n');
  assert.match(run(modulePath, ['-lock=false', 'module.child.terraform_data.item', 'record']),
    /No configured provider-managed resource instance matches address/);

  const providerPath = directory(t, 'terraform-import-indexed-provider-coverage-');
  const source = 'registry.terraform.io/example/example';
  const osName = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const providerDirectory = join(providerPath, 'mirror', ...source.split('/'), '0.1.0', `${osName}_${architecture}`);
  mkdirSync(providerDirectory, { recursive: true });
  const provider = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));
  const quote = (value) => value.replaceAll("'", "'\\''");
  writeFileSync(join(providerDirectory, 'terraform-provider-example_v0.1.0'),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(provider)}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(providerPath, 'main.tf'), `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
resource "example_item" "items" {
  for_each = { east = "east" }
  name = each.value
}
resource "example_item" "numbered" {
  count = 1
  name = "zero"
}
`);
  runSuccess(providerPath, ['init', '-input=false', `-plugin-dir=${join(providerPath, 'mirror')}`]);
  assert.match(runSuccess(providerPath, ['import', '-lock=false', 'example_item.items["east"]', 'east']),
    /Imported "east" into example_item\.items\["east"\]/);
  assert.match(runSuccess(providerPath, ['import', '-lock=false', 'example_item.numbered[0]', 'zero']),
    /Imported "zero" into example_item\.numbered\[0\]/);
});
