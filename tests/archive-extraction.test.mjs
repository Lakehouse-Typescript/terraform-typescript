import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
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
  for (const { name, contents = '', mode = 0o100644 } of entries) {
    const filename = Buffer.from(name);
    const data = Buffer.from(contents);
    const compressed = deflateRawSync(data);
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(8, 10);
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
