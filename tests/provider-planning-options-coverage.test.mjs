import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { buildProviderExecutionPlanWithOutputs } from '../dist/operations/provider-planning.js';
import { createTargetSelection, parseTargetAddress } from '../dist/operations/targeting.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';
import { objectValue } from '../dist/runtime/value.js';

test('plans empty provider configurations with default and explicit option values', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-options-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);

  const emptyParse = parseHcl('', 'empty.tf');
  const emptyConfiguration = {
    directory,
    files: [{ filename: 'empty.tf', format: 'hcl', parseResult: emptyParse, diagnostics: [] }],
    diagnostics: [],
  };
  const defaults = await buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration: emptyConfiguration,
    state,
  });
  assert.deepEqual(defaults.plan.changes, []);

  const selectedParse = parseHcl('data {}\nephemeral {}\noutput {}', 'selected.tf');
  assert.deepEqual(selectedParse.diagnostics, []);
  const selectedConfiguration = {
    directory,
    files: [{ filename: 'selected.tf', format: 'hcl', parseResult: selectedParse, diagnostics: [] }],
    diagnostics: [],
  };
  const root = { address: '', name: 'root', source: '', directory, configuration: selectedConfiguration, children: [] };
  const targetSelection = createTargetSelection(root, [parseTargetAddress('example_item.selected')], false, state);
  const targeted = await buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration: selectedConfiguration,
    state,
    targetSelection,
    testOverrides: new Map(),
    queryListValues: objectValue(new Map()),
    destroy: false,
    refreshOnly: false,
    refresh: true,
    forceReplaceAddresses: [],
  });
  assert.deepEqual(targeted.plan.changes, []);
  assert.deepEqual([...targeted.outputs], []);
});

test('accepts explicit module, provider, and saved-plan context for an empty plan', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-context-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const parsed = parseHcl('', 'empty.tf');
  const configuration = {
    directory,
    files: [{ filename: 'empty.tf', format: 'hcl', parseResult: parsed, diagnostics: [] }],
    diagnostics: [],
  };

  const result = await buildProviderExecutionPlanWithOutputs({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration,
    state,
    variables: new Map(),
    moduleAddress: 'module.child',
    moduleValues: new Map(),
    moduleDirectory: directory,
    rootDirectory: directory,
    rootModuleDirectory: directory,
    moduleInstanceKey: { kind: 'string', value: 'one' },
    moduleEachMode: 'map',
    providerDataValues: new Map(),
    providerEphemeralValues: new Map(),
    testMockProviders: new Map(),
    testProviderMappings: [],
    testRunValues: new Map(),
    testVariableValues: new Map(),
    inheritedProviderBindings: new Map(),
    nativeResourceChanges: new Map(),
    nativeDataChanges: new Map(),
    deferEphemeralResources: true,
    parallelism: 1,
    refresh: false,
    afterEphemeralResources: async (_values, planningState) => planningState,
  });

  assert.deepEqual(result.plan.changes, []);
  assert.deepEqual([...result.outputs], []);
  assert.deepEqual([...result.providerBindings], []);
});
