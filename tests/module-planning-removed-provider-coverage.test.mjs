import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { buildProviderModuleExecutionPlan } from '../dist/modules/planning.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';

test('validates provider addresses while cleaning up removed module state', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-module-removed-provider-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'output "ready" { value = "yes" }\n');
  const configuration = await loadConfiguration(directory);
  const root = {
    address: '',
    name: 'root',
    source: '',
    directory,
    configuration,
    children: [],
  };

  for (const [provider, pattern] of [
    ['provider["registry.terraform.io/example/example"]', /Provider configuration .* is unavailable for module cleanup/u],
    ['invalid-provider-address', /State provider address .* is invalid/u],
  ]) {
    const parsed = parseStateFile(JSON.stringify({
      version: 4,
      terraform_version: '1.17.3',
      serial: 1,
      lineage: 'removed-provider-module',
      outputs: {},
      resources: [{
        module: 'module.child',
        mode: 'managed',
        type: 'example_item',
        name: 'item',
        provider,
        instances: [{ schema_version: 0, attributes: { id: 'saved' }, dependencies: [] }],
      }],
    }));
    assert.deepEqual(parsed.diagnostics, []);
    assert.ok(parsed.state);

    await assert.rejects(buildProviderModuleExecutionPlan({
      directory,
      workspace: 'default',
      stateFile: join(directory, 'terraform.tfstate'),
      installation: { root, configurations: [configuration] },
      state: parsed.state,
    }), pattern);
  }
});
