import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseHcl } from '../dist/hcl/parser.js';
import { applyConfigurationOverrides, isIgnoredConfigurationFile } from '../dist/config/overrides.js';
import { loadConfiguration } from '../dist/config/loader.js';
import { collectProviderRequirements } from '../dist/providers/schema.js';
import { localStateLocation } from '../dist/state/local-backend.js';

function fixture(t, files) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-overrides-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const filename = join(directory, name);
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, content);
  }
  return directory;
}

function blocks(configuration, type) {
  return configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .filter((item) => item.kind === 'block' && item.type === type);
}

function attribute(block, name) {
  return block.body.items.find((item) => item.kind === 'attribute' && item.name === name)?.value;
}

test('primary files load before ordered native and JSON overrides', async (t) => {
  const directory = fixture(t, {
    'zz-base.tf': 'variable "size" {\n type = number\n default = 1\n}\n'
      + 'locals {\n chosen = var.size\n unchanged = "keep"\n}\n'
      + 'output "result" { value = local.chosen }\n',
    'a_override.tf': 'variable "size" { default = 2 }\n',
    'override.tf': 'variable "size" { default = 3 }\n',
    'z_override.tf.json': JSON.stringify({
      variable: { size: { default: 4 } },
      locals: { chosen: '${var.size * 2}' },
    }),
    '.hidden.tf': 'this is not valid HCL',
  });
  const configuration = await loadConfiguration(directory);
  assert.deepEqual(configuration.diagnostics, []);
  const variables = blocks(configuration, 'variable');
  assert.equal(variables.length, 1);
  assert.equal(attribute(variables[0], 'default').value, '4');
  const local = blocks(configuration, 'locals')[0];
  assert.equal(attribute(local, 'unchanged').value, 'keep');
  assert.equal(attribute(local, 'chosen').range.filename, 'z_override.tf.json');

  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'apply', '-auto-approve'], {
    cwd: directory, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.outputs.result.value, 8);
});

test('resource overrides retain lifecycle settings and replace provisioner blocks', async (t) => {
  const directory = fixture(t, {
    'main.tf': 'resource "terraform_data" "example" {\n'
      + '  input = "base"\n'
      + '  lifecycle {\n    prevent_destroy = true\n'
      + '    precondition {\n      condition = var.allowed\n      error_message = "Denied."\n    }\n  }\n'
      + '  provisioner "local-exec" { command = "first" }\n'
      + '  provisioner "local-exec" { command = "second" }\n}\n',
    'override.tf': 'resource "terraform_data" "example" {\n'
      + '  input = "updated"\n  lifecycle { prevent_destroy = false }\n'
      + '  provisioner "local-exec" { command = "replacement" }\n}\n',
  });
  const configuration = await loadConfiguration(directory);
  assert.deepEqual(configuration.diagnostics, []);
  const resource = blocks(configuration, 'resource')[0];
  assert.equal(attribute(resource, 'input').value, 'updated');
  const lifecycle = resource.body.items.find((item) => item.kind === 'block' && item.type === 'lifecycle');
  assert.equal(attribute(lifecycle, 'prevent_destroy').value, false);
  assert.equal(lifecycle.body.items.filter((item) => item.kind === 'block' && item.type === 'precondition').length, 1);
  const provisioners = resource.body.items.filter((item) => item.kind === 'block' && item.type === 'provisioner');
  assert.equal(provisioners.length, 1);
  assert.equal(attribute(provisioners[0], 'command').value, 'replacement');
});

