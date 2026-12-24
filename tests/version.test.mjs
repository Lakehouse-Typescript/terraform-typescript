import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import manifest from '../package.json' with { type: 'json' };
import { TERRAFORM_CORE_VERSION, TERRAFORM_TYPESCRIPT_VERSION } from '../dist/version.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const lock = `provider "registry.terraform.io/hashicorp/null" {
  version = "3.2.4"
}
provider "example.com/example/test" {
  version = "2.0.0"
}
`;

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-version-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function run(directory, args, executable = process.execPath, prefix = [cli]) {
  const result = spawnSync(executable, [...prefix, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 30_000, env: { ...process.env, CHECKPOINT_DISABLE: '1' },
  });
  assert.ifError(result.error);
  return result;
}

test('reports the compatibility version and locked provider selections as JSON', (t) => {
  const directory = fixture(t);
  writeFileSync(join(directory, '.terraform.lock.hcl'), lock);
  for (const args of [['version', '-json'], ['-version', '--json=true'], ['--version', '-json']]) {
    const result = run(directory, args);
    assert.equal(result.status, 0, result.stderr);
    const version = JSON.parse(result.stdout);
    assert.equal(version.format_version, '1.0');
    assert.equal(version.terraform_version, TERRAFORM_CORE_VERSION);
    assert.match(version.platform, /^[a-z0-9]+_[a-z0-9]+$/u);
    assert.deepEqual(version.provider_selections, {
      'example.com/example/test': '2.0.0', 'registry.terraform.io/hashicorp/null': '3.2.4',
    });
    assert.equal(version.terraform_outdated, false);
  }
  const plain = run(directory, ['version', '-json=false']);
  assert.equal(plain.status, 0);
  assert.match(plain.stdout, new RegExp('Terraform TypeScript v' + TERRAFORM_TYPESCRIPT_VERSION.replaceAll('.', '\\.'), 'u'));
  assert.match(plain.stdout, /\+ provider registry\.terraform\.io\/hashicorp\/null v3\.2\.4/u);
  assert.equal(run(directory, ['version', '-no-color']).status, 0);
  assert.equal(run(directory, ['version', '--', '-unknown']).status, 0);
});

test('handles missing and invalid lock files and version options', (t) => {
  const directory = fixture(t);
  assert.deepEqual(JSON.parse(run(directory, ['version', '-json']).stdout).provider_selections, {});
  writeFileSync(join(directory, '.terraform.lock.hcl'), 'provider "broken" { version =');
  assert.deepEqual(JSON.parse(run(directory, ['version', '-json']).stdout).provider_selections, {});
  assert.equal(run(directory, ['version', '-json=maybe']).status, 1);
  assert.equal(run(directory, ['version', '-unknown']).status, 1);
  assert.match(run(directory, ['version', '-help']).stdout, /-json/u);
});

test('matches the reference version JSON when available', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => {
  const directory = fixture(t);
  writeFileSync(join(directory, '.terraform.lock.hcl'), lock);
  const reference = run(directory, ['version', '-json'], process.env.TERRAFORM_REFERENCE, []);
  assert.equal(reference.status, 0, reference.stderr);
  const actual = JSON.parse(run(directory, ['version', '-json']).stdout);
  const expected = JSON.parse(reference.stdout);
  assert.equal(actual.format_version, expected.format_version);
  assert.equal(actual.platform, expected.platform);
  assert.deepEqual(actual.provider_selections, expected.provider_selections);
});

test('--version reports the installed package release', (t) => {
  const result = run(fixture(t), ['--version']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`Terraform TypeScript v${manifest.version} (`), result.stdout);
});
