import { signRegistryManifest } from './fixtures/signed-registry.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, symlinkSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { writeZipArchive } from '../dist/files/zip-write.js';
import {
  installProviderRequirements,
  installStagedPlatform,
  installedPackageMatchesLock,
  lockProviderRequirements,
  mirrorProviderRequirements,
  providerCachePackageDirectory,
} from '../dist/providers/registry.js';

const os = platform() === 'win32' ? 'windows' : platform();
const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
const target = { os, architecture };
const source = 'registry.example.test/example/demo';
const requirement = { localName: 'demo', source, constraints: '~> 1.2.0' };
const providerExecutable = `terraform-provider-demo_v1.2.0${os === 'windows' ? '.exe' : ''}`;
const providerArchive = writeZipArchive(new Map([[providerExecutable, Buffer.from('provider fixture')]]));
const archiveHash = createHash('sha256').update(providerArchive).digest('hex');

function fixture(t, installation = 'direct {}', credentials = '') {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-registry-deep-'));
  const config = join(directory, 'cli.tfrc');
  writeFileSync(config, installation === null
    ? `${credentials}\n`
    : `${credentials}\nprovider_installation {\n${installation}\n}\n`);
  const env = {
    TF_CLI_CONFIG_FILE: config,
    TF_DATA_DIR: join(directory, '.terraform'),
    TF_PLUGIN_CACHE_DIR: '',
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, config };
}

test('validates built-in requirements and configured provider directories', async (t) => {
  const { directory } = fixture(t);
  await assert.rejects(installProviderRequirements([
    { localName: 'custom_builtin', source: 'terraform.io/builtin/custom_builtin' },
  ], { directory }), /has no built-in provider named/);
  await assert.rejects(installProviderRequirements([
    { localName: 'terraform', source: 'terraform.io/builtin/terraform', constraints: '~> 1.0' },
  ], { directory }), /Built-in providers do not support explicit version constraints/);
  await assert.rejects(installProviderRequirements([requirement], {
    directory,
    pluginDirectories: ['', 'missing-provider-directory'],
  }), /Cannot search provider directory/);
  await assert.rejects(lockProviderRequirements([requirement], {
    directory,
    filesystemMirror: 'packages',
    networkMirror: new URL('https://mirror.example.test/providers/'),
    platforms: [target],
  }), /cannot be used together/);
  assert.deepEqual(await installProviderRequirements([
    { localName: 'terraform', source: 'terraform.io/builtin/terraform' },
  ], { directory }), undefined);
});

