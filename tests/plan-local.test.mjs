import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { acquireLocalStateLock, planLocal, stringValue } from 'terraform-typescript';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const run = (cwd, ...args) => promisify(execFile)(process.execPath, [cli, ...args], { cwd });

async function project(t, source) {
  const dir = await mkdtemp(join(tmpdir(), 'plan-local-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'main.tf'), source);
  return dir;
}

test('local planning matches the CLI without returning values or changing state', async t => {
  const dir = await project(t, `
variable "value" {
  type = string
  sensitive = true
}
variable "generation" { default = "v1" }
resource "terraform_data" "example" {
  input = var.value
  triggers_replace = var.generation
}
`);
  const compare = async (value, generation, expected) => {
    const variables = new Map([['value', stringValue(value)], ['generation', stringValue(generation)]]);
    const result = await planLocal(dir, { variables });
    assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
    assert.equal(result.plan.changed, !!expected);
    assert.equal(JSON.stringify(result).includes(value), false);
    const { stdout } = await run(dir, 'plan', '-json', '-var=value=' + value, '-var=generation=' + generation);
    const changes = stdout.trim().split('\n').map(line => JSON.parse(line))
      .filter(event => event.type === 'planned_change')
      .map(({ change }) => ({ address: change.resource.addr, action: change.action }));
    assert.deepEqual(result.plan.changes, changes);
    assert.deepEqual(changes, expected ? [{ address: 'terraform_data.example', action: expected }] : []);
  };
  await compare('initial-value', 'v1', 'create');
  await run(dir, 'apply', '-auto-approve', '-var=value=initial-value');
  const state = () => readFile(join(dir, 'terraform.tfstate'), 'utf8');
  const before = await state();
  await compare('initial-value', 'v1');
  await compare('new-value', 'v1', 'update');
  await compare('initial-value', 'v2', 'replace');
  assert.equal(await state(), before);
});

test('different directories have independent diagnostics and leave the host alone', async t => {
  const invalid = await project(t, 'resource "incomplete"\n');
  const valid = await project(t, 'resource "terraform_data" "other" { input = 1 }\n');
  const cwd = process.cwd();
  const exitCode = process.exitCode;
  const output = [];
  const capture = text => { output.push(String(text)); return true; };
  const stdout = t.mock.method(process.stdout, 'write', capture);
  const stderr = t.mock.method(process.stderr, 'write', capture);
  const [bad, good] = await Promise.all([planLocal(invalid), planLocal(valid)]);
  stdout.mock.restore();
  stderr.mock.restore();
  assert.deepEqual(output, []);
  assert.equal(process.cwd(), cwd);
  assert.equal(process.exitCode, exitCode);
  assert.equal(bad.ok, false);
  assert.equal(bad.diagnostics[0].range.filename, 'main.tf');
  assert.equal(good.plan.changes[0].address, 'terraform_data.other');
  await writeFile(join(valid, 'bad.tfstate'), 'invalid');
  assert.equal((await planLocal(valid, { statePath: 'bad.tfstate' })).ok, false);
  assert.equal((await planLocal(valid)).ok, true);
});

test('nonlocal state and invalid lock settings return diagnostics', async t => {
  const dir = await project(t, 'terraform {\n  backend "inmem" {}\n}\n');
  assert.match((await planLocal(dir)).diagnostics[0].summary, /local state backend/);
  assert.match((await planLocal(dir, { lockTimeoutMs: -1 })).diagnostics[0].summary, /lockTimeoutMs/);
});

test('planning reports check warnings and state moves without applying them', async t => {
  const dir = await project(t, 'resource "terraform_data" "old" { input = "kept" }\n');
  await run(dir, 'apply', '-auto-approve');
  await writeFile(join(dir, 'main.tf'), `
resource "terraform_data" "new" { input = "kept" }
moved {
  from = terraform_data.old
  to = terraform_data.new
}
variable "healthy" { default = false }
check "health" {
  assert {
    condition = var.healthy
    error_message = "Service is unhealthy."
  }
}
`);
  const result = await planLocal(dir);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.deepEqual(result.plan.moves, [{ from: 'terraform_data.old', to: 'terraform_data.new' }]);
  assert.ok(result.diagnostics.some(d => d.severity === 'warning' && d.detail.includes('unhealthy')));
});

test('planLocal respects an existing state lock and snapshots the caller’s variables', async t => {
  const dir = await project(t, `
variable "name" { type = string }
resource "terraform_data" "item" { input = var.name }
`);
  const path = join(dir, 'custom.tfstate');
  const release = await acquireLocalStateLock(path, { operation: 'apply' });
  const settings = { statePath: 'custom.tfstate', variables: new Map([['name', stringValue('first')]]) };
  try {
    const locked = await planLocal(dir, settings);
    assert.equal(locked.ok, false);
    assert.match(JSON.stringify(locked.diagnostics), /locked by another operation/);
    assert.equal(JSON.parse(await readFile(path + '.lock', 'utf8')).Operation, 'apply');
  } finally { await release(); }
  const pending = planLocal(dir, settings);
  settings.variables.clear();
  assert.equal((await pending).ok, true);
  assert.equal((await planLocal(dir, settings)).ok, false);
  await assert.rejects(readFile(path + '.lock'), { code: 'ENOENT' });
});
