import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { writeZipArchive } from '../dist/files/zip-write.js';
import { installModuleTree, loadInstalledModuleTree } from '../dist/modules/installer.js';

function fixture(t, source) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-module-source-'));
  const config = join(directory, 'cli.tfrc');
  writeFileSync(config, '');
  writeFileSync(join(directory, 'main.tf'), source);
  const environment = { TF_CLI_CONFIG_FILE: config, TF_DATA_DIR: join(directory, '.terraform') };
  const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

const archive = writeZipArchive(new Map([
  ['modules/selected/main.tf', Buffer.from('output "name" { value = "selected" }\n')],
  ['modules/other/main.tf', Buffer.from('output "name" { value = "other" }\n')],
]));

test('installs a registry module, selects a subdirectory and reuses its manifest', async (t) => {
  const directory = fixture(t, `module "child" {
  source = "registry.example.test/example/demo/test"
  version = "~> 1.2.0"
}\n`);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const address = new URL(url).href;
    requests.push(address);
    if (address === 'https://registry.example.test/.well-known/terraform.json') return Response.json({ 'modules.v1': '/v1/' });
    if (address === 'https://registry.example.test/v1/example/demo/test/versions') {
      return Response.json({ modules: [{ versions: ['1.2.0', '1.2.4', '1.3.0'].map((version) => ({ version })) }] });
    }
    if (address === 'https://registry.example.test/v1/example/demo/test/1.2.4/download') {
      return new Response(null, { status: 204, headers: { 'X-Terraform-Get': 'https://packages.example.test/module.zip//modules/sel*' } });
    }
    if (address === 'https://packages.example.test/module.zip') return new Response(archive);
    throw new Error(`Unexpected fixture request ${address}`);
  });
  const configuration = await loadConfiguration(directory);
  const options = { directory, launchDirectory: directory };
  const installed = await installModuleTree(configuration, options);
  assert.equal(installed.root.children[0].version, '1.2.4');
  assert.match(readFileSync(join(installed.root.children[0].directory, 'main.tf'), 'utf8'), /selected/);
  const manifest = JSON.parse(readFileSync(join(directory, '.terraform/modules/modules.json'), 'utf8'));
  assert.equal(manifest.Modules.find((entry) => entry.Key === 'child').Version, '1.2.4');
  assert.equal(requests.length, 4);
  await installModuleTree(configuration, options);
  const loaded = await loadInstalledModuleTree(configuration, options);
  assert.equal(loaded.root.children[0].version, '1.2.4');
  assert.equal(requests.length, 4);
  await installModuleTree(configuration, { ...options, upgrade: true });
  assert.equal(requests.length, 8);
});

test('resolves an HTTP module source from a Terraform metadata tag', async (t) => {
  const directory = fixture(t, 'module "child" { source = "https://packages.example.test/landing//modules/selected" }\n');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const address = new URL(url).href;
    requests.push(address);
    if (address === 'https://packages.example.test/landing?terraform-get=1') {
      return new Response('<html><meta name="terraform-get" content="https://packages.example.test/module.zip//modules/selected"></html>');
    }
    if (address === 'https://packages.example.test/module.zip') return new Response(archive);
    throw new Error(`Unexpected fixture request ${address}`);
  });
  const configuration = await loadConfiguration(directory);
  const installed = await installModuleTree(configuration, { directory, launchDirectory: directory });
  assert.match(readFileSync(join(installed.root.children[0].directory, 'main.tf'), 'utf8'), /selected/);
  assert.equal(requests.length, 2);
});