test('aggregates mirror lookup and checksum-manifest failures', async (t) => {
  const { directory } = fixture(t);
  let mode = 'lookup';
  let requestCount = 0;
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input).href;
    requestCount += 1;
    if (mode === 'lookup') throw 'registry offline';
    if (url === `https://${source.split('/')[0]}/.well-known/terraform.json`) {
      return Response.json({ 'providers.v1': '/v1/' });
    }
    if (url === `https://${source.split('/')[0]}/v1/example/demo/versions`) {
      return Response.json({ versions: [{
        version: '1.2.0',
        protocols: mode === 'no-compatible' ? ['4.0'] : ['6.0'],
        platforms: [{ os, arch: architecture }],
      }] });
    }
    if (url === `https://${source.split('/')[0]}/v1/example/demo/1.2.0/download/${os}/${architecture}`) {
      const signed = await signRegistryManifest(`${archiveHash}  another.zip\n`);
      return Response.json({
        filename: 'demo.zip',
        download_url: 'https://packages.example.test/demo.zip',
        shasum: mode === 'archive-checksum' ? '0'.repeat(64) : archiveHash,
        ...(mode === 'signature-without-manifest' ? {} : { shasums_url: 'https://packages.example.test/checksums.txt' }),
        shasums_signature_url: 'https://packages.example.test/checksums.txt.sig',
        signing_keys: { gpg_public_keys: [{ ascii_armor: signed.publicKey }] },
      });
    }
    if (url === 'https://packages.example.test/demo.zip') return new Response(providerArchive);
    if (url === 'https://packages.example.test/sums') return new Response(`${archiveHash}  demo.zip\n`);
    if (url === 'https://packages.example.test/sums.sig') return new Response((await signRegistryManifest(`${archiveHash}  demo.zip\n`)).signature);
    if (url === 'https://packages.example.test/checksums.txt') return new Response(`${archiveHash}  another.zip\n`);
    if (url === 'https://packages.example.test/checksums.txt.sig') {
      return new Response((await signRegistryManifest(`${archiveHash}  another.zip\n`)).signature);
    }
    throw new Error(`Unexpected registry fixture request ${url}`);
  });

  await assert.rejects(mirrorProviderRequirements([requirement], {
    directory, targetDirectory: 'mirror', platforms: [target], lockFile: false,
  }), /Failed to resolve provider .* registry offline/);
  assert.equal(requestCount, 1);

  mode = 'manifest';
  await assert.rejects(mirrorProviderRequirements([requirement], {
    directory, targetDirectory: 'mirror', platforms: [target], lockFile: false,
  }), /checksum manifest did not contain the expected archive/);

  mode = 'archive-checksum';
  await assert.rejects(mirrorProviderRequirements([requirement], {
    directory, targetDirectory: 'mirror', platforms: [target], lockFile: false,
  }), /checksum did not match registry metadata/);

  mode = 'signature-without-manifest';
  await assert.rejects(mirrorProviderRequirements([requirement], {
    directory, targetDirectory: 'mirror', platforms: [target], lockFile: false,
  }), /signed checksum manifest/);

  mode = 'no-compatible';
  await assert.rejects(mirrorProviderRequirements([requirement], {
    directory, targetDirectory: 'mirror', platforms: [target], lockFile: false,
  }), /No compatible version/);
});

test('rejects a registry checksum manifest that omits the downloaded package', async (t) => {
  const { directory } = fixture(t);
  const registryHost = source.split('/')[0];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input).href;
    if (url === `https://${registryHost}/.well-known/terraform.json`) {
      return Response.json({ 'providers.v1': '/v1/' });
    }
    if (url === `https://${registryHost}/v1/example/demo/versions`) {
      return Response.json({ versions: [{ version: '1.2.0', protocols: ['6.0'] }] });
    }
    if (url === `https://${registryHost}/v1/example/demo/1.2.0/download/${os}/${architecture}`) {
      return Response.json({
        filename: 'demo.zip',
        download_url: 'https://packages.example.test/demo.zip',
        shasum: archiveHash,
        shasums_url: 'https://packages.example.test/checksums.txt',
        shasums_signature_url: 'https://packages.example.test/checksums.txt.sig',
        signing_keys: { gpg_public_keys: [{ ascii_armor: (await signRegistryManifest(`${archiveHash}  different-provider.zip\n`)).publicKey }] },
      });
    }
    if (url === 'https://packages.example.test/demo.zip') return new Response(providerArchive);
    if (url === 'https://packages.example.test/sums') return new Response(`${archiveHash}  demo.zip\n`);
    if (url === 'https://packages.example.test/sums.sig') return new Response((await signRegistryManifest(`${archiveHash}  demo.zip\n`)).signature);
    if (url === 'https://packages.example.test/checksums.txt') return new Response(`${archiveHash}  different-provider.zip\n`);
    if (url === 'https://packages.example.test/checksums.txt.sig') {
      return new Response((await signRegistryManifest(`${archiveHash}  different-provider.zip\n`)).signature);
    }
    throw new Error(`Unexpected registry fixture request ${url}`);
  });
  await assert.rejects(installProviderRequirements([requirement], { directory }), /checksum manifest did not contain the expected archive/);
});

