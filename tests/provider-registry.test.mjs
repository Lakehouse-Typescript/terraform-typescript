import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { signRegistryManifest } from './fixtures/signed-registry.mjs';
import * as openpgp from '../dist/vendor/openpgpjs/openpgp.mjs';
import { writeZipArchive } from '../dist/files/zip-write.js';
import {
  compareVersions,
  extractSigningKeys,
  fetchResponse,
  findProviderExecutable,
  installStagedPlatform,
  installProviderRequirements,
  installedPackageMatchesLock,
  lockProviderRequirements,
  mirrorProviderRequirements,
  parseRegistryVersion,
  providerCachePackageDirectory,
  providerArch,
  providerOs,
  selectAvailableProviderVersion,
  selectMirrorProviderVersion,
  writeProviderLockFile,
  versionSatisfies,
} from '../dist/providers/registry.js';
import { findInstalledProvider, readLockedProviderSelections } from '../dist/providers/schema.js';

const os = platform() === 'win32' ? 'windows' : platform();
const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
const target = { os, architecture };
const source = 'registry.example.test/example/demo';
const requirement = { localName: 'demo', source, constraints: '~> 1.2.0' };
const executable = `terraform-provider-demo_v1.2.0${os === 'windows' ? '.exe' : ''}`;
const archive = writeZipArchive(new Map([[executable, Buffer.from('provider fixture')]]));
const checksum = createHash('sha256').update(archive).digest('hex');

test('compares provider versions and validates constraint syntax', () => {
  const cases = [
    ['1.2.3', '', true],
    ['1.2.3', '= 1.2.3', true],
    ['1.2.3', '!= 1.2.3', false],
    ['1.2.3', '> 1.2.2', true],
    ['1.2.3', '>= 1.2.3', true],
    ['1.2.3', '< 1.2.4', true],
    ['1.2.3', '<= 1.2.3', true],
    ['1.9.0', '~> 1.2', true],
    ['2.0.0', '~> 1.2', false],
    ['1.2.99', '~> 1.2.3', true],
    ['1.3.0', '~> 1.2.3', false],
    ['1.2.3-beta.2', '>= 1.2.3-beta.1', true],
    ['1.2.3-beta.2', '>= 1.2.3', false],
    ['1.2.3+build.4', '= 1.2.3', true],
    ['1.2.3-beta.alpha', '> 1.2.3-beta.2', true],
    ['1.2.3-beta.2', '> 1.2.3-beta.1, < 1.2.3', true],
    ['1.2.3', '1.2.3', true],
    ['1.2.3-beta.2', '> 1.2.3-beta.alpha', false],
    ['1.2.3-beta.alpha', '> 1.2.3-beta.2', true],
    ['1.2.3-beta.1', '> 1.2.3-beta', true],
    ['1.2.3-beta', '> 1.2.3-beta.1', false],
    ['1.2.3', '> 1.2.3-beta', true],
    ['1.2.3-beta.alpha', '> 1.2.3-beta.gamma', false],
    ['1.2.3-beta.2', '> 1.2.3-beta.1', true],
    ['1.2.3-beta.1', '= 1.2.3-beta.1', true],
    ['1.2.3-beta', '', false],
  ];
  for (const [version, constraints, expected] of cases) {
    assert.equal(versionSatisfies(version, constraints), expected, `${version} ${constraints}`);
  }
  assert.equal(versionSatisfies('not-a-version', ''), false);
  assert.equal(versionSatisfies('1.2.3', '>= 1.2.0, < 2.0.0'), true);
  assert.throws(() => versionSatisfies('1.2.3', '>= 1.x'), /Invalid provider version constraint/);
});

test('normalizes registry version metadata, signing keys, and platform names', () => {
  assert.equal(parseRegistryVersion(null), undefined);
  assert.equal(parseRegistryVersion({ version: 12 }), undefined);
  assert.deepEqual(parseRegistryVersion({ version: '1.2.3', protocols: [6, '6.0'], platforms: [
    null, [], { os: 'linux' }, { os: 'linux', arch: 4 }, { os: 'linux', arch: 'amd64' },
  ] }), {
    version: '1.2.3',
    protocols: ['6.0'],
    platforms: [{ os: 'linux', arch: 'amd64' }],
  });
  assert.deepEqual(parseRegistryVersion({ version: '1.2.3', platforms: 'linux_amd64' }), {
    version: '1.2.3', protocols: [],
  });
  assert.deepEqual(parseRegistryVersion({ version: '1.2.3', platforms: [] }), {
    version: '1.2.3', protocols: [], platforms: [],
  });

  const armor = '-----BEGIN PGP PUBLIC KEY BLOCK-----\nfixture\n';
  assert.deepEqual(extractSigningKeys(null), []);
  assert.deepEqual(extractSigningKeys({ gpg_public_keys: 'not a list' }), []);
  assert.deepEqual(extractSigningKeys({ gpg_public_keys: [null, [], {}, { ascii_armor: 'not armored' }, { ascii_armor: armor }] }), [armor]);

  assert.equal(providerOs('win32'), 'windows');
  assert.equal(providerOs('darwin'), 'darwin');
  assert.equal(providerOs('linux'), 'linux');
  assert.equal(providerArch('x64'), 'amd64');
  assert.equal(providerArch('ia32'), '386');
  assert.equal(providerArch('arm64'), 'arm64');
  assert.ok(compareVersions('invalid-b', 'invalid-a') > 0);
});

