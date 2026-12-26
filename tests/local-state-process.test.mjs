import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { acquireLocalStateLock, forceUnlockLocalState, writeLocalState } from '../dist/state/local-backend.js';

const backend = new URL('../dist/state/local-backend.js', import.meta.url).href;
const run = (filename, script) => promisify(execFile)(process.execPath, [
  '--input-type=module', '-e', `
    import { acquireLocalStateLock, writeLocalState } from ${JSON.stringify(backend)};
    const filename = process.argv[1];
    ${script}
  `, filename,
], { timeout: 15000 });

async function statePath(t) {
  const root = await mkdtemp(join(tmpdir(), 'terraform-state-process-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'terraform.tfstate');
}

test('independent processes elect one lock owner and preserve its lock on exit', async (t) => {
  const filename = await statePath(t);
  const results = await Promise.all(Array.from({ length: 4 }, () => run(filename, `
    try {
      await acquireLocalStateLock(filename, { operation: 'apply' });
      console.log('owner');
    } catch (error) {
      if (!error.message.includes('locked by another operation')) throw error;
      console.log('busy');
    }
  `)));
  assert.deepEqual(results.map(({ stdout }) => stdout.trim()).sort(), ['busy', 'busy', 'busy', 'owner']);
  const lock = JSON.parse(await readFile(filename + '.lock', 'utf8'));
  assert.equal(lock.Operation, 'apply');
  assert.ok(lock.ID);
  await assert.rejects(acquireLocalStateLock(filename), /locked by another operation/);
  await assert.rejects(forceUnlockLocalState(filename, 'wrong'), /ID does not match/);
  const resultsOfUnlock = await Promise.allSettled([
    forceUnlockLocalState(filename, lock.ID), forceUnlockLocalState(filename, lock.ID),
  ]);
  assert.equal(resultsOfUnlock.filter((result) => result.status === 'fulfilled').length, 1);
  const release = await acquireLocalStateLock(filename);
  const replacement = JSON.parse(await readFile(filename + '.lock', 'utf8'));
  await assert.rejects(forceUnlockLocalState(filename, lock.ID), /ID does not match/);
  await assert.rejects(forceUnlockLocalState(filename, replacement.ID), /still running/);
  await release();
});

test('a process killed before rename leaves the previous state recoverable', async (t) => {
  const filename = await statePath(t);
  await writeLocalState(filename, '{"serial":1}');
  await assert.rejects(run(filename, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    fs.rename = async () => process.kill(process.pid, 'SIGKILL');
    syncBuiltinESMExports();
    await writeLocalState(filename, '{"serial":2}');
  `), { signal: 'SIGKILL' });
  for (const file of [filename, filename + '.backup']) {
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { serial: 1 });
  }
  await writeLocalState(filename, '{"serial":3}');
  assert.deepEqual(JSON.parse(await readFile(filename, 'utf8')), { serial: 3 });
});

test('state publication flushes the file before rename and syncs the parent directory', async (t) => {
  const filename = await statePath(t);
  const { stdout } = await run(filename, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { dirname } from 'node:path';
    const { writeFile, rename, open } = fs;
    const events = [];
    fs.writeFile = async (path, data, options) => {
      await writeFile(path, data, options);
      if (options.flush) events.push('flush');
    };
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (to === filename) events.push('rename');
    };
    fs.open = async (path, flags) => {
      const handle = await open(path, flags);
      if (path === dirname(filename)) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { await sync(); events.push('sync'); };
      }
      return handle;
    };
    syncBuiltinESMExports();
    await writeLocalState(filename, '{}', null);
    console.log(JSON.stringify(events));
  `);
  assert.deepEqual(JSON.parse(stdout), process.platform === 'win32'
    ? ['flush', 'rename'] : ['flush', 'rename', 'sync']);
});
