import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { signRegistryManifest } from './fixtures/signed-registry.mjs';
import * as openpgp from '../dist/vendor/openpgpjs/openpgp.mjs';
import { writeZipArchive } from '../dist/files/zip-write.js';
import { installProviderRequirements, lockProviderRequirements, mirrorProviderRequirements, versionSatisfies } from '../dist/providers/registry.js';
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
  ];
  for (const [version, constraints, expected] of cases) {
    assert.equal(versionSatisfies(version, constraints), expected, `${version} ${constraints}`);
  }
  assert.equal(versionSatisfies('not-a-version', ''), false);
  assert.equal(versionSatisfies('1.2.3', '>= 1.2.0, < 2.0.0'), true);
  assert.throws(() => versionSatisfies('1.2.3', '>= 1.x'), /Invalid provider version constraint/);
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
      if (address === base + `1.2.0/download/${os}/${architecture}`) {
        const signed = await signRegistryManifest(`${hash}  demo.zip\n`);
        return json({
        filename: 'demo.zip', download_url: 'https://packages.example.test/demo.zip', shasum: hash,
        shasums_url: checksumUrl,
        shasums_signature_url: signatureUrl,
        signing_keys: { gpg_public_keys: (options.signature === undefined ? [signed.publicKey] : options.keyArmors ?? [])
          .map((ascii_armor) => ({ ascii_armor })) },
        });
      }
      if (address === 'https://packages.example.test/demo.zip') return new Response(archive);
      if (address === checksumUrl) return new Response(`${hash}  demo.zip\n`);
      if (address === signatureUrl) {
        const signed = await signRegistryManifest(`${hash}  demo.zip\n`);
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
    [{ versions: { versions: [{ version: '1.2.0', protocols: ['4.0'] }] } }, /No compatible version/],
    [{ versions: { versions: [{ version: '1.2.0', protocols: ['6.0'], platforms: [{ os: 'other', arch: 'other' }] }] } }, /No compatible version/],
    [{ download: { download_url: 'https://packages.example.test/demo.zip', shasum: checksum } }, /has no filename/],
    [{ download: { filename: '../demo.zip', download_url: 'https://packages.example.test/demo.zip', shasum: checksum } }, /unsafe archive filename/],
    [{ download: { filename: 'demo.zip', download_url: 'https://packages.example.test/demo.zip', shasum: 'bad' } }, /invalid SHA-256 checksum/],
  ];
  for (const [next, message] of failures) {
    scenario = next;
    await assert.rejects(installProviderRequirements([requirement], { directory, launchDirectory: directory }), message);
  }
});

test('verifies detached signatures for provider checksum manifests', async (t) => {
  const directory = fixture(t, 'direct {}');
  const signer = await openpgp.generateKey({
    type: 'ecc',
    curve: 'curve25519',
    userIDs: [{ name: 'Provider registry fixture' }],
    format: 'armored',
  });
  const signingKey = await openpgp.readPrivateKey({ armoredKey: signer.privateKey });
  const message = await openpgp.createMessage({ binary: new TextEncoder().encode(`${checksum}  demo.zip\n`) });
  const signature = await openpgp.sign({ message, signingKeys: signingKey, detached: true, format: 'armored' });

  const valid = mockRegistry(t, false, checksum, { signature, keyArmors: [signer.publicKey] });
  await installProviderRequirements([requirement], { directory, launchDirectory: directory });
  assert.ok(valid.requests.some((url) => url.endsWith('/checksums.txt.sig')));

  valid.fetch.mock.restore();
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
