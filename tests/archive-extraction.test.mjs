import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync, gzipSync } from 'node:zlib';
import { create as createTar } from 'tar';
import test from 'node:test';
import { extractArchive } from '../dist/files/archive.js';

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'terraform-archive-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function zip(entries) {
  const files = [];
  const directory = [];
  let offset = 0;
  for (const { name, contents = '', mode = 0o100644, flags = 0x800, compressionMethod = 8 } of entries) {
    const filename = Buffer.from(name);
    const data = Buffer.from(contents);
    const compressed = deflateRawSync(data);
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(compressionMethod, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(compressionMethod, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE((mode * 0x10000) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    files.push(local, filename, compressed);
    directory.push(central, filename);
    offset += local.length + filename.length + compressed.length;
  }
  const index = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, index, end]);
}

function tarWithPath(path) {
  const header = Buffer.alloc(512);
  header.write(path, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write('00000000000\0', 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header[156] = '0'.charCodeAt(0);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return gzipSync(Buffer.concat([header, Buffer.alloc(1024)]));
}

test('extracts ZIP modules with optional top-level stripping and executable modes', async (t) => {
  const root = directory(t);
  const archive = join(root, 'module.zip');
  writeFileSync(archive, zip([
    { name: 'package/', mode: 0o040755 },
    { name: 'package/main.tf', contents: 'output "name" { value = "example" }\n' },
    { name: 'package/nested/file.txt', contents: 'nested' },
    { name: 'package/run.sh', contents: '#!/bin/sh\n', mode: 0o100755 },
  ]));
  const destination = join(root, 'extracted');
  await extractArchive(archive, destination, { format: 'zip', stripTopLevel: true });
  assert.equal(readFileSync(join(destination, 'nested/file.txt'), 'utf8'), 'nested');
  assert.match(readFileSync(join(destination, 'main.tf'), 'utf8'), /example/);
  if (process.platform !== 'win32') assert.ok(statSync(join(destination, 'run.sh')).mode & 0o111);
  const full = join(root, 'full');
  await extractArchive(archive, full, { format: 'zip' });
  assert.equal(readFileSync(join(full, 'package/nested/file.txt'), 'utf8'), 'nested');
  await assert.rejects(extractArchive(archive, full, { format: 'zip' }));
});

test('extracts compressed tar modules and reports invalid archives', async (t) => {
  const root = directory(t);
  mkdirSync(join(root, 'package/nested'), { recursive: true });
  writeFileSync(join(root, 'package/main.tf'), '# module\n');
  writeFileSync(join(root, 'package/nested/file.txt'), 'nested');
  const archive = join(root, 'module.tar.gz');
  await createTar({ cwd: root, file: archive, gzip: true }, ['package']);
  await extractArchive(archive, join(root, 'out'), { format: 'tar.gz', stripTopLevel: true });
  assert.equal(readFileSync(join(root, 'out/nested/file.txt'), 'utf8'), 'nested');
  assert.equal(readFileSync(join(root, 'out/main.tf'), 'utf8'), '# module\n');
  const invalid = join(root, 'invalid');
  writeFileSync(invalid, 'not an archive');
  for (const format of ['zip', 'tar.gz']) await assert.rejects(extractArchive(invalid, join(root, format), { format }));
});

test('rejects duplicate ZIP paths', async (t) => {
  const root = directory(t);
  const archive = join(root, 'duplicate.zip');
  writeFileSync(archive, zip([{ name: 'main.tf', contents: 'one' }, { name: 'main.tf', contents: 'two' }]));
  await assert.rejects(extractArchive(archive, join(root, 'out'), { format: 'zip' }), /duplicate path/);
});

test('rejects unsafe ZIP paths, special file types, and unsupported entry encodings', async (t) => {
  const root = directory(t);
  for (const [index, name] of ['', '../escape', '/absolute', 'C:/drive/file', 'package/../escape',
    'package/./dot', 'package/C:/drive', 'package/\0nul'].entries()) {
    const archive = join(root, `unsafe-${index}.zip`);
    writeFileSync(archive, zip([{ name }]));
    await assert.rejects(extractArchive(archive, join(root, `unsafe-${index}`), { format: 'zip' }));
  }
  for (const [index, mode] of [0o120777, 0o020600, 0o060600, 0o010644].entries()) {
    const archive = join(root, `special-${index}.zip`);
    writeFileSync(archive, zip([{ name: 'special', mode }]));
    await assert.rejects(extractArchive(archive, join(root, `special-${index}`), { format: 'zip' }), /unsupported file type/);
  }
  const encrypted = join(root, 'encrypted.zip');
  writeFileSync(encrypted, zip([{ name: 'encrypted', flags: 0x801 }]));
  await assert.rejects(extractArchive(encrypted, join(root, 'encrypted'), { format: 'zip' }), /unsupported encoding/);
  const unsupported = join(root, 'unsupported.zip');
  writeFileSync(unsupported, zip([{ name: 'unsupported', compressionMethod: 99 }]));
  await assert.rejects(extractArchive(unsupported, join(root, 'unsupported'), { format: 'zip' }), /unsupported encoding/);

  const fallbackMode = join(root, 'fallback-mode.zip');
  writeFileSync(fallbackMode, zip([{ name: 'default-mode', mode: 0o100000 }]));
  const fallbackDestination = join(root, 'fallback-mode');
  await extractArchive(fallbackMode, fallbackDestination, { format: 'zip' });
  if (process.platform !== 'win32') assert.equal(statSync(join(fallbackDestination, 'default-mode')).mode & 0o777, 0o644);
});

test('rejects symbolic links in compressed TAR module archives', async (t) => {
  const root = directory(t);
  const packageDirectory = join(root, 'package');
  mkdirSync(packageDirectory);
  writeFileSync(join(packageDirectory, 'target.txt'), 'target');
  symlinkSync('target.txt', join(packageDirectory, 'link.txt'));
  const archive = join(root, 'symlink.tar.gz');
  await createTar({ cwd: root, file: archive, gzip: true }, ['package']);
  await assert.rejects(extractArchive(archive, join(root, 'out'), { format: 'tar.gz' }), /unsupported SymbolicLink entry/);
});

test('rejects TAR traversal and catches ZIP paths that resolve outside their root', async (t) => {
  const root = directory(t);
  const maliciousTar = join(root, 'unsafe.tar.gz');
  writeFileSync(maliciousTar, tarWithPath('../escape.txt'));
  await assert.rejects(extractArchive(maliciousTar, join(root, 'tar-out'), { format: 'tar.gz' }), /unsafe path/);

  const archive = join(root, 'escaped.zip');
  writeFileSync(archive, zip([{ name: 'escape.txt' }]));
  const require = createRequire(import.meta.url);
  const path = require('node:path');
  const originalResolve = path.resolve;
  path.resolve = (...segments) => segments.length > 1 && segments.at(-1) === 'escape.txt'
    ? originalResolve('/outside/archive-root/escape.txt') : originalResolve(...segments);
  syncBuiltinESMExports();
  try {
    await assert.rejects(extractArchive(archive, join(root, 'zip-out'), { format: 'zip' }), /escapes its installation directory/);
  } finally {
    path.resolve = originalResolve;
    syncBuiltinESMExports();
  }
});
