import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parseStateLockTimeout } from '../dist/commands/lock-timeout.js';
import { acquireLocalStateLock } from '../dist/state/local-backend.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

test('parses Terraform lock durations', () => {
  for (const [input, expected] of [
    ['0', 0], ['1m30s', 90_000], ['1h2m3.5s', 3_723_500], ['500us', 0.5],
    ['1ns', 0.000001], ['-1s', 0], ['+2ms', 2], ['.5s', 500],
  ]) assert.equal(parseStateLockTimeout(input), expected, input);
  for (const input of ['', '1', '1d', '1sfoo', '999999999999999999999h']) {
    assert.throws(() => parseStateLockTimeout(input), /Invalid state lock timeout/, input);
  }
});

test('plan and apply respect state locks and lock flags', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-lock-options-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'output "answer" { value = 42 }\n');
  const run = (args, status) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: directory, encoding: 'utf8', timeout: 60_000 });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result;
  };
  const release = await acquireLocalStateLock(join(directory, 'terraform.tfstate'), { operation: 'test' });
  try {
    assert.match(run(['plan'], 1).stderr, /locked/);
    assert.match(run(['plan', '-lock-timeout=10ms'], 1).stderr, /locked/);
    run(['plan', '-lock=false', '-out=plan'], 0);
    assert.match(run(['apply', 'plan'], 1).stderr, /locked/);
    run(['apply', '-lock=false', 'plan'], 0);
    assert.equal(JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8')).outputs.answer.value, 42);
    assert.match(run(['plan', '-lock-timeout=1d'], 1).stderr, /Invalid state lock timeout/);
    assert.match(run(['plan', '-lock=maybe'], 1).stderr, /accepts true or false/);
  } finally {
    await release();
  }
  run(['plan', '-lock-timeout', '1m30s'], 0);
});

test('manual release and scope exit share one unlock operation', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-lock-dispose-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'terraform.tfstate');
  const release = await acquireLocalStateLock(path);
  const pending = release[Symbol.asyncDispose]();
  assert.equal(release(), pending);
  await pending;
  const next = await acquireLocalStateLock(path);
  await release[Symbol.asyncDispose]();
  await assert.rejects(acquireLocalStateLock(path), /locked by another operation/);
  await next();
});
