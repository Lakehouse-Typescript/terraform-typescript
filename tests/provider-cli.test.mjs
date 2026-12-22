import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { providersCommand } from '../dist/providers/requirements.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const identityProvider = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'terraform-provider-cli-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function runCli(path, args, status = 0) {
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
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

function providerProject(t, config) {
  const path = directory(t);
  const providerSource = 'registry.terraform.io/example/example';
  const os = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const target = `${os}_${architecture}`;
  const mirror = join(path, 'mirror');
  const providerDirectory = join(mirror, ...providerSource.split('/'), '0.1.0', target);
  mkdirSync(providerDirectory, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  const executable = `terraform-provider-example_v0.1.0${os === 'windows' ? '.exe' : ''}`;
  writeFileSync(join(providerDirectory, executable),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(identityProvider)}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(path, 'cli.tfrc'), '');
  writeFileSync(join(path, 'main.tf'), `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
${config}`);
  runCli(path, ['init', `-plugin-dir=${mirror}`]);
  return path;
}

test('provider commands report requirements and handle help and invalid options', (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'cli.tfrc'), '');
  const lockPath = join(path, 'built-in-only');
  mkdirSync(lockPath);
  writeFileSync(join(lockPath, 'cli.tfrc'), '');
  writeFileSync(join(lockPath, 'main.tf'), 'resource "terraform_data" "item" { input = "ready" }\n');
  writeFileSync(join(path, 'main.tf'), `resource "terraform_data" "item" { input = "ready" }
module "child" { source = "./child" }
`);
  mkdirSync(join(path, 'child'));
  writeFileSync(join(path, 'child', 'main.tf'), `terraform {
  required_providers { demo = { source = "example/demo", version = ">= 1.0.0" } }
}
resource "terraform_data" "nested" { input = "ready" }
`);
  runCli(path, ['get']);

  const lockHelp = runCli(lockPath, ['providers', 'lock', '--help']);
  assert.match(lockHelp.stdout, /providers lock/);
  assert.match(runCli(lockPath, ['providers', 'lock', '-platform=bad'], 1).stderr, /OS_ARCH/);
  assert.match(runCli(lockPath, ['providers', 'lock', '-net-mirror=http://mirror.test'], 1).stderr, /HTTPS/);
  assert.match(runCli(lockPath, ['providers', 'lock', '-enable-plugin-cache=maybe'], 1).stderr, /accepts true or false/);

  const locked = runCli(lockPath, ['providers', 'lock', '-platform=LINUX_AMD64', '-platform=linux_amd64',
    '-enable-plugin-cache=false', '-no-color']);
  assert.match(locked.stdout, /Locked 0 providers across 0 platform packages/);

  const mirrorHelp = runCli(lockPath, ['providers', 'mirror', '--help']);
  assert.match(mirrorHelp.stdout, /providers mirror/);
  assert.match(runCli(lockPath, ['providers', 'mirror', '-lock-file=maybe', 'target'], 1).stderr, /accepts true or false/);
  assert.match(runCli(lockPath, ['providers', 'mirror', '-platform=bad', 'target'], 1).stderr, /OS_ARCH/);
  const mirrored = runCli(lockPath, ['providers', 'mirror', '-platform=linux_amd64', '-lock-file=false', 'mirror']);
  assert.match(mirrored.stdout, /Mirrored 0 provider packages for 0 providers/);

  const providersHelp = runCli(path, ['providers', '--help']);
  assert.match(providersHelp.stdout, /Inspect and manage providers/);
  const reported = runCli(path, ['providers']);
  assert.match(reported.stdout, /provider\[terraform\.io\/builtin\/terraform\]/);
  assert.match(reported.stdout, /provider\[registry\.terraform\.io\/example\/demo\] >= 1\.0\.0/);
  assert.match(reported.stdout, /module\.child/);
});