test('follows provider registry redirects safely and enforces the redirect limit', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    calls.push({ url: new URL(input).href, authorization: new Headers(init.headers).get('authorization') });
    if (calls.length === 1) return new Response(null, { status: 302, headers: { location: 'https://downloads.example.test/final' } });
    return new Response('complete');
  });
  const response = await fetchResponse('https://registry.example.test/start', { authorization: 'Bearer secret' });
  assert.equal(await response.text(), 'complete');
  assert.equal(calls[0].authorization, 'Bearer secret');
  assert.equal(calls[1].authorization, null);
  assert.equal(calls[1].url, 'https://downloads.example.test/final');

  t.mock.restoreAll();
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 302 }));
  await assert.rejects(fetchResponse('https://registry.example.test/start'), /has no location/);

  t.mock.restoreAll();
  let redirects = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    redirects += 1;
    return new Response(null, { status: 307, headers: { location: '/redirect' } });
  });
  await assert.rejects(fetchResponse('https://registry.example.test/start'), /exceeded the redirect limit/);
  assert.equal(redirects, 11);
});

test('finds provider executables and validates cached package directories', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-registry-executable-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const linuxExecutable = join(directory, 'terraform-provider-demo_v1.2.0');
  const windowsExecutable = join(directory, 'terraform-provider-demo_v1.2.0.exe');
  writeFileSync(linuxExecutable, 'provider');
  writeFileSync(windowsExecutable, 'provider');
  if (process.platform !== 'win32') {
    symlinkSync(join(directory, 'missing-provider'), join(directory, 'terraform-provider-demo_vmissing'));
  }
  assert.equal(await findProviderExecutable(directory, 'demo', 'linux'), linuxExecutable);
  assert.equal(await findProviderExecutable(directory, 'demo', 'windows'), windowsExecutable);

  if (process.platform !== 'win32') {
    const missingDirectory = join(directory, 'missing-target');
    mkdirSync(missingDirectory);
    symlinkSync(join(missingDirectory, 'absent'), join(missingDirectory, 'terraform-provider-demo_vmissing'));
    assert.equal(await findProviderExecutable(missingDirectory, 'demo', 'linux'), undefined);

    const loopDirectory = join(directory, 'loop');
    mkdirSync(loopDirectory);
    const loopExecutable = join(loopDirectory, 'terraform-provider-demo_loop');
    symlinkSync(loopExecutable, loopExecutable);
    await assert.rejects(findProviderExecutable(loopDirectory, 'demo', 'linux'), /symbolic link|too many/i);
  }

  const cache = join(directory, 'cache');
  const packageDirectory = join(cache, ...source.split('/'), '1.2.0', `${os}_${architecture}`);
  mkdirSync(packageDirectory, { recursive: true });
  writeFileSync(join(packageDirectory, executable), 'cached provider');
  assert.equal(await providerCachePackageDirectory(cache, source, '1.2.0', target), packageDirectory);
  assert.equal(await providerCachePackageDirectory(cache, source, 'missing', target), undefined);
  const platformAsFile = join(cache, ...source.split('/'), '1.2.1');
  mkdirSync(platformAsFile, { recursive: true });
  writeFileSync(join(platformAsFile, `${os}_${architecture}`), 'not a package directory');
  assert.equal(await providerCachePackageDirectory(cache, source, '1.2.1', target), undefined);
  const badCache = join(directory, 'bad-cache');
  mkdirSync(badCache);
  const notDirectory = join(badCache, 'registry.example.test');
  writeFileSync(notDirectory, 'not a directory');
  await assert.rejects(providerCachePackageDirectory(badCache, source, '1.2.0', target), /ENOTDIR/);
});

