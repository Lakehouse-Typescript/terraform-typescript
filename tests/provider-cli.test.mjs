import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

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