test('providers resolves variable module sources and reports providers from state', { skip: process.platform === 'win32' }, (t) => {
  const path = directory(t);
  const child = join(path, 'child');
  mkdirSync(child);
  writeFileSync(join(path, 'cli.tfrc'), '');
  writeFileSync(join(path, 'main.tf'), `variable "module_source" {
  type = string
  default = "./child"
  const = true
}
module "child" { source = var.module_source }
`);
  writeFileSync(join(child, 'main.tf'), `terraform {
  required_providers { demo = { source = "example/demo", version = ">= 1.0.0" } }
}
resource "terraform_data" "nested" { input = "ready" }
`);
  writeFileSync(join(path, 'modules.tfvars'), 'module_source = "./child"\n');
  runCli(path, ['get', '-var', 'module_source=./child']);
  const reported = runCli(path, ['providers', '-var-file', 'modules.tfvars', '-no-color']);
  assert.match(reported.stdout, /module\.child/);
  assert.match(reported.stdout, /provider\[registry\.terraform\.io\/example\/demo\] >= 1\.0\.0/);
  assert.match(runCli(path, ['providers', '-var=module_source=./child', '-input=false']).stdout, /module\.child/);
  assert.match(runCli(path, ['providers', '-var-file=modules.tfvars']).stdout, /module\.child/);

  const sourced = providerProject(t, 'resource "example_item" "item" { name = "one" }\n');
  runCli(sourced, ['apply', '-auto-approve']);
  const stateProviders = runCli(sourced, ['providers', '-chdir=.']);
  assert.match(stateProviders.stdout, /Providers required by state:[\s\S]*provider\[registry\.terraform\.io\/example\/example\]/);
  assert.match(runCli(sourced, ['providers', '-chdir', '.']).stdout, /Providers required by state/);
  assert.match(runCli(sourced, ['providers', '--', '.']).stdout, /Providers required by state/);
  const state = JSON.parse(readFileSync(join(sourced, 'terraform.tfstate'), 'utf8'));
  state.resources[0].provider = 'invalid-provider-address';
  writeFileSync(join(sourced, 'terraform.tfstate'), JSON.stringify(state));
  assert.doesNotMatch(runCli(sourced, ['providers']).stdout, /Providers required by state/);
});

