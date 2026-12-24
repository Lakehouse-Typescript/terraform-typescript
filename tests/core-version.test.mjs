import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { validateCoreVersion } from '../dist/config/core-version.js';
import { parseHcl } from '../dist/hcl/parser.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function fixture(t, files) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-version-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const filename = join(directory, name);
    mkdirSync(join(filename, '..'), { recursive: true });
    writeFileSync(filename, content);
  }
  return directory;
}

function check(constraint, compatibility = true) {
  const parsed = parseHcl('terraform { required_version = ' + JSON.stringify(constraint) + ' }');
  assert.deepEqual(parsed.diagnostics, []);
  return validateCoreVersion(parsed.body.items, compatibility);
}

function run(directory, args, input) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: directory, input, encoding: 'utf8', timeout: 60_000 });
  if (result.error) throw result.error;
  return result;
}

test('checks Terraform core constraints and version syntax', () => {
  for (const constraint of ['1.17.3', 'v1.17.3+build', '>= 1.0, < 2.0', '~> 1.17', '~> 1.17.2', '~> 0', '!= 1.17.2']) {
    assert.deepEqual(check(constraint), [], constraint);
  }
  for (const constraint of ['1', '1.17', '>= 2.0', '~> 1.16.0', '!= 1.17.3', '~> 1.17.3.0']) {
    assert.equal(check(constraint)[0]?.summary, 'Unsupported Terraform Core version', constraint);
    assert.deepEqual(check(constraint, false), [], constraint);
  }
  for (const constraint of ['', 'banana', '>= 1.0,, < 2.0']) {
    assert.equal(check(constraint)[0]?.summary, 'Invalid version constraint', constraint);
  }
  assert.equal(check('>= 1.17.3-beta.1')[0]?.summary, 'Invalid required_version constraint');
  assert.deepEqual(check('> 1.17.2, <= 1.17.3'), []);
  assert.equal(check('> 1.17.3')[0]?.summary, 'Unsupported Terraform Core version');
  assert.equal(check('<= 1.17.2')[0]?.summary, 'Unsupported Terraform Core version');
  assert.deepEqual(check(null), []);
  assert.equal(check('9223372036854775808')[0]?.summary, 'Invalid version constraint');
});

test('reports evaluation diagnostics for a non-constant core version expression', () => {
  const parsed = parseHcl('terraform { required_version = var.version }');
  assert.deepEqual(parsed.diagnostics, []);
  const [diagnostic] = validateCoreVersion(parsed.body.items, true);
  assert.equal(diagnostic?.summary, 'Invalid version constraint');
  assert.equal(diagnostic?.detail, 'Reference to undeclared value "var".');
  assert.deepEqual(validateCoreVersion(parseHcl('variable "value" { type = string }').body.items, true), []);
});

test('checks merged native and JSON constraints', async (t) => {
  const directory = fixture(t, {
    'main.tf.json': JSON.stringify({ terraform: { required_version: '>= 2.0' } }),
    'override.tf': 'terraform { required_version = "~> 1.17.0" }',
  });
  const configuration = await loadConfiguration(directory, { checkCoreVersion: true });
  assert.deepEqual(configuration.diagnostics, []);
});

test('enforces the core version for initialization, validation, and planning', (t) => {
  const directory = fixture(t, { 'main.tf': 'terraform { required_version = ">= 2.0" }' });
  for (const args of [['init', '-input=false'], ['validate'], ['plan', '-input=false']]) {
    const result = run(directory, args);
    assert.equal(result.status, 1, args.join(' ') + result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /Unsupported Terraform Core version/);
  }
  const consoleResult = run(directory, ['console'], '1\n');
  assert.equal(consoleResult.status, 0, consoleResult.stderr);
  assert.equal(consoleResult.stdout.trim(), '1');
});

test('checks version constraints in child modules', (t) => {
  const directory = fixture(t, {
    'main.tf': 'module "child" { source = "./child" }',
    'child/main.tf': 'terraform { required_version = ">= 2.0" }',
  });
  const result = run(directory, ['init', '-input=false']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /Unsupported Terraform Core version/);
});