test('locks a single version across platforms and rejects archives without executables', async (t) => {
  const { directory } = fixture(t);
  let scenario = 'different-platform-versions';
  let archive = providerArchive;
  let versionResponseCount = 0;
  const discoveryUrl = `https://${source.split('/')[0]}/.well-known/terraform.json`;
  const versionsUrl = `https://${source.split('/')[0]}/v1/example/demo/versions`;
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input).href;
    if (url === discoveryUrl) return Response.json({ 'providers.v1': '/v1/' });
    if (url === versionsUrl) {
      versionResponseCount += 1;
      const version = scenario === 'different-platform-versions' && versionResponseCount > 1 ? '1.3.0' : '1.2.0';
      return Response.json({ versions: [{ version, protocols: ['6.0'] }] });
    }
    if (/\/download\//.test(url)) {
      const checksum = createHash('sha256').update(archive).digest('hex');
      const signed = await signRegistryManifest(`${checksum}  demo.zip\n`);
      return Response.json({ filename: 'demo.zip', download_url: 'https://packages.example.test/demo.zip', shasum: checksum,
        shasums_url: 'https://packages.example.test/sums', shasums_signature_url: 'https://packages.example.test/sums.sig',
        signing_keys: { gpg_public_keys: [{ ascii_armor: signed.publicKey }] } });
    }
    if (url === 'https://packages.example.test/sums') return new Response(createHash('sha256').update(archive).digest('hex') + '  demo.zip\n');
    if (url === 'https://packages.example.test/sums.sig') {
      const checksum = createHash('sha256').update(archive).digest('hex');
      return new Response((await signRegistryManifest(`${checksum}  demo.zip\n`)).signature);
    }
    if (url === 'https://packages.example.test/demo.zip') return new Response(archive);
    throw new Error(`Unexpected registry fixture request ${url}`);
  });
  await assert.rejects(lockProviderRequirements([{ localName: 'demo', source }], {
    directory,
    platforms: [target, { os: 'other-os', architecture: 'other-arch' }],
  }), /selected 1\.2\.0 and 1\.3\.0 across target platforms/);

  scenario = 'no-executable';
  const noExecutable = writeZipArchive(new Map([['README.txt', Buffer.from('no executable')]]));
  archive = noExecutable;
  versionResponseCount = 0;
  await assert.rejects(lockProviderRequirements([requirement], { directory, platforms: [target] }), /does not contain a provider executable/);
});

test('validates network-mirror archive hashes and supports packages without mirror hashes', async (t) => {
  const installation = 'network_mirror { url = "https://mirror.example.test/providers/" }';
  const base = 'https://mirror.example.test/providers/';
  const indexUrl = `${base}${source}/index.json`;
  const metadataUrl = `${base}${source}/1.2.0.json`;
  let hashes = ['sha512:unsupported'];
  let missingIndex = false;
  let indexFailureStatus;
  const packageHash = 'h1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input).href;
    if (url === indexUrl) {
      if (missingIndex) return new Response('missing', { status: 404 });
      if (indexFailureStatus) return new Response('unavailable', { status: indexFailureStatus });
      return Response.json({ versions: { '1.2.0': {} } });
    }
    if (url === metadataUrl) return Response.json({ archives: {
      [`${os}_${architecture}`]: { url: 'https://packages.example.test/demo.zip', hashes },
    } });
    if (url === 'https://packages.example.test/demo.zip') return new Response(providerArchive);
    if (url === 'https://packages.example.test/sums') return new Response(`${archiveHash}  demo.zip\n`);
    if (url === 'https://packages.example.test/sums.sig') return new Response((await signRegistryManifest(`${archiveHash}  demo.zip\n`)).signature);
    throw new Error(`Unexpected network mirror fixture request ${url}`);
  });

  const invalid = fixture(t, installation);
  await assert.rejects(installProviderRequirements([requirement], { directory: invalid.directory }), /unsupported checksum/);

  hashes = [1];
  const invalidHashList = fixture(t, installation);
  await assert.rejects(installProviderRequirements([requirement], { directory: invalidHashList.directory }), /invalid checksums/);

  hashes = [packageHash];
  const badPackageHash = fixture(t, installation);
  await assert.rejects(installProviderRequirements([requirement], { directory: badPackageHash.directory }), /package checksum did not match network mirror metadata/);

  hashes = [`zh:${'0'.repeat(64)}`];
  const badArchiveHash = fixture(t, installation);
  await assert.rejects(installProviderRequirements([requirement], { directory: badArchiveHash.directory }), /archive checksum did not match network mirror metadata/);

  hashes = [];
  const noHashes = fixture(t, installation);
  await installProviderRequirements([requirement], { directory: noHashes.directory });

  missingIndex = true;
  const missingMirror = fixture(t, installation);
  await assert.rejects(installProviderRequirements([requirement], { directory: missingMirror.directory }), /No compatible version/);

  missingIndex = false;
  indexFailureStatus = 500;
  const failedMirror = fixture(t, installation);
  await assert.rejects(installProviderRequirements([requirement], { directory: failedMirror.directory }), /HTTP 500/);
});

