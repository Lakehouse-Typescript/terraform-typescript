import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { arch, platform, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { collectProviderRequirements, findInstalledProvider } from '../dist/providers/schema.js';

async function withEnvironment(values, callback) {
  const previous = new Map(Object.keys(values).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await callback();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test('handles grouped and computed provider requirement expressions', () => {
  const parsed = parseHcl(`terraform {
  required_providers = {
    (custom) = { source = ("example.test/acme/custom"), version = (var.constraint) }
    (var.dynamic_name) = { source = "example.test/acme/ignored" }
  }
}
`);
  assert.deepEqual(parsed.diagnostics, []);
  const requirements = collectProviderRequirements({ files: [{ parseResult: parsed }] });
  assert.deepEqual(requirements, [{
    localName: 'custom',
    source: 'example.test/acme/custom',
  }]);
});

test('reports non-missing provider directory and platform scan failures', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'terraform-provider-schema-edge-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = 'registry.terraform.io/example/demo';
  const dataDirectory = join(directory, '.terraform');
  const providerRoot = join(dataDirectory, 'providers', ...source.split('/'));
  const os = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();

  await mkdir(dirname(providerRoot), { recursive: true });
  await writeFile(providerRoot, 'not a directory');
  await withEnvironment({ TF_DATA_DIR: '.terraform', TF_PLUGIN_CACHE_DIR: undefined }, async () => {
    await assert.rejects(findInstalledProvider(directory, source), /ENOTDIR/);
  });

  await rm(providerRoot);
  const platformRoot = join(providerRoot, '1.0.0', `${os}_${architecture}`);
  await mkdir(dirname(platformRoot), { recursive: true });
  await writeFile(platformRoot, 'not a directory');
  await withEnvironment({ TF_DATA_DIR: '.terraform', TF_PLUGIN_CACHE_DIR: undefined }, async () => {
    await assert.rejects(findInstalledProvider(directory, source), /ENOTDIR/);
  });
});
