import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { installStackSources } from '../dist/stacks/bundle.js';
import { validateStackConfiguration } from '../dist/stacks/validation.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function write(root, name, contents) {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function fixture(t, component = '') {
  const root = mkdtempSync(join(tmpdir(), 'terraform-stacks-validate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, '.terraform-version', '1.17.3\n');
  write(root, '.terraform.lock.hcl', '');
  write(root, '.terraform/modules/terraform-sources.json', '{"terraform_source_bundle":1}');
  write(root, 'main.tfcomponent.hcl', component);
  write(root, 'main.tfdeploy.hcl', 'deployment "dev" { inputs = {} }\n');
  return root;
}

async function summaries(root) {
  const result = await validateStackConfiguration(root);
  return result.diagnostics.map((diagnostic) => diagnostic.summary);
}

function run(root, ...args) {
  const result = spawnSync(process.execPath, [cli, 'stacks', 'validate', ...args], {
    cwd: root, encoding: 'utf8', timeout: 30_000,
  });
  assert.ifError(result.error);
  return result;
}

test('reports missing initialization and version files', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'terraform-stacks-validate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(await summaries(root), ['Missing .terraform-version file', 'Failed to open source bundle']);
  write(root, '.terraform-version', 'invalid\n');
  write(root, '.terraform/modules/terraform-sources.json', '{"terraform_source_bundle":1}');
  assert.deepEqual(await summaries(root), ['Invalid .terraform-version file', 'Failed to read file']);
  const corruptBundle = fixture(t);
  write(corruptBundle, '.terraform/modules/terraform-sources.json', '{ invalid');
  assert.deepEqual(await summaries(corruptBundle), ['Failed to open source bundle']);
});

test('leaves deployment files for HCP Terraform to evaluate', async (t) => {
  const root = fixture(t, 'variable "region" { type = string }\n');
  write(root, 'main.tfdeploy.hcl', 'deployment "dev" { inputs = [ }');
  write(root, 'other.tfdeploy.json', '{ invalid');
  await installStackSources({ directory: root, launchDirectory: root });
  assert.deepEqual(await summaries(root), []);
});

test('validates local components, nested stacks, inputs, and built-in providers', async (t) => {
  const root = fixture(t, `
required_providers { terraform = { source = "terraform.io/builtin/terraform" } }
provider "terraform" "default" {
  config {}
}
variable "source" { type = string }
component "app" {
  source = ("./module")
  inputs = { name = var.source }
  providers = { terraform = provider.terraform.default }
}
stack "child" {
  source = "./child"
  inputs = { name = "child" }
}
output "result" {
  type = string
  value = component.app.result
}
output "child" {
  type = string
  value = stack.child.result
}
`);
  write(root, 'module/main.tf', `
terraform {
  required_providers {
    terraform = { source = "terraform.io/builtin/terraform" }
  }
}
variable "name" { type = string }
resource "terraform_data" "example" { input = var.name }
output "result" { value = terraform_data.example.output }
`);
  write(root, 'child/main.tfcomponent.json', JSON.stringify({
    variable: { name: { type: 'string' } }, output: { result: { type: 'string', value: '${var.name}' } },
  }));
  await installStackSources({ directory: root, launchDirectory: root });
  const result = await validateStackConfiguration(root);
  assert.deepEqual(result.diagnostics, []);
  const command = run(root, '-json');
  assert.equal(command.status, 0, command.stdout + command.stderr);
  const lines = command.stdout.trim().split('\n');
  assert.equal(lines[0], '.');
  assert.deepEqual(JSON.parse(lines[1]), { error_count: 0, format_version: '1.0', valid: true, warning_count: 0 });
  const textCommand = run(root, '-json', '-json=false');
  assert.match(textCommand.stdout, /Success! Terraform Stacks configuration is valid/);
  assert.match(run(root, '-help').stdout, /-json/);
  assert.equal(run(root, '-unknown').status, 1);
});

test('reports input, output, reference, and dependency errors', async (t) => {
  const root = fixture(t, `
locals {
  a = local.b
  b = local.a
  bad = foo("x")
}
component "app" {
  source = "./module"
  inputs = { name = {} }
}
output "wrong" {
  type = number
  value = {}
}
output "missing" {
  type = string
  value = var.unknown
}
`);
  write(root, 'module/main.tf', 'variable "name" { type = string }\noutput "result" { value = var.name }\n');
  const actual = await summaries(root);
  for (const summary of ['Call to unknown function', 'Self-dependent items in configuration',
    'Invalid inputs for component', 'Invalid result for output value', 'Reference to undeclared input variable']) {
    assert.ok(actual.includes(summary), JSON.stringify(actual));
  }
  const command = run(root, '-json');
  assert.equal(command.status, 1);
  const events = command.stdout.trim().split('\n').slice(1).map(JSON.parse);
  assert.equal(events.at(-1).valid, false);
  assert.equal(events.at(-1).error_count, actual.length);
  const plainCommand = run(root);
  assert.equal(plainCommand.status, 1);
  assert.match(plainCommand.stderr, /Call to unknown function/);
});

