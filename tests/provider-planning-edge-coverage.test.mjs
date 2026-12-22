import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildProviderExecutionPlanWithOutputs } from '../dist/operations/provider-planning.js';
import { parseHcl } from '../dist/hcl/parser.js';
import { dynamicType, objectValue, stringValue, unknownValue } from '../dist/runtime/value.js';
import { createTargetSelection, parseTargetAddress } from '../dist/operations/targeting.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';

test('plans an empty module when a configuration file has no parsed body', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-empty-plan-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const configuration = {
    directory,
    files: [{ filename: 'generated.tf', format: 'hcl', diagnostics: [] }],
    diagnostics: [],
  };

  const result = await buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration,
    state,
  });

  assert.deepEqual(result.plan.changes, []);
  assert.deepEqual([...result.outputs], []);
  assert.deepEqual([...result.providerBindings], []);
});

test('rejects a saved plan that omits configured remote-state data', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-native-data-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const parsed = parseHcl(`data "terraform_remote_state" "missing" {
  backend = "local"
  config = { path = "missing.tfstate" }
}
`, 'main.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);

  await assert.rejects(buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration: {
      directory,
      files: [{ filename: 'main.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
      diagnostics: [],
    },
    state,
    nativeDataChanges: new Map(),
  }), /The saved plan does not contain matching data for data\.terraform_remote_state\.missing/u);
});

test('rejects malformed provider resource, data, and ephemeral block labels before runtime setup', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-invalid-labels-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);

  for (const [source, expected] of [
    ['resource "example_item" {}', /Each resource block requires a type and name label/u],
    ['resource "terraform_data" {}', /Each resource block requires a type and name label/u],
    ['resource "example_item" "one" "extra" {}', /Provider resources require exactly two labels/u],
    ['data "example_lookup" {}', /Each data block requires a type and name label/u],
    ['data "example_lookup" "one" "extra" {}', /Provider data sources require exactly two labels/u],
    ['ephemeral "example_secret" {}', /Each ephemeral block requires a type and name label/u],
    ['ephemeral "example_secret" "one" "extra" {}', /Ephemeral resources require exactly two labels/u],
  ]) {
    const parsed = parseHcl(source, 'invalid-labels.tf');
    assert.deepEqual(parsed.diagnostics, [], source);
    await assert.rejects(buildProviderExecutionPlanWithOutputs({
      directory,
      workspace: 'default',
      stateFile: join(directory, 'terraform.tfstate'),
      configuration: {
        directory,
        files: [{ filename: 'invalid-labels.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
        diagnostics: [],
      },
      state,
    }), expected, source);
  }
});

test('applies provider target selection before opening remote provider runtimes', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-target-selection-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const parsed = parseHcl(`
variable "unused" { default = "value" }
resource "example_item" "excluded" { name = var.unused }
data "example_lookup" "excluded" { name = "lookup" }
ephemeral "example_secret" "excluded" { name = "secret" }
output "excluded" { value = "ignored" }
`, 'main.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const configuration = {
    directory,
    files: [{ filename: 'main.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  };
  const root = { address: '', name: 'root', source: '', directory, configuration, children: [] };
  const targetSelection = createTargetSelection(root, [parseTargetAddress('example_item.selected')], false, state);

  const result = await buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration,
    state,
    targetSelection,
  });

  assert.deepEqual(result.plan.provider_operations ?? [], []);
  assert.deepEqual(result.plan.provider_data_operations ?? [], []);
  assert.deepEqual(result.plan.provider_ephemeral_operations ?? [], []);
  assert.deepEqual([...result.outputs], []);
});

test('plans built-in resources and outputs without provider runtimes', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-builtin-plan-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const state = parseStateFile(emptyStateSource()).state;
  const parsed = parseHcl(`
resource "terraform_data" "item" {
  input = "hello"
}
output "value" {
  value = terraform_data.item.output
}
`, 'main.tf');
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(state);

  const result = await buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration: {
      directory,
      files: [{ filename: 'main.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
      diagnostics: [],
    },
    state,
  });

  assert.equal(result.plan.terraform_data_operations?.length, 1);
  assert.equal(result.outputs.get('value')?.value.state, 'unknown');
});

