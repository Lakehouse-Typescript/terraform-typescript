import assert from 'node:assert/strict';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { terraformPlatform } from '../dist/commands/version.js';

test('maps supported and fallback operating system and architecture names', () => {
  const original = { platform: os.platform, arch: os.arch, endianness: os.endianness };
  try {
    os.platform = () => 'win32';
    os.arch = () => 'ia32';
    syncBuiltinESMExports();
    assert.equal(terraformPlatform(), 'windows_386');

    os.platform = () => 'sunos';
    os.arch = () => 'ppc64';
    os.endianness = () => 'LE';
    syncBuiltinESMExports();
    assert.equal(terraformPlatform(), 'solaris_ppc64le');

    os.endianness = () => 'BE';
    syncBuiltinESMExports();
    assert.equal(terraformPlatform(), 'solaris_ppc64');

    os.arch = () => 'riscv64';
    syncBuiltinESMExports();
    assert.equal(terraformPlatform(), 'solaris_riscv64');

    os.platform = () => 'freebsd';
    os.arch = () => 'x64';
    syncBuiltinESMExports();
    assert.equal(terraformPlatform(), 'freebsd_amd64');
  } finally {
    Object.assign(os, original);
    syncBuiltinESMExports();
  }
});