test('reports structural errors before evaluating component inputs', async (t) => {
  const root = fixture(t, 'component "app" { source = "./module" extra = 1 }\n');
  write(root, 'module/main.tf', 'variable "name" { type = string }\n');
  const actual = await summaries(root);
  assert.ok(actual.length > 0);
  assert.ok(!actual.includes('Missing required inputs for component'));
  write(root, 'main.tfcomponent.hcl', 'variable "bad" { type = unsupported }\n');
  assert.deepEqual(await summaries(root), ['Invalid type specification']);
});

test('validates unknown and malformed component inputs while building module interfaces', async (t) => {
  const root = fixture(t, `
variable "inputs" { type = map(string) }
locals { deferred = local.not_declared }
component "deferred" {
  source = "./module"
  inputs = var.inputs
}
component "invalid" {
  source = "./module"
  inputs = []
}
`);
  write(root, 'module/main.tf', `variable "name" { type = string }
variable "uses_default_type" {}
module "without_source" {}
`);

  const actual = await summaries(root);
  assert.ok(actual.includes('Reference to undeclared local value'), JSON.stringify(actual));
  assert.ok(actual.includes('Invalid inputs for component'), JSON.stringify(actual));
});

test('checks provider bindings and configuration schemas', async (t) => {
  const root = fixture(t, `
required_providers { terraform = { source = "terraform.io/builtin/terraform" } }
provider "terraform" "default" {
  config { bad = "x" }
}
component "app" { source = "./module" }
`);
  write(root, 'module/main.tf', 'resource "terraform_data" "example" { input = "x" }\n');
  const actual = await summaries(root);
  assert.ok(actual.includes('Missing required provider configuration'), JSON.stringify(actual));
  assert.ok(actual.includes('Unsupported argument'), JSON.stringify(actual));
  write(root, 'main.tfcomponent.hcl', `
required_providers { terraform = { source = "terraform.io/builtin/terraform" } }
provider "terraform" "default" { config {} }
`);
  assert.deepEqual(await summaries(root), ['Argument definition required']);
  write(root, 'main.tfcomponent.hcl', 'provider "terraform" "default" {}\n');
  assert.deepEqual(await summaries(root), ['Undeclared provider local name']);
});

test('reports missing modules, unsupported versions, and stale bundles', async (t) => {
  const root = fixture(t, 'component "app" { source = "./empty" }\n');
  mkdirSync(join(root, 'empty'));
  assert.deepEqual(await summaries(root), ["Can't load module for component"]);
  write(root, 'main.tfcomponent.hcl', 'component "app" {\n source = "./empty"\n version = "1.0.0"\n}\n');
  assert.deepEqual(await summaries(root), ['Unsupported version constraints']);
  write(root, 'main.tfcomponent.hcl', 'component "app" { source = "git::https://example.test/module.git" }\n');
  assert.deepEqual(await summaries(root), ['Incomplete source bundle']);
});

test('rejects empty component source addresses', async (t) => {
  const root = fixture(t, 'component "empty" { source = "" }\n');
  assert.deepEqual(await summaries(root), ['Invalid source address']);
});

test('validates removed components and inherited provider bindings in nested modules', async (t) => {
  const root = fixture(t, `
required_providers { terraform = { source = "terraform.io/builtin/terraform" } }
provider "terraform" "default" {}
component "app" {
  source = "./module"
  providers = { terraform = provider.terraform.default }
}
removed {
  source = "./module"
  from = component.old
  providers = { terraform = provider.terraform.default }
}
`);
  write(root, 'module/main.tf', 'module "child" { source = "./nested" }\n');
  write(root, 'module/nested/main.tf', 'resource "terraform_data" "example" { input = "x" }\n');
  await installStackSources({ directory: root, launchDirectory: root });
  assert.deepEqual(await summaries(root), []);
  write(root, 'main.tfcomponent.hcl', 'removed {\n source = "./module"\n from = var.name\n}\n');
  assert.deepEqual(await summaries(root), ["Invalid 'from' attribute"]);
  write(root, 'main.tfcomponent.hcl', 'removed {\n source = "./module"\n from = component.old\n}\n');
  assert.deepEqual(await summaries(root), ['Missing required provider configuration']);
});