test('keeps child outputs unknown when destroy-time evaluation fails', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-child-destroy-output-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const parsed = parseHcl('output "value" { value = unsupported_function() }', 'main.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);

  const result = await buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration: {
      directory,
      files: [{ filename: 'main.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
      diagnostics: [],
    },
    state,
    moduleAddress: 'module.child',
    destroy: true,
  });

  assert.equal(result.outputs.get('value')?.value.state, 'unknown');
});

test('refreshes built-in plans with explicit planning options when references require them', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-builtin-refresh-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const parsed = parseHcl('resource "terraform_data" "item" { input = "hello" }', 'main.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const configuration = {
    directory,
    files: [{ filename: 'main.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  };
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const root = { address: '', name: 'root', source: '', directory, configuration, children: [] };
  const targetSelection = createTargetSelection(root, [parseTargetAddress('terraform_data.item')], false, state);
  const reference = parseHcl('output "selected" { value = terraform_data.item.output }', 'reference.tf');
  assert.deepEqual(reference.diagnostics, []);
  const referenceBlock = reference.body.items.find((item) => item.kind === 'block');
  assert.ok(referenceBlock);

  const result = await buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration,
    state,
    testOverrides: new Map(),
    queryListValues: objectValue(new Map()),
    targetSelection,
    destroy: false,
    refreshOnly: false,
    refresh: true,
    forceReplaceAddresses: [],
    afterEphemeralResources: async (_values, _planningState, planReferences) => {
      await planReferences([referenceBlock]);
    },
  });

  assert.equal(result.plan.terraform_data_operations?.length, 1);

  const defaults = await buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration,
    state,
    afterEphemeralResources: async (_values, _planningState, planReferences) => {
      await planReferences([referenceBlock]);
    },
  });
  assert.equal(defaults.plan.terraform_data_operations?.length, 1);
});

test('rebuilds remote-state values from singleton, indexed, and deposed state', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-remote-state-plan-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const state = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: 'provider-plan-remote-state',
    outputs: {},
    resources: [
      {
        mode: 'data',
        type: 'terraform_remote_state',
        name: 'single',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{
          schema_version: 0,
          attributes: { outputs: { type: ['object', { name: 'string' }], value: { name: 'single' } } },
          dependencies: [],
        }],
      },
      {
        mode: 'data',
        type: 'terraform_remote_state',
        name: 'numbered',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [
          { schema_version: 0, index_key: 0,
            attributes: { outputs: { type: ['object', { name: 'string' }], value: { name: 'first' } } },
            dependencies: [] },
          { schema_version: 0, index_key: 1,
            attributes: { outputs: { type: ['object', { name: 'string' }], value: { name: 'second' } } },
            dependencies: [] },
        ],
      },
      {
        mode: 'data',
        type: 'terraform_remote_state',
        name: 'mapped',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{
          schema_version: 0,
          index_key: 'west',
          attributes: { outputs: { type: ['object', { name: 'string' }], value: { name: 'west' } } },
          dependencies: [],
        }],
      },
      {
        mode: 'data',
        type: 'terraform_remote_state',
        name: 'deposed',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{
          schema_version: 0,
          deposed: 'old-object',
          attributes: { outputs: { type: ['object', { name: 'string' }], value: { name: 'ignored' } } },
          dependencies: [],
        }],
      },
      {
        mode: 'data',
        type: 'terraform_remote_state',
        name: 'invalid_attributes',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{ schema_version: 0, attributes: null, dependencies: [] }],
      },
      {
        mode: 'unrecognized',
        type: 'unused_resource',
        name: 'ignored_mode',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [],
      },
    ],
  }));
  assert.deepEqual(state.diagnostics, []);
  assert.ok(state.state);

  const result = await buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration: { directory, files: [], diagnostics: [] },
    state: state.state,
    destroy: true,
  });

  assert.equal(result.dataValues.get('data.terraform_remote_state.single').value.get('outputs').value.get('name').value, 'single');
  const numbered = result.dataValues.get('data.terraform_remote_state.numbered');
  assert.equal(numbered.type.kind, 'tuple');
  assert.deepEqual(numbered.value.map((entry) => entry.value.get('outputs').value.get('name').value), ['first', 'second']);
  const mapped = result.dataValues.get('data.terraform_remote_state.mapped');
  assert.equal(mapped.type.kind, 'object');
  assert.equal(mapped.value.get('west').value.get('outputs').value.get('name').value, 'west');
  assert.equal(result.dataValues.has('data.terraform_remote_state.deposed'), false);
  assert.equal(result.dataValues.has('data.terraform_remote_state.invalid_attributes'), false);
});

