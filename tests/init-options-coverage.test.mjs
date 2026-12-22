import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function run(args, cwd) {
  const result = spawnSync(process.execPath, [cli, 'init', ...args], {
    cwd, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  return result;
}

test('initializes with supported backend, module, lock, input, and plugin options', (t) => {
  const launch = mkdtempSync(join(tmpdir(), 'terraform-init-options-'));
  const directory = join(launch, 'workspace');
  mkdirSync(directory);
  mkdirSync(join(directory, 'specs'));
  writeFileSync(join(directory, 'main.tf'), 'terraform {}\n');
  writeFileSync(join(directory, 'backend.hcl'), 'path = \"terraform.tfstate\"\n');
  t.after(() => rmSync(launch, { recursive: true, force: true }));
  const result = run([
    '-chdir', directory, `-chdir=${directory}`,
    '-test-directory', 'tests', '-test-directory=specs',
    '-plugin-dir', '.', `-plugin-dir=${directory}`, '-plugin-dir=',
    '-backend-config', 'path=terraform.tfstate', '-backend-config=path=terraform.tfstate',
    '-backend-config', 'backend.hcl', '-backend-config=backend.hcl',
    '-backend=false', '-backend=true', '-get=false', '-get=true',
    '-lockfile', 'readonly', '-lockfile=readonly',
    '-input=true', '-input=false', '-input=true', '-no-color=',
  ], launch);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /successfully initialized/);

  const noModules = run(['-backend=false', '-get=false', '-upgrade', '-plugin-dir='], launch);
  assert.equal(noModules.status, 0, noModules.stdout + noModules.stderr);
  const missingPluginFile = mkdtempSync(join(tmpdir(), 'terraform-init-plugin-options-'));
  t.after(() => rmSync(missingPluginFile, { recursive: true, force: true }));
  writeFileSync(join(missingPluginFile, 'main.tf'), 'terraform {}\n');
  const emptyPlugin = run(['-backend=false', '-get=false', '-plugin-dir='], missingPluginFile);
  assert.equal(emptyPlugin.status, 0, emptyPlugin.stdout + emptyPlugin.stderr);
});

test('rejects malformed and incompatible initialization options', (t) => {
  const launch = mkdtempSync(join(tmpdir(), 'terraform-init-options-'));
  t.after(() => rmSync(launch, { recursive: true, force: true }));
  const cases = [
    [['-lockfile'], /accepts only the value readonly/],
    [['-chdir'], /requires a directory/],
    [['-test-directory'], /requires a directory path/],
    [['-test-directory', '-json'], /requires a directory path/],
    [['-test-directory='], /requires a directory path/],
    [['-plugin-dir'], /requires a directory path/],
    [['-backend-config'], /requires a file path or KEY=VALUE assignment/],
    [['-backend-config='], /requires a file path or KEY=VALUE assignment/],
    [['-input=maybe'], /must be true or false/],
    [['-unknown'], /Unsupported init option/],
    [['unexpected'], /Unexpected init argument/],
    [['-upgrade', '-lockfile=readonly'], /cannot be used together/],
    [['-reconfigure', '-migrate-state'], /cannot be used together/],
    [['-backend=false', '-migrate-state'], /requires backend initialization/],
    [['-backend=false', '-force-copy'], /requires backend initialization/],
    [['-test-directory=..'], /must select a directory beneath/],
    [[`-test-directory=${resolve(launch, '..')}`], /must select a directory beneath/],
  ];
  for (const [args, message] of cases) {
    const result = run(args, launch);
    assert.equal(result.status, 1, `${args.join(' ')}\n${result.stdout}${result.stderr}`);
    assert.match(result.stderr, message, args.join(' '));
  }
});


test('reports configuration diagnostics before installing providers', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-init-invalid-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'resource {');
  const result = run(['-backend=false', '-get=false'], directory);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /Expected closing brace/);
});
