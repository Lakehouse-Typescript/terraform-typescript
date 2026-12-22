import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { buildProviderExecutionPlan } from '../dist/operations/provider-planning.js';
import { parseStateFile } from '../dist/state/statefile.js';

const from = 'null_resource.old';
const to = 'terraform_data.new';
const nullProvider = 'registry.terraform.io/hashicorp/null';

async function plan(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-state-move-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const moveFrom = options.from ?? from;
  const moveTo = options.to ?? to;
  const includeDestination = options.includeDestination ?? true;
  const destination = includeDestination
    ? 'resource "terraform_data" "new" { triggers_replace = { name = "value" } }\n'
    : '';
  writeFileSync(join(directory, 'main.tf'), destination
    + `moved {\n  from = ${moveFrom}\n  to = ${moveTo}\n}\n`);
  const configuration = await loadConfiguration(directory);
  const block = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .find((item) => item.kind === 'block' && item.type === 'moved');
  assert.ok(block && block.kind === 'block');
  const parsed = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: '12345678-1234-1234-1234-123456789abc',
    outputs: {},
    resources: [{
      mode: 'managed',
      type: options.type ?? 'null_resource',
      name: 'old',
      provider: `provider[${JSON.stringify(options.provider ?? nullProvider)}]`,
      instances: options.instances ?? [{
        schema_version: 0,
        identity_schema_version: 0,
        sensitive_attributes: [],
        attributes: { id: '123', triggers: { name: 'value' } },
      }],
    }],
  }));
  assert.ok(parsed.state);
  return buildProviderExecutionPlan({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration,
    state: parsed.state,
    providerStateMigrations: [{ from: moveFrom, to: moveTo, block }],
  });
}

test('migrates valid null resource state into terraform_data', async (t) => {
  const result = await plan(t);
  assert.deepEqual(result.moved_addresses, [{ from, to }]);
  assert.equal(JSON.parse(result.resulting_state).resources[0].type, 'terraform_data');
  assert.equal(JSON.parse(result.resulting_state).resources[0].instances[0].attributes.id, '123');
});

test('requires a configured terraform_data destination for null resource moves', async (t) => {
  await assert.rejects(() => plan(t, { includeDestination: false }),
    /does not identify a configured managed resource/);
});

test('accepts only the official null provider for null resource moves', async (t) => {
  await assert.rejects(() => plan(t, { provider: 'registry.terraform.io/acme/null' }),
    /Only the official hashicorp\/null provider/);
});

test('accepts only null_resource state for terraform_data moves', async (t) => {
  await assert.rejects(() => plan(t, {
    type: 'null_other',
    from: 'null_other.old',
  }), /Only null_resource can move state/);
});

test('rejects deposed null resource state without a current instance', async (t) => {
  await assert.rejects(() => plan(t, {
    instances: [{
      schema_version: 0,
      identity_schema_version: 0,
      sensitive_attributes: [],
      deposed: 'old-deposed',
      attributes: { id: '123', triggers: { name: 'value' } },
    }],
  }), /contains a deposed instance without a current object/);
});

test('rejects null resource state with attributes outside the migration schema', async (t) => {
  await assert.rejects(() => plan(t, {
    instances: [{
      schema_version: 0,
      identity_schema_version: 0,
      sensitive_attributes: [],
      attributes: { id: 123, triggers: { name: 'value' } },
    }],
  }), /null_resource state has invalid attributes for migration/);
});

test('rejects provider state migrations between managed resources and data sources', async (t) => {
  await assert.rejects(() => plan(t, { to: 'data.example_lookup.new', includeDestination: false }),
    /cannot change between managed resources and data sources/);
});
