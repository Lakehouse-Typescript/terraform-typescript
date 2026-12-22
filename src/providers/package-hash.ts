import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

export async function hashFile(filename: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export async function hashDirectory(directory: string): Promise<string> {
  const files: string[] = [];
  async function walk(current: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const filename = join(current, entry.name);
      if (entry.isDirectory()) await walk(filename);
      else if (entry.isFile()) files.push(filename);
      else throw new Error(`Provider package contains an unsupported filesystem entry at ${filename}.`);
    }
  }
  const name = (filename: string): string => relative(directory, filename).split(sep).join('/');
  await walk(directory);
  files.sort((left, right) => Buffer.compare(Buffer.from(name(left)), Buffer.from(name(right))));
  const hash = createHash('sha256');
  for (const filename of files) hash.update(`${await hashFile(filename)}  ${name(filename)}\n`);
  return hash.digest('base64');
}
