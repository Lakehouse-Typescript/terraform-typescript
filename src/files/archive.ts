import { createWriteStream } from 'node:fs';
import { chmod, mkdir } from 'node:fs/promises';
import { dirname, join, posix, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as yauzl from 'yauzl';
import { extract as extractTar } from 'tar';

export interface ArchiveExtractionOptions {
  readonly format: 'zip' | 'tar.gz';
  readonly stripTopLevel?: boolean;
}

export async function extractArchive(filename: string, destination: string, options: ArchiveExtractionOptions): Promise<void> {
  await mkdir(destination, { recursive: true });
  if (options.format === 'zip') {
    await extractZip(filename, destination, options.stripTopLevel ?? false);
    return;
  }
  await extractTar({
    file: filename,
    cwd: destination,
    strip: options.stripTopLevel ? 1 : 0,
    preserveOwner: false,
    preservePaths: false,
    strict: true,
    maxDepth: 100,
    filter(path, entry) {
      validateArchivePath(path);
      if (entry.type === 'SymbolicLink' || entry.type === 'Link'
        || entry.type === 'CharacterDevice' || entry.type === 'BlockDevice' || entry.type === 'FIFO') {
        throw new Error(`Module archive contains unsupported ${entry.type} entry ${JSON.stringify(path)}.`);
      }
      return true;
    },
  });
}

async function extractZip(filename: string, destination: string, stripTopLevel: boolean): Promise<void> {
  const zip = await yauzl.openPromise(filename, {
    lazyEntries: true,
    strictFileNames: true,
    validateEntrySizes: true,
  });
  const seen = new Set<string>();
  try {
    for await (const entry of zip.eachEntry()) {
      const rawName = entry.fileName;
      const rawSegments = rawName.split('/');
      if (!rawName || rawName.includes('\0') || rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName)
        || rawSegments.some((segment) => segment === '.' || segment === '..' || /^[A-Za-z]:/.test(segment))) {
        throw new Error(`Module archive contains an unsafe path ${JSON.stringify(rawName)}.`);
      }
      const directoryEntry = rawName.endsWith('/');
      const normalized = posix.normalize(rawName);
      const segments = normalized.split('/').filter(Boolean);
      if (stripTopLevel) segments.shift();
      if (!segments.length) continue;
      const pathKey = segments.join('/');
      if (seen.has(pathKey)) throw new Error(`Module archive contains duplicate path ${JSON.stringify(rawName)}.`);
      seen.add(pathKey);
      const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
      const fileType = unixMode & 0o170000;
      if (fileType === 0o120000 || (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000)) {
        throw new Error(`Module archive contains an unsupported file type at ${JSON.stringify(rawName)}.`);
      }
      if (entry.isEncrypted() || !entry.canDecodeFileData()) {
        throw new Error(`Module archive entry ${JSON.stringify(rawName)} uses unsupported encoding.`);
      }
      const target = resolve(destination, ...segments);
      const root = resolve(destination) + sep;
      if (!target.startsWith(root)) throw new Error(`Module archive path ${JSON.stringify(rawName)} escapes its installation directory.`);
      if (directoryEntry || fileType === 0o040000) {
        await mkdir(target, { recursive: true, mode: 0o755 });
        continue;
      }
      await mkdir(dirname(target), { recursive: true, mode: 0o755 });
      const stream = await zip.openReadStreamPromise(entry);
      await pipeline(stream, createWriteStream(target, { flags: 'wx', mode: (unixMode & 0o777) || 0o644 }));
      if (process.platform !== 'win32' && (unixMode & 0o111) !== 0) await chmod(target, (unixMode & 0o777) | 0o111);
    }
  } finally {
    zip.close();
  }
}

function validateArchivePath(path: string): void {
  const normalized = path.replaceAll('\\', '/');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)
    || normalized.split('/').some((segment) => segment === '..' || /^[A-Za-z]:/.test(segment))) {
    throw new Error(`Module archive contains an unsafe path ${JSON.stringify(path)}.`);
  }
}
