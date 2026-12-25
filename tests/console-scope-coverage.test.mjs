import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { parseHcl } from '../dist/hcl/parser.js';
import { buildConsoleStateScopes } from '../dist/operations/console-scope.js';
import { parseStateFile } from '../dist/state/statefile.js';

test('reconstructs console scopes for absent, indexed, and module resources', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-console-scope-'));
  const childDirectory = join(directory, 'child');
  mkdirSync(childDirectory);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), `
resource "terraform_data" "single" { input = "configured" }
resource "terraform_data" "counted" {
  count = 2
  input = "item-${'${count.index}'}"
}
resource "terraform_data" "deposed" { input = "not-current" }
resource "terraform_data" "empty" { count = 0 input = "unused" }
resource "terraform_data" "numeric_inferred" {}
resource "terraform_data" "string_inferred" {}
resource "terraform_data" "unsafe_index" {}
data "terraform_remote_state" "saved" { backend = "local" config = {} }
module "child" {
  source = "./child"
  for_each = { east = "one", west = "two" }
  name = each.value
}
`);
  writeFileSync(join(childDirectory, 'main.tf'), `
variable "name" { type = string }
resource "terraform_data" "item" { input = var.name }
output "label" { value = var.name }
`);
  const rootConfiguration = await loadConfiguration(directory);
  const childConfiguration = await loadConfiguration(childDirectory);
  const callBlock = rootConfiguration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .find((item) => item.kind === 'block' && item.type === 'module');
  assert.ok(callBlock);
  const child = {
    address: 'module.child', name: 'child', source: './child', callBlock,
    directory: childDirectory, configuration: childConfiguration, children: [],
  };
  const ignoredChild = {
    address: 'module.unused', name: 'unused', source: './unused',
    directory, configuration: { directory, files: [], diagnostics: [] }, children: [],
  };
  const root = {
    address: '', name: 'root', source: '', directory, configuration: rootConfiguration,
    children: [child, ignoredChild],
  };
  const parsedState = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: 'console-scope',
    outputs: {},
    resources: [
      {
        mode: 'managed', type: 'terraform_data', name: 'single',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{ schema_version: 0, attributes: { id: 'saved', input: 'saved', output: 'saved' }, dependencies: [] }],
      },
      {
        mode: 'managed', type: 'terraform_data', name: 'counted', each: 'list',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [
          { schema_version: 0, index_key: 0, attributes: { id: 'first', input: 'first', output: 'first' }, dependencies: [] },
          { schema_version: 0, index_key: 1, attributes: { id: 'second', input: 'second', output: 'second' }, dependencies: [] },
        ],
      },
      {
        mode: 'managed', type: 'terraform_data', name: 'deposed',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{ schema_version: 0, deposed: 'old', attributes: { id: 'old', input: 'old', output: 'old' }, dependencies: [] }],
      },
      {
        mode: 'managed', type: 'terraform_data', name: 'numeric_inferred',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{ schema_version: 0, index_key: 2, attributes: { id: 'two', input: 'two', output: 'two' }, dependencies: [] }],
      },
      {
        mode: 'managed', type: 'terraform_data', name: 'string_inferred',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{ schema_version: 0, index_key: 'east', attributes: { id: 'east', input: 'east', output: 'east' }, dependencies: [] }],
      },
      {
        mode: 'managed', type: 'terraform_data', name: 'unsafe_index',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{ schema_version: 0, index_key: 9007199254740992, attributes: { id: 'unsafe', input: 'unsafe', output: 'unsafe' }, dependencies: [] }],
      },
      {
        mode: 'data', type: 'terraform_remote_state', name: 'saved',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{ schema_version: 0, attributes: {
          backend: 'local', config: {}, defaults: null, outputs: { name: 'remote' }, workspace: 'default',
        }, dependencies: [] }],
      },
    ],
  }));
  assert.deepEqual(parsedState.diagnostics, []);
  assert.ok(parsedState.state);

  const scopes = await buildConsoleStateScopes({
    directory,
    workspace: 'default',
    installation: { root, configurations: [rootConfiguration, childConfiguration] },
    state: parsedState.state,
    variables: new Map(),
  });
  const rootScope = scopes.get('');
  assert.ok(rootScope);
  assert.equal(rootScope.terraform_data.value.get('single').value.get('output').value, 'saved');
  assert.equal(rootScope.terraform_data.value.get('counted').type.kind, 'tuple');
  assert.equal(rootScope.terraform_data.value.get('deposed').value.get('output').state, 'unknown');
  assert.equal(rootScope.terraform_data.value.get('empty').state, 'unknown');
  assert.equal(rootScope.terraform_data.value.get('numeric_inferred').type.kind, 'tuple');
  assert.equal(rootScope.terraform_data.value.get('string_inferred').type.kind, 'object');
  assert.equal(rootScope.terraform_data.value.get('unsafe_index').type.kind, 'object');
  assert.equal(rootScope.data.value.get('terraform_remote_state').value.get('saved').value.get('workspace').value, 'default');
  assert.equal(rootScope.module.value.get('child').type.kind, 'object');
  assert.equal(scopes.has('module.unused'), false);
  assert.equal(scopes.get('module.child["west"]').terraform_data.value.get('item').value.get('input').state, 'unknown');
});