test('provider aliases and required provider entries merge independently', async (t) => {
  const directory = fixture(t, {
    'main.tf': 'terraform {\n  required_providers {\n'
      + '    aws = { source = "hashicorp/aws", version = ">= 5" }\n'
      + '    random = { source = "hashicorp/random", version = ">= 3" }\n  }\n}\n'
      + 'provider "aws" { region = "east" }\n'
      + 'provider "aws" {\n alias = "west"\n region = "west"\n}\n',
    'override.tf.json': JSON.stringify({
      terraform: { required_providers: { aws: { source: 'hashicorp/aws', version: '>= 6' } } },
      provider: { aws: [{ alias: 'west', region: 'new-west' }, { region: 'new-east' }] },
    }),
  });
  const configuration = await loadConfiguration(directory);
  assert.deepEqual(configuration.diagnostics, []);
  const requirements = collectProviderRequirements(configuration);
  assert.equal(requirements.find((item) => item.localName === 'aws').constraints, '>= 6');
  assert.equal(requirements.find((item) => item.localName === 'random').constraints, '>= 3');
  const providers = blocks(configuration, 'provider');
  assert.equal(providers.length, 2);
  assert.equal(attribute(providers.find((item) => !attribute(item, 'alias')), 'region').value, 'new-east');
  assert.equal(attribute(providers.find((item) => attribute(item, 'alias')?.value === 'west'), 'region').value, 'new-west');
});

test('a backend override replaces JSON backend settings', async (t) => {
  const directory = fixture(t, {
    'main.tf.json': JSON.stringify({ terraform: { backend: { local: { path: 'old.tfstate', workspace_dir: 'old-workspaces' } } } }),
    'override.tf': 'terraform {\n  backend "local" { path = "new.tfstate" }\n}\n',
  });
  const configuration = await loadConfiguration(directory);
  assert.deepEqual(configuration.diagnostics, []);
  const location = localStateLocation(directory, configuration, 'default');
  assert.equal(location.filename, join(directory, 'new.tfstate'));
});

test('missing bases and forbidden overrides report source locations', async (t) => {
  const directory = fixture(t, {
    'main.tf': 'resource "terraform_data" "example" { input = "base" }\n',
    'override.tf': 'variable "missing" { default = "value" }\n'
      + 'locals { missing = "value" }\n'
      + 'resource "terraform_data" "example" { depends_on = [terraform_data.other] }\n'
      + 'moved {\n  from = terraform_data.old\n  to = terraform_data.example\n}\n'
      + 'import {\n  to = terraform_data.example\n  id = "id"\n}\n',
  });
  const configuration = await loadConfiguration(directory);
  assert.equal(configuration.diagnostics.length, 5);
  assert.ok(configuration.diagnostics.every((item) => item.range?.filename === 'override.tf'));
  assert.ok(configuration.diagnostics.some((item) => item.summary === 'Unsupported override'));
  assert.equal(attribute(blocks(configuration, 'resource')[0], 'depends_on'), undefined);
});

test('overridden variable defaults are checked against the merged type', async (t) => {
  const directory = fixture(t, {
    'main.tf': 'variable "size" { type = number\n default = 2 }\n',
    'override.tf': 'variable "size" { default = "invalid" }\n',
  });
  const configuration = await loadConfiguration(directory);
  assert.ok(configuration.diagnostics.some((item) => item.summary === 'Invalid default value for variable'));
});

test('symlinked configuration files are loaded', async (t) => {
  const directory = fixture(t, { 'source.txt': 'variable "linked" { default = "value" }\n' });
  symlinkSync(join(directory, 'source.txt'), join(directory, 'linked.tf'));
  const configuration = await loadConfiguration(directory);
  assert.deepEqual(configuration.diagnostics, []);
  assert.equal(blocks(configuration, 'variable')[0].labels[0], 'linked');
});

test('override files retain primary ephemeral resources and checks', async (t) => {
  const directory = fixture(t, {
    'main.tf': 'variable "ok" { default = true }\n'
      + 'ephemeral "example_token" "current" { value = "primary" }\n'
      + 'check "health" {\n assert {\n condition = var.ok\n error_message = "Primary."\n }\n}\n',
    'override.tf': 'ephemeral "example_token" "current" { value = "override" }\n'
      + 'check "health" {\n assert {\n condition = !var.ok\n error_message = "Override."\n }\n}\n'
      + 'removed { from = example_item.old }\n',
  });
  const configuration = await loadConfiguration(directory);
  assert.deepEqual(configuration.diagnostics, []);
  assert.equal(attribute(blocks(configuration, 'ephemeral')[0], 'value').value, 'primary');
  assert.equal(blocks(configuration, 'check').length, 1);
  assert.equal(blocks(configuration, 'removed').length, 0);
});