test('follows safe registry redirects and rejects missing, insecure, and excessive redirects', async (t) => {
  const { directory } = fixture(t, 'direct {}', 'credentials "registry.example.test" { token = "fixture-token" }');
  const original = `https://${source.split('/')[0]}/.well-known/terraform.json`;
  const redirected = 'https://redirect.example.test/discovery';
  const discoveryUrl = `https://${source.split('/')[0]}/.well-known/terraform.json`;
  let mode = 'cross-origin';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = new URL(input).href;
    requests.push({ url, authorization: new Headers(init.headers).get('authorization') });
    if (url === original && mode === 'cross-origin') return new Response('redirect body', { status: 302, headers: { location: redirected } });
    if (url === redirected) return Response.json({ 'providers.v1': '/v1/' });
    if (url === discoveryUrl && mode === 'missing-location') return new Response('redirect body', { status: 302 });
    if (url === discoveryUrl && mode === 'insecure') return new Response('redirect body', { status: 302, headers: { location: 'http://registry.example.test/discovery' } });
    if (url === discoveryUrl && mode === 'limit') return new Response('redirect body', { status: 302, headers: { location: discoveryUrl } });
    if (url === `https://${source.split('/')[0]}/v1/example/demo/versions`) {
      return Response.json({ versions: [{ version: '1.2.0', protocols: ['6.0'], platforms: [{ os, arch: architecture }] }] });
    }
    if (url === `https://${source.split('/')[0]}/v1/example/demo/1.2.0/download/${os}/${architecture}`) {
      const signed = await signRegistryManifest(`${archiveHash}  demo.zip\n`);
      return Response.json({ filename: 'demo.zip', download_url: 'https://packages.example.test/demo.zip', shasum: archiveHash,
        shasums_url: 'https://packages.example.test/sums', shasums_signature_url: 'https://packages.example.test/sums.sig',
        signing_keys: { gpg_public_keys: [{ ascii_armor: signed.publicKey }] } });
    }
    if (url === 'https://packages.example.test/demo.zip') return new Response(providerArchive);
    if (url === 'https://packages.example.test/sums') return new Response(`${archiveHash}  demo.zip\n`);
    if (url === 'https://packages.example.test/sums.sig') return new Response((await signRegistryManifest(`${archiveHash}  demo.zip\n`)).signature);
    throw new Error(`Unexpected registry fixture request ${url}`);
  });

  await installProviderRequirements([requirement], { directory, launchDirectory: directory });
  assert.equal(requests.find((request) => request.url === original)?.authorization, 'Bearer fixture-token');
  assert.equal(requests.find((request) => request.url === redirected)?.authorization, null);

  mode = 'missing-location';
  await assert.rejects(installProviderRequirements([requirement], { directory, upgrade: true }), /has no location/);
  mode = 'insecure';
  await assert.rejects(installProviderRequirements([requirement], { directory, upgrade: true }), /URLs must use HTTPS/);
  mode = 'limit';
  await assert.rejects(installProviderRequirements([requirement], { directory, upgrade: true }), /exceeded the redirect limit/);
});

