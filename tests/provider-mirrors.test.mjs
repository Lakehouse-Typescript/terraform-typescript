import assert from 'node:assert/strict';
import { arch, platform, tmpdir } from 'node:os';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { writeZipArchive } from '../dist/files/zip-write.js';
import { loadTerraformCliConfiguration, normalizeProviderPattern, providerMethodMatches } from '../dist/providers/cli-config.js';
import {
  installProviderRequirements,
  lockProviderRequirements,
  mirrorProviderRequirements,
  versionSatisfies,
} from '../dist/providers/registry.js';
import {
  findInstalledProvider, normalizeProviderSource, parseLockedProviderSelections, readLockedProviderSelections,
} from '../dist/providers/schema.js';

const source = 'registry.terraform.io/example/demo';
const os = platform() === 'win32' ? 'windows' : platform();
const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
const target = { os, architecture };
const executable = `terraform-provider-demo_v1${os === 'windows' ? '.exe' : ''}`;
const requirement = (constraints) => ({ localName: 'demo', source, ...(constraints ? { constraints } : {}) });

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-mirrors-'));
  const mirror = join(directory, 'mirror');
  const provider = join(mirror, ...source.split('/'));
  mkdirSync(provider, { recursive: true });
  const config = join(directory, 'cli.tfrc');
  writeFileSync(config, '');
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
  const unpacked = (version, targetPlatform = `${os}_${architecture}`) => {
    const root = join(provider, version, targetPlatform);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, executable), `provider ${version}`);
    if (process.platform !== 'win32') chmodSync(join(root, executable), 0o755);
    writeFileSync(join(root, 'README.txt'), 'fixture');
  };
  const packed = (version, targetPlatform = `${os}_${architecture}`) => {
    writeFileSync(join(provider, `terraform-provider-demo_${version}_${targetPlatform}.zip`),
      writeZipArchive(new Map([[executable, Buffer.from(`provider ${version}`)], ['README.txt', Buffer.from('fixture')]])));
  };
  return { directory, mirror, config, unpacked, packed };
}

test('compares provider versions across constraint operators and prereleases', () => {
  const cases = [
    ['1.2.3', '=1.2.3', true],
    ['1.2.3', '!=1.2.4', true],
    ['1.2.3', '>1.2.2', true],
    ['1.2.3', '>=1.2.3', true],
    ['1.2.3', '<1.2.4', true],
    ['1.2.3', '<=1.2.3', true],
    ['1.9.9', '~>1.2', true],
    ['2.0.0', '~>1.2', false],
    ['1.2.9', '~>1.2.3', true],
    ['1.3.0', '~>1.2.3', false],
    ['1.2.3+build.4', '=1.2.3', true],
  ];
  for (const [version, constraints, expected] of cases) {
    assert.equal(versionSatisfies(version, constraints), expected, `${version} ${constraints}`);
  }
  assert.equal(versionSatisfies('1.2.3', '>=1.2, <2'), true);
  assert.equal(versionSatisfies('1.2.3-beta.2', '>=1.2.3-beta.1, <1.2.3-beta.10'), true);
  assert.equal(versionSatisfies('1.2.3-alpha', '<1.2.3-beta'), true);
  assert.equal(versionSatisfies('1.2.3-1', '<1.2.3-alpha'), true);
  assert.equal(versionSatisfies('1.2.3-beta', '<1.2.3-beta.1'), true);
  assert.equal(versionSatisfies('1.2.3-beta.1', '>1.2.3-beta'), true);
  assert.equal(versionSatisfies('1.2.3-beta.1', '>=1.2.3'), false);
  assert.equal(versionSatisfies('not-a-version', '>=1.0'), false);
  assert.equal(versionSatisfies('1.2.3', '  '), true);
  assert.throws(() => versionSatisfies('1.2.3', 'not a constraint'), /Invalid provider version constraint/);
});

