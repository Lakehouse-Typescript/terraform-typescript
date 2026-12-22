import { signRegistryManifest } from './fixtures/signed-registry.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readStackProviderRequirements, stacksProvidersLockCommand } from '../dist/commands/stacks-lock.js';
import { writeZipArchive } from '../dist/files/zip-write.js';
import { readLockedProviderSelections } from '../dist/providers/schema.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'terraform-stacks-lock-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function run(path, ...args) {
  const result = spawnSync(process.execPath, [cli, 'stacks', ...args], { cwd: path, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(result.error);
  return result;
}

test('reads provider requirements from native and JSON component files', async (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'main.tfcomponent.hcl'), `required_providers {
    demo = { source = "acme/demo", version = "~> 1.2" }
  }`);
  writeFileSync(join(path, 'other.tfcomponent.json'), JSON.stringify({
    required_providers: { terraform: { source: 'terraform.io/builtin/terraform' } },
  }));
  writeFileSync(join(path, 'ignored.tfdeploy.hcl'), 'required_providers { bad = {} }');
  writeFileSync(join(path, '.hidden.tfcomponent.hcl'), 'required_providers { bad = {} }');
  const { requirements, diagnostics } = await readStackProviderRequirements(path);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(requirements, [
    { localName: 'demo', source: 'registry.terraform.io/acme/demo', constraints: '~> 1.2' },
    { localName: 'terraform', source: 'terraform.io/builtin/terraform' },
  ]);
});

test('reports missing and invalid provider requirements', async (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'main.tfcomponent.hcl'), `required_providers {
    missing = {}
    version = { source = "acme/demo" }
    invalid = { source = "bad", version = "1.0.0" }
    scalar = "1.0.0"
  }`);
  writeFileSync(join(path, 'other.tfcomponent.json'), '{"required_providers": {"wrong": 12}}');
  const { diagnostics } = await readStackProviderRequirements(path);
  assert.equal(diagnostics.length, 5);
  assert.ok(diagnostics.every((diagnostic) => diagnostic.severity === 'error' && diagnostic.range));
  const result = run(path, 'providers-lock', '-json');
  assert.equal(result.status, 1);
  const events = result.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(events.at(-1).type, 'providers_lock_summary');
  assert.equal(events.at(-1).providers_lock.has_errors, true);
});

test('creates an empty lock file and reports command options', (t) => {
  const path = directory(t);
  mkdirSync(join(path, 'stack'));
  writeFileSync(join(path, 'stack', 'main.tfcomponent.hcl'),
    'required_providers { terraform = { source = "terraform.io/builtin/terraform" } }\n');
  const result = run(path, '-chdir=stack', 'providers-lock', '-json', '-platform=linux_amd64');
  assert.equal(result.status, 0, result.stderr);
  const event = JSON.parse(result.stdout);
  assert.equal(event.type, 'providers_lock_summary');
  assert.deepEqual(event.providers_lock, { has_errors: false, has_warnings: false, success: true });
  assert.match(readFileSync(join(path, 'stack', '.terraform.lock.hcl'), 'utf8'), /terraform stacks providers-lock/);
  assert.match(run(path, 'providers-lock', '-usage').stdout, /-platform/);
  assert.equal(run(path, 'providers-lock', '-platform=invalid').status, 1);
  assert.equal(run(path, 'providers-lock', '-unknown').status, 1);
});

test('reports UTF-8 byte offsets in JSON diagnostics', (t) => {
  const path = directory(t);
  const prefix = '# 🌍\nrequired_providers { ';
  writeFileSync(join(path, 'main.tfcomponent.hcl'), `${prefix}missing = {} }\n`);
  const result = run(path, 'providers-lock', '-json');
  assert.equal(result.status, 1);
  const [event] = result.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(event.diagnostic.range.start.byte, Buffer.byteLength(prefix));
});

test('locks registry packages for each requested platform', async (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'main.tfcomponent.hcl'),
    'required_providers { demo = { source = "registry.example.test/acme/demo", version = "~> 1.2.0" } }\n');
  const config = join(path, 'cli.tfrc');
  writeFileSync(config, 'provider_installation {\n  direct {}\n}\n');
  const previousDirectory = process.cwd();
  const previousConfig = process.env.TF_CLI_CONFIG_FILE;
  const previousData = process.env.TF_DATA_DIR;
  const archive = writeZipArchive(new Map([['terraform-provider-demo_v1.2.0', Buffer.from('fixture')]]));
  const checksum = createHash('sha256').update(archive).digest('hex');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const address = new URL(url).href;
    requests.push(address);
    if (address.endsWith('/.well-known/terraform.json')) return Response.json({ 'providers.v1': '/v1/' });
    if (address.endsWith('/versions')) return Response.json({ versions: [{ version: '1.2.0', protocols: ['6.0'],
      platforms: [{ os: 'linux', arch: 'amd64' }, { os: 'darwin', arch: 'arm64' }] }] });
    if (address.includes('/download/')) {
      const signed = await signRegistryManifest(`${checksum}  demo.zip\n`);
      return Response.json({ filename: 'demo.zip', download_url: 'https://packages.example.test/demo.zip', shasum: checksum,
        shasums_url: 'https://packages.example.test/checksums.txt',
        shasums_signature_url: 'https://packages.example.test/checksums.txt.sig',
        signing_keys: { gpg_public_keys: [{ ascii_armor: signed.publicKey }] } });
    }
    if (address.endsWith('/demo.zip')) return new Response(archive);
    if (address.endsWith('/checksums.txt')) return new Response(`${checksum}  demo.zip\n`);
    if (address.endsWith('/checksums.txt.sig')) return new Response((await signRegistryManifest(`${checksum}  demo.zip\n`)).signature);
    throw new Error(`Unexpected request ${address}`);
  });
  const output = [];
  const streams = { stdout: (chunk) => output.push(chunk), stderr: (chunk) => output.push(chunk) };
  try {
    process.chdir(path);
    process.env.TF_CLI_CONFIG_FILE = config;
    process.env.TF_DATA_DIR = join(path, '.terraform');
    const status = await stacksProvidersLockCommand(['-json', '-platform=linux_amd64', '-platform=darwin_arm64'], path, streams);
    assert.equal(status, 0, output.join(''));
    const selection = (await readLockedProviderSelections(path)).get('registry.example.test/acme/demo');
    assert.equal(selection.version, '1.2.0');
    assert.ok(selection.hashes.includes(`zh:${checksum}`));
    assert.ok(requests.some((url) => url.includes('/download/linux/amd64')));
    assert.ok(requests.some((url) => url.includes('/download/darwin/arm64')));
    assert.equal(JSON.parse(output.join('')).providers_lock.success, true);
    assert.match(readFileSync(join(path, '.terraform.lock.hcl'), 'utf8'), /terraform stacks providers-lock/);
  } finally {
    process.chdir(previousDirectory);
    if (previousConfig === undefined) delete process.env.TF_CLI_CONFIG_FILE;
    else process.env.TF_CLI_CONFIG_FILE = previousConfig;
    if (previousData === undefined) delete process.env.TF_DATA_DIR;
    else process.env.TF_DATA_DIR = previousData;
  }
});