test('uses the implied direct registry method when no installation block is configured', async (t) => {
  const { directory } = fixture(t, null);
  mkdirSync(join(directory, 'terraform.d', 'plugins'), { recursive: true });
  const registryHost = source.split('/')[0];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input).href;
    if (url === `https://${registryHost}/.well-known/terraform.json`) {
      return Response.json({ 'providers.v1': '/v1/' });
    }
    if (url === `https://${registryHost}/v1/example/demo/versions`) {
      return Response.json({ versions: [{ version: '1.2.0', protocols: ['6.0'], platforms: [{ os, arch: architecture }] }] });
    }
    if (url === `https://${registryHost}/v1/example/demo/1.2.0/download/${os}/${architecture}`) {
      const signed = await signRegistryManifest(`${archiveHash}  demo.zip\n`);
      return Response.json({ filename: 'demo.zip', download_url: 'https://packages.example.test/demo.zip', shasum: archiveHash,
        shasums_url: 'https://packages.example.test/sums', shasums_signature_url: 'https://packages.example.test/sums.sig',
        signing_keys: { gpg_public_keys: [{ ascii_armor: signed.publicKey }] } });
    }
    if (url === 'https://packages.example.test/demo.zip') return new Response(providerArchive);
    if (url === 'https://packages.example.test/sums') return new Response(`${archiveHash}  demo.zip\n`);
    if (url === 'https://packages.example.test/sums.sig') return new Response((await signRegistryManifest(`${archiveHash}  demo.zip\n`)).signature);
    throw new Error(`Unexpected registry fixture request ${url}`);
  });
  await installProviderRequirements([requirement], { directory });
});

test('reports incompatible locked versions and fails when mirror index updates are blocked', async (t) => {
  const { directory } = fixture(t);
  const discoveryUrl = `https://${source.split('/')[0]}/.well-known/terraform.json`;
  const versionsUrl = `https://${source.split('/')[0]}/v1/example/demo/versions`;
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input).href;
    if (url === discoveryUrl) return Response.json({ 'providers.v1': '/v1/' });
    if (url === versionsUrl) return Response.json({ versions: [{ version: '1.2.0', protocols: ['6.0'] }] });
    throw new Error(`Unexpected registry fixture request ${url}`);
  });
  writeFileSync(join(directory, '.terraform.lock.hcl'), `provider "${source}" {\n  version = "1.3.0"\n  constraints = "~> 1.2.0"\n  hashes = ["h1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="]\n}\n`);
  await assert.rejects(mirrorProviderRequirements([requirement], {
    directory, targetDirectory: 'locked-mirror', platforms: [target], lockFile: true,
  }), /Locked provider .* 1\.3\.0 is unavailable/);

  const output = join(directory, 'blocked-index');
  const providerDirectory = join(output, ...source.split('/'));
  mkdirSync(providerDirectory, { recursive: true });
  writeFileSync(join(providerDirectory, `terraform-provider-demo_1.2.0_${os}_${architecture}.zip`), providerArchive);
  mkdirSync(join(providerDirectory, 'index.json'));
  await assert.rejects(mirrorProviderRequirements([], {
    directory, targetDirectory: 'blocked-index', platforms: [], lockFile: false,
  }), /Failed to update provider mirror indexes/);

  const lockedFixture = fixture(t);
  const lockedMirror = join(lockedFixture.directory, 'filesystem-mirror');
  const lockedPackage = join(lockedMirror, ...source.split('/'), '1.2.0', `${os}_${architecture}`);
  mkdirSync(lockedPackage, { recursive: true });
  writeFileSync(join(lockedPackage, providerExecutable), 'provider package');
  writeFileSync(join(lockedFixture.directory, '.terraform.lock.hcl'), `provider "${source}" {\n  version = "1.3.0"\n  constraints = "~> 1.2.0"\n  hashes = ["h1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="]\n}\n`);
  await assert.rejects(installProviderRequirements([requirement], {
    directory: lockedFixture.directory,
    pluginDirectories: [lockedMirror],
  }), /Locked provider .* 1\.3\.0 is unavailable/);
});

test('rejects a filesystem mirror package that disagrees with the saved lock', async (t) => {
  const { directory } = fixture(t);
  const mirror = join(directory, 'filesystem-mirror');
  const packageDirectory = join(mirror, ...source.split('/'), '1.2.0', `${os}_${architecture}`);
  mkdirSync(packageDirectory, { recursive: true });
  writeFileSync(join(packageDirectory, providerExecutable), 'provider package');
  writeFileSync(join(directory, '.terraform.lock.hcl'), `provider "${source}" {\n  version = "1.2.0"\n  constraints = "~> 1.2.0"\n  hashes = ["h1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="]\n}\n`);
  await assert.rejects(installProviderRequirements([requirement], {
    directory,
    pluginDirectories: [mirror],
  }), /does not match any checksum in \.terraform\.lock\.hcl/);
});

