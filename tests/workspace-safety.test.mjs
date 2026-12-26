import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { acquireLocalStateLock } from '../dist/state/local-backend.js';
import { emptyStateSource } from '../dist/state/statefile.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const execute = promisify(execFile);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'terraform-workspace-safety-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'custom', 'blue');
  const state = join(directory, 'terraform.tfstate');
  await writeFile(join(root, 'main.tf'), 'terraform {\n  backend "local" { workspace_dir = "custom" }\n}\n');
  const workspace = (...args) => execute(process.execPath, [cli, 'workspace', ...args], {
    cwd: root, timeout: 30_000,
    env: { ...process.env, TF_WORKSPACE: '', TF_DATA_DIR: join(root, '.terraform'), CHECKPOINT_DISABLE: '1' },
  });
  return { root, directory, state, workspace };
}

test('workspace delete respects a live writer even when forced and releases its own lock on failure', async (t) => {
  const { workspace, directory, state } = await fixture(t);
  await workspace('new', '-no-select', 'blue');
  const initial = await readFile(state, 'utf8');
  const release = await acquireLocalStateLock(state, { operation: 'apply' });
  try {
    const owner = await readFile(state + '.lock', 'utf8');
    for (const args of [[], ['-force']]) {
      await assert.rejects(workspace('delete', ...args, 'blue'), /locked by another operation/);
      assert.equal(await readFile(state + '.lock', 'utf8'), owner);
      assert.equal(await readFile(state, 'utf8'), initial);
    }
  } finally {
    await release();
  }
  await writeFile(state + '.backup', initial);
  await writeFile(state, JSON.stringify({ ...JSON.parse(initial), outputs: { count: { value: 2, type: 'number' } } }));
  await assert.rejects(workspace('delete', '-force=false', 'blue'), /contains state/);
  assert.deepEqual((await readdir(directory)).sort(), ['terraform.tfstate', 'terraform.tfstate.backup']);
  await workspace('delete', '-force', 'blue');
  await assert.rejects(readdir(directory), { code: 'ENOENT' });
});

test('workspace delete validates all arguments before touching a workspace', async (t) => {
  const { workspace, directory } = await fixture(t);
  await workspace('new', '-no-select', 'blue');
  for (const args of [['blue', 'red'], ['-force', 'blue', '-typo'], ['-force=maybe', 'blue']]) {
    await assert.rejects(workspace('delete', ...args), /Usage|option|accepts/);
    assert.deepEqual(await readdir(directory), ['terraform.tfstate']);
  }
  await workspace('delete', '-no-color', 'blue');
});

test('workspace delete refuses unexpected files and directories before removing state or backups', async (t) => {
  const { workspace, directory, state } = await fixture(t);
  await workspace('new', '-no-select', 'blue');
  const source = await readFile(state, 'utf8');
  await writeFile(state + '.backup', source);
  await writeFile(join(directory, 'notes.txt'), 'keep');
  await assert.rejects(workspace('delete', '-force', 'blue'), /notes.txt/);
  assert.equal(await readFile(join(directory, 'notes.txt'), 'utf8'), 'keep');
  assert.equal(await readFile(state + '.backup', 'utf8'), source);
  await rm(join(directory, 'notes.txt'));
  await rm(state + '.backup');
  await mkdir(state + '.backup');
  await assert.rejects(workspace('delete', 'blue'), /terraform.tfstate.backup/);
  assert.equal(await readFile(state, 'utf8'), source);
  assert.deepEqual((await readdir(directory)).sort(), ['terraform.tfstate', 'terraform.tfstate.backup']);
});

test('workspace new validates the seed before creating or selecting the workspace and can retry', async (t) => {
  const { root, workspace, directory, state } = await fixture(t);
  const create = () => workspace('new', '-state=seed', 'blue');
  await assert.rejects(create(), /seed.*does not exist/);
  await assert.rejects(readdir(directory), { code: 'ENOENT' });
  await writeFile(join(root, 'seed'), '{');
  await assert.rejects(create(), /JSON/);
  await assert.rejects(readdir(directory), { code: 'ENOENT' });
  assert.equal((await workspace('show')).stdout.trim(), 'default');
  const source = emptyStateSource('original-lineage');
  await writeFile(join(root, 'seed'), source);
  await create();
  assert.equal((await readFile(state, 'utf8')).trim(), source.trim());
  assert.deepEqual(await readdir(directory), ['terraform.tfstate']);
  assert.equal((await workspace('show')).stdout.trim(), 'blue');
});

test('competing workspace creators never overwrite the winner’s seed', async (t) => {
  const { root, workspace, state } = await fixture(t);
  const names = ['first', 'second', 'third'];
  await Promise.all(names.map((name) => writeFile(join(root, name), emptyStateSource(name))));
  const results = await Promise.allSettled(names.map((name) => workspace('new', '-no-select', '-state=' + name, 'blue')));
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const winner = results.findIndex((result) => result.status === 'fulfilled');
  assert.equal(JSON.parse(await readFile(state, 'utf8')).lineage, names[winner]);
});

test('workspace delete protects the configured default state even when paths overlap', async (t) => {
  const { root, workspace, directory, state } = await fixture(t);
  await writeFile(join(root, 'main.tf'), [
    'terraform {', '  backend "local" {', '    workspace_dir = "custom"',
    '    path = "custom/blue/terraform.tfstate"', '  }', '}',
  ].join('\n'));
  await mkdir(directory, { recursive: true });
  await writeFile(state, emptyStateSource('default'));
  await assert.rejects(workspace('delete', '-force', 'blue'), /default state path/);
  assert.equal(JSON.parse(await readFile(state, 'utf8')).lineage, 'default');
  assert.deepEqual(await readdir(directory), ['terraform.tfstate']);
});
