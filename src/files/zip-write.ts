import { crc32, deflateRawSync } from 'node:zlib';

export function writeZipArchive(files: ReadonlyMap<string, Buffer>): Buffer {
  if (files.size > 0xffff) throw new Error('The archive contains too many entries.');
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  let centralSize = 0;
  for (const [name, data] of files) {
    if (!name || name.startsWith('/') || name.split('/').some((part) => !part || part === '.' || part === '..')
      || name.includes('\\') || name.includes('\0')) throw new Error('The archive contains an invalid filename.');
    const filename = Buffer.from(name);
    const compressed = deflateRawSync(data);
    if (filename.length > 0xffff || data.length > 0xffffffff || compressed.length > 0xffffffff
      || offset > 0xffffffff) throw new Error('The archive exceeds the ZIP32 size limit.');
    const checksum = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(0x21, 12);
    header.writeUInt32LE(checksum, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(0x314, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0x800, 8);
    directory.writeUInt16LE(8, 10);
    directory.writeUInt16LE(0x21, 14);
    directory.writeUInt32LE(checksum, 16);
    directory.writeUInt32LE(compressed.length, 20);
    directory.writeUInt32LE(data.length, 24);
    directory.writeUInt16LE(filename.length, 28);
    directory.writeUInt32LE((0o100600 << 16) >>> 0, 38);
    directory.writeUInt32LE(offset, 42);
    local.push(header, filename, compressed);
    central.push(directory, filename);
    offset += header.length + filename.length + compressed.length;
    centralSize += directory.length + filename.length;
  }
  if (offset + centralSize > 0xffffffff) throw new Error('The archive exceeds the ZIP32 size limit.');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}
