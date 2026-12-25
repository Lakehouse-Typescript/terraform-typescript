import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { parseHcl } from '../dist/hcl/parser.js';
import {
  configurationFileSourceMap,
  providerDiagnostics,
  validateInstalledProviderConfiguration,
} from '../dist/commands/provider-validation.js';

const identityProvider = new URL('./fixtures/identity-provider.mjs', import.meta.url);

function fixture(t, source) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-validation-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), source);
  return directory;
}

async function buildModuleTree(directory) {
  const configuration = await loadConfiguration(directory, { includeSource: true });
  const root = {
    address: '',
    name: '',
    source: '',
    directory,
    configuration,
    children: [],
  };
  return { configuration, moduleTree: { root, configurations: [configuration] } };
}

test('normalizes provider diagnostics and maps attribute ranges to module source', () => {
  const parsed = parseHcl('resource "example_item" "item" {\n  name = "value"\n}\n', 'main.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const block = parsed.body.items[0];
  const module = { directory: '/tmp/provider-validation-module' };

  assert.deepEqual(providerDiagnostics(undefined, 'example/example'), []);
  const diagnostics = providerDiagnostics([
    null,
    { severity: 2, summary: 'Warning', detail: 'Review this field', attribute: { steps: [{ attribute_name: 'name' }] } },
    { severity: 'WARNING', summary: 'Second warning', detail: '' },
    { severity: 'unknown', attribute: [{ attribute_name: 'name' }] },
    7,
  ], 'example/example', block, module);
  assert.equal(diagnostics.length, 5);
  assert.deepEqual(diagnostics[0], {
    severity: 'error',
    summary: 'Provider "example/example" returned an invalid diagnostic.',
  });
  assert.equal(diagnostics[1].severity, 'warning');
  assert.equal(diagnostics[1].range.filename, '/tmp/provider-validation-module/main.tf');
  assert.equal(diagnostics[1].range.start.line, 2);
  assert.equal(diagnostics[2].summary, 'Second warning');
  assert.equal(diagnostics[2].detail, undefined);
  assert.equal(diagnostics[3].summary, 'Provider diagnostic');
  assert.equal(diagnostics[3].severity, 'error');
  assert.equal(diagnostics[4].summary, 'Provider "example/example" returned an invalid diagnostic.');

  const fallback = providerDiagnostics([{
    severity: 3,
    summary: 4,
    detail: '',
    attribute: { steps: [{ attributeName: 'name' }] },
  }], 'example/example', block, module);
  assert.equal(fallback[0].severity, 'error');
  assert.equal(fallback[0].summary, 'Provider diagnostic');
  assert.equal(fallback[0].detail, undefined);
  assert.equal(fallback[0].range.start.line, 2);
  assert.equal(providerDiagnostics([{ severity: 2, summary: 'Without source map' }], 'example/example', block)[0].range, undefined);
});

test('collects source text for configuration files that provide it', (t) => {
  const directory = fixture(t, 'terraform { required_version = ">= 1.0.0" }\n');
  const source = 'terraform { required_version = ">= 1.0.0" }\n';
  const configuration = {
    directory,
    files: [
      { filename: 'main.tf', format: 'hcl', source, diagnostics: [] },
      { filename: 'generated.tf', format: 'hcl', diagnostics: [] },
    ],
    diagnostics: [],
  };
  assert.deepEqual([...configurationFileSourceMap(configuration)], [[join(directory, 'main.tf'), source]]);
});

test('validates built-in blocks and reports missing provider installations', async (t) => {
  const directory = fixture(t, `
provider "missing" { alias = var.provider_alias }
resource "terraform_data" "valid" { input = "ready" }
resource "missing_item" "item" { name = "value" }
data "missing_lookup" "lookup" {}
ephemeral "missing_token" "token" {}
action "missing_record" "record" {
  config {}
}
list "missing_list" "items" {
  config {}
}
data "terraform_remote_state" "bad" {
  backend = "unsupported"
}
output "bad" {
  value = "ready"
  precondition {
    condition = false
    error_message = ""
  }
}
`);
  const { configuration, moduleTree } = await buildModuleTree(directory);
  assert.deepEqual(configuration.diagnostics, []);
  const result = await validateInstalledProviderConfiguration(configuration, directory, { moduleTree });
  const messages = result.diagnostics.map((diagnostic) => `${diagnostic.summary} ${diagnostic.detail ?? ''}`);
  assert(messages.some((message) => message.includes('Provider alias must be a string literal')));
  assert(messages.some((message) => message.includes('no installed executable')));
  assert(messages.some((message) => message.includes('A list block requires a provider reference')));
  assert(messages.some((message) => message.includes('does not define') || message.includes('Could not load provider')));
  assert(messages.some((message) => message.includes('Invalid precondition expression')));
  assert(result.diagnostics.every((diagnostic) => diagnostic.severity === 'error'));
  assert.equal(result.sources.get(join(directory, 'main.tf'))?.includes('missing_item'), true);
});

test('reports module installation and provider lockfile failures', async (t) => {
  const moduleDirectory = fixture(t, 'module "child" { source = "./child" }\n');
  const moduleConfiguration = await loadConfiguration(moduleDirectory);
  const moduleResult = await validateInstalledProviderConfiguration(moduleConfiguration, moduleDirectory);
  assert(moduleResult.diagnostics[0]?.summary.includes('Module "child" is not installed'));

  const lockedDirectory = fixture(t, 'resource "terraform_data" "item" { input = "ready" }\n');
  const { configuration, moduleTree } = await buildModuleTree(lockedDirectory);
  writeFileSync(join(lockedDirectory, '.terraform.lock.hcl'), 'provider {\n');
  const lockResult = await validateInstalledProviderConfiguration(configuration, lockedDirectory, { moduleTree });
  assert.equal(lockResult.diagnostics[0]?.summary, 'Could not read provider selections');
  assert(lockResult.diagnostics[0]?.detail?.includes('Could not parse .terraform.lock.hcl'));
});

test('skips implicit provider configuration validation and walks dynamic block expressions', async (t) => {
  const directory = fixture(t, `terraform {
  required_providers { example = { source = "example/example" } }
}
variable "seed" { type = string }
module "child" { source = "./child" }
resource "example_item" "item" {
  dynamic "nested" {
    for_each = []
    iterator = entry
    content {
      name = entry.value
    }
  }
}
`);
  const { configuration, moduleTree } = await buildModuleTree(directory);
  const result = await validateInstalledProviderConfiguration(configuration, directory, {
    moduleTree,
    skipImplicitProviderConfigurations: true,
  });
  assert(result.diagnostics.some((diagnostic) => diagnostic.summary.includes('Could not load provider')));
  assert.equal(result.diagnostics.some((diagnostic) => diagnostic.summary.includes('Provider configuration validation failed')), false);
});

test('includes source text and reports ambiguous implicit provider matches', async (t) => {
  const source = `terraform {
  required_providers {
    example = { source = "org/example" }
    alternate = { source = "other/example" }
  }
}
provider "example" { alias = "west" }
resource "example_item" "item" { name = "value" }
`;
  const directory = fixture(t, source);
  const configuration = await loadConfiguration(directory, { includeSource: true });
  const result = await validateInstalledProviderConfiguration(configuration, directory, { includeSource: true });
  assert.equal(result.sources.get(join(directory, 'main.tf')), source);
  assert(result.diagnostics.some((diagnostic) => diagnostic.summary.includes('matches more than one provider source')));
  assert(result.diagnostics.some((diagnostic) => diagnostic.summary.includes('Could not load provider')));
});

test('evaluates provider function expressions while validating configuration', async (t) => {
  const directory = fixture(t, 'output "encoded" { value = provider::missing::not_found("value") }\n');
  const { configuration, moduleTree } = await buildModuleTree(directory);
  const result = await validateInstalledProviderConfiguration(configuration, directory, { moduleTree });
  assert(result.diagnostics.some((diagnostic) => diagnostic.summary === 'Invalid provider function call'));
});

test('validates provider, resource, and data configurations against an installed schema', {
  skip: process.platform === 'win32',
}, async (t) => {
  const directory = fixture(t, `
terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
provider "example" { unsupported = "value" }
provider {}
resource "example_item" "item" { name = "value" }
data "example_lookup" "lookup" { name = "lookup" }
resource "example_item" "missing_name" {}
resource "example_item" "missing_alias" {
  provider = example.unavailable
  name = "value"
}
resource "example_item" "invalid_provider" {
  provider = "not-a-reference"
  name = "value"
}
resource "terraform_data" "triggered" {
  input = "value"
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.example_record.missing]
    }
  }
}
resource "example_missing" "missing" {}
resource "terraform_data" "invalid" { unsupported = "value" }
resource {}
data {}
ephemeral "example_token" "token" {}
action "example_record" "record" {
  config {}
}
list "example_list" "no_provider" {
  config {}
}
list "example_list" "items" {
  provider = example
  config {}
}
check "lookups" {
  data "example_lookup" "check" { name = "check" }
  assert {
    condition = true
    error_message = "failed"
  }
}
`);
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const operatingSystem = platform() === 'win32' ? 'windows' : platform();
  const executableDirectory = join(directory, '.terraform', 'providers', 'registry.terraform.io', 'example', 'example',
    '0.1.0', `${operatingSystem}_${architecture}`);
  mkdirSync(executableDirectory, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  writeFileSync(join(executableDirectory, `terraform-provider-example_v0.1.0`),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(fileURLToPath(identityProvider))}' "$@"\n`, { mode: 0o755 });
  lockProviderFixture(directory);
  const configuration = await loadConfiguration(directory);
  const result = await validateInstalledProviderConfiguration(configuration, directory);
  const diagnostics = result.diagnostics.map((diagnostic) => diagnostic.summary);
  assert(diagnostics.some((summary) => summary.includes('does not define resource')));
  assert(diagnostics.some((summary) => summary.includes('does not define ephemeral resource')));
  assert(diagnostics.some((summary) => summary.includes('does not define action')));
  assert(diagnostics.some((summary) => summary.includes('does not define list resource')));
  assert(diagnostics.some((summary) => summary.includes('missing_alias')) ||
    result.diagnostics.some((diagnostic) => diagnostic.summary.includes('not declared')));
  assert(diagnostics.some((summary) => summary.includes('requires a provider reference')));
  assert(diagnostics.some((summary) => summary.includes('must be a provider reference')));
  assert(diagnostics.some((summary) => summary.includes('not supported for terraform_data')));
  assert(diagnostics.some((summary) => summary.includes('not declared')));
  assert(diagnostics.some((summary) => summary.includes('requires a provider type label')));
  assert(diagnostics.some((summary) => summary.includes('requires a type and name label')));
  assert(diagnostics.some((summary) => summary.includes('name')));
  assert(diagnostics.some((summary) => summary.includes('Provider configuration validation failed')));
  assert.equal(result.diagnostics.every((diagnostic) => diagnostic.range?.filename.startsWith(directory)), true);

  const previousWarning = process.env.TF_IDENTITY_FIXTURE_SCHEMA_WARNING;
  process.env.TF_IDENTITY_FIXTURE_SCHEMA_WARNING = '1';
  try {
    const warning = await validateInstalledProviderConfiguration(configuration, directory);
    assert(warning.diagnostics.some((diagnostic) => diagnostic.severity === 'warning'));
  } finally {
    if (previousWarning === undefined) delete process.env.TF_IDENTITY_FIXTURE_SCHEMA_WARNING;
    else process.env.TF_IDENTITY_FIXTURE_SCHEMA_WARNING = previousWarning;
  }

  const previousError = process.env.TF_IDENTITY_FIXTURE_SCHEMA_ERROR;
  process.env.TF_IDENTITY_FIXTURE_SCHEMA_ERROR = '1';
  try {
    const schemaError = await validateInstalledProviderConfiguration(configuration, directory);
    assert(schemaError.diagnostics.some((diagnostic) => diagnostic.severity === 'error'));
  } finally {
    if (previousError === undefined) delete process.env.TF_IDENTITY_FIXTURE_SCHEMA_ERROR;
    else process.env.TF_IDENTITY_FIXTURE_SCHEMA_ERROR = previousError;
  }
});