test('selects compatible provider versions and rejects unavailable locked versions', () => {
  const version = (value, fields = {}) => ({ version: value, packageSource: { kind: 'registry', baseUrl: new URL('https://registry.example.test/v1/') }, ...fields });
  assert.equal(selectAvailableProviderVersion([
    version('invalid'),
    version('1.2.0', { protocols: ['6.0'], platforms: [{ os, arch: architecture }] }),
  ], undefined, undefined, os, architecture, source).version, '1.2.0');
  assert.equal(selectAvailableProviderVersion([version('1.2.0')], undefined, '1.2.0', os, architecture, source).version, '1.2.0');
  assert.throws(() => selectAvailableProviderVersion([version('1.2.0')], undefined, '9.9.9', os, architecture, source), /Locked provider/);
  assert.throws(() => selectAvailableProviderVersion([version('1.2.0', { protocols: ['4.0'] })], undefined, undefined, os, architecture, source), /No compatible version/);
  assert.throws(() => selectAvailableProviderVersion([version('1.2.0', { platforms: [] })], undefined, undefined, os, architecture, source), /No compatible version/);
  assert.throws(() => selectAvailableProviderVersion([], '>= 9.0.0', undefined, os, architecture, source), /No compatible version/);

  assert.equal(selectMirrorProviderVersion([version('1.2.0')], undefined, undefined, source).version, '1.2.0');
  assert.throws(() => selectMirrorProviderVersion([version('1.2.0')], undefined, '9.9.9', source), /Locked provider/);
  assert.throws(() => selectMirrorProviderVersion([version('1.2.0', { protocols: ['3.0'] })], undefined, undefined, source), /No compatible version/);
  assert.throws(() => selectMirrorProviderVersion([version('1.2.0')], '> 9.0.0', undefined, source), /No compatible version/);
});

test('restores staged provider directories and cleans up failed lock-file writes', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-staging-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const providerRoot = join(directory, 'providers', 'example', 'demo');
  const targetDirectory = join(providerRoot, '1.0.0', `${os}_${architecture}`);
  const stagedDirectory = join(directory, 'staged');
  mkdirSync(targetDirectory, { recursive: true });
  mkdirSync(stagedDirectory, { recursive: true });
  writeFileSync(join(targetDirectory, 'provider'), 'original');
  writeFileSync(join(stagedDirectory, 'provider'), 'replacement');
  await installStagedPlatform(stagedDirectory, providerRoot, '1.0.0', `${os}_${architecture}`);
  assert.equal(readFileSync(join(targetDirectory, 'provider'), 'utf8'), 'replacement');

  const failedTarget = join(providerRoot, '2.0.0', `${os}_${architecture}`);
  mkdirSync(failedTarget, { recursive: true });
  writeFileSync(join(failedTarget, 'provider'), 'keep original');
  await assert.rejects(installStagedPlatform(join(directory, 'missing-stage'), providerRoot, '2.0.0', `${os}_${architecture}`), /ENOENT/);
  assert.equal(readFileSync(join(failedTarget, 'provider'), 'utf8'), 'keep original');

  const lockDirectory = join(directory, 'lock-failure');
  mkdirSync(join(lockDirectory, '.terraform.lock.hcl'), { recursive: true });
  writeFileSync(join(lockDirectory, '.terraform.lock.hcl', 'existing'), 'preserve');
  await assert.rejects(writeProviderLockFile(lockDirectory, new Map()), /EISDIR|directory not empty|illegal operation/i);
});

test('merges duplicate provider requirements and skips built-ins when mirroring without target packages', async (t) => {
  const directory = fixture(t, 'direct {}');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input).href;
    requests.push(url);
    if (url === 'https://registry.example.test/.well-known/terraform.json') {
      return Response.json({ 'providers.v1': '/v1' });
    }
    if (url === 'https://registry.example.test/v1/example/demo/versions') {
      return Response.json({ versions: [{ version: '1.2.3', protocols: ['6.0'] }] });
    }
    throw new Error(`Unexpected registry fixture request ${url}`);
  });

  const result = await mirrorProviderRequirements([
    { localName: 'terraform', source: 'terraform.io/builtin/terraform' },
    { localName: 'demo', source, constraints: '~> 1.2.0' },
    { localName: 'alternate', source, constraints: '>= 1.2.0' },
  ], {
    directory,
    targetDirectory: 'empty-mirror',
    platforms: [],
    lockFile: false,
  });

  assert.deepEqual(result, { providerCount: 1, packageCount: 0 });
  assert.deepEqual(requests, [
    'https://registry.example.test/.well-known/terraform.json',
    'https://registry.example.test/v1/example/demo/versions',
  ]);
});

