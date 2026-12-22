import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function run(args, cwd) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 120_000 });
  assert.ifError(result.error);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('CLI handles root help, global directory options, and command errors', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-cli-dispatch-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const help = run([], directory);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: terraform-ts <command> \[options\]/);
  assert.match(help.stdout, /providers schema -json/);

  const missingDirectory = run(['-chdir'], directory);
  assert.equal(missingDirectory.status, 1);
  assert.match(missingDirectory.stderr, /Option -chdir requires a directory/);
  assert.doesNotMatch(missingDirectory.stdout, /Usage: terraform-ts <command>/);

  const emptyDirectory = run(['-chdir='], directory);
  assert.equal(emptyDirectory.status, 1);
  assert.match(emptyDirectory.stderr, /Option -chdir requires a directory/);

  const versionAfterChdir = run(['-chdir', directory, '--version'], process.cwd());
  assert.equal(versionAfterChdir.status, 0);
  assert.match(versionAfterChdir.stdout, /compatibility target: Terraform CLI 1\.17\.3/);

  const invalidValidateOption = run(['validate', '-not-a-validate-option'], directory);
  assert.equal(invalidValidateOption.status, 1);
  assert.match(invalidValidateOption.stderr, /Error parsing validate options/);

  const unknownCommand = run(['not-a-terraform-command'], directory);
  assert.equal(unknownCommand.status, 1);
  assert.match(unknownCommand.stderr, /Unknown command: not-a-terraform-command/);
});

test('metadata and Stacks commands render help and validate JSON flags', () => {
  assert.equal(run(['metadata', '--help']).status, 0);
  assert.match(run(['metadata']).stderr, /A metadata command is required/);
  assert.match(run(['metadata', 'unknown']).stderr, /Unknown metadata command/);
  assert.match(run(['metadata', 'functions']).stderr, /requires the -json flag/);
  assert.equal(run(['metadata', 'functions', '--json']).status, 0);
  assert.equal(run(['metadata', 'functions', '-json', '-no-color']).status, 0);
  assert.equal(run(['metadata', 'functions', '-h']).status, 0);
  assert.match(run(['metadata', 'functions', '-json=false']).stderr, /requires the -json flag/);
  assert.match(run(['metadata', 'functions', '-json=maybe']).stderr, /Invalid value/);
  assert.match(run(['metadata', 'functions', '-unknown']).stderr, /Unknown option/);

  assert.match(run(['stacks']).stdout, /Usage: terraform-ts stacks/);
  assert.match(run(['stacks', '-no-color']).stdout, /Usage: terraform-ts stacks/);
  assert.equal(run(['stacks', '--help']).status, 0);
  assert.match(run(['stacks', '-chdir']).stderr, /requires a directory/);
  assert.match(run(['stacks', '-plugin-cache-dir']).stderr, /requires a directory/);
  assert.match(run(['stacks', 'unsupported']).stderr, /Unsupported Terraform Stacks command/);
  assert.equal(run(['stacks', 'version', '-help']).status, 0);
  assert.match(run(['stacks', 'version', '-json=maybe']).stderr, /invalid boolean value/);
  assert.equal(run(['stacks', 'version', '-json=false']).status, 0);
  assert.match(run(['stacks', 'version', '-unknown']).stderr, /flag provided but not defined/);
  assert.match(run(['stacks', '-stacks-version', '-json']).stdout, /terraform_stacks_plugin_version/);
  assert.match(run(['stacks', 'version', '-json']).stdout, /terraform_stacks_plugin_version/);
  assert.equal(run(['stacks', 'providers-lock', '-invalid']).status, 1);
  assert.equal(run(['stacks', 'fmt', '-invalid']).status, 1);
  assert.equal(run(['stacks', 'list', '-invalid']).status, 1);

  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-stacks-chdir-'));
  try {
    assert.equal(run(['stacks', '-chdir', directory, 'version']).status, 0);
    assert.equal(run(['stacks', '-chdir', join(directory, 'missing'), 'version']).status, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('CLI dispatches local command handlers before they report invalid options', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-cli-handlers-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const commands = [
    ['logout', '-invalid'],
    ['taint', '-invalid'],
    ['untaint', '-invalid'],
    ['import', '-invalid'],
    ['validate', '-invalid'],
    ['test', '-invalid'],
    ['fmt', '-invalid'],
    ['console', '-invalid'],
    ['graph', '-invalid'],
    ['state', '-invalid'],
    ['force-unlock', '-invalid'],
    ['plan', '-invalid'],
    ['apply', '-invalid'],
    ['destroy', '-invalid'],
    ['refresh', '-invalid'],
    ['show', '-invalid'],
    ['output', '-invalid'],
    ['workspace', '-invalid'],
    ['providers', '-invalid'],
    ['providers', 'schema', '-invalid'],
    ['providers', 'lock', '-invalid'],
    ['providers', 'mirror', '-invalid'],
    ['modules', '-invalid'],
    ['query', '-invalid'],
  ];
  for (const args of commands) {
    const result = run(args, directory);
    assert.notEqual(result.status, null, args.join(' '));
  }
});