test('loads provider schemas and skips malformed or uninstalled resource declarations', { skip: process.platform === 'win32' }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-console-provider-scope-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const os = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const providerDirectory = join(directory, '.terraform', 'providers', 'registry.terraform.io', 'example', 'example', '0.1.0', `${os}_${architecture}`);
  mkdirSync(providerDirectory, { recursive: true });
  const provider = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));
  const quote = (value) => value.replaceAll("'", "'\\''");
  writeFileSync(join(providerDirectory, `terraform-provider-example_v0.1.0${os === 'windows' ? '.exe' : ''}`),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(provider)}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(directory, '.terraform.lock.hcl'), [
    'provider "registry.terraform.io/example/example" {',
    '  version = "0.1.0"',
    '}',
  ].join('\n'));
  lockProviderFixture(directory);
  writeFileSync(join(directory, 'main.tf'), [
    'terraform {',
    '  required_providers { example = { source = "example/example" version = "0.1.0" } }',
    '}',
    'resource "example_item" "item" { name = "one" }',
    'data "example_lookup" "item" { name = "one" }',
  ].join('\n'));
  const loaded = await loadConfiguration(directory);
  const malformed = parseHcl('resource "terraform_data" {}', 'generated.tf');
  assert.deepEqual(malformed.diagnostics, []);
  const configuration = {
    ...loaded,
    files: [...loaded.files,
      { filename: 'generated.tf', format: 'hcl', parseResult: malformed, diagnostics: [] },
      { filename: 'missing-parse-result.tf', format: 'hcl', diagnostics: [] },
    ],
  };
  const root = { address: '', name: 'root', source: '', directory, configuration, children: [] };
  const parsedState = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: 'console-provider-scope',
    outputs: {},
    resources: [{
      mode: 'managed', type: 'example_item', name: 'saved',
      provider: 'provider["registry.terraform.io/example/example"]',
      instances: [{ schema_version: 0, attributes: {}, dependencies: [] }],
    }],
  }));
  assert.deepEqual(parsedState.diagnostics, []);
  assert.ok(parsedState.state);
  const scopes = await buildConsoleStateScopes({
    directory,
    workspace: 'default',
    installation: { root, configurations: [configuration] },
    state: parsedState.state,
    variables: new Map(),
  });
  const scope = scopes.get('');
  assert.ok(scope);
  assert.equal(scope.example_item.value.get('item').value.get('id').state, 'unknown');
  assert.equal(scope.data.value.get('example_lookup').value.get('item').value.get('id').state, 'unknown');

  const missing = parseHcl('resource "uninstalled_item" "item" {}', 'uninstalled.tf');
  const missingConfiguration = {
    ...configuration,
    files: [...configuration.files, { filename: 'uninstalled.tf', format: 'hcl', parseResult: missing, diagnostics: [] }],
  };
  await assert.rejects(buildConsoleStateScopes({
    directory,
    workspace: 'default',
    installation: { root: { ...root, configuration: missingConfiguration }, configurations: [missingConfiguration] },
    state: parsedState.state,
    variables: new Map(),
  }), /must be installed to evaluate this configuration/u);
});