test('validates explicit dependencies without treating removed addresses as declarations', async (t) => {
  const root = fixture(t, `
component "app" {
  source = "./module"
  depends_on = [component.missing, var.nope]
}
removed {
  source = "./module"
  from = component.old
}
`);
  write(root, 'module/main.tf', 'output "value" { value = "ok" }\n');
  assert.deepEqual(await summaries(root), ['Invalid depends_on target', 'Invalid depends_on target']);
});

test('validates provider selections and checks installed package hashes', async (t) => {
  const root = fixture(t);
  write(root, '.terraform.lock.hcl', 'bogus = "value"\n');
  assert.deepEqual(await summaries(root), ['Unsupported argument']);
  write(root, '.terraform.lock.hcl', 'provider "hashicorp/example" { version = "1.0.0" }\n');
  assert.deepEqual(await summaries(root), ['Non-normalized provider source address']);
  write(root, '.terraform.lock.hcl', 'provider "registry.terraform.io/hashicorp/example" {\n version = "1.0.0"\n constraints = "invalid"\n}\n');
  assert.deepEqual(await summaries(root), ['Invalid provider version constraints']);
  write(root, '.terraform.lock.hcl', '');
  write(root, 'main.tfcomponent.hcl', 'required_providers { example = { source = "hashicorp/example", version = ">= 2.0.0" } }\n');
  assert.deepEqual(await summaries(root), ['Provider missing from lockfile']);
  const address = 'registry.terraform.io/hashicorp/example';
  const lock = (hash) => 'provider "' + address + '" {\n version = "1.0.0"\n hashes = ["h1:' + hash + '"]\n}\n';
  write(root, '.terraform.lock.hcl', lock('invalid'));
  assert.deepEqual(await summaries(root), ["Provider version doesn't match the lockfile"]);
  write(root, 'main.tfcomponent.hcl', '');
  assert.deepEqual(await summaries(root), ['Failed to validate stack configuration']);
  const os = platform() === 'win32' ? 'windows' : platform();
  const cpu = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const executable = 'terraform-provider-example_v1.0.0' + (platform() === 'win32' ? '.exe' : '');
  const packageFile = '.terraform/providers/' + address + '/1.0.0/' + os + '_' + cpu + '/' + executable;
  write(root, packageFile, 'package');
  chmodSync(join(root, packageFile), 0o755);
  const digest = createHash('sha256').update('package').digest('hex');
  const hash = createHash('sha256').update(digest + '  ' + executable + '\n').digest('base64');
  write(root, '.terraform.lock.hcl', lock(hash));
  assert.deepEqual(await summaries(root), []);
  write(root, packageFile, 'changed');
  assert.deepEqual(await summaries(root), ['Failed to validate stack configuration']);
});

test('validates stack structure, duplicate declarations, and static source values', async (t) => {
  const root = fixture(t, `
mystery "unsupported" {}
component {}
component "bad name" {
  source = var.source
}
component "duplicate" {
  source = upper("./module")
  extra = true
  unsupported {}
}
component "duplicate" { source = "./module" }
provider "terraform" "default" {
  config {}
  config {}
  extra = true
}
provider "other" "default" {}
provider "other" "default" {}
required_providers { terraform = { source = "terraform.io/builtin/terraform" } }
required_providers { terraform = { source = "terraform.io/builtin/terraform" } }
variable "broken" { type = unsupported }
variable "bad name" { type = string }
output "missing" {
  type = string
}
output "no_type" { value = "ready" }
variable "bad_default" {
  type = string
  default = {}
}
removed { from = var.old }
locals { value = "one" }
locals {
  value = "two"
  unsupported {}
}
`);
  const actual = await summaries(root);
  for (const summary of [
    'Unsupported block type',
    'Invalid block labels',
    'Invalid component name',
    'Duplicate component declaration',
    'Duplicate provider configuration',
    'Unsupported argument',
    'Duplicate config block',
    'Duplicate provider requirements',
    'Duplicate local value definition',
    'Invalid variable name',
    'Invalid type specification',
    'Invalid default value for input variable',
    'Missing required argument',
    'Invalid \'from\' attribute',
    'Variables not allowed',
    'Function calls not allowed',
    'Unsuitable value type',
  ]) assert.ok(actual.includes(summary), `${summary}: ${JSON.stringify(actual)}`);
});