test('providers reports configuration errors and validates option values', async (t) => {
  const empty = directory(t);
  writeFileSync(join(empty, 'cli.tfrc'), '');
  assert.match(runCli(empty, ['providers'], 1).stderr, /No configuration files/);

  const invalid = directory(t);
  writeFileSync(join(invalid, 'cli.tfrc'), '');
  writeFileSync(join(invalid, 'main.tf'), 'resource {\n');
  assert.match(runCli(invalid, ['providers'], 1).stderr, /error: Expected closing brace/);

  const valid = directory(t);
  writeFileSync(join(valid, 'cli.tfrc'), '');
  writeFileSync(join(valid, 'main.tf'), 'resource "terraform_data" "item" { input = "ready" }\n');
  assert.match(runCli(valid, ['providers', '-help']).stdout, /Inspect and manage providers/);
  assert.match(runCli(valid, ['providers', '.']).stdout, /Providers required by configuration/);
  assert.match(runCli(valid, ['providers', '-chdir='], 1).stderr, /requires a directory/);
  assert.match(runCli(valid, ['providers', '-var'], 1).stderr, /requires a name=value assignment/);
  assert.match(runCli(valid, ['providers', '-var-file='], 1).stderr, /requires a path/);
  assert.match(runCli(valid, ['providers', '-unknown'], 1).stderr, /Unknown providers option/);
  assert.match(runCli(valid, ['providers', 'first', 'second'], 1).stderr, /Usage: terraform-ts providers/);

  const missingModule = directory(t);
  writeFileSync(join(missingModule, 'cli.tfrc'), '');
  writeFileSync(join(missingModule, 'main.tf'), 'module "child" { source = "./child" }\n');
  mkdirSync(join(missingModule, 'child'));
  writeFileSync(join(missingModule, 'child', 'main.tf'), 'output "value" { value = "ready" }\n');
  assert.match(runCli(missingModule, ['providers'], 1).stderr, /Run terraform-ts init to install all modules/);

  const invalidState = directory(t);
  writeFileSync(join(invalidState, 'cli.tfrc'), '');
  writeFileSync(join(invalidState, 'main.tf'), 'resource "terraform_data" "item" { input = "ready" }\n');
  writeFileSync(join(invalidState, 'terraform.tfstate'), '{ invalid');
  assert.match(runCli(invalidState, ['providers'], 1).stderr, /state|JSON|parse/i);

  const captured = [];
  let optionErrors = '';
  const originalWrite = process.stdout.write;
  const originalOptionErrorWrite = process.stderr.write;
  process.stdout.write = (chunk) => { captured.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { optionErrors += String(chunk); return true; };
  try {
    assert.equal(await providersCommand(['-help']), 0);
    assert.equal(await providersCommand(['--help']), 0);
    assert.equal(await providersCommand(['-chdir', valid]), 0);
    assert.equal(await providersCommand(['-chdir', valid, '-var', 'module_source=./child']), 0);
    assert.equal(await providersCommand(['-chdir']), 1);
    assert.equal(await providersCommand(['-chdir', valid, '-var-file']), 1);
  } finally {
    process.stdout.write = originalWrite;
    process.stderr.write = originalOptionErrorWrite;
  }
  assert.match(captured.join(''), /Show provider requirements[\s\S]*Providers required by configuration/);
  assert.match(optionErrors, /Option -chdir requires a directory/);
  assert.match(optionErrors, /Option -var-file requires a path/);

  const originalErrorWrite = process.stderr.write;
  let reportedError = '';
  process.stdout.write = () => { throw 'output stream failed'; };
  process.stderr.write = (chunk) => { reportedError += String(chunk); return true; };
  try {
    assert.equal(await providersCommand(['-chdir', valid]), 1);
  } finally {
    process.stdout.write = originalWrite;
    process.stderr.write = originalErrorWrite;
  }
  assert.match(reportedError, /output stream failed/);
});

test('get resolves module variables and validates options and configuration', (t) => {
  const path = directory(t);
  const child = join(path, 'child');
  mkdirSync(child);
  writeFileSync(join(path, 'cli.tfrc'), '');
  writeFileSync(join(path, 'main.tf'), `variable "module_source" {
  type = string
  default = "./child"
  const = true
}
module "child" { source = var.module_source }
`);
  writeFileSync(join(child, 'main.tf'), 'output "ready" { value = "yes" }\n');
  writeFileSync(join(path, 'module-source.tfvars'), 'module_source = "./child"\n');

  const variableFile = runCli(path, ['get', '-update=true', '-var-file=module-source.tfvars']);
  assert.match(variableFile.stdout, /child in child/);
  assert.match(runCli(path, ['get', '-var-file', 'module-source.tfvars']).stdout, /child in child/);
  const assignment = runCli(path, ['get', '-update=false', '-var=module_source=./child', '-no-color']);
  assert.match(assignment.stdout, /child in child/);
  assert.match(runCli(path, ['get', '--help']).stdout, /Download and install modules/);

  const empty = directory(t);
  writeFileSync(join(empty, 'cli.tfrc'), '');
  assert.match(runCli(empty, ['get'], 1).stderr, /Root module not found/);
  const invalid = directory(t);
  writeFileSync(join(invalid, 'cli.tfrc'), '');
  writeFileSync(join(invalid, 'main.tf'), 'resource {\n');
  assert.match(runCli(invalid, ['get'], 1).stderr, /Expected closing brace/);
  assert.match(runCli(path, ['get', '-unknown'], 1).stderr, /Unknown get option/);
  assert.match(runCli(path, ['get', '-var'], 1).stderr, /requires a name=value assignment/);
  assert.match(runCli(path, ['get', '-var-file'], 1).stderr, /requires a path/);
  assert.match(runCli(path, ['get', '-var-file='], 1).stderr, /requires a path/);
  assert.match(runCli(path, ['get', 'unexpected'], 1).stderr, /Usage: terraform-ts get/);
});

test('module reports render local nested modules in text and JSON', (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'cli.tfrc'), '');
  mkdirSync(join(path, 'outer', 'inner'), { recursive: true });
  writeFileSync(join(path, 'main.tf'), 'module "outer" { source = "./outer" }\n');
  writeFileSync(join(path, 'outer', 'main.tf'), 'module "inner" { source = "./inner" }\n');
  writeFileSync(join(path, 'outer', 'inner', 'main.tf'), 'output "value" { value = "ready" }\n');
  runCli(path, ['get']);

  const help = runCli(path, ['modules', '-help']);
  assert.match(help.stdout, /Show declared modules/);
  assert.match(runCli(path, ['modules', '-unknown'], 1).stderr, /Unknown modules option/);
  assert.match(runCli(path, ['modules', 'unexpected'], 1).stderr, /Usage: terraform-ts modules/);

  const text = runCli(path, ['modules']);
  assert.match(text.stdout, /"outer"\[\.\/outer\]/);
  assert.match(text.stdout, /"inner"\[\.\/inner\]/);
  const json = runCli(path, ['modules', '-json']);
  assert.deepEqual(JSON.parse(json.stdout).modules, [
    { key: 'outer', source: './outer', version: '' },
    { key: 'outer.inner', source: './inner', version: '' },
  ]);
});

