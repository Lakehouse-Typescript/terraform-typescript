import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { buildModuleExecutionPlan } from '../dist/modules/planning.js';
import { createTargetSelection, parseTargetAddress } from '../dist/operations/targeting.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-module-planning-'));
  const childDirectory = join(directory, 'child');
  mkdirSync(childDirectory);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(childDirectory, 'main.tf'), [
    'variable "name" {',
    '  type = string',
    '}',
    'resource "terraform_data" "item" {',
    '  input = var.name',
    '}',
    'output "name" {',
    '  value = var.name',
    '}',
  ].join('\n'));
  return { directory, childDirectory };
}

async function installation(directory, childDirectory, withChild = true) {
  const rootConfiguration = await loadConfiguration(directory);
  const childConfiguration = await loadConfiguration(childDirectory);
  const callBlock = rootConfiguration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .find((item) => item.kind === 'block' && item.type === 'module');
  const root = {
    address: '',
    name: '',
    source: '',
    directory,
    configuration: rootConfiguration,
    children: [],
  };
  if (withChild) {
    assert.ok(callBlock);
    root.children = [{
      address: 'module.child',
      name: 'child',
      source: './child',
      callBlock,
      directory: childDirectory,
      configuration: childConfiguration,
      children: [],
    }];
  }
  return { root, configurations: withChild ? [rootConfiguration, childConfiguration] : [rootConfiguration] };
}

function emptyState() {
  const parsed = parseStateFile(emptyStateSource());
  assert.ok(parsed.state);
  return parsed.state;
}

function planOptions(directory, moduleInstallation, state = emptyState()) {
  return {
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    installation: moduleInstallation,
    state,
  };
}

test('plans root outputs without child modules', async (t) => {
  const { directory, childDirectory } = fixture(t);
  writeFileSync(join(directory, 'main.tf'), 'output "region" { value = "west" }');
  const moduleInstallation = await installation(directory, childDirectory, false);
  const plan = buildModuleExecutionPlan(planOptions(directory, moduleInstallation));

  assert.equal(plan.changed, true);
  assert.ok(plan.resulting_state);
});

test('keeps an empty root plan unchanged and rejects an installed child without its call block', async (t) => {
  const { directory, childDirectory } = fixture(t);
  writeFileSync(join(directory, 'main.tf'), '');
  const rootOnly = await installation(directory, childDirectory, false);
  const unchanged = buildModuleExecutionPlan(planOptions(directory, rootOnly));
  assert.equal(unchanged.changed, false);
  assert.deepEqual(unchanged.changes, []);

  const childConfiguration = await loadConfiguration(childDirectory);
  rootOnly.root.children = [{
    address: 'module.child',
    name: 'child',
    source: './child',
    directory: childDirectory,
    configuration: childConfiguration,
    children: [],
  }];
  assert.throws(() => buildModuleExecutionPlan(planOptions(directory, rootOnly)), /has no calling module block/u);
});

test('plans child resources, updates module state, then removes an omitted child module', async (t) => {
  const { directory, childDirectory } = fixture(t);
  writeFileSync(join(directory, 'main.tf'), [
    'module "child" {',
    '  source = "./child"',
    '  name = "one"',
    '}',
  ].join('\n'));
  const moduleInstallation = await installation(directory, childDirectory);
  const createPlan = buildModuleExecutionPlan(planOptions(directory, moduleInstallation));
  assert.equal(createPlan.changed, true);
  assert.ok(createPlan.changes.some((change) => change.address === 'module.child.terraform_data.item'));
  const createdState = parseStateFile(createPlan.resulting_state).state;
  assert.ok(createdState);
  assert.ok(createdState.resources.some((resource) => resource.module === 'module.child' && resource.type === 'terraform_data'));

  writeFileSync(join(directory, 'main.tf'), 'output "region" { value = "west" }');
  const rootOnly = await installation(directory, childDirectory, false);
  const removalPlan = buildModuleExecutionPlan(planOptions(directory, rootOnly, createdState));
  assert.equal(removalPlan.changed, true);
  assert.ok(removalPlan.changes.some((change) => change.address === 'module.child.terraform_data.item'));
  assert.equal(parseStateFile(removalPlan.resulting_state).state?.resources.length, 0);
});

test('preserves omitted child state while targeting an independent root resource', async (t) => {
  const { directory, childDirectory } = fixture(t);
  writeFileSync(join(directory, 'main.tf'), `variable "name" { default = "one" }
module "child" {
  source = "./child"
  name = var.name
}
resource "terraform_data" "root" { input = "root" }
`);
  const initialInstallation = await installation(directory, childDirectory);
  const initialPlan = buildModuleExecutionPlan(planOptions(directory, initialInstallation));
  const savedState = parseStateFile(initialPlan.resulting_state).state;
  assert.ok(savedState);
  assert.ok(savedState.resources.some((resource) => resource.module === 'module.child'));

  writeFileSync(join(directory, 'main.tf'), `variable "name" { default = "one" }
resource "terraform_data" "root" { input = "root" }
`);
  const rootOnly = await installation(directory, childDirectory, false);
  const targetSelection = createTargetSelection(rootOnly.root, [parseTargetAddress('terraform_data.root')], false, savedState);
  const targeted = buildModuleExecutionPlan({
    ...planOptions(directory, rootOnly, savedState),
    targetSelection,
    cliVariableNames: new Set(['name']),
    includeExecutionScope: false,
  });

  assert.equal(targeted.changed, false);
  assert.ok(parseStateFile(targeted.resulting_state).state?.resources.some((resource) => resource.module === 'module.child'));
});