test('discovers packed and unpacked filesystem mirror entries through symlinks', async (t) => {
  const { directory } = fixture(t);
  if (process.platform === 'win32') return t.skip('Symlink creation requires elevated Windows privileges.');
  const mirror = join(directory, 'filesystem-mirror');
  const providerDirectory = join(mirror, ...source.split('/'));
  mkdirSync(providerDirectory, { recursive: true });
  const unpacked = join(directory, 'unpacked-version');
  const unpackedPlatform = join(unpacked, `${os}_${architecture}`);
  mkdirSync(unpackedPlatform, { recursive: true });
  writeFileSync(join(unpackedPlatform, providerExecutable), 'unpacked provider');
  symlinkSync(unpacked, join(providerDirectory, '1.2.0'), 'dir');
  writeFileSync(join(providerDirectory, '1.2.1'), 'not a directory');
  symlinkSync(join(directory, 'missing-version'), join(providerDirectory, '1.2.2'), 'dir');

  const packed = join(directory, 'packed.zip');
  writeFileSync(packed, writeZipArchive(new Map([[providerExecutable, Buffer.from('packed provider')]])));
  symlinkSync(packed, join(providerDirectory, `terraform-provider-demo_1.2.5_${os}_${architecture}.zip`), 'file');
  symlinkSync(join(directory, 'missing-package.zip'), join(providerDirectory, `terraform-provider-demo_1.2.6_${os}_${architecture}.zip`), 'file');

  await installProviderRequirements([{ localName: 'demo', source }], { directory, pluginDirectories: [mirror] });
});

test('reports filesystem mirror symlink loops in directory and archive entries', async (t) => {
  if (process.platform === 'win32') return t.skip('Symlink creation requires elevated Windows privileges.');
  const directoryLoop = fixture(t);
  const directoryMirror = join(directoryLoop.directory, 'mirror');
  const directoryProvider = join(directoryMirror, ...source.split('/'));
  mkdirSync(directoryProvider, { recursive: true });
  symlinkSync('1.2.0', join(directoryProvider, '1.2.0'), 'dir');
  await assert.rejects(installProviderRequirements([requirement], {
    directory: directoryLoop.directory,
    pluginDirectories: [directoryMirror],
  }), (error) => error.code === 'ELOOP');

  const archiveLoop = fixture(t);
  const archiveMirror = join(archiveLoop.directory, 'mirror');
  const archiveProvider = join(archiveMirror, ...source.split('/'));
  mkdirSync(archiveProvider, { recursive: true });
  const archiveName = `terraform-provider-demo_1.2.0_${os}_${architecture}.zip`;
  symlinkSync(archiveName, join(archiveProvider, archiveName), 'file');
  await assert.rejects(installProviderRequirements([requirement], {
    directory: archiveLoop.directory,
    pluginDirectories: [archiveMirror],
  }), (error) => error.code === 'ELOOP');
});

test('falls back from missing and unusable provider cache packages to the mirror', async (t) => {
  if (process.platform === 'win32') return t.skip('Symlink creation requires elevated Windows privileges.');
  const { directory } = fixture(t);
  const mirror = join(directory, 'filesystem-mirror');
  const packageDirectory = join(mirror, ...source.split('/'), '1.2.0', `${os}_${architecture}`);
  mkdirSync(packageDirectory, { recursive: true });
  writeFileSync(join(packageDirectory, providerExecutable), 'provider package');
  const cache = join(directory, 'plugin-cache');
  process.env.TF_PLUGIN_CACHE_DIR = cache;
  const options = {
    directory,
    filesystemMirror: mirror,
    platforms: [target],
    enablePluginCache: true,
  };
  await lockProviderRequirements([requirement], options);

  const brokenCachedPackage = join(cache, ...source.split('/'), '1.2.0', `${os}_${architecture}`);
  mkdirSync(brokenCachedPackage, { recursive: true });
  symlinkSync('terraform-provider-demo-missing', join(brokenCachedPackage, `terraform-provider-demo${os === 'windows' ? '.exe' : ''}`));
  await lockProviderRequirements([requirement], options);
});