test('handles built-in-only requests and validates provider management options', async (t) => {
  const directory = fixture(t, 'direct {}');
  const builtin = { localName: 'terraform', source: 'terraform.io/builtin/terraform' };

  await installProviderRequirements([builtin], { directory, launchDirectory: directory });
  assert.deepEqual(await mirrorProviderRequirements([builtin], {
    directory, targetDirectory: 'builtin-mirror', platforms: [], lockFile: false,
  }), { providerCount: 0, packageCount: 0 });
  assert.deepEqual(await lockProviderRequirements([builtin], {
    directory, launchDirectory: directory, platforms: [target],
  }), { providerCount: 0, packageCount: 0 });

  await assert.rejects(() => installProviderRequirements([
    { ...builtin, source: 'terraform.io/builtin/unknown' },
  ], { directory, launchDirectory: directory }), /no built-in provider named "unknown"/u);
  await assert.rejects(() => installProviderRequirements([
    { ...builtin, constraints: '>= 1.0.0' },
  ], { directory, launchDirectory: directory }), /do not support explicit version constraints/u);
  await assert.rejects(() => installProviderRequirements([requirement], {
    directory, launchDirectory: directory, pluginDirectories: ['missing-plugin-directory'],
  }), /Cannot search provider directory/u);
  await assert.rejects(() => lockProviderRequirements([requirement], {
    directory,
    launchDirectory: directory,
    platforms: [target],
    filesystemMirror: 'mirror',
    networkMirror: new URL('https://mirror.example.test/providers/'),
  }), /cannot be used together/u);
  await assert.rejects(() => lockProviderRequirements([requirement], {
    directory, launchDirectory: directory, platforms: [target], providers: ['registry.example.test/other/missing'],
  }), /not required by the current configuration/u);
});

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

function mockRegistry(t, mirror = false, hash = checksum, options = {}) {
  const requests = [];
  const json = (value) => Response.json(value);
  const checksumUrl = 'https://packages.example.test/checksums.txt';
  const signatureUrl = 'https://packages.example.test/checksums.txt.sig';
  const checksumContent = options.checksumContent ?? `${hash}  demo.zip\n`;
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    const address = new URL(url).href;
    requests.push(address);
    options.captureRequests?.push({ address, authorization: new Headers(init?.headers).get('authorization') });
    if (mirror) {
      const base = `https://mirror.example.test/providers/${source}/`;
      if (address === base + 'index.json') {
        if (options.missingMirrorIndex) return new Response(null, { status: 404 });
        if (Object.hasOwn(options, 'mirrorIndexDocument')) return json(options.mirrorIndexDocument);
        return json({ versions: { '1.2.0': {} } });
      }
      if (address === base + '1.2.0.json') {
        if (Object.hasOwn(options, 'mirrorMetadata')) return json(options.mirrorMetadata);
        return json({ archives: {
        [`${os}_${architecture}`]: {
          url: 'demo.zip',
          hashes: Object.hasOwn(options, 'mirrorHashes') ? options.mirrorHashes : [`zh:${hash}`],
        },
        } });
      }
      if (address === base + 'demo.zip') return new Response(archive);
    } else {
      const base = 'https://registry.example.test/v1/example/demo/';
      if (address === 'https://registry.example.test/.well-known/terraform.json') return json({ 'providers.v1': '/v1/' });
      if (address === base + 'versions') return json({ versions: [
        { version: '1.2.0', protocols: ['6.0'], platforms: [{ os, arch: architecture }] },
        { version: '1.3.0', protocols: ['5.0'], platforms: [{ os, arch: architecture }] },
      ] });
      if (address === base + `1.2.0/download/${os}/${architecture}`) {
        const signed = await signRegistryManifest(checksumContent);
        return json({
        filename: 'demo.zip', download_url: 'https://packages.example.test/demo.zip', shasum: hash,
        shasums_url: checksumUrl,
        shasums_signature_url: signatureUrl,
        signing_keys: { gpg_public_keys: (options.signature === undefined ? [signed.publicKey] : options.keyArmors ?? [])
          .map((ascii_armor) => ({ ascii_armor })) },
        });
      }
      if (address === 'https://packages.example.test/demo.zip') {
        return options.emptyDownloadBody ? new Response(null) : new Response(archive);
      }
      if (address === checksumUrl) {
        return new Response(options.emptyChecksumManifest ? 'not a checksum entry' : checksumContent);
      }
      if (address === signatureUrl) {
        const signed = await signRegistryManifest(checksumContent);
        return new Response(options.signature ?? signed.signature);
      }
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
  const installed = await findInstalledProvider(directory, source);
  assert.ok(installed);
  assert.equal(await installedPackageMatchesLock(installed, selection), true);
  assert.equal(await installedPackageMatchesLock(installed, { ...selection, hashes: [] }), false);

  const result = await mirrorProviderRequirements([requirement], {
    directory, launchDirectory: directory, targetDirectory: 'mirror', platforms: [target], lockFile: true,
  });
  assert.deepEqual(result, { providerCount: 1, packageCount: 1 });
  const mirror = join(directory, 'mirror', ...source.split('/'));
  assert.deepEqual(JSON.parse(readFileSync(join(mirror, 'index.json'))), { versions: { '1.2.0': {} } });
  const index = JSON.parse(readFileSync(join(mirror, '1.2.0.json')));
  assert.deepEqual(index.archives[`${os}_${architecture}`].hashes, [`zh:${checksum}`]);
  assert.ok(requests.some((url) => url.endsWith('/checksums.txt')));

  await assert.rejects(() => installProviderRequirements([requirement], {
    directory, launchDirectory: directory, upgrade: true, lockfileReadonly: true,
  }), /cannot be used together/u);
});