test('destroys child resources without evaluating missing module inputs', async (t) => {
  const { directory, childDirectory } = fixture(t);
  writeFileSync(join(directory, 'main.tf'), [
    'module "child" {',
    '  source = "./child"',
    '  name = "one"',
    '}',
  ].join('\n'));
  const initialInstallation = await installation(directory, childDirectory);
  const initialPlan = buildModuleExecutionPlan(planOptions(directory, initialInstallation));
  const priorState = parseStateFile(initialPlan.resulting_state).state;
  assert.ok(priorState);

  writeFileSync(join(directory, 'main.tf'), 'module "child" { source = "./child" }');
  const destroyInstallation = await installation(directory, childDirectory);
  const destroyPlan = buildModuleExecutionPlan({
    ...planOptions(directory, destroyInstallation, priorState),
    destroy: true,
  });

  assert.ok(destroyPlan.changes.some((change) => change.address === 'module.child.terraform_data.item' && change.action === 'delete'));
});

test('requires provider-backed cleanup when removing a module with provider resources', async (t) => {
  const { directory, childDirectory } = fixture(t);
  writeFileSync(join(directory, 'main.tf'), 'output "region" { value = "west" }\n');
  const rootOnly = await installation(directory, childDirectory, false);
  const parsedState = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: 'module-provider-cleanup',
    outputs: {},
    resources: [{
      module: 'module.child',
      mode: 'managed',
      type: 'example_item',
      name: 'item',
      provider: 'module.child.provider["registry.terraform.io/example/example"]',
      instances: [{ schema_version: 0, attributes: { id: 'saved' }, dependencies: [] }],
    }],
  }));
  assert.deepEqual(parsedState.diagnostics, []);
  assert.ok(parsedState.state);

  assert.throws(() => buildModuleExecutionPlan(planOptions(directory, rootOnly, parsedState.state)),
    /Removing module state for module\.child requires provider-backed module cleanup support/u);
});

test('plans counted child outputs and preserves removed child state during refresh-only planning', async (t) => {
  const { directory, childDirectory } = fixture(t);
  writeFileSync(join(directory, 'main.tf'), `module "child" {
  source = "./child"
  count = 2
  name = "counted"
}
output "selected" { value = module.child[0].name }
`);
  const countedInstallation = await installation(directory, childDirectory);
  const countedPlan = buildModuleExecutionPlan(planOptions(directory, countedInstallation));

  assert.equal(countedPlan.changes.filter((change) => change.action === 'create').length, 2);
  assert.equal(countedPlan.planned_outputs?.length, 1);
  assert.equal(countedPlan.planned_outputs?.[0]?.name, 'selected');
  const countedState = parseStateFile(countedPlan.resulting_state).state;
  assert.ok(countedState);
  assert.equal(countedState.resources.filter((resource) => resource.module?.startsWith('module.child[')).length, 2);

  writeFileSync(join(directory, 'main.tf'), 'output "region" { value = "west" }\n');
  const rootOnly = await installation(directory, childDirectory, false);
  const refreshOnlyPlan = buildModuleExecutionPlan({
    ...planOptions(directory, rootOnly, countedState),
    refreshOnly: true,
  });
  const refreshedState = parseStateFile(refreshOnlyPlan.resulting_state).state;
  assert.ok(refreshedState);
  assert.ok(refreshedState.resources.some((resource) => resource.module?.startsWith('module.child[')));
  assert.equal(refreshOnlyPlan.changes.some((change) => change.address.startsWith('module.child.')), false);
});

test('rejects child module inputs that depend on parent resources', async (t) => {
  const { directory, childDirectory } = fixture(t);
  writeFileSync(join(directory, 'main.tf'), [
    'variable "name" {',
    '  type = string',
    '  default = "root"',
    '}',
    'resource "terraform_data" "parent" {',
    '  input = "parent"',
    '}',
    'module "child" {',
    '  source = "./child"',
    '  name = terraform_data.parent.output',
    '}',
  ].join('\n'));
  const moduleInstallation = await installation(directory, childDirectory);

  assert.throws(
    () => buildModuleExecutionPlan(planOptions(directory, moduleInstallation)),
    /Module inputs that depend on resources in the parent module require graph-aware module planning/,
  );
});

test('rejects module inputs and depends_on paths that reach parent resources through locals', async (t) => {
  const { directory, childDirectory } = fixture(t);

  for (const source of [
    `variable "name" { default = "root" }
locals {
  direct = terraform_data.parent.output
}
resource "terraform_data" "parent" { input = "parent" }
module "child" {
  source = "./child"
  name = local.direct
}
`,
    `locals {
  first = local.second
  second = terraform_data.parent.output
}
resource "terraform_data" "parent" { input = "parent" }
module "child" {
  source = "./child"
  depends_on = [local.first]
}
`,
  ]) {
    writeFileSync(join(directory, 'main.tf'), source);
    const current = await installation(directory, childDirectory);
    assert.throws(
      () => buildModuleExecutionPlan(planOptions(directory, current)),
      /Module inputs that depend on resources in the parent module require graph-aware module planning/,
    );
  }
});

test('allows repeated references to a safe local in a child module input', async (t) => {
  const { directory, childDirectory } = fixture(t);
  writeFileSync(join(directory, 'main.tf'), `locals {
  base = "root"
  name = "${'${local.base}'}-${'${local.base}'}"
}
module "child" {
  source = "./child"
  name = local.name
}
`);
  const moduleInstallation = await installation(directory, childDirectory);
  const plan = buildModuleExecutionPlan(planOptions(directory, moduleInstallation));

  assert.ok(plan.changes.some((change) => change.address === 'module.child.terraform_data.item' && change.action === 'create'));
});
