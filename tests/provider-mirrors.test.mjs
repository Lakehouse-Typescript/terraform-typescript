import assert from 'node:assert/strict';
import { arch, platform, tmpdir } from 'node:os';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { writeZipArchive } from '../dist/files/zip-write.js';
import { loadTerraformCliConfiguration, normalizeProviderPattern, providerMethodMatches } from '../dist/providers/cli-config.js';
import { installProviderRequirements, lockProviderRequirements } from '../dist/providers/registry.js';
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