test('ignores malformed packed archives while writing mirror indexes', async (t) => {
  const directory = fixture(t, 'direct {}');
  const { requests } = mockRegistry(t);
  const providerDirectory = join(directory, 'mirror', ...source.split('/'));
  mkdirSync(providerDirectory, { recursive: true });
  const mirrorRoot = join(directory, 'mirror');
  writeFileSync(join(mirrorRoot, 'stray-host-file'), 'not a provider directory');
  symlinkSync(join(directory, 'missing-host'), join(mirrorRoot, 'missing-host'), 'dir');
  const strayHost = join(mirrorRoot, 'stray-host');
  mkdirSync(strayHost, { recursive: true });
  writeFileSync(join(strayHost, 'stray-namespace-file'), 'not a namespace directory');
  symlinkSync(join(directory, 'missing-namespace'), join(strayHost, 'missing-namespace'), 'dir');
  const strayNamespace = join(strayHost, 'stray-namespace');
  mkdirSync(strayNamespace, { recursive: true });
  writeFileSync(join(strayNamespace, 'stray-provider-file'), 'not a provider directory');
  symlinkSync(join(directory, 'missing-provider'), join(strayNamespace, 'missing-provider'), 'dir');
  mkdirSync(join(providerDirectory, 'terraform-provider-demo_9.0.0_linux_amd64.zip'));
  symlinkSync(join(directory, 'missing-archive'), join(providerDirectory,
    'terraform-provider-demo_8.0.0_linux_amd64.zip'), 'file');
  for (const filename of [
    'unrelated.zip',
    'terraform-provider-demo_1.2.0_linux_amd64.tar',
    'terraform-provider-demo_1.2.0.zip',
    'terraform-provider-demo_invalid_linux_amd64.zip',
    'terraform-provider-demo_1.2.0__amd64.zip',
    'terraform-provider-demo_1.2.0_linux_.zip',
  ]) {
    writeFileSync(join(providerDirectory, filename), 'ignored mirror entry');
  }

  const result = await mirrorProviderRequirements([requirement], {
    directory, launchDirectory: directory, targetDirectory: 'mirror', platforms: [target], lockFile: false,
  });

  assert.deepEqual(result, { providerCount: 1, packageCount: 1 });
  const index = JSON.parse(readFileSync(join(providerDirectory, '1.2.0.json'), 'utf8'));
  assert.deepEqual(Object.keys(index.archives), [`${os}_${architecture}`]);
  assert.ok(requests.some((url) => url.endsWith('/demo.zip')));
});

test('installs and locks packages through a network mirror', async (t) => {
  const directory = fixture(t, 'network_mirror { url = "https://mirror.example.test/providers/" }');
  mockRegistry(t, true);
  await installProviderRequirements([requirement], { directory, launchDirectory: directory });
  assert.equal((await findInstalledProvider(directory, source)).version, '1.2.0');
  const result = await lockProviderRequirements([requirement, {
    localName: 'alternate-demo', source, constraints: '>= 1.2.0',
  }], {
    directory, launchDirectory: directory, platforms: [target], networkMirror: new URL('https://mirror.example.test/providers/'),
  });
  assert.deepEqual(result, { providerCount: 1, packageCount: 1 });
  assert.ok((await readLockedProviderSelections(directory)).get(source).hashes.includes(`zh:${checksum}`));
});

test('handles missing network mirror indexes and malformed provider metadata', async (t) => {
  const directory = fixture(t, 'network_mirror { url = "https://mirror.example.test/providers/" }');
  const missingIndex = mockRegistry(t, true, checksum, { missingMirrorIndex: true });
  await assert.rejects(installProviderRequirements([requirement], { directory, launchDirectory: directory }), /No compatible version/);
  missingIndex.fetch.mock.restore();

  const invalidVersionMetadata = mockRegistry(t, true, checksum, {
    mirrorIndexDocument: { versions: { '1.2.0': null } },
  });
  await assert.rejects(installProviderRequirements([requirement], { directory, launchDirectory: directory }), /invalid version metadata/);
  invalidVersionMetadata.fetch.mock.restore();

  const missingArchiveUrl = mockRegistry(t, true, checksum, {
    mirrorMetadata: { archives: { [`${os}_${architecture}`]: { hashes: [`zh:${checksum}`] } } },
  });
  await assert.rejects(installProviderRequirements([requirement], { directory, launchDirectory: directory }), /no archive URL/);
});