test('installs and locks versions from packed and unpacked mirrors', async (t) => {
  const { directory, mirror, unpacked, packed } = fixture(t);
  unpacked('1.0.0');
  unpacked('1.2.0');
  unpacked('1.3.0-beta.1');
  packed('1.4.0');
  unpacked('2.0.0');
  const options = { directory, launchDirectory: directory, pluginDirectories: [mirror] };
  await installProviderRequirements([requirement('>= 1.0, < 2.0')], options);
  let locks = await readLockedProviderSelections(directory);
  assert.equal(locks.get(source).version, '1.4.0');
  assert.ok(locks.get(source).hashes.some((hash) => hash.startsWith('zh:')));
  assert.ok(locks.get(source).hashes.some((hash) => hash.startsWith('h1:')));
  assert.equal((await findInstalledProvider(directory, source)).version, '1.4.0');

  unpacked('1.5.0');
  await installProviderRequirements([requirement('>= 1.0, < 2.0')], { ...options, lockfileReadonly: true });
  assert.equal((await readLockedProviderSelections(directory)).get(source).version, '1.4.0');
  await installProviderRequirements([requirement('>= 1.0, < 2.0')], { ...options, upgrade: true });
  locks = await readLockedProviderSelections(directory);
  assert.equal(locks.get(source).version, '1.5.0');
  assert.equal((await findInstalledProvider(directory, source, '1.5.0')).version, '1.5.0');
  await assert.rejects(installProviderRequirements([requirement('>= 2.0')], { ...options, lockfileReadonly: true }), /does not satisfy/);
  await assert.rejects(installProviderRequirements([requirement()], { ...options, lockfileReadonly: true, upgrade: true }), /cannot be used together/);
});

test('locks selected mirror packages and validates requests', async (t) => {
  const { directory, mirror, unpacked, packed } = fixture(t);
  unpacked('1.2.0');
  packed('1.2.0', 'other_arch');
  const options = { directory, launchDirectory: directory, filesystemMirror: mirror,
    platforms: [target, { os: 'other', architecture: 'arch' }] };
  const result = await lockProviderRequirements([requirement('~> 1.2.0')], options);
  assert.deepEqual(result, { providerCount: 1, packageCount: 2 });
  const selected = (await readLockedProviderSelections(directory)).get(source);
  assert.equal(selected.version, '1.2.0');
  assert.ok(selected.hashes.length >= 2);
  assert.match(readFileSync(join(directory, '.terraform.lock.hcl'), 'utf8'), /example\/demo/);
  await assert.rejects(lockProviderRequirements([requirement()], { ...options, providers: ['example/other'] }), /not required/);
  await assert.rejects(lockProviderRequirements([requirement()], { ...options, networkMirror: new URL('https://example.test/') }), /cannot be used together/);
  assert.deepEqual(await lockProviderRequirements([{ localName: 'terraform', source: 'terraform.io/builtin/terraform' }], options),
    { providerCount: 0, packageCount: 0 });
});

test('installs and replaces packages while writing provider locks', async (t) => {
  const { directory, mirror, unpacked } = fixture(t);
  unpacked('1.2.0');
  const options = {
    directory,
    launchDirectory: directory,
    filesystemMirror: mirror,
    platforms: [target],
    installPackages: true,
  };

  assert.deepEqual(await lockProviderRequirements([requirement('~> 1.2.0')], options), { providerCount: 1, packageCount: 1 });
  assert.equal((await findInstalledProvider(directory, source)).version, '1.2.0');
  assert.deepEqual(await lockProviderRequirements([requirement('~> 1.2.0')], { ...options, upgrade: true }), {
    providerCount: 1,
    packageCount: 1,
  });
  assert.equal((await findInstalledProvider(directory, source)).version, '1.2.0');
});

test('uses a provider cache package when locking without installing it', async (t) => {
  const { directory, mirror, unpacked } = fixture(t);
  unpacked('1.2.0');
  const cache = join(directory, 'cache');
  const cachedPackage = join(cache, ...source.split('/'), '1.2.0', `${os}_${architecture}`);
  mkdirSync(cachedPackage, { recursive: true });
  writeFileSync(join(cachedPackage, executable), 'cached provider');
  if (process.platform !== 'win32') chmodSync(join(cachedPackage, executable), 0o755);
  const previousCache = process.env.TF_PLUGIN_CACHE_DIR;
  process.env.TF_PLUGIN_CACHE_DIR = cache;
  try {
    assert.deepEqual(await lockProviderRequirements([requirement('~> 1.2.0')], {
      directory,
      launchDirectory: directory,
      filesystemMirror: mirror,
      platforms: [target],
      enablePluginCache: true,
    }), { providerCount: 1, packageCount: 1 });
    assert.equal((await findInstalledProvider(directory, source)).version, '1.2.0');
  } finally {
    if (previousCache === undefined) delete process.env.TF_PLUGIN_CACHE_DIR;
    else process.env.TF_PLUGIN_CACHE_DIR = previousCache;
  }
});

