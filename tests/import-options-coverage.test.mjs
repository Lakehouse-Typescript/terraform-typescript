import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function run(args, cwd) {
  const result = spawnSync(process.execPath, [cli, 'import', ...args], {
    cwd, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  return result.stderr;
}

test('parses import option forms, state paths, variables, and every timeout unit', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-import-options-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const error = run([
    '-chdir', directory, '-config', '.', `-chdir=${directory}`, '-config=.',
    '-lock=false', '-lock=true', '-lock-timeout', '1h', '-lock-timeout=2m', '-lock-timeout=1s', '-lock-timeout=1ms',
    '-state', 'input.tfstate', '-state=second.tfstate', '-state-out', 'out.tfstate', '-state-out=second-out.tfstate',
    '-backup', 'backup.tfstate', '-backup=second-backup.tfstate',
    '-var', 'first=1', '-var=second="two"', '-var-file', 'first.tfvars', '-var-file=second.tfvars',
    '-no-color', '-input=false', '-input=true',
  ], directory);
  assert.match(error, /Usage: terraform-ts import/);
});

test('rejects incomplete and unsupported import options with focused errors', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-import-options-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cases = [
    [['-chdir'], /requires a directory/],
    [['-config'], /requires a directory/],
    [['-lock-timeout'], /requires a duration/],
    [['-lock-timeout=1'], /must use ms, s, m, or h units/],
    [['-lock-timeout=9007199254740992ms'], /too large or precise/],
    [['-state'], /requires a path/],
    [['-state-out'], /requires a path/],
    [['-backup'], /requires a path/],
    [['-var'], /requires a name=value assignment/],
    [['-var=missing-equals'], /name=value/],
    [['-var-file'], /requires a path/],
    [['-unsupported'], /is not supported by import/],
  ];
  for (const [args, message] of cases) assert.match(run(args, directory), message, args.join(' '));
});