test('validates missing stack files, references, dependencies, and component inputs', async (t) => {
  const root = fixture(t);
  rmSync(join(root, 'main.tfcomponent.hcl'));
  rmSync(join(root, 'main.tfdeploy.hcl'));
  assert.deepEqual(await summaries(root), [
    'Missing .tfcomponent.hcl or .tfcomponent.json files',
    'Missing .tfdeploy.hcl or .tfdeploy.json files',
  ]);

  write(root, 'main.tfcomponent.hcl', `
locals { present = "value" }
variable "input" { type = string }
component "app" {
  source = "./module"
  depends_on = [component.missing, var.input, local.present]
}
component "other" {
  source = "./module"
  depends_on = component.app
}
component "uses_app" {
  source = "./module"
  depends_on = [component.app]
  inputs = { needed = var.input }
}
component "empty_input" {
  source = "./module"
  inputs = {}
}
component "grouped_dependency" {
  source = "./module"
  depends_on = (component.app)
}
component "invalid_dependency" {
  source = "./module"
  depends_on = [1]
}
output "bad_component" {
  type = string
  value = component.missing.output
}
output "bad_stack" {
  type = string
  value = stack.missing.output
}
output "bad_local" {
  type = string
  value = local.missing
}
output "indexed_local" {
  type = string
  value = local["absent"]
}
output "numeric_local" {
  type = string
  value = local[0]
}
`);
  write(root, 'main.tfdeploy.hcl', 'deployment "dev" { inputs = {} }\n');
  write(root, 'module/main.tf', 'variable "needed" { type = string }\n');
  const actual = await summaries(root);
  for (const summary of [
    'Invalid depends_on target',
    'Reference to undeclared component',
    'Reference to undeclared stack',
    'Reference to undeclared local value',
    'Missing required inputs for component',
  ]) assert.ok(actual.includes(summary), `${summary}: ${JSON.stringify(actual)}`);
});

test('reports version mismatches, inline providers, and stack source cycles', async (t) => {
  const root = fixture(t, 'stack "child" { source = "./child" }\n');
  write(root, '.terraform-version', '1.0.0\n');
  write(root, 'child/main.tfcomponent.hcl', 'stack "root" { source = "../" }\n');
  write(root, 'child/main.tfdeploy.hcl', 'deployment "dev" { inputs = {} }\n');
  const actual = await summaries(root);
  assert.ok(actual.includes('Terraform version mismatch'), JSON.stringify(actual));
  assert.ok(actual.includes('Self-dependent items in configuration'), JSON.stringify(actual));

  const providerRoot = fixture(t, 'component "app" { source = "./module" }\n');
  write(providerRoot, 'module/main.tf', `
provider "example" {}
resource "example_item" "item" { name = "one" }
`);
  const providerDiagnostics = await summaries(providerRoot);
  assert.ok(providerDiagnostics.includes('Inline provider configuration not allowed'), JSON.stringify(providerDiagnostics));
});

test('reuses validated stack interfaces and rejects recursive module sources', async (t) => {
  const root = fixture(t, `
stack "first" { source = "./child" }
stack "second" { source = "./child" }
`);
  write(root, 'child/main.tfcomponent.hcl', `output "value" {
  type = string
  value = "ready"
}
`);
  write(root, 'child/main.tfdeploy.hcl', 'deployment "dev" { inputs = {} }\n');
  assert.deepEqual(await summaries(root), []);

  const cycleRoot = fixture(t, 'component "app" { source = "./module" }\n');
  write(cycleRoot, 'module/main.tf', 'module "again" { source = "./" }\n');
  const diagnostics = await summaries(cycleRoot);
  assert.ok(diagnostics.includes('Failed to load component configuration'), JSON.stringify(diagnostics));
});

test('reports stack configuration and component paths that cannot be read', async (t) => {
  const root = fixture(t);
  rmSync(join(root, 'main.tfcomponent.hcl'));
  symlinkSync('main.tfcomponent.hcl', join(root, 'main.tfcomponent.hcl'));
  const rootDiagnostics = await summaries(root);
  assert.ok(rootDiagnostics.includes('Failed to load stack configuration'), JSON.stringify(rootDiagnostics));

  const componentRoot = fixture(t, 'component "app" { source = "./loop" }\n');
  symlinkSync('loop', join(componentRoot, 'loop'));
  const componentDiagnostics = await summaries(componentRoot);
  assert.ok(componentDiagnostics.includes('Failed to open configuration directory'), JSON.stringify(componentDiagnostics));

  const cycleRoot = fixture(t, 'component "app" { source = "./module" }\n');
  write(cycleRoot, 'module/main.tf', 'module "again" { source = "./" }\n');
  const cycleDiagnostics = await summaries(cycleRoot);
  assert.ok(cycleDiagnostics.includes('Failed to load component configuration'), JSON.stringify(cycleDiagnostics));
});