test('reports malformed override items and duplicate storage settings', () => {
  const primary = parseHcl('resource "terraform_data" "item" { input = "ready" }\n', 'main.tf');
  const override = parseHcl(`orphan = true
locals {
  invalid {}
}
resource "example_item" {}
provider "example" {
  token = "new"
}
terraform {
  backend "local" {
    path = "state.tfstate"
  }
  cloud {
    organization = "example"
  }
  required_providers = "invalid"
}
`, 'override.tf');
  const result = applyConfigurationOverrides([
    { filename: 'main.tf', format: 'hcl', parseResult: primary, diagnostics: primary.diagnostics },
    { filename: 'override.tf', format: 'hcl', parseResult: override, diagnostics: override.diagnostics },
  ]);

  assert.deepEqual(result.diagnostics.map((item) => item.summary), [
    'Unexpected argument in override file',
    'Invalid local value definition',
    'Invalid override block',
    'Duplicate backend configuration',
  ]);
  const merged = result.files.find((file) => file.filename === 'override.tf').parseResult.body.items;
  assert.ok(merged.some((item) => item.kind === 'block' && item.type === 'provider' && item.labels[0] === 'example'));
});

test('merges only named required-provider keys from grouped HCL expressions', () => {
  const override = parseHcl(`terraform {
  required_providers = {
    (example) = { source = "registry.terraform.io/example/example" }
    1 = { source = "registry.terraform.io/example/ignored" }
  }
}
`, 'override.tf');
  assert.deepEqual(override.diagnostics, []);
  const result = applyConfigurationOverrides([{
    filename: 'override.tf', format: 'hcl', parseResult: override, diagnostics: [],
  }]);
  assert.deepEqual(result.diagnostics, []);
  const terraform = result.files[0].parseResult.body.items.find((item) => item.kind === 'block' && item.type === 'terraform');
  const providers = terraform.body.items.find((item) => item.kind === 'block' && item.type === 'required_providers');
  assert.deepEqual(providers.body.items.map((item) => item.name), ['example']);
});

test('covers ignored names, incomplete override files, and supported nested overrides', () => {
  assert.equal(isIgnoredConfigurationFile('#temporary#'), true);
  assert.equal(isIgnoredConfigurationFile('notes~'), true);
  assert.equal(isIgnoredConfigurationFile('main.tf'), false);

  const primary = parseHcl(`orphan = true
variable "size" {
  type = number
  validation {
    condition = true
    error_message = "Primary validation."
  }
}
output "result" {
  value = "ready"
  precondition {
    condition = true
    error_message = "Primary output condition."
  }
}
resource "terraform_data" "item" { input = "base" }
data "example_lookup" "item" { name = "base" }
`, 'main.tf');
  const override = parseHcl(`variable "size" {
  validation {
    condition = false
    error_message = "Override validation."
  }
}
output "result" {
  precondition {
    condition = false
    error_message = "Override output condition."
  }
}
resource "terraform_data" "item" {
  lifecycle {
    prevent_destroy = true
    action_trigger {}
  }
}
data "example_lookup" "item" {
  lifecycle { prevent_destroy = true }
}
provider "example" { alias = var.alias }
`, 'override.tf');
  assert.deepEqual(primary.diagnostics, []);
  assert.deepEqual(override.diagnostics, []);

  const incompleteOverride = { filename: 'empty_override.tf', format: 'hcl' };
  const result = applyConfigurationOverrides([
    { filename: 'main.tf', format: 'hcl', parseResult: primary, diagnostics: [] },
    { filename: 'override.tf', format: 'hcl', parseResult: override, diagnostics: [] },
    incompleteOverride,
  ]);
  assert.equal(result.diagnostics.length, 1);
  assert.match(result.diagnostics[0].summary, /Invalid override block/u);
  const resource = result.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .find((item) => item.kind === 'block' && item.type === 'resource');
  assert.ok(resource.body.items.some((item) => item.kind === 'block' && item.type === 'lifecycle'));
});