test('removes a temporary provider lock file when the lockfile rename fails', async (t) => {
  const { directory, mirror, unpacked } = fixture(t);
  unpacked('1.2.0');
  mkdirSync(join(directory, '.terraform.lock.hcl'));
  await assert.rejects(lockProviderRequirements([requirement('~> 1.2.0')], {
    directory,
    launchDirectory: directory,
    filesystemMirror: mirror,
    platforms: [target],
  }));
  assert.deepEqual(readdirSync(directory).filter((name) => name.startsWith('.terraform.lock.hcl.tmp-')), []);
});

test('filters built-in mirror requests and reports unavailable target platforms', async (t) => {
  const { directory } = fixture(t);
  assert.deepEqual(await mirrorProviderRequirements([
    { localName: 'terraform', source: 'terraform.io/builtin/terraform' },
  ], {
    directory,
    targetDirectory: 'empty-mirror',
    platforms: [],
    lockFile: false,
  }), { providerCount: 0, packageCount: 0 });

  t.mock.method(globalThis, 'fetch', async (input) => {
    const address = new URL(input).href;
    if (address === 'https://registry.terraform.io/.well-known/terraform.json') {
      return Response.json({ 'providers.v1': '/v1/' });
    }
    if (address === 'https://registry.terraform.io/v1/example/demo/versions') {
      return Response.json({ versions: [{
        version: '1.2.0',
        protocols: ['6.0'],
        platforms: [{ os, arch: architecture }],
      }] });
    }
    throw new Error(`Unexpected registry fixture request ${address}`);
  });
  await assert.rejects(mirrorProviderRequirements([requirement()], {
    directory,
    targetDirectory: 'unavailable-mirror',
    platforms: [{ os: 'unknown-os', architecture: 'unknown-arch' }],
    lockFile: false,
  }), /is not available for unknown-os_unknown-arch/);
});

test('validates provider sources, constraints and lock entries', async (t) => {
  const { directory, mirror, unpacked } = fixture(t);
  unpacked('1.2.0');
  const options = { directory, launchDirectory: directory, pluginDirectories: [mirror] };
  assert.equal(normalizeProviderSource('example/demo'), 'registry.terraform.io/example/demo');
  assert.throws(() => normalizeProviderSource('bad'), /namespace and type/);
  assert.throws(() => parseLockedProviderSelections('provider "example/demo" { version = 1 }'), /valid version/);
  assert.throws(() => parseLockedProviderSelections('provider "example/demo" {\n version = "1.0.0"\n hashes = 1\n}'), /invalid hashes/);
  assert.throws(() => parseLockedProviderSelections('provider "example/demo" { version = "1.0.0" }\nprovider "registry.terraform.io/example/demo" { version = "1.0.1" }'), /more than one/);
  await assert.rejects(installProviderRequirements([requirement('invalid')], options), /Invalid provider version constraint/);
  await assert.rejects(installProviderRequirements([requirement()], { ...options, lockfileReadonly: true }), /not recorded/);
  await assert.rejects(installProviderRequirements([{ localName: 'terraform', source: 'terraform.io/builtin/terraform', constraints: '1.0' }], options), /version constraints/);
});

test('reads installation methods and applies include and exclude patterns', async (t) => {
  const { directory, config } = fixture(t);
  writeFileSync(config, `plugin_cache_dir = "cache"
credentials "example.test" { token = "fixture" }
provider_installation {
  filesystem_mirror {
    path = "mirror"
    include = ["example/*"]
    exclude = ["example/other"]
  }
  network_mirror { url = "https://mirror.example.test/" }
  direct { exclude = ["*/*"] }
}
`);
  const result = await loadTerraformCliConfiguration(directory, directory);
  assert.equal(result.pluginCacheDirectory, join(directory, 'cache'));
  assert.equal(result.credentials.get('example.test'), 'fixture');
  assert.deepEqual(result.providerInstallation.map((method) => method.kind), ['filesystem_mirror', 'network_mirror', 'direct']);
  assert.equal(providerMethodMatches(result.providerInstallation[0], source), true);
  assert.equal(providerMethodMatches(result.providerInstallation[0], 'registry.terraform.io/example/other'), false);
  assert.equal(normalizeProviderPattern('example/*'), 'registry.terraform.io/example/*');
  assert.throws(() => normalizeProviderPattern('bad'), /two or three/);
  for (const text of [
    'provider_installation {}',
    'provider_installation { filesystem_mirror {} }',
    'provider_installation { network_mirror { url = "http://example.test/" } }',
    'provider_installation { direct { include = "example/demo" } }',
    'credentials "example.test" {}',
  ]) {
    writeFileSync(config, text);
    await assert.rejects(loadTerraformCliConfiguration(directory, directory));
  }
});
