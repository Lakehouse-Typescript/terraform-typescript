import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const sourceDirectory = fileURLToPath(new URL('../third_party/openpgpjs/', import.meta.url));
const outputDirectory = fileURLToPath(new URL('../dist/vendor/openpgpjs/', import.meta.url));
const manifest = JSON.parse(await readFile(join(sourceDirectory, 'manifest.json'), 'utf8'));

function verifyHash(bytes, expected, name) {
  if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new Error(`OpenPGP.js ${name} changed. Update its source and license records before building.`);
  }
}

for (const [name, hash] of Object.entries(manifest.sources)) {
  verifyHash(await readFile(join(sourceDirectory, name)), hash, name);
}
const bundle = gunzipSync(await readFile(join(sourceDirectory, 'openpgp.min.mjs.gz')));
verifyHash(bundle, manifest.bundleSha256, 'Node bundle');

await mkdir(outputDirectory, { recursive: true });
// The upstream source map is not included in the published package.
await writeFile(join(outputDirectory, 'openpgp.mjs'), bundle.toString('utf8').replace(/\n\/\/# sourceMappingURL=openpgp\.min\.mjs\.map\s*$/, '\n'));
await copyFile(join(sourceDirectory, 'LICENSE-LGPL-3.0.txt'), join(outputDirectory, 'LICENSE'));
await copyFile(join(sourceDirectory, 'LICENSE-GPL-3.0.txt'), join(outputDirectory, 'LICENSE-GPL-3.0.txt'));