test('installs a packed provider archive from a filesystem mirror', async (t) => {
  const directory = fixture(t, 'filesystem_mirror { path = "mirror" }');
  const providerDirectory = join(directory, 'mirror', ...source.split('/'));
  mkdirSync(providerDirectory, { recursive: true });
  writeFileSync(join(providerDirectory, `terraform-provider-demo_1.2.0_${os}_${architecture}.zip`), archive);
  for (const filename of [
    'terraform-provider-demo_invalid_linux_amd64.zip',
    'terraform-provider-demo_1.1.0_other_arch.zip',
    'unrelated.zip',
  ]) {
    writeFileSync(join(providerDirectory, filename), archive);
  }

  await installProviderRequirements([requirement], { directory, launchDirectory: directory });

  const installed = await findInstalledProvider(directory, source);
  assert.equal(installed?.version, '1.2.0');
  assert.ok(installed?.executable.endsWith(executable));
});

test('installs an unpacked provider package from a filesystem mirror', async (t) => {
  const directory = fixture(t, 'filesystem_mirror { path = "mirror" }');
  const packageDirectory = join(directory, 'mirror', ...source.split('/'), '1.2.0', `${os}_${architecture}`);
  mkdirSync(packageDirectory, { recursive: true });
  writeFileSync(join(packageDirectory, executable), 'unpacked provider fixture');

  await installProviderRequirements([requirement], { directory, launchDirectory: directory });

  const installed = await findInstalledProvider(directory, source);
  assert.equal(installed?.version, '1.2.0');
  assert.ok(installed?.executable.endsWith(executable));
  assert.ok((await readLockedProviderSelections(directory)).get(source)?.hashes.some((hash) => hash.startsWith('h1:')));
});

