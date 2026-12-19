import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { commandHelp } from '../dist/commands/help.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

test('shows help for core commands and nested commands', () => {
  assert.match(commandHelp('plan', ['-no-color', '-help']), /-detailed-exitcode/u);
  assert.match(commandHelp('state', ['mv', '--help']), /SOURCE DESTINATION/u);
  assert.match(commandHelp('workspace', ['new', '-help']), /-no-select/u);
  assert.match(commandHelp('providers', ['schema', '-h']), /-json/u);
  assert.match(commandHelp('state', ['-help']), /replace-provider/u);
});

test('preserves option values and delegates other commands', () => {
  assert.equal(commandHelp('plan', ['-out', '-help']), undefined);
  assert.equal(commandHelp('plan', ['--', '-help']), undefined);
  assert.equal(commandHelp('state', ['show', '-help']), undefined);
  assert.equal(commandHelp('constructor', ['-help']), undefined);
  assert.equal(commandHelp('version', ['-help']), undefined);
});

test('prints command help before loading configuration', () => {
  const result = spawnSync(process.execPath, [cli, 'plan', '-help'], { encoding: 'utf8', timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage: terraform-ts plan/u);
  assert.equal(result.stderr, '');
});
