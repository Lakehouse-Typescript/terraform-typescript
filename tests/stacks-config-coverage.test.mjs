import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readStackConfiguration } from '../dist/stacks/config.js';

test('reads component configuration and reports top-level arguments', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-stack-config-coverage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tfcomponent.hcl'), `unexpected = true
component "app" {
  source = "./app"
}
`);
  writeFileSync(join(directory, 'main.tfdeploy.hcl'), 'deployment "dev" { inputs = {} }\n');

  const configuration = await readStackConfiguration(directory);
  assert.equal(configuration.componentFiles, 1);
  assert.equal(configuration.deploymentFiles, 1);
  assert.equal(configuration.blocks.length, 1);
  assert.deepEqual(configuration.diagnostics.map((diagnostic) => diagnostic.summary), ['Unsupported argument']);
});