test('reads missing or incomplete cached remote state and reuses known cached values', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-remote-state-cache-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'remote.tfstate'), JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: 'remote-state-cache',
    outputs: { name: { value: 'from-file', type: 'string' } },
    resources: [],
  }));
  const parsed = parseHcl([
    'data "terraform_remote_state" "item" {',
    '  backend = "local"',
    '  config = { path = "remote.tfstate" }',
    '}',
    '',
  ].join('\n'), 'main.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const configuration = {
    directory,
    files: [{ filename: 'main.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  };
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const build = (cachedValue) => buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration,
    state,
    ...(cachedValue ? { providerDataValues: new Map([['data.terraform_remote_state.item', cachedValue]]) } : {}),
  });
  const remoteValue = (outputs) => objectValue(new Map([
    ['backend', stringValue('local')],
    ['config', objectValue(new Map([['path', stringValue('remote.tfstate')]]))],
    ['defaults', objectValue(new Map())],
    ['outputs', outputs],
    ['workspace', stringValue('default')],
  ]));

  const fresh = await build(undefined);
  assert.equal(fresh.dataValues.get('data.terraform_remote_state.item').value.get('outputs').value.get('name').value, 'from-file');
  assert.deepEqual(fresh.plan.data_reads ?? [], []);

  const cached = await build(remoteValue(objectValue(new Map([['name', stringValue('cached')]]))));
  assert.equal(cached.dataValues.get('data.terraform_remote_state.item').value.get('outputs').value.get('name').value, 'cached');
  assert.deepEqual(cached.plan.data_reads ?? [], []);

  const incomplete = await build(remoteValue(unknownValue(dynamicType)));
  assert.equal(incomplete.dataValues.get('data.terraform_remote_state.item').value.get('outputs').value.get('name').value, 'from-file');
  assert.deepEqual(incomplete.plan.data_reads ?? [], []);
});

test('filters keyed remote-state reads at the instance level', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-targeted-remote-state-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'east.tfstate'), JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: 'targeted-remote-state',
    outputs: { name: { value: 'east', type: 'string' } },
    resources: [],
  }));
  const parsed = parseHcl([
    'data "terraform_remote_state" "keyed" {',
    '  for_each = { east = "east.tfstate", west = "missing.tfstate" }',
    '  backend = "local"',
    '  config = { path = each.value }',
    '}',
    '',
  ].join('\n'), 'main.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const configuration = {
    directory,
    files: [{ filename: 'main.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  };
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const root = { address: '', name: 'root', source: '', directory, configuration, children: [] };
  const targetSelection = createTargetSelection(root,
    [parseTargetAddress('data.terraform_remote_state.keyed["east"]')], false, state);
  const result = await buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration,
    state,
    targetSelection,
  });

  assert.deepEqual(result.plan.provider_data_operations?.map((operation) => [operation.data_name, operation.instance_key?.value]), [
    ['keyed', 'east'],
  ]);
});

