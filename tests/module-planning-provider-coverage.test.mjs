import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { applyProviderExecutionPlan } from '../dist/operations/provider-apply.js';
import { createTargetSelection, parseTargetAddress } from '../dist/operations/targeting.js';
import { hashDirectory } from '../dist/providers/package-hash.js';
import { objectValue, stringValue } from '../dist/runtime/value.js';
import { buildModuleExecutionPlan, buildProviderModuleExecutionPlan } from '../dist/modules/planning.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const ephemeralProvider = fileURLToPath(new URL('./fixtures/ephemeral-provider.mjs', import.meta.url));
const identityProvider = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));
const skip = process.platform === 'win32';

async function fixture(t, rootSource, childSource) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-module-plan-coverage-'));
  const childDirectory = join(directory, 'child');
  mkdirSync(childDirectory);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), rootSource);
  writeFileSync(join(childDirectory, 'main.tf'), childSource);
  const rootConfiguration = await loadConfiguration(directory);
  const childConfiguration = await loadConfiguration(childDirectory);
  const callBlock = rootConfiguration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .find((item) => item.kind === 'block' && item.type === 'module');
  assert.ok(callBlock);
  const root = {
    address: '',
    name: 'root',
    source: '',
    directory,
    configuration: rootConfiguration,
    children: [{
      address: 'module.child',
      name: 'child',
      source: './child',
      callBlock,
      directory: childDirectory,
      configuration: childConfiguration,
      children: [],
    }],
  };
  const parsedState = parseStateFile(emptyStateSource());
  assert.ok(parsedState.state);
  return {
    directory,
    root,
    installation: { root, configurations: [rootConfiguration, childConfiguration] },
    state: parsedState.state,
    options: {
      directory,
      workspace: 'default',
      stateFile: join(directory, 'terraform.tfstate'),
      installation: { root, configurations: [rootConfiguration, childConfiguration] },
      state: parsedState.state,
    },
  };
}

test('plans independent module outputs across Terraform expression forms', async (t) => {
  const project = await fixture(t, `module "child" {
  source = "./child"
  name = "world"
}
output "selected" { value = module.child.variable }
`, `variable "name" { type = string }
locals {
  prefix = "hello"
  mapping = { name = "indexed", WORLD = "computed" }
}
resource "terraform_data" "item" { input = var.name }
output "literal" { value = "ready" }
output "variable" { value = var.name }
output "local" { value = local.prefix }
output "group" { value = (var.name) }
output "tuple" { value = [var.name, local.prefix] }
output "object" { value = { value = var.name } }
output "unary" { value = !false }
output "binary" { value = var.name == "world" }
output "conditional" { value = true ? var.name : "other" }
output "indexed" { value = (local.mapping)["name"] }
output "computed_index" { value = (local.mapping)[upper(var.name)] }
output "resource" { value = terraform_data.item.output }
output "computed" { value = upper(var.name) }
`);
  let rootOutputs;
  let rootScope;
  const moduleScopes = new Map();
  const plan = await buildProviderModuleExecutionPlan({
    ...project.options,
    cliVariableNames: new Set(['name']),
    queryListValues: objectValue(new Map()),
    includeExecutionScope: false,
    onDataRead: () => {},
    onRootScope: (scope) => { rootScope = scope; },
    onRootOutputs: (outputs) => { rootOutputs = outputs; },
    onModuleScope: (address, scope) => moduleScopes.set(address, scope),
    nativeResourceChanges: new Map(),
    nativeDataChanges: new Map(),
    deferEphemeralResources: true,
    testMockProviders: new Map(),
    testProviderMappings: [],
    testRunValues: new Map(),
    testVariableValues: new Map(),
  });

  assert.equal(rootOutputs.get('selected').value.value, 'world');
  assert.ok(rootScope);
  assert.ok(moduleScopes.has('module.child'));
  assert.ok(plan.provider_module_outputs?.some((output) => output.module_address === 'module.child'));
  assert.equal(plan.terraform_data_operations?.length, 1);
});

