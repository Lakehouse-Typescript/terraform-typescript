import assert from 'node:assert/strict';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { providersLockCommand } from '../dist/providers/lock.js';
import { providersMirrorCommand } from '../dist/providers/mirror.js';

test('normalizes default provider platforms across operating systems and architectures', async () => {
  const originalPlatform = os.platform;
  const originalArch = os.arch;
  const originalWrite = process.stdout.write;
  process.stdout.write = () => true;
  try {
    for (const [system, architecture] of [
      ['win32', 'x64'],
      ['darwin', 'ia32'],
      ['linux', 'arm64'],
    ]) {
      os.platform = () => system;
      os.arch = () => architecture;
      syncBuiltinESMExports();
      assert.equal(await providersLockCommand(['--help']), 0, `${system}_${architecture} lock`);
      assert.equal(await providersMirrorCommand(['--help']), 0, `${system}_${architecture} mirror`);
    }
  } finally {
    os.platform = originalPlatform;
    os.arch = originalArch;
    process.stdout.write = originalWrite;
    syncBuiltinESMExports();
  }
});