test('skips provider state instances excluded by target selection', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-targeted-state-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const parsedConfiguration = parseHcl('', 'main.tf');
  const configuration = {
    directory,
    files: [{ filename: 'main.tf', format: 'hcl', parseResult: parsedConfiguration, diagnostics: [] }],
    diagnostics: [],
  };
  const parsedState = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: 'provider-targeted-state',
    outputs: {},
    resources: [{
      mode: 'managed',
      type: 'example_item',
      name: 'excluded',
      provider: 'provider["registry.terraform.io/example/example"]',
      instances: [{ schema_version: 0, attributes: { id: 'saved' }, dependencies: [] }],
    }],
  }));
  assert.deepEqual(parsedState.diagnostics, []);
  assert.ok(parsedState.state);
  const root = { address: '', name: 'root', source: '', directory, configuration, children: [] };
  const targetSelection = createTargetSelection(
    root,
    [parseTargetAddress('terraform_data.selected')],
    false,
    parsedState.state,
  );

  const result = await buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration,
    state: parsedState.state,
    targetSelection,
  });

  assert.deepEqual(result.plan.provider_operations ?? [], []);
});

test('omits deposed provider instances from refresh-only plans', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-deposed-refresh-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const parsedConfiguration = parseHcl('', 'main.tf');
  const configuration = {
    directory,
    files: [{ filename: 'main.tf', format: 'hcl', parseResult: parsedConfiguration, diagnostics: [] }],
    diagnostics: [],
  };
  const parsedState = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: 'provider-deposed-refresh',
    outputs: {},
    resources: [{
      mode: 'managed',
      type: 'example_item',
      name: 'old',
      provider: 'provider["registry.terraform.io/example/example"]',
      instances: [{ schema_version: 0, deposed: 'old-object', attributes: { id: 'saved' }, dependencies: [] }],
    }],
  }));
  assert.deepEqual(parsedState.diagnostics, []);
  assert.ok(parsedState.state);

  const result = await buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration,
    state: parsedState.state,
    refreshOnly: true,
  });

  assert.deepEqual(result.plan.provider_operations ?? [], []);
});

test('removes stale provider data instances with their saved workspace shape', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-data-removal-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const parsedConfiguration = parseHcl('', 'main.tf');
  const configuration = {
    directory,
    files: [{ filename: 'main.tf', format: 'hcl', parseResult: parsedConfiguration, diagnostics: [] }],
    diagnostics: [],
  };
  const parsedState = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 3,
    lineage: 'provider-data-removal',
    outputs: {},
    resources: [
      {
        mode: 'data', type: 'example_lookup', name: 'keep', each: 'list',
        provider: 'provider["registry.terraform.io/example/example"]',
        instances: [{ schema_version: 0, index_key: 0, attributes: {}, dependencies: [] }],
      },
      {
        mode: 'data', type: 'example_lookup', name: 'empty',
        provider: 'provider["registry.terraform.io/example/example"]',
        instances: [],
      },
      {
        mode: 'data', type: 'example_lookup', name: 'skip',
        provider: 'provider["registry.terraform.io/example/example"]',
        instances: [{ schema_version: 0, index_key: 0, attributes: {}, dependencies: [] }],
      },
      {
        module: 'module.child', mode: 'data', type: 'example_lookup', name: 'child',
        provider: 'module.child.provider["registry.terraform.io/example/example"]',
        instances: [],
      },
    ],
  }));
  assert.deepEqual(parsedState.diagnostics, []);
  assert.ok(parsedState.state);
  const root = {
    address: '', name: 'root', source: '', directory, configuration, children: [],
  };
  const targetSelection = createTargetSelection(root, [
    parseTargetAddress('data.example_lookup.keep'),
    parseTargetAddress('data.example_lookup.empty'),
  ], false, parsedState.state);

  const rootPlan = await buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration,
    state: parsedState.state,
    targetSelection,
  });
  assert.deepEqual(rootPlan.plan.provider_data_removals, [
    { type_name: 'example_lookup', data_name: 'keep', instance_key: { kind: 'number', value: 0 }, each_mode: 'list' },
    { type_name: 'example_lookup', data_name: 'empty' },
  ]);

  const childPlan = await buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration,
    state: parsedState.state,
    moduleAddress: 'module.child',
  });
  assert.deepEqual(childPlan.plan.provider_data_removals, [
    { type_name: 'example_lookup', data_name: 'child', module_address: 'module.child' },
  ]);
});