test('validates network mirror archive checksums and accepts checksum-free archives', async (t) => {
  const directory = fixture(t, 'network_mirror { url = "https://mirror.example.test/providers/" }');
  const packageHash = createHash('sha256')
    .update(`${createHash('sha256').update('provider fixture').digest('hex')}  ${executable}\n`)
    .digest('base64');
  const scenarios = [
    { mirrorHashes: undefined },
    { mirrorHashes: [`h1:${packageHash}`] },
    { mirrorHashes: 'not-an-array', error: /invalid checksums/ },
    { mirrorHashes: [42], error: /invalid checksums/ },
    { mirrorHashes: ['md5:invalid'], error: /unsupported checksum/ },
    { mirrorHashes: [`h1:${Buffer.from('wrong package').toString('base64')}`], error: /package checksum did not match/ },
  ];

  for (const [index, scenario] of scenarios.entries()) {
    const mock = mockRegistry(t, true, checksum, { mirrorHashes: scenario.mirrorHashes });
    const operation = installProviderRequirements([requirement], {
      directory, launchDirectory: directory, upgrade: index > 0,
    });
    if (scenario.error) await assert.rejects(operation, scenario.error);
    else await operation;
    mock.fetch.mock.restore();
  }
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

test('keeps successful mirror packages when another requested platform is unavailable', async (t) => {
  const directory = fixture(t, 'direct {}');
  const { requests } = mockRegistry(t);
  await assert.rejects(mirrorProviderRequirements([requirement], {
    directory,
    launchDirectory: directory,
    targetDirectory: 'partial-mirror',
    platforms: [target, { os: 'other-os', architecture: 'other-arch' }],
    lockFile: false,
  }), /not available for other-os_other-arch/);

  const providerDirectory = join(directory, 'partial-mirror', ...source.split('/'));
  assert.deepEqual(JSON.parse(readFileSync(join(providerDirectory, 'index.json'), 'utf8')), { versions: { '1.2.0': {} } });
  assert.ok(readFileSync(join(providerDirectory, '1.2.0.json'), 'utf8').includes(`${os}_${architecture}`));
  assert.ok(requests.some((url) => url.endsWith('/demo.zip')));
});

test('reports raw download failures and provider mirror index write failures', async (t) => {
  const firstDirectory = fixture(t, 'direct {}');
  const versionsUrl = 'https://registry.example.test/v1/example/demo/versions';
  const discoveryUrl = 'https://registry.example.test/.well-known/terraform.json';
  const downloadUrl = `https://registry.example.test/v1/example/demo/1.2.0/download/${os}/${architecture}`;
  t.mock.method(globalThis, 'fetch', async (input) => {
    const address = new URL(input).href;
    if (address === discoveryUrl) return Response.json({ 'providers.v1': '/v1/' });
    if (address === versionsUrl) return Response.json({ versions: [{ version: '1.2.0', protocols: ['6.0'] }] });
    if (address === downloadUrl) return Response.json({
      filename: 'demo.zip', download_url: 'https://packages.example.test/demo.zip', shasum: checksum,
      shasums_url: 'https://packages.example.test/checksums.txt',
      shasums_signature_url: 'https://packages.example.test/checksums.txt.sig',
    });
    throw 'raw provider transfer failure';
  });
  await assert.rejects(mirrorProviderRequirements([requirement], {
    directory: firstDirectory, targetDirectory: 'failed-download', platforms: [target], lockFile: false,
  }), /raw provider transfer failure/);

  const secondDirectory = fixture(t, 'direct {}');
  const providerDirectory = join(secondDirectory, 'failed-index', ...source.split('/'));
  const indexDirectory = join(providerDirectory, 'index.json');
  mkdirSync(indexDirectory, { recursive: true });
  writeFileSync(join(indexDirectory, 'preserve'), 'prevent index replacement');
  const mock = mockRegistry(t);
  await assert.rejects(mirrorProviderRequirements([requirement], {
    directory: secondDirectory, targetDirectory: 'failed-index', platforms: [target], lockFile: false,
  }), /Failed to update provider mirror indexes/);
  mock.fetch.mock.restore();
});

test('rejects invalid registry discovery, version metadata, and download metadata', async (t) => {
  const directory = fixture(t, 'direct {}');
  let scenario = {};
  const discoveryUrl = 'https://registry.example.test/.well-known/terraform.json';
  const versionsUrl = 'https://registry.example.test/v1/example/demo/versions';
  const downloadUrl = `https://registry.example.test/v1/example/demo/1.2.0/download/${os}/${architecture}`;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const address = new URL(url).href;
    if (address === discoveryUrl) return scenario.discoveryResponse ?? Response.json(scenario.discovery ?? { 'providers.v1': 'https://registry.example.test/v1/' });
    if (address === versionsUrl) return scenario.versionResponse ?? Response.json(scenario.versions ?? {
      versions: [{ version: '1.2.0', protocols: ['6.0'], platforms: [{ os, arch: architecture }] }],
    });
    if (address === downloadUrl) return Response.json(scenario.download ?? {
      filename: 'demo.zip', download_url: 'https://packages.example.test/demo.zip', shasum: checksum,
    });
    throw new Error(`Unexpected registry fixture request ${address}`);
  });

  const failures = [
    [{ discovery: {} }, /does not advertise a providers\.v1 service/],
    [{ discovery: { 'providers.v1': 'http://registry.example.test/v1/' } }, /Provider registry URLs must use HTTPS/],
    [{ versionResponse: new Response('{invalid-json') }, /returned invalid JSON/],
    [{ versionResponse: new Response('unavailable', { status: 404 }) }, /HTTP 404/],
    [{ versions: { versions: [null, [], { version: 1.2 }, { version: 'invalid' }, { version: '1.2.0', protocols: '6.0', platforms: 'linux_amd64' }] } }, /No compatible version/],
    [{ versions: { versions: [{ version: '1.2.0', protocols: ['4.0'] }] } }, /No compatible version/],
    [{ versions: { versions: [{ version: '1.2.0', protocols: ['6.0'], platforms: [{ os: 'other', arch: 'other' }] }] } }, /No compatible version/],
    [{ download: { download_url: 'https://packages.example.test/demo.zip', shasum: checksum } }, /has no filename/],
    [{ download: { filename: '../demo.zip', download_url: 'https://packages.example.test/demo.zip', shasum: checksum } }, /unsafe archive filename/],
    [{ download: { filename: 'demo.zip', download_url: 'https://packages.example.test/demo.zip', shasum: 'bad' } }, /invalid SHA-256 checksum/],
    [{ download: {
      filename: 'demo.zip', download_url: 'https://packages.example.test/demo.zip', shasum: checksum,
      signing_keys: { gpg_public_keys: 'not a key list' },
    } }, /signed checksum manifest/],
  ];
  for (const [next, message] of failures) {
    scenario = next;
    await assert.rejects(installProviderRequirements([requirement], { directory, launchDirectory: directory }), message);
  }
});

