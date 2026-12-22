import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export function lockProviderFixture(directory, source = 'registry.terraform.io/example/example', version = '0.1.0') {
  const versionDirectory = join(directory, '.terraform', 'providers', ...source.split('/'), version);
  const platform = readdirSync(versionDirectory).find((name) => statSync(join(versionDirectory, name)).isDirectory());
  if (!platform) throw new Error('Provider fixture has no platform directory.');
  const root = join(versionDirectory, platform);
  const files = [];
  const walk = (path) => {
    for (const name of readdirSync(path)) {
      const file = join(path, name);
      if (statSync(file).isDirectory()) walk(file);
      else files.push(file);
    }
  };
  walk(root);
  const name = (file) => relative(root, file).split(sep).join('/');
  files.sort((left, right) => Buffer.compare(Buffer.from(name(left)), Buffer.from(name(right))));
  const hash = createHash('sha256');
  for (const file of files) hash.update(createHash('sha256').update(readFileSync(file)).digest('hex') + '  ' + name(file) + '\n');
  const checksum = 'h1:' + hash.digest('base64');
  const filename = join(directory, '.terraform.lock.hcl');
  let contents = '';
  try { contents = readFileSync(filename, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const escaped = source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const block = new RegExp('provider\\s+"' + escaped + '"\\s*\\{[^}]*\\}', 'm');
  const replacement = 'provider "' + source + '" {\n  version = "' + version + '"\n  hashes = ["' + checksum + '"]\n}';
  contents = block.test(contents) ? contents.replace(block, replacement) : contents + '\n' + replacement + '\n';
  writeFileSync(filename, contents);
}
