import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hashDirectory } from '../dist/providers/package-hash.js';
import { writeZipArchive } from '../dist/files/zip-write.js';
import { installProviderRequirements, lockProviderRequirements } from '../dist/providers/registry.js';
import { findVerifiedInstalledProvider, readLockedProviderSelections } from '../dist/providers/schema.js';

test('requires the project provider package to match its lock', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-lock-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const previous = process.env.TF_DATA_DIR;
  process.env.TF_DATA_DIR = '.terraform';
  t.after(() => {
    if (previous === undefined) delete process.env.TF_DATA_DIR;
    else process.env.TF_DATA_DIR = previous;
  });
  const source = 'registry.terraform.io/example/demo';
  const os = platform() === 'win32' ? 'windows' : platform();
  const cpu = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const packageDir = join(directory, '.terraform', 'providers', ...source.split('/'), '1.0.0', `${os}_${cpu}`);
  mkdirSync(join(packageDir, 'nested'), { recursive: true });
  const executable = join(packageDir, 'terraform-provider-demo_v1.0.0' + (os === 'windows' ? '.exe' : ''));
  writeFileSync(executable, 'provider fixture', { mode: 0o755 });
  writeFileSync(join(packageDir, 'nested', 'metadata.json'), '{}');
  await assert.rejects(findVerifiedInstalledProvider(directory, source), /no dependency lock entry/);
  const hash = await hashDirectory(packageDir);
  const lock = (version, checksum) => writeFileSync(join(directory, '.terraform.lock.hcl'),
    `provider "${source}" {\n  version = "${version}"\n  hashes = ["h1:${checksum}"]\n}\n`);
  lock('1.0.0', hash);
  assert.equal((await findVerifiedInstalledProvider(directory, source, '1.0.0')).executable, executable);
  await assert.rejects(findVerifiedInstalledProvider(directory, source, '2.0.0'), /locked to 1.0.0/);
  writeFileSync(executable, 'updated provider fixture');
  await assert.rejects(findVerifiedInstalledProvider(directory, source, '1.0.0'), /does not match/);
});

test('checks the downloaded package against the lock for network mirrors', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-mirror-lock-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = 'registry.terraform.io/example/demo';
  const os = platform() === 'win32' ? 'windows' : platform();
  const cpu = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const executable = 'terraform-provider-demo_v1.0.0' + (os === 'windows' ? '.exe' : '');
  const packageDir = join(directory, 'package');
  mkdirSync(packageDir);
  writeFileSync(join(packageDir, executable), 'provider fixture');
  const archive = writeZipArchive(new Map([[executable, Buffer.from('provider fixture')]]));
  const packageHash = await hashDirectory(packageDir);
  const otherArchiveHash = createHash('sha256').update('previous package').digest('hex');
  writeFileSync(join(directory, '.terraform.lock.hcl'),
    `provider "${source}" {\n version = "1.0.0"\n hashes = ["zh:${otherArchiveHash}"]\n}\n`);
  const config = join(directory, 'cli.tfrc');
  writeFileSync(config, 'provider_installation {\n  network_mirror { url = "https://mirror.example.test/" }\n}\n');
  const previous = process.env.TF_CLI_CONFIG_FILE;
  const previousData = process.env.TF_DATA_DIR;
  process.env.TF_CLI_CONFIG_FILE = config;
  process.env.TF_DATA_DIR = '.terraform';
  t.after(() => {
    if (previous === undefined) delete process.env.TF_CLI_CONFIG_FILE;
    else process.env.TF_CLI_CONFIG_FILE = previous;
    if (previousData === undefined) delete process.env.TF_DATA_DIR;
    else process.env.TF_DATA_DIR = previousData;
  });
  t.mock.method(globalThis, 'fetch', async (url) => {
    const address = new URL(url).href;
    if (address.endsWith('index.json')) return Response.json({ versions: { '1.0.0': {} } });
    if (address.endsWith('1.0.0.json')) return Response.json({ archives: {
      [`${os}_${cpu}`]: { url: 'demo.zip', hashes: [`h1:${packageHash}`, `zh:${otherArchiveHash}`] },
    } });
    if (address.endsWith('demo.zip')) return new Response(archive);
    throw new Error('Unexpected fixture request');
  });
  await assert.rejects(installProviderRequirements([{ localName: 'demo', source }], { directory }),
    /does not match any checksum/);
});

test('keeps unverified cache entries out of provider locks', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-cache-lock-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = 'registry.terraform.io/example/demo';
  const os = platform() === 'win32' ? 'windows' : platform();
  const cpu = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const target = os + '_' + cpu;
  const mirror = join(directory, 'mirror');
  const cache = join(directory, 'cache');
  for (const [root, contents] of [[mirror, 'provider fixture'], [cache, 'cached fixture']]) {
    const path = join(root, ...source.split('/'), '1.0.0', target);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'terraform-provider-demo_v1.0.0' + (os === 'windows' ? '.exe' : '')), contents);
  }
  const previous = process.env.TF_PLUGIN_CACHE_DIR;
  process.env.TF_PLUGIN_CACHE_DIR = cache;
  t.after(() => {
    if (previous === undefined) delete process.env.TF_PLUGIN_CACHE_DIR;
    else process.env.TF_PLUGIN_CACHE_DIR = previous;
  });
  const requirements = [{ localName: 'demo', source }];
  const options = { directory, filesystemMirror: mirror, platforms: [{ os, architecture: cpu }] };
  await lockProviderRequirements(requirements, options);
  const original = (await readLockedProviderSelections(directory)).get(source).hashes;
  await lockProviderRequirements(requirements, { ...options, enablePluginCache: true });
  assert.deepEqual((await readLockedProviderSelections(directory)).get(source).hashes, original);
});

test('rejects provider package symlinks while hashing', { skip: platform() === 'win32' }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-package-link-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const target = join(directory, 'target.txt');
  const packageDir = join(directory, 'package');
  mkdirSync(packageDir);
  writeFileSync(target, 'outside package');
  symlinkSync(target, join(packageDir, 'linked.txt'));
  await assert.rejects(hashDirectory(packageDir), /unsupported filesystem entry/u);
});
