import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readStateLocation } from '../dist/state/backend.js';
import { acquireInmemStateLock, createInmemStateLocation, deleteInmemState, forceUnlockInmemState,
  initializeInmemState, listInmemWorkspaces, readInmemState, writeInmemState } from '../dist/state/inmem-backend.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

test('shares in-memory states and locks within a process', async () => {
  const first = createInmemStateLocation({ lock_id: 'held' }, 'default');
  const second = createInmemStateLocation({ lock_id: 'ignored' }, 'default');
  assert.equal(readInmemState(first), undefined);
  await assert.rejects(acquireInmemStateLock(second, 'plan'), /locked/);
  assert.throws(() => forceUnlockInmemState(first, 'wrong'), /does not match/);
  forceUnlockInmemState(second, 'held');
  assert.throws(() => forceUnlockInmemState(first, 'held'), /not locked/);
  const release = await acquireInmemStateLock(first, 'apply');
  const pending = acquireInmemStateLock(second, 'plan', 1000);
  await delay(10);
  await release();
  await (await pending)();
  writeInmemState(first, 'shared');
  assert.equal(readInmemState(second), 'shared');
  const blue = createInmemStateLocation({}, 'blue');
  initializeInmemState(blue);
  assert.deepEqual(listInmemWorkspaces(), ['blue', 'default']);
  assert.notEqual(readInmemState(blue), 'shared');
  const unlock = await acquireInmemStateLock(blue, 'delete');
  assert.throws(() => deleteInmemState(blue), /locked/);
  await unlock();
  deleteInmemState(blue);
  assert.deepEqual(listInmemWorkspaces(), ['default']);
  assert.throws(() => deleteInmemState(first), /default/);
  assert.throws(() => createInmemStateLocation({ lock_id: 42 }, 'default'), /string/);
  await assert.rejects(acquireInmemStateLock(first, 'plan', -1), /timeout/);
});

test('returns diagnostics when an in-memory backend contains invalid state JSON', async () => {
  const inmem = createInmemStateLocation({}, 'invalid-state-json');
  const location = { workspace: inmem.workspace, filename: inmem.displayName, inmem };
  writeInmemState(inmem, '{invalid state');

  const result = await readStateLocation(location);
  assert.equal(result.found, true);
  assert.equal(result.source, '{invalid state');
  assert.equal(result.state, undefined);
  assert.ok(result.diagnostics.length > 0);
});

test('matches process-local CLI and lock behavior', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-inmem-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = { ...process.env, CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1' };
  delete env.TF_WORKSPACE; delete env.TF_DATA_DIR;
  const run = (args, native = false, status = 0) => {
    const result = spawnSync(native ? reference : process.execPath, native ? args : [cli, ...args], {
      cwd: directory, env, encoding: 'utf8', timeout: 30000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result;
  };
  const config = (lock) => 'terraform {\n  backend "inmem" {\n' + (lock ? '    lock_id = "held"\n' : '')
    + '  }\n}\nresource "terraform_data" "example" { input = "value" }\n';
  writeFileSync(join(directory, 'main.tf'), config(true));
  run(['init']);
  assert.match(run(['plan'], false, 1).stderr, /locked/);
  run(['plan', '-lock=false']);
  run(['force-unlock', '-force', 'held']);
  if (reference) {
    run(['init'], true);
    assert.match(run(['plan'], true, 1).stderr, /locked/);
    run(['force-unlock', '-force', 'held'], true);
  }
  writeFileSync(join(directory, 'main.tf'), config(false));
  run(['init', '-reconfigure']);
  run(['apply', '-auto-approve']);
  assert.deepEqual(JSON.parse(run(['state', 'pull']).stdout).resources, []);
  run(['workspace', 'new', 'blue']);
  assert.doesNotMatch(run(['workspace', 'list']).stdout, /blue/);
});