test('reports provider cache paths that loop through a symlink', async (t) => {
  if (process.platform === 'win32') return t.skip('Symlink creation requires elevated Windows privileges.');
  const { directory } = fixture(t);
  const mirror = join(directory, 'filesystem-mirror');
  const packageDirectory = join(mirror, ...source.split('/'), '1.2.0', `${os}_${architecture}`);
  mkdirSync(packageDirectory, { recursive: true });
  writeFileSync(join(packageDirectory, providerExecutable), 'provider package');
  const cache = join(directory, 'plugin-cache');
  mkdirSync(cache);
  process.env.TF_PLUGIN_CACHE_DIR = cache;
  const options = { directory, filesystemMirror: mirror, platforms: [target], enablePluginCache: true };
  await lockProviderRequirements([requirement], options);
  symlinkSync(join(cache, 'registry.example.test'), join(cache, 'registry.example.test'), 'dir');
  await assert.rejects(lockProviderRequirements([requirement], options), (error) => error.code === 'ELOOP');
});

test('treats a missing filesystem mirror as empty and reports unreadable paths', async (t) => {
  const { directory } = fixture(t);
  await assert.rejects(lockProviderRequirements([requirement], {
    directory,
    filesystemMirror: 'missing-filesystem-mirror',
    platforms: [target],
  }), /No compatible version/);
  const filePath = join(directory, 'not-a-mirror');
  writeFileSync(filePath, 'file');
  await assert.rejects(lockProviderRequirements([requirement], {
    directory,
    filesystemMirror: filePath,
    platforms: [target],
  }), (error) => error.code === 'ENOTDIR');
});

test('rejects provider package symlinks that cannot be hashed', async (t) => {
  const { directory } = fixture(t);
  if (process.platform === 'win32') return t.skip('Symlink creation requires elevated Windows privileges.');
  const packageDirectory = join(directory, 'package');
  mkdirSync(packageDirectory);
  const executable = join(packageDirectory, providerExecutable);
  writeFileSync(executable, 'provider');
  symlinkSync(executable, join(packageDirectory, 'provider-alias'));
  await assert.rejects(installedPackageMatchesLock(
    { source, version: '1.2.0', executable },
    { source, version: '1.2.0', hashes: ['h1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='] },
  ), /unsupported filesystem entry/);
});

test('finds usable cache packages and rolls back failed staged provider replacements', async (t) => {
  const { directory } = fixture(t);
  assert.equal(await providerCachePackageDirectory(directory, 'invalid', '1.2.0', target), undefined);
  assert.equal(await providerCachePackageDirectory(directory, source, '1.2.0', target), undefined);

  const cachePackage = join(directory, ...source.split('/'), '1.2.0', `${os}_${architecture}`);
  mkdirSync(cachePackage, { recursive: true });
  assert.equal(await providerCachePackageDirectory(directory, source, '1.2.0', target), undefined);
  const executable = join(cachePackage, providerExecutable);
  writeFileSync(executable, 'cached provider');
  assert.equal(await providerCachePackageDirectory(directory, source, '1.2.0', target), cachePackage);

  const providerRoot = join(directory, 'installed', ...source.split('/'));
  const platformDirectory = `${os}_${architecture}`;
  const targetDirectory = join(providerRoot, '1.2.0', platformDirectory);
  mkdirSync(targetDirectory, { recursive: true });
  writeFileSync(join(targetDirectory, 'version.txt'), 'old');
  const staged = join(directory, 'staged');
  mkdirSync(staged);
  writeFileSync(join(staged, 'version.txt'), 'new');
  await installStagedPlatform(staged, providerRoot, '1.2.0', platformDirectory);
  assert.equal(readFileSync(join(targetDirectory, 'version.txt'), 'utf8'), 'new');

  writeFileSync(join(targetDirectory, 'version.txt'), 'kept');
  await assert.rejects(installStagedPlatform(join(directory, 'missing-stage'), providerRoot, '1.2.0', platformDirectory),
    (error) => error.code === 'ENOENT');
  assert.equal(readFileSync(join(targetDirectory, 'version.txt'), 'utf8'), 'kept');
});
