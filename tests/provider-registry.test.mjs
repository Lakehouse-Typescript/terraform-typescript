import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { writeZipArchive } from '../dist/files/zip-write.js';
import { installProviderRequirements, lockProviderRequirements, mirrorProviderRequirements } from '../dist/providers/registry.js';
import { findInstalledProvider, readLockedProviderSelections } from '../dist/providers/schema.js';

const os = platform() === 'win32' ? 'windows' : platform();
const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
const target = { os, architecture };
const source = 'registry.example.test/example/demo';
const requirement = { localName: 'demo', source, constraints: '~> 1.2.0' };
const executable = `terraform-provider-demo_v1.2.0${os === 'windows' ? '.exe' : ''}`;
const archive = writeZipArchive(new Map([[executable, Buffer.from('provider fixture')]]));
const checksum = createHash('sha256').update(archive).digest('hex');

function fixture(t, installation) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-registry-'));
  const config = join(directory, 'cli.tfrc');
  writeFileSync(config, `provider_installation {\n${installation}\n}\n`);
  const env = { TF_CLI_CONFIG_FILE: config, TF_DATA_DIR: join(directory, '.terraform'), TF_PLUGIN_CACHE_DIR: '' };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

function mockRegistry(t, mirror = false, hash = checksum) {
  const requests = [];
  const json = (value) => Response.json(value);
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
    const address = new URL(url).href;
    requests.push(address);
    if (mirror) {
      const base = `https://mirror.example.test/providers/${source}/`;
      if (address === base + 'index.json') return json({ versions: { '1.2.0': {} } });
      if (address === base + '1.2.0.json') return json({ archives: {
        [`${os}_${architecture}`]: { url: 'demo.zip', hashes: [`zh:${hash}`] },
      } });
      if (address === base + 'demo.zip') return new Response(archive);
    } else {
      const base = 'https://registry.example.test/v1/example/demo/';
      if (address === 'https://registry.example.test/.well-known/terraform.json') return json({ 'providers.v1': '/v1/' });
      if (address === base + 'versions') return json({ versions: [
        { version: '1.2.0', protocols: ['6.0'], platforms: [{ os, arch: architecture }] },
        { version: '1.3.0', protocols: ['5.0'], platforms: [{ os, arch: architecture }] },
      ] });
      if (address === base + `1.2.0/download/${os}/${architecture}`) return json({
        filename: 'demo.zip', download_url: 'https://packages.example.test/demo.zip', shasum: hash,
        shasums_url: 'https://packages.example.test/checksums.txt',
      });
      if (address === 'https://packages.example.test/demo.zip') return new Response(archive);
      if (address === 'https://packages.example.test/checksums.txt') return new Response(`${hash}  demo.zip\n`);
    }
    throw new Error(`Unexpected fixture request ${address}`);
  });
  return { requests, fetch };
}

test('installs and mirrors a registry package with its checksum manifest', async (t) => {
  const directory = fixture(t, 'direct {}');
  const { requests } = mockRegistry(t);
  await installProviderRequirements([requirement], { directory, launchDirectory: directory });
  assert.equal((await findInstalledProvider(directory, source)).version, '1.2.0');
  const selection = (await readLockedProviderSelections(directory)).get(source);
  assert.ok(selection.hashes.includes(`zh:${checksum}`));
  assert.ok(selection.hashes.some((hash) => hash.startsWith('h1:')));

  const result = await mirrorProviderRequirements([requirement], {
    directory, launchDirectory: directory, targetDirectory: 'mirror', platforms: [target], lockFile: true,
  });
  assert.deepEqual(result, { providerCount: 1, packageCount: 1 });
  const mirror = join(directory, 'mirror', ...source.split('/'));
  assert.deepEqual(JSON.parse(readFileSync(join(mirror, 'index.json'))), { versions: { '1.2.0': {} } });
  const index = JSON.parse(readFileSync(join(mirror, '1.2.0.json')));
  assert.deepEqual(index.archives[`${os}_${architecture}`].hashes, [`zh:${checksum}`]);
  assert.ok(requests.some((url) => url.endsWith('/checksums.txt')));
});

test('installs and locks packages through a network mirror', async (t) => {
  const directory = fixture(t, 'network_mirror { url = "https://mirror.example.test/providers/" }');
  mockRegistry(t, true);
  await installProviderRequirements([requirement], { directory, launchDirectory: directory });
  assert.equal((await findInstalledProvider(directory, source)).version, '1.2.0');
  const result = await lockProviderRequirements([requirement], {
    directory, launchDirectory: directory, platforms: [target], networkMirror: new URL('https://mirror.example.test/providers/'),
  });
  assert.deepEqual(result, { providerCount: 1, packageCount: 1 });
  assert.ok((await readLockedProviderSelections(directory)).get(source).hashes.includes(`zh:${checksum}`));
});

test('reports registry and mirror checksum mismatches', async (t) => {
  const directory = fixture(t, 'direct {}');
  const mock = mockRegistry(t, false, '0'.repeat(64));
  await assert.rejects(installProviderRequirements([requirement], { directory, launchDirectory: directory }), /checksum did not match registry metadata/);
  mock.fetch.mock.restore();
  writeFileSync(join(directory, 'cli.tfrc'), 'provider_installation {\n network_mirror {\n url = "https://mirror.example.test/providers/"\n }\n}\n');
  mockRegistry(t, true, '0'.repeat(64));
  await assert.rejects(installProviderRequirements([requirement], { directory, launchDirectory: directory }), /checksum did not match network mirror metadata/);
});
