import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { loadMockProviderData } from '../dist/commands/test-mock-data.js';

function providerBlock(source) {
  const parsed = parseHcl(`mock_provider "example" { ${source} }`);
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.body.items[0];
}

async function withDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), 'terraform-mock-data-unit-'));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

test('handles absent, empty, and invalid mock provider sources', async () => {
  await withDirectory(async (directory) => {
    assert.deepEqual(await loadMockProviderData(providerBlock(''), directory), []);
    assert.deepEqual(await loadMockProviderData(providerBlock('source = ""'), directory), []);
    await assert.rejects(loadMockProviderData(providerBlock('source = 7'), directory), /constant string/);
    await assert.rejects(loadMockProviderData(providerBlock('source = var.path'), directory), /undeclared value/ );
    await assert.rejects(loadMockProviderData(providerBlock('source = "missing"'), directory), /does not exist or cannot be read/);
  });
});

test('loads sorted HCL and JSON entries while ignoring unrelated directory entries', async () => {
  await withDirectory(async (directory) => {
    const mocks = join(directory, 'mocks');
    await mkdir(join(mocks, 'nested'), { recursive: true });
    await writeFile(join(mocks, 'nested', 'ignored.tfmock.hcl'), 'mock_resource "ignored" {}');
    await writeFile(join(mocks, '.hidden.tfmock.hcl'), 'mock_resource "ignored" {}');
    await writeFile(join(mocks, 'ignored.txt'), 'not a mock file');
    await writeFile(join(mocks, 'z.tfmock.hcl'), 'mock_data "z_lookup" { defaults = { id = "z" } }');
    await writeFile(join(mocks, 'a.tfmock.json'), JSON.stringify({
      mock_resource: { a_item: { defaults: { id: 'a' } } },
    }));

    const items = await loadMockProviderData(providerBlock('source = "mocks"'), directory);
    assert.deepEqual(items.map((item) => item.labels[0]), ['a_item', 'z_lookup']);
    assert.equal(items[0].type, 'mock_resource');
    assert.equal(items[1].type, 'mock_data');
  });
});

test('reports malformed, unexpected, and invalid mock data entries', async () => {
  await withDirectory(async (directory) => {
    const mocks = join(directory, 'mocks');
    await mkdir(mocks);
    await writeFile(join(mocks, 'broken.tfmock.hcl'), 'mock_resource {');
    await assert.rejects(loadMockProviderData(providerBlock('source = "mocks"'), directory), /broken\.tfmock\.hcl/);
    await rm(join(mocks, 'broken.tfmock.hcl'));
    await writeFile(join(mocks, 'unexpected.tfmock.hcl'), 'provider "example" {}');
    await assert.rejects(loadMockProviderData(providerBlock('source = "mocks"'), directory), /Unexpected mock data entry/);
    await rm(join(mocks, 'unexpected.tfmock.hcl'));
    await writeFile(join(mocks, 'invalid.tfmock.hcl'), 'mock_resource "item" { override_during = "plan" }');
    await assert.rejects(loadMockProviderData(providerBlock('source = "mocks"'), directory), /Invalid override_during/);
    await rm(join(mocks, 'invalid.tfmock.hcl'));
    await writeFile(join(mocks, 'broken.tfmock.json'), '{');
    await assert.rejects(loadMockProviderData(providerBlock('source = "mocks"'), directory), /broken\.tfmock\.json/);
  });
});
