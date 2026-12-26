import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { link, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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

test('a process killed while writing lock metadata cannot block the next owner', async (t) => {
  const filename = await statePath(t);
  await assert.rejects(run(filename, `
    import { open } from 'node:fs/promises';
    const probe = await open(filename + '.probe', 'wx');
    await probe.close();
    Object.getPrototypeOf(probe).writeFile = async function () {
      await this.write('{');
      process.kill(process.pid, 'SIGKILL');
    };
    await acquireLocalStateLock(filename);
  `), { signal: 'SIGKILL' });
  await assert.rejects(readFile(filename + '.lock'), { code: 'ENOENT' });
  await (await acquireLocalStateLock(filename))();
});

test('a process killed immediately after publishing a lock leaves a recoverable owner', async (t) => {
  const filename = await statePath(t);
  await assert.rejects(run(filename, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const { link } = fs;
    fs.link = async (from, to) => {
      await link(from, to);
      if (to === filename + '.lock') process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();
    await acquireLocalStateLock(filename, { operation: 'apply' });
  `), { signal: 'SIGKILL' });
  const lock = JSON.parse(await readFile(filename + '.lock', 'utf8'));
  assert.equal(lock.Operation, 'apply');
  await forceUnlockLocalState(filename, lock.ID);
  await (await acquireLocalStateLock(filename))();
});

test('cancellation during publication releases the new lock and removes the temporary file', async (t) => {
  const filename = await statePath(t);
  await run(filename, `
    import assert from 'node:assert/strict';
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const controller = new AbortController();
    const reason = new Error('stop');
    const { link } = fs;
    fs.link = async (from, to) => {
      await link(from, to);
      controller.abort(reason);
    };
    syncBuiltinESMExports();
    await assert.rejects(acquireLocalStateLock(filename, { signal: controller.signal }), (error) => error === reason);
  `);
  assert.deepEqual(await readdir(dirname(filename)), []);
});

test('unsupported hard links fail without leaving a lock or temporary file', async (t) => {
  const filename = await statePath(t);
  await run(filename, `
    import assert from 'node:assert/strict';
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    fs.link = async () => { throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }); };
    syncBuiltinESMExports();
    await assert.rejects(acquireLocalStateLock(filename), /hard link/i);
  `);
  assert.deepEqual(await readdir(dirname(filename)), []);
});

test('overlapping releases cannot unlink a subsequent owner', async (t) => {
  const filename = await statePath(t);
  await run(filename, `
    import assert from 'node:assert/strict';
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const release = await acquireLocalStateLock(filename);
    const { unlink } = fs;
    let unlinks = 0;
    fs.unlink = async (path) => {
      if (path === filename + '.lock') unlinks++;
      await unlink(path);
    };
    syncBuiltinESMExports();
    await Promise.all([release(), release()]);
    assert.equal(unlinks, 1);
    const next = await acquireLocalStateLock(filename);
    await release();
    await assert.rejects(acquireLocalStateLock(filename), /locked by another/);
    await next();
  `);
  assert.deepEqual(await readdir(dirname(filename)), []);
});

test('a process killed before the state rename leaves the previous state recoverable', async (t) => {
  const filename = await statePath(t);
  await writeLocalState(filename, '{"serial":1}');
  await assert.rejects(run(filename, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const { rename } = fs;
    fs.rename = async (from, to) => {
      if (to === filename) process.kill(process.pid, 'SIGKILL');
      await rename(from, to);
    };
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

test('a failed backup publish preserves both previous files and removes the temporary copy', async (t) => {
  const filename = await statePath(t);
  await writeLocalState(filename, '{"serial":1}');
  await writeLocalState(filename, '{"serial":2}');
  await run(filename, `
    import assert from 'node:assert/strict';
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const { rename } = fs;
    fs.rename = async (from, to) => {
      if (to === filename + '.backup') throw new Error('backup publish failed');
      await rename(from, to);
    };
    syncBuiltinESMExports();
    await assert.rejects(writeLocalState(filename, '{"serial":3}'), /backup publish failed/);
  `);
  assert.equal(JSON.parse(await readFile(filename, 'utf8')).serial, 2);
  assert.equal(JSON.parse(await readFile(filename + '.backup', 'utf8')).serial, 1);
  assert.deepEqual((await readdir(dirname(filename))).sort(), ['terraform.tfstate', 'terraform.tfstate.backup']);
});

test('a backup cannot replace a local state lock or write through a pre-existing hard link', async (t) => {
  const filename = await statePath(t);
  await writeLocalState(filename, '{"serial":1}');
  const release = await acquireLocalStateLock(filename);
  try {
    const owner = await readFile(filename + '.lock', 'utf8');
    await assert.rejects(writeLocalState(filename, '{}', filename + '.lock'), /state lock path/);
    await link(filename + '.lock', filename + '.backup');
    await writeLocalState(filename, '{"serial":2}');
    assert.equal(await readFile(filename + '.lock', 'utf8'), owner);
    assert.equal(JSON.parse(await readFile(filename + '.backup', 'utf8')).serial, 1);
  } finally {
    await release();
  }
});

test('a process killed before the backup rename leaves both original snapshots intact', async (t) => {
  const filename = await statePath(t);
  await writeLocalState(filename, '{"serial":1}');
  await writeLocalState(filename, '{"serial":2}');
  await assert.rejects(run(filename, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const { rename } = fs;
    fs.rename = async (from, to) => {
      if (to === filename + '.backup') process.kill(process.pid, 'SIGKILL');
      await rename(from, to);
    };
    syncBuiltinESMExports();
    await writeLocalState(filename, '{"serial":3}');
  `), { signal: 'SIGKILL' });
  assert.equal(JSON.parse(await readFile(filename, 'utf8')).serial, 2);
  assert.equal(JSON.parse(await readFile(filename + '.backup', 'utf8')).serial, 1);
});
