import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { writeZipArchive } from '../dist/files/zip-write.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const provider = process.env.TERRAFORM_TEST_PROVIDER_DIR;
const reference = process.env.TERRAFORM_REFERENCE;
const source = provider && join(provider, '.terraform/providers/registry.terraform.io/hashicorp');

function fixture(t) {
  const parent = mkdtempSync(join(tmpdir(), 'terraform-plugin-dirs-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, 'root');
  mkdirSync(root);
  const cliConfig = join(parent, 'cli.tfrc');
  writeFileSync(cliConfig, 'provider_installation {\n  direct { exclude = ["*/*"] }\n}\n');
  writeFileSync(join(root, 'main.tf'), `terraform {
  required_providers {
    local = { source = "hashicorp/local" }
    random = { source = "hashicorp/random" }
  }
}
resource "local_file" "item" {
  filename = "managed.txt"
  content = "ready"
}
resource "random_id" "item" { byte_length = 4 }
`);
  const run = (args, useReference = false, status = 0) => {
    const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
      cwd: root, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, TF_CLI_CONFIG_FILE: cliConfig, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };
  return { parent, root, run };
}

function checkDirectories(t, useReference) {
  const { parent, root, run } = fixture(t);
  for (const [mirror, type] of [['first', 'local'], ['second', 'random']]) {
    const target = join(parent, mirror, 'registry.terraform.io/hashicorp', type);
    mkdirSync(join(parent, mirror, 'registry.terraform.io/hashicorp'), { recursive: true });
    cpSync(join(source, type), target, { recursive: true, dereference: true });
  }
  run(['init', '-input=false', '-plugin-dir=../first', '-plugin-dir', '../second'], useReference);
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.terraform/plugin_path'), 'utf8')), ['../first', '../second']);
  run(['apply', '-auto-approve'], useReference);
  assert.equal(readFileSync(join(root, 'managed.txt'), 'utf8'), 'ready');
  assert.match(run(['init', '-upgrade', '-plugin-dir=../first', '-plugin-dir=../missing'], useReference, 1), /missing/);
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.terraform/plugin_path'), 'utf8')), ['../first', '../missing']);
  run(['destroy', '-auto-approve'], useReference);
  writeFileSync(join(root, 'main.tf'), '');
  run(['init', '-plugin-dir='], useReference);
  assert.equal(existsSync(join(root, '.terraform/plugin_path')), false);
}

test('init installs providers from multiple local mirrors', { skip: !provider || process.platform === 'win32' },
  (t) => checkDirectories(t, false));
test('local mirror selection matches Terraform', { skip: !provider || !reference || process.platform === 'win32' },
  (t) => checkDirectories(t, true));

test('Terraform can reuse the local mirror installation and lock', {
  skip: !provider || !reference || process.platform === 'win32',
}, (t) => {
  const { root, run } = fixture(t);
  const mirror = join(provider, '.terraform/providers');
  run(['init', '-plugin-dir=' + mirror]);
  run(['init', '-upgrade', '-plugin-dir=' + mirror], true);
  run(['plan'], true);
  run(['plan']);
  assert.equal(existsSync(join(root, '.terraform/plugin_path')), true);
});

test('init installs packed provider archives from a local mirror', { skip: !provider || process.platform === 'win32' }, (t) => {
  const { parent, root, run } = fixture(t);
  writeFileSync(join(root, 'main.tf'), `terraform {
  required_providers { local = { source = "hashicorp/local" } }
}
resource "local_file" "item" {
  filename = "managed.txt"
  content = "ready"
}
`);
  const version = readdirSync(join(source, 'local'))[0];
  const platform = readdirSync(join(source, 'local', version))[0];
  const packageDir = join(source, 'local', version, platform);
  const files = new Map(readdirSync(packageDir).map((name) => [name, readFileSync(join(packageDir, name))]));
  const mirror = join(parent, 'packed');
  const target = join(mirror, 'registry.terraform.io/hashicorp/local');
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'terraform-provider-local_' + version + '_' + platform + '.zip'), writeZipArchive(files));
  const link = join(parent, 'linked');
  symlinkSync(mirror, link, 'dir');
  run(['init', '-plugin-dir=' + link]);
  run(['apply', '-auto-approve']);
  assert.equal(readFileSync(join(root, 'managed.txt'), 'utf8'), 'ready');
});