test('forwards explicit provider planning options through root and child modules', async (t) => {
  const project = await fixture(t, `module "child" {
  source = "./child"
  name = "passed"
}
output "selected" { value = module.child.name }
`, `variable "name" { type = string }
output "name" { value = var.name }
`);
  let rootScope;
  let rootOutputs;
  const moduleScopes = new Map();
  const plan = await buildProviderModuleExecutionPlan({
    ...project.options,
    cliVariableNames: new Set(['unused']),
    queryListValues: objectValue(new Map()),
    includeExecutionScope: true,
    parallelism: 2,
    forceReplaceAddresses: [],
    onRootScope: (scope) => { rootScope = scope; },
    onRootOutputs: (outputs) => { rootOutputs = outputs; },
    onModuleScope: (address, scope) => { moduleScopes.set(address, scope); },
    onDataRead: () => {},
    nativeResourceChanges: new Map(),
    nativeDataChanges: new Map(),
    deferEphemeralResources: true,
    testMockProviders: new Map(),
    testProviderMappings: [],
    testRunValues: new Map(),
    testVariableValues: new Map(),
  });

  assert.ok(rootScope);
  assert.equal(rootOutputs.get('selected').value.value, 'passed');
  assert.ok(moduleScopes.has('module.child'));
  assert.equal(plan.provider_module_outputs?.length, 1);
});

test('applies outputs from counted and keyed child module instances', async (t) => {
  const cases = [
    {
      call: 'count = 2\n  name = "counted"',
      output: 'module.child[0].name',
      expected: 'counted',
      moduleAddresses: ['module.child[0]', 'module.child[1]'],
    },
    {
      call: 'for_each = { east = "one", west = "two" }\n  name = each.value',
      output: 'module.child["east"].name',
      expected: 'one',
      moduleAddresses: ['module.child["east"]', 'module.child["west"]'],
    },
  ];

  for (const scenario of cases) {
    const project = await fixture(t, `module "child" {
  source = "./child"
  ${scenario.call.replaceAll('\n', '\n  ')}
}
output "selected" { value = ${scenario.output} }
`, `variable "name" { type = string }
resource "terraform_data" "item" { input = var.name }
output "name" { value = terraform_data.item.output }
`);
    const plan = await buildProviderModuleExecutionPlan(project.options);
    const applied = JSON.parse(await applyProviderExecutionPlan(plan, project.state, async () => {}));
    assert.equal(applied.outputs.selected.value, scenario.expected);
    assert.deepEqual([...new Set(applied.resources.map((resource) => resource.module))].filter(Boolean).sort(),
      [...scenario.moduleAddresses].sort());
  }
});

test('propagates parent resource dependencies into child resource operations', async (t) => {
  const project = await fixture(t, `resource "terraform_data" "parent" { input = "parent" }
module "child" {
  source = "./child"
  name = "one"
  depends_on = [terraform_data.parent]
}
`, `variable "name" { type = string }
resource "terraform_data" "item" {
  input = var.name
}
`);

  const plan = await buildProviderModuleExecutionPlan(project.options);
  const childOperation = plan.terraform_data_operations?.find((operation) => operation.module_address === 'module.child');
  assert.ok(childOperation);
  assert.ok(childOperation.dependencies.includes('terraform_data.parent'));
});

