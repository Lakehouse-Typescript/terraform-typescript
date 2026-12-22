import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function runCli(directory, args, input = '', kind = 'terraform') {
  const command = kind === 'stacks' ? [cli, 'stacks', 'fmt', ...args] : [cli, 'fmt', ...args];
  const result = spawnSync(process.execPath, command, {
    cwd: directory, input, encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(result.error);
  return result;
}

function workspace(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-fmt-coverage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('formats stdin, lists differences, writes files, and emits diffs', { concurrency: false }, async (t) => {
  const directory = workspace(t);
  const source = 'resource "terraform_data" "item" { input="ready" }';
  const check = runCli(directory, ['-check', '-'], source);
  assert.equal(check.status, 3, check.stderr);
  const alreadyFormatted = runCli(directory, ['-check', '-'], 'resource "terraform_data" "item" { input = "ready" }\n');
  assert.equal(alreadyFormatted.status, 0, alreadyFormatted.stderr);
  const unchangedStdin = runCli(directory, ['-'], 'resource "terraform_data" "item" { input = "ready" }\n');
  assert.equal(unchangedStdin.status, 0, unchangedStdin.stderr);
  assert.ok(unchangedStdin.stdout.endsWith('\n'));
  const diff = runCli(directory, ['-diff', '-'], source);
  assert.equal(diff.status, 0, diff.stderr);
  assert.match(diff.stdout, /--- old\/<stdin>/);
  const output = runCli(directory, ['-write=false', '-list=false', '-'], source);
  assert.equal(output.status, 0, output.stderr);
  assert.match(output.stdout, /input = "ready"/);
  const invalid = runCli(directory, ['-check', '-'], 'resource {');
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /Expected closing brace/);
  const mixedInput = runCli(directory, ['-', 'main.tf']);
  assert.equal(mixedInput.status, 1);
  assert.match(mixedInput.stderr, /single target/);

  const filename = join(directory, 'main.tf');
  writeFileSync(filename, source);
  const checked = runCli(directory, ['-check', filename]);
  assert.equal(checked.status, 3);
  assert.match(checked.stdout, /main.tf/);
  const shown = runCli(directory, ['-diff', '-write=false', filename]);
  assert.equal(shown.status, 0);
  assert.match(shown.stdout, /main.tf/);
  assert.match(shown.stdout, /\+resource/);
  assert.equal(readFileSync(filename, 'utf8'), source);
  const written = runCli(directory, [filename, '-no-color=false']);
  assert.equal(written.status, 0);
  assert.match(readFileSync(filename, 'utf8'), /input = "ready"/);
});

test('recursively selects Terraform files and handles Stacks extensions and errors', { concurrency: false }, async (t) => {
  const directory = workspace(t);
  mkdirSync(join(directory, 'nested', 'deeper'), { recursive: true });
  mkdirSync(join(directory, '.terraform', 'ignored'), { recursive: true });
  mkdirSync(join(directory, '.git', 'ignored'), { recursive: true });
  for (const filename of [
    'main.tf', 'vars.tfvars', 'tests.tftest.hcl', 'mock.tfmock.hcl', 'list.tfquery.hcl',
    'nested/deeper/child.tf', '.terraform/ignored/hidden.tf', '.git/ignored/hidden.tf', 'notes.txt',
  ]) writeFileSync(join(directory, filename), filename.endsWith('.txt') ? 'skip' : 'resource "terraform_data" "item" { input="ready" }');
  const recursive = runCli(directory, ['-recursive', '-check']);
  assert.equal(recursive.status, 3);
  assert.match(recursive.stdout, /main.tf/);
  assert.match(recursive.stdout, /nested\/deeper\/child.tf/);
  assert.doesNotMatch(recursive.stdout, /\.terraform|\.git/);

  const noOp = runCli(directory, ['-write=false', '-list=false', join(directory, 'notes.txt')]);
  assert.equal(noOp.status, 0);
  assert.equal(noOp.stdout, '');

  writeFileSync(join(directory, 'component.tfcomponent.hcl'), 'variable "name" { default="ready" }');
  writeFileSync(join(directory, 'deployment.tfdeploy.hcl'), 'stack {name="demo"}');
  const stacks = runCli(directory, ['-check', '-recursive'], '', 'stacks');
  assert.equal(stacks.status, 3);
  assert.match(stacks.stdout, /component\.tfcomponent\.hcl/);
  assert.match(stacks.stdout, /deployment\.tfdeploy\.hcl/);
  const unsupported = runCli(directory, ['-check', join(directory, 'main.tf')], '', 'stacks');
  assert.equal(unsupported.status, 2);
  assert.match(unsupported.stderr, /Unsupported file extension/);
  const invalidHcl = join(directory, 'broken.tf');
  writeFileSync(invalidHcl, 'resource {');
  const diagnostic = runCli(directory, ['-check', invalidHcl]);
  assert.equal(diagnostic.status, 2);
  assert.match(diagnostic.stderr, /Expected closing brace/);
  const missing = runCli(directory, [join(directory, 'missing.tf')]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /Error discovering configuration files/);

  if (platform() !== 'win32') {
    const unreadable = join(directory, 'unreadable.tf');
    writeFileSync(unreadable, 'resource "terraform_data" "item" { input = "ready" }\n');
    chmodSync(unreadable, 0);
    const readFailure = runCli(directory, ['-check', unreadable]);
    chmodSync(unreadable, 0o600);
    assert.equal(readFailure.status, 2);
    assert.match(readFailure.stderr, /Error reading/);

    const unwritable = join(directory, 'unwritable.tf');
    writeFileSync(unwritable, 'resource "terraform_data" "item" { input="ready" }');
    chmodSync(unwritable, 0o444);
    const writeFailure = runCli(directory, [unwritable]);
    chmodSync(unwritable, 0o600);
    assert.equal(writeFailure.status, 2);
    assert.match(writeFailure.stderr, /Error writing/);

    const nonFile = runCli(directory, ['-check', '/dev/null']);
    assert.equal(nonFile.status, 0);
  }
});

test('shows help, validates flags, and supports list and write combinations', { concurrency: false }, async (t) => {
  const directory = workspace(t);
  const help = runCli(directory, ['-help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: terraform-ts fmt/);
  const stacksHelp = runCli(directory, ['-usage'], '', 'stacks');
  assert.match(stacksHelp.stdout, /stacks fmt/);
  const bad = runCli(directory, ['-unsupported']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Unknown fmt option/);

  const source = 'variable "name" { default="ready" }';
  const filename = join(directory, 'main.tf');
  writeFileSync(filename, source);
  const listOnly = runCli(directory, ['-list=true', '-write=false', filename]);
  assert.equal(listOnly.status, 0);
  assert.match(listOnly.stdout, /main.tf/);
  assert.equal(readFileSync(filename, 'utf8'), source);
  const stdoutOnly = runCli(directory, ['-list=false', '-write=false', filename]);
  assert.equal(stdoutOnly.status, 0);
  assert.match(stdoutOnly.stdout, /default = "ready"/);
  assert.ok(existsSync(filename));
  const explicitWrite = runCli(directory, ['-list=false', '-write=true', filename]);
  assert.equal(explicitWrite.status, 0);
  assert.match(readFileSync(filename, 'utf8'), /default = "ready"/);
  const terminalNewline = runCli(directory, ['-list=false', '-write=false', filename]);
  assert.equal(terminalNewline.status, 0);
  assert.ok(terminalNewline.stdout.endsWith('\n'));
});