test('verifies detached signatures for provider checksum manifests', async (t) => {
  const directory = fixture(t, 'direct {}');
  writeFileSync(join(directory, 'cli.tfrc'), `credentials "packages.example.test" {
  token = "fixture-token"
}
provider_installation {
  direct {}
}
`);
  const signer = await openpgp.generateKey({
    type: 'ecc',
    curve: 'curve25519',
    userIDs: [{ name: 'Provider registry fixture' }],
    format: 'armored',
  });
  const signingKey = await openpgp.readPrivateKey({ armoredKey: signer.privateKey });
  const message = await openpgp.createMessage({ binary: new TextEncoder().encode(`${checksum}  demo.zip\n`) });
  const signature = await openpgp.sign({ message, signingKeys: signingKey, detached: true, format: 'armored' });

  const authenticatedRequests = [];
  const valid = mockRegistry(t, false, checksum, {
    signature, keyArmors: [signer.publicKey], captureRequests: authenticatedRequests,
  });
  await installProviderRequirements([requirement], { directory, launchDirectory: directory });
  assert.ok(valid.requests.some((url) => url.endsWith('/checksums.txt.sig')));
  assert.ok(authenticatedRequests.filter(({ address }) => /checksums\.txt(?:\.sig)?$/.test(address))
    .every(({ authorization }) => authorization === 'Bearer fixture-token'));

  valid.fetch.mock.restore();
  const binarySignature = await openpgp.sign({
    message: await openpgp.createMessage({ binary: new TextEncoder().encode(`${checksum}  demo.zip\n`) }),
    signingKeys: signingKey,
    detached: true,
    format: 'binary',
  });
  const binary = mockRegistry(t, false, checksum, { signature: binarySignature, keyArmors: [signer.publicKey] });
  await installProviderRequirements([requirement], { directory, launchDirectory: directory, upgrade: true });
  binary.fetch.mock.restore();

  const missingKey = mockRegistry(t, false, checksum, { signature, keyArmors: [] });
  await assert.rejects(
    installProviderRequirements([requirement], { directory, launchDirectory: directory, upgrade: true }),
    /without any public signing keys/,
  );
  missingKey.fetch.mock.restore();

  const otherSigner = await openpgp.generateKey({
    type: 'ecc', curve: 'curve25519', userIDs: [{ name: 'Other registry fixture' }], format: 'armored',
  });
  const unrelatedSignature = await openpgp.sign({
    message: await openpgp.createMessage({ binary: new TextEncoder().encode(`${checksum}  demo.zip\n`) }),
    signingKeys: await openpgp.readPrivateKey({ armoredKey: otherSigner.privateKey }),
    detached: true,
    format: 'armored',
  });
  mockRegistry(t, false, checksum, { signature: unrelatedSignature, keyArmors: [signer.publicKey] });
  await assert.rejects(
    installProviderRequirements([requirement], { directory, launchDirectory: directory, upgrade: true }),
    /signature could not be verified with the registry signing keys/,
  );
});

test('rejects non-directory plugin search paths and missing readonly lock selections', async (t) => {
  const directory = fixture(t, 'direct {}');
  writeFileSync(join(directory, 'plugin-file'), 'not a directory');

  await assert.rejects(() => installProviderRequirements([requirement], {
    directory, launchDirectory: directory, pluginDirectories: ['plugin-file'],
  }), /Cannot search provider directory "plugin-file": not a directory/u);
  await assert.rejects(() => installProviderRequirements([requirement], {
    directory, launchDirectory: directory, lockfileReadonly: true,
  }), /is not recorded in \.terraform\.lock\.hcl/u);
});

test('rejects empty filesystem mirrors and provider archives without executables', async (t) => {
  const directory = fixture(t, 'filesystem_mirror { path = "mirror" }');
  await assert.rejects(() => installProviderRequirements([requirement], {
    directory, launchDirectory: directory,
  }), /No compatible version of provider/u);

  const providerDirectory = join(directory, 'mirror', ...source.split('/'));
  mkdirSync(providerDirectory, { recursive: true });
  writeFileSync(join(providerDirectory, `terraform-provider-demo_1.2.0_${os}_${architecture}.zip`),
    writeZipArchive(new Map([['README.txt', Buffer.from('no provider executable')]])));
  await assert.rejects(() => installProviderRequirements([requirement], {
    directory, launchDirectory: directory, upgrade: true,
  }), /does not contain a provider executable/u);
});

test('rejects registry downloads without a body and checksum manifests without entries', async (t) => {
  const directory = fixture(t, 'direct {}');
  const emptyBody = mockRegistry(t, false, checksum, { emptyDownloadBody: true });
  await assert.rejects(() => installProviderRequirements([requirement], {
    directory, launchDirectory: directory,
  }), /has no response body/u);
  emptyBody.fetch.mock.restore();

  const emptyManifest = mockRegistry(t, false, checksum, { emptyChecksumManifest: true });
  await assert.rejects(() => installProviderRequirements([requirement], {
    directory, launchDirectory: directory, upgrade: true,
  }), /checksum manifest contains no SHA-256 entries/u);
});

test('rejects a signed checksum manifest that omits the downloaded archive', async (t) => {
  const directory = fixture(t, 'direct {}');
  mockRegistry(t, false, checksum, { checksumContent: `${'0'.repeat(64)}  another.zip\n` });

  await assert.rejects(() => installProviderRequirements([requirement], {
    directory, launchDirectory: directory,
  }), /checksum manifest did not contain the expected archive/u);
});