test('provider configuration dependencies select evaluated resource instance keys', { skip }, async (t) => {
  const project = await fixture(t, `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
provider "example" {
  token = terraform_data.bootstrap[1].output
}
provider "example" {
  alias = "keyed"
  token = terraform_data.keyed["east"].output
}
provider "example" {
  alias = "sensitive"
  token = terraform_data.bootstrap[sensitive(1)].output
}
resource "terraform_data" "bootstrap" {
  count = 2
  input = count.index
}
resource "terraform_data" "keyed" {
  for_each = { east = "e", west = "w" }
  input = each.value
}
resource "example_item" "item" { name = "one" }
resource "example_item" "keyed" {
  provider = example.keyed
  name = "two"
}
resource "example_item" "sensitive" {
  provider = example.sensitive
  name = "three"
}
module "child" { source = "./child" }
`, `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
`);
  const os = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const mirror = join(project.directory, 'mirror');
  const providerDirectory = join(mirror, 'registry.terraform.io', 'example', 'example', '0.1.0', `${os}_${architecture}`);
  mkdirSync(providerDirectory, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  const executable = `terraform-provider-example_v0.1.0${os === 'windows' ? '.exe' : ''}`;
  writeFileSync(join(providerDirectory, executable),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(identityProvider)}' "$@"\n`, { mode: 0o755 });
  const initialized = spawnSync(process.execPath, [cli, 'init', '-input=false', `-plugin-dir=${mirror}`], {
    cwd: project.directory,
    encoding: 'utf8',
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(initialized.error);
  assert.equal(initialized.status, 0, initialized.stdout + initialized.stderr);

  const plan = await buildProviderModuleExecutionPlan(project.options);
  const operations = plan.provider_operations?.filter((item) => item.type_name === 'example_item');
  assert.equal(operations?.length, 3);
  const operation = operations.find((item) => item.resource_name === 'item');
  const keyedOperation = operations.find((item) => item.resource_name === 'keyed');
  const sensitiveOperation = operations.find((item) => item.resource_name === 'sensitive');
  assert.ok(operation);
  assert.ok(keyedOperation);
  assert.ok(sensitiveOperation);
  assert.ok(operation.dependencies.includes('terraform_data.bootstrap[1]'));
  assert.ok(!operation.dependencies.includes('terraform_data.bootstrap[0]'));
  assert.ok(keyedOperation.dependencies.includes('terraform_data.keyed["east"]'));
  assert.ok(!keyedOperation.dependencies.includes('terraform_data.keyed["west"]'));
  assert.ok(sensitiveOperation.dependencies.includes('terraform_data.bootstrap[0]'));
  assert.ok(sensitiveOperation.dependencies.includes('terraform_data.bootstrap[1]'));
});

test('plans deletion of provider resources from a removed child module', { skip }, async (t) => {
  const project = await fixture(t, `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
provider "example" { token = "root" }
module "child" { source = "./child" }
`, `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
resource "example_item" "item" { name = "one" }
`);
  const os = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const mirror = join(project.directory, 'mirror');
  const providerDirectory = join(mirror, 'registry.terraform.io', 'example', 'example', '0.1.0', `${os}_${architecture}`);
  mkdirSync(providerDirectory, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  const executable = `terraform-provider-example_v0.1.0${os === 'windows' ? '.exe' : ''}`;
  writeFileSync(join(providerDirectory, executable),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(identityProvider)}' "$@"\n`, { mode: 0o755 });
  const initialized = spawnSync(process.execPath, [cli, 'init', '-input=false', `-plugin-dir=${mirror}`], {
    cwd: project.directory,
    encoding: 'utf8',
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(initialized.error);
  assert.equal(initialized.status, 0, initialized.stdout + initialized.stderr);

  const initial = await buildProviderModuleExecutionPlan(project.options);
  const appliedState = await applyProviderExecutionPlan(initial, project.state, async () => {});
  const saved = parseStateFile(appliedState);
  assert.deepEqual(saved.diagnostics, []);
  assert.ok(saved.state?.resources.some((resource) => resource.module === 'module.child'));

  writeFileSync(join(project.directory, 'main.tf'), `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
provider "example" { token = "root" }
`);
  project.root.configuration = await loadConfiguration(project.directory);
  project.root.children = [];
  const removed = await buildProviderModuleExecutionPlan({ ...project.options, state: saved.state });
  const deletion = removed.provider_operations?.find((operation) =>
    operation.module_address === 'module.child' && operation.action === 'delete');
  assert.ok(deletion);
  assert.ok(removed.changes.some((change) => change.address === 'module.child.example_item.item' && change.action === 'delete'));
});

test('accepts child destroy planning without evaluating missing required inputs', async (t) => {
  const project = await fixture(t, `module "child" {
  source = "./child"
  name = "one"
}
`, `variable "name" { type = string }
resource "terraform_data" "item" { input = var.name }
`);
  writeFileSync(join(project.directory, 'main.tf'), 'module "child" { source = "./child" }\n');
  project.root.configuration = await loadConfiguration(project.directory);
  project.root.children[0].callBlock = project.root.configuration.files
    .flatMap((file) => file.parseResult?.body.items ?? [])
    .find((item) => item.kind === 'block' && item.type === 'module');
  const destroyed = await buildProviderModuleExecutionPlan({ ...project.options, destroy: true });
  assert.equal(destroyed.changed, false);
});

test('plans inherited provider resources and dependent data sources in a child module', { skip }, async (t) => {
  const project = await fixture(t, `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
provider "example" {}
resource "terraform_data" "parent" { input = "parent" }
module "child" {
  source = "./child"
  name = terraform_data.parent.output
}
output "lookup_id" { value = module.child.lookup_id }
`, `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
variable "name" { type = string }
resource "example_item" "item" { name = var.name }
data "example_lookup" "item" { name = example_item.item.id }
output "lookup_id" { value = data.example_lookup.item.id }
`);
  const previous = process.env.TF_IDENTITY_FIXTURE_KNOWN_PLAN;
  process.env.TF_IDENTITY_FIXTURE_KNOWN_PLAN = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.TF_IDENTITY_FIXTURE_KNOWN_PLAN;
    else process.env.TF_IDENTITY_FIXTURE_KNOWN_PLAN = previous;
  });

  const os = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const mirror = join(project.directory, 'mirror');
  const providerDirectory = join(mirror, 'registry.terraform.io', 'example', 'example', '0.1.0', `${os}_${architecture}`);
  mkdirSync(providerDirectory, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  const executable = `terraform-provider-example_v0.1.0${os === 'windows' ? '.exe' : ''}`;
  writeFileSync(join(providerDirectory, executable),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(identityProvider)}' "$@"\n`, { mode: 0o755 });
  const initialized = spawnSync(process.execPath, [cli, 'init', '-input=false', `-plugin-dir=${mirror}`], {
    cwd: project.directory,
    encoding: 'utf8',
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(initialized.error);
  assert.equal(initialized.status, 0, initialized.stdout + initialized.stderr);

  const plan = await buildProviderModuleExecutionPlan(project.options);
  const resource = plan.provider_operations?.find((operation) => operation.module_address === 'module.child');
  const data = plan.provider_data_operations?.find((operation) => operation.module_address === 'module.child');
  assert.ok(resource);
  assert.ok(data);
  assert.ok(resource.dependencies.includes('terraform_data.parent'));
  assert.ok(data.dependencies.includes('terraform_data.parent'));
  assert.ok(data.dependencies.includes('module.child.example_item.item'));
  assert.ok(plan.provider_module_outputs?.some((output) => output.module_address === 'module.child'));
});

test('propagates parent dependencies into child ephemeral provider operations', { skip }, async (t) => {
  const project = await fixture(t, `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
provider "example" {}
resource "terraform_data" "parent" { input = "parent" }
module "child" {
  source = "./child"
  seed = terraform_data.parent.output
}
`, `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
variable "seed" { type = string }
ephemeral "example_token" "session" { seed = var.seed }
resource "example_item" "item" {
  name = "one"
  password_wo = ephemeral.example_token.session.result
  depends_on = [ephemeral.example_token.session]
}
`);

  const os = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const mirror = join(project.directory, 'mirror');
  const providerDirectory = join(mirror, 'registry.terraform.io', 'example', 'example', '0.1.0', `${os}_${architecture}`);
  mkdirSync(providerDirectory, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  const executable = `terraform-provider-example_v0.1.0${os === 'windows' ? '.exe' : ''}`;
  writeFileSync(join(providerDirectory, executable),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(ephemeralProvider)}' "$@"\n`, { mode: 0o755 });
  const initialized = spawnSync(process.execPath, [cli, 'init', '-input=false', `-plugin-dir=${mirror}`], {
    cwd: project.directory,
    encoding: 'utf8',
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(initialized.error);
  assert.equal(initialized.status, 0, initialized.stdout + initialized.stderr);

  const plan = await buildProviderModuleExecutionPlan(project.options);
  const ephemeral = plan.provider_ephemeral_operations?.find((operation) => operation.module_address === 'module.child');
  const resource = plan.provider_operations?.find((operation) => operation.module_address === 'module.child');
  assert.ok(ephemeral);
  assert.ok(resource);
  assert.ok(ephemeral.dependencies.includes('terraform_data.parent'));
  assert.ok(resource.dependencies.includes('terraform_data.parent'));
  assert.ok(resource.dependencies.includes('module.child.ephemeral.example_token.session'));
});

test('propagates parent inputs through nested modules to ephemeral provider operations', { skip }, async (t) => {
  const project = await fixture(t, `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
resource "terraform_data" "parent" { input = "parent-seed" }
module "child" {
  source = "./child"
  seed = terraform_data.parent.output
}
`, `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
variable "seed" { type = string }
module "nested" {
  source = "../grandchild"
  seed = var.seed
}
`);
  const child = project.root.children[0];
  assert.ok(child);
  const grandchildDirectory = join(project.directory, 'grandchild');
  mkdirSync(grandchildDirectory);
  writeFileSync(join(grandchildDirectory, 'main.tf'), `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
variable "seed" { type = string }
ephemeral "example_token" "session" { seed = var.seed }
resource "example_item" "item" {
  name = "one"
  password_wo = ephemeral.example_token.session.result
}
`);
  const grandchildConfiguration = await loadConfiguration(grandchildDirectory);
  const nestedCall = child.configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .find((item) => item.kind === 'block' && item.type === 'module');
  assert.ok(nestedCall);
  child.children = [{
    address: 'module.child.module.nested',
    name: 'nested',
    source: '../grandchild',
    callBlock: nestedCall,
    directory: grandchildDirectory,
    configuration: grandchildConfiguration,
    children: [],
  }];
  project.options.installation = {
    root: project.root,
    configurations: [project.root.configuration, child.configuration, grandchildConfiguration],
  };

  const os = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const providerDirectory = join(project.directory, '.terraform', 'providers', 'registry.terraform.io', 'example', 'example',
    '0.1.0', `${os}_${architecture}`);
  mkdirSync(providerDirectory, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  const executable = `terraform-provider-example_v0.1.0${os === 'windows' ? '.exe' : ''}`;
  writeFileSync(join(providerDirectory, executable),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(ephemeralProvider)}' "$@"\n`, { mode: 0o755 });
  const providerHash = await hashDirectory(providerDirectory);
  writeFileSync(join(project.directory, '.terraform.lock.hcl'), `provider "registry.terraform.io/example/example" {\n  version = "0.1.0"\n  hashes = ["h1:${providerHash}"]\n}\n`);

  lockProviderFixture(project.directory);
  const plan = await buildProviderModuleExecutionPlan(project.options);
  const ephemeral = plan.provider_ephemeral_operations?.find((operation) => operation.module_address === 'module.child.module.nested');
  const resource = plan.provider_operations?.find((operation) => operation.module_address === 'module.child.module.nested');
  assert.ok(ephemeral);
  assert.ok(resource);
  assert.ok(ephemeral.dependencies.includes('terraform_data.parent'));
  assert.ok(resource.dependencies.includes('terraform_data.parent'));
});

test('plans child lifecycle conditions that depend on parent module inputs', async (t) => {
  const project = await fixture(t, `resource "terraform_data" "parent" { input = "parent" }
module "child" {
  source = "./child"
  name = terraform_data.parent.output
}
`, `variable "name" { type = string }
resource "terraform_data" "item" {
  input = var.name
  lifecycle {
    precondition {
      condition = var.name != ""
      error_message = "The name is required."
    }
  }
}
`);

  const plan = await buildProviderModuleExecutionPlan(project.options);
  const childCondition = plan.planned_condition_results?.find((result) =>
    result.config_address === 'module.child.terraform_data.item');
  assert.ok(childCondition);
  assert.equal(childCondition.status, 'unknown');
  const childOperation = plan.terraform_data_operations?.find((operation) => operation.module_address === 'module.child');
  assert.ok(childOperation);
  assert.ok(childOperation.dependencies.includes('terraform_data.parent'));
  const initialized = spawnSync(process.execPath, [cli, 'init', '-input=false'], {
    cwd: project.directory,
    encoding: 'utf8',
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(initialized.error);
  assert.equal(initialized.status, 0, initialized.stdout + initialized.stderr);
  const applied = spawnSync(process.execPath, [cli, 'apply', '-auto-approve'], {
    cwd: project.directory,
    encoding: 'utf8',
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(applied.error);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  const priorState = parseStateFile(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(priorState.diagnostics, []);
  assert.ok(priorState.state);
  const noOpPlan = await buildProviderModuleExecutionPlan({ ...project.options, state: priorState.state });
  const conditionOperation = noOpPlan.condition_operations?.find((operation) => operation.module_address === 'module.child');
  assert.ok(conditionOperation);
  assert.ok(conditionOperation.dependencies.includes('terraform_data.parent'), JSON.stringify(conditionOperation.dependencies));
});

test('rejects failed child variable validations in a module plan', async (t) => {
  const project = await fixture(t, `module "child" {
  source = "./child"
  name = ""
}
`, `variable "name" {
  type = string
  validation {
    condition = length(var.name) > 0
    error_message = "The child name must be present."
  }
}
output "name" { value = var.name }
`);
  await assert.rejects(buildProviderModuleExecutionPlan(project.options), /The child name must be present/u);
});

test('retains failed child lifecycle conditions in the module plan', async (t) => {
  const project = await fixture(t, `module "child" {
  source = "./child"
  name = "bad"
}
`, `variable "name" { type = string }
resource "terraform_data" "item" {
  input = var.name
  lifecycle {
    precondition {
      condition = var.name == "good"
      error_message = "The child name must be good."
    }
  }
}
`);
  await assert.rejects(buildProviderModuleExecutionPlan(project.options), /The child name must be good/u);
});

test('tracks keyed resource dependencies through locals and child module inputs', async (t) => {
  const project = await fixture(t, `resource "terraform_data" "source" {
  for_each = { east = "one", west = "two" }
  input = each.value
}
locals { selected = terraform_data.source["east"].output }
resource "terraform_data" "consumer" { input = local.selected }
module "child" {
  source = "./child"
  name = local.selected
}
`, `variable "name" { type = string }
resource "terraform_data" "item" { input = var.name }
`);

  const plan = await buildProviderModuleExecutionPlan(project.options);
  const consumer = plan.terraform_data_operations?.find((operation) => operation.resource_name === 'consumer');
  const child = plan.terraform_data_operations?.find((operation) => operation.module_address === 'module.child');
  assert.ok(consumer);
  assert.ok(child);
  assert.ok(consumer.dependencies.includes('terraform_data.source["east"]'));
  assert.ok(child.dependencies.includes('terraform_data.source["east"]'));
  assert.ok(!child.dependencies.includes('terraform_data.source["west"]'));
});

test('resolves computed keyed module references when propagating dependencies', async (t) => {
  const project = await fixture(t, `variable "selected" {
  type = string
  default = "east"
}
module "child" {
  source = "./child"
  for_each = { east = "east-value", west = "west-value" }
  name = each.value
}
resource "terraform_data" "consumer" { input = module.child[var.selected].selected }
`, `variable "name" { type = string }
resource "terraform_data" "item" { input = var.name }
output "selected" { value = terraform_data.item.output }
`);

  const plan = await buildProviderModuleExecutionPlan(project.options);
  const consumer = plan.terraform_data_operations?.find((operation) => operation.resource_name === 'consumer');
  assert.ok(consumer);
  assert.ok(consumer.dependencies.includes('module.child["east"].terraform_data.item'));
  assert.ok(!consumer.dependencies.includes('module.child["west"].terraform_data.item'));
});

test('plans keyed child modules with targeting and test overrides', async (t) => {
  const project = await fixture(t, `module "child" {
  source = "./child"
  for_each = { east = "one", west = "two" }
  name = each.value
}
`, `variable "name" { type = string }
resource "terraform_data" "item" { input = var.name }
output "name" { value = var.name }
`);
  const planned = await buildProviderModuleExecutionPlan(project.options);
  assert.deepEqual(planned.provider_module_groups?.[0]?.instance_keys, [
    { kind: 'string', value: 'east' },
    { kind: 'string', value: 'west' },
  ]);

  const selected = await buildProviderModuleExecutionPlan({
    ...project.options,
    targetSelection: createTargetSelection(project.root,
      [parseTargetAddress('module.child["east"].terraform_data.item')], false, project.state),
  });
  assert.deepEqual(selected.terraform_data_operations?.map((operation) => operation.module_address), ['module.child["east"]']);

  const overrides = new Map([['module.child', {
    kind: 'module',
    address: 'module.child',
    target: parseTargetAddress('module.child'),
    values: new Map([['name', stringValue('mocked')]]),
    during: 'plan',
  }]]);
  const overridden = await buildProviderModuleExecutionPlan({ ...project.options, testOverrides: overrides });
  assert.deepEqual(overridden.terraform_data_operations ?? [], []);
  assert.equal(overridden.provider_module_outputs?.filter((output) => output.test_override).length, 2);
});

test('tracks dependencies for a selected keyed module output', async (t) => {
  const project = await fixture(t, `module "child" {
  source = "./child"
  for_each = { east = "one", west = "two" }
  name = each.value
}
resource "terraform_data" "selected" {
  input = module.child["east"].name
}
`, `variable "name" { type = string }
resource "terraform_data" "item" { input = var.name }
output "name" { value = terraform_data.item.output }
`);

  const plan = await buildProviderModuleExecutionPlan(project.options);
  const selected = plan.terraform_data_operations?.find((operation) => operation.resource_name === 'selected');
  assert.ok(selected);
  assert.ok(selected.dependencies.includes('module.child["east"].terraform_data.item'));
  assert.ok(!selected.dependencies.includes('module.child["west"].terraform_data.item'));
});

test('tracks dependencies for a selected counted module output', async (t) => {
  const project = await fixture(t, `module "child" {
  source = "./child"
  count = 2
  name = "shared"
}
resource "terraform_data" "selected" {
  input = module.child[0].name
}
`, `variable "name" { type = string }
resource "terraform_data" "item" { input = var.name }
output "name" { value = terraform_data.item.output }
`);

  const plan = await buildProviderModuleExecutionPlan(project.options);
  const selected = plan.terraform_data_operations?.find((operation) => operation.resource_name === 'selected');
  assert.ok(selected);
  assert.ok(selected.dependencies.includes('module.child[0].terraform_data.item'));
  assert.ok(!selected.dependencies.includes('module.child[1].terraform_data.item'));
});

test('skips child module planning when a root target excludes it', async (t) => {
  const project = await fixture(t, `module "child" {
  source = "./child"
  name = "child"
}
resource "terraform_data" "root" { input = "root" }
`, `variable "name" { type = string }
resource "terraform_data" "item" { input = var.name }
`);
  const targetSelection = createTargetSelection(project.root,
    [parseTargetAddress('terraform_data.root')], false, project.state);
  const plan = await buildProviderModuleExecutionPlan({ ...project.options, targetSelection });

  assert.deepEqual(plan.terraform_data_operations?.map((operation) => operation.resource_name), ['root']);
});

test('records conditions for empty child module expansions', async (t) => {
  const project = await fixture(t, `module "child" {
  source = "./child"
  for_each = {}
  name = "selected"
}
`, `variable "name" {
  type = string
  validation {
    condition = length(var.name) > 0
    error_message = "The name must not be empty."
  }
}
resource "terraform_data" "item" {
  input = var.name
  lifecycle {
    postcondition {
      condition = self.id != ""
      error_message = "The condition is valid."
    }
  }
}
data "terraform_remote_state" "item" {
  backend = "local"
  config = {}
  lifecycle {
    postcondition {
      condition = self.outputs != null
      error_message = "The remote state is unavailable."
    }
  }
}
`);
  const selected = createTargetSelection(project.root,
    [parseTargetAddress('module.child.terraform_data.item'),
      parseTargetAddress('module.child.data.terraform_remote_state.item')], false, project.state);
  const targetedPlan = await buildProviderModuleExecutionPlan({ ...project.options, targetSelection: selected });
  assert.ok(targetedPlan.planned_condition_results?.some((result) => result.config_address === 'module.child.terraform_data.item'));
  assert.ok(targetedPlan.planned_condition_results?.some((result) => result.config_address === 'module.child.var.name'));
  assert.ok(targetedPlan.planned_condition_results?.some((result) => result.config_address === 'module.child.data.terraform_remote_state.item'));
});

test('validates module provider mapping addresses and sources', async (t) => {
  const rootWithProvider = (mapping) => `terraform {
  required_providers {
    example = { source = "example.test/root" }
  }
}
provider "example" {}
module "child" {
  source = "./child"
  providers = { ${mapping} }
}
`;
  const childWithProvider = (source) => `terraform {
  required_providers {
    example = { source = "${source}" }
  }
}
`;

  const unavailable = await fixture(t, rootWithProvider('example = example.missing'), childWithProvider('example.test/root'));
  await assert.rejects(buildProviderModuleExecutionPlan(unavailable.options), /maps to unavailable provider configuration/);

  const mismatched = await fixture(t, rootWithProvider('example = example'), childWithProvider('example.test/child'));
  await assert.rejects(buildProviderModuleExecutionPlan(mismatched.options), /requires provider .* but the mapping supplies/);

  const invalidValue = await fixture(t, rootWithProvider('example = 1'), 'terraform {}\n');
  await assert.rejects(buildProviderModuleExecutionPlan(invalidValue.options), /mapping value is not a provider configuration reference/);

  const nonObject = await fixture(t, `variable "bindings" { default = {} }
module "child" {
  source = "./child"
  providers = var.bindings
}
`, 'terraform {}\n');
  await assert.rejects(buildProviderModuleExecutionPlan(nonObject.options), /must be an object of provider references/);

  const invalidKey = await fixture(t, rootWithProvider('"example.alias.extra" = example'), 'terraform {}\n');
  await assert.rejects(buildProviderModuleExecutionPlan(invalidKey.options), /mapping key is not a provider configuration reference/);

  const duplicate = await fixture(t, rootWithProvider('example = example, example = example'), 'terraform {}\n');
  await assert.rejects(buildProviderModuleExecutionPlan(duplicate.options), /maps provider configuration .* more than once/);
});

test('rejects an installed child without its module call block', async (t) => {
  const project = await fixture(t, 'module "child" { source = "./child" }\n', 'terraform {}\n');
  project.root.children[0].callBlock = undefined;

  await assert.rejects(buildProviderModuleExecutionPlan(project.options), /has no calling module block/);
});

test('rejects saved provider and data-source changes absent from module configuration', async (t) => {
  const project = await fixture(t, 'module "child" { source = "./child" }\n', 'terraform {}\n');

  await assert.rejects(buildProviderModuleExecutionPlan({
    ...project.options,
    nativeResourceChanges: new Map([['example_item.missing', {}]]),
  }), /provider changes that are not represented by the configuration or state/);

  await assert.rejects(buildProviderModuleExecutionPlan({
    ...project.options,
    nativeDataChanges: new Map([['data.example_lookup.missing', {}]]),
  }), /data sources that are not represented by the configuration/);
});

test('cleans removed child terraform_data and preserves it during refresh-only planning', async (t) => {
  const project = await fixture(t, `module "child" {
  source = "./child"
  name = "one"
}
`, `variable "name" { type = string }
resource "terraform_data" "item" { input = var.name }
`);
  const initial = buildModuleExecutionPlan(project.options);
  const priorState = parseStateFile(initial.resulting_state).state;
  assert.ok(priorState);
  assert.ok(priorState.resources.some((resource) => resource.module === 'module.child' && resource.type === 'terraform_data'));

  project.root.children = [];
  const removed = await buildProviderModuleExecutionPlan({ ...project.options, state: priorState });
  assert.ok(removed.terraform_data_operations?.some((operation) =>
    operation.module_address === 'module.child' && operation.action === 'delete'));

  const refreshed = await buildProviderModuleExecutionPlan({
    ...project.options,
    state: priorState,
    refreshOnly: true,
  });
  assert.ok(!refreshed.terraform_data_operations?.some((operation) =>
    operation.module_address === 'module.child' && operation.action === 'delete'));
  assert.ok(parseStateFile(refreshed.resulting_state).state?.resources.some((resource) => resource.module === 'module.child'));
});