test('import handles provider state, variables, state paths, and duplicate addresses', {
  skip: process.platform === 'win32',
}, (t) => {
  const path = providerProject(t, `variable "name" {
  type = string
  default = "imported"
}
resource "example_item" "item" { name = var.name }
`);
  writeFileSync(join(path, 'import.tfvars'), 'name = "imported"\n');

  const imported = runCli(path, [
    'import',
    '-chdir=.', '-config=.', '-lock-timeout=10ms', '-var-file=import.tfvars', '-var=name=imported',
    '-state=source', '-state-out=destination', '-backup=-', '-no-color', '-input=false',
    'example_item.item', 'id-imported',
  ]);
  assert.match(imported.stdout, /Imported "id-imported" into example_item\.item/);
  const saved = JSON.parse(readFileSync(join(path, 'destination'), 'utf8'));
  assert.equal(saved.resources[0].instances[0].attributes.id, 'id-imported');
  assert.equal(saved.resources[0].instances[0].attributes.name, 'imported');

  const schema = runCli(path, ['providers', 'schema', '-json']);
  const providerSchema = JSON.parse(schema.stdout).provider_schemas['registry.terraform.io/example/example'];
  assert.equal(providerSchema.resource_schemas.example_item.block.attributes.name.type, 'string');
  assert.equal(providerSchema.resource_identity_schemas.example_item.attributes.id.required_for_import, true);

  const duplicate = runCli(path, ['import', '-state=destination', 'example_item.item', 'id-imported'], 1);
  assert.match(duplicate.stderr, /already managed by Terraform/);
});

test('import reports invalid usage and option values before reading configuration', (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'cli.tfrc'), '');
  for (const [args, message] of [
    [[], /Usage: terraform-ts import/],
    [['-state'], /requires a path/],
    [['-chdir'], /requires a directory/],
    [['-lock-timeout=bad', 'example_item.item', 'id'], /must use ms, s, m, or h/],
    [['-lock-timeout=9007199254740992h', 'example_item.item', 'id'], /too large or precise/],
    [['-not-supported', 'example_item.item', 'id'], /not supported by import/],
  ]) {
    const result = runCli(path, ['import', ...args], 1);
    assert.match(result.stderr, message);
  }
});
