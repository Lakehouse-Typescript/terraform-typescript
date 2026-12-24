import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { arch, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseHcl } from '../dist/hcl/parser.js';
import { runResourceQueries } from '../dist/operations/query.js';
import { stringType, unknownValue } from '../dist/runtime/value.js';
import { lockProviderFixture } from './fixtures/provider-lock.mjs';

const providerFixture = fileURLToPath(new URL('./fixtures/query-provider.mjs', import.meta.url));

function queryProject(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-query-unit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const platform = `${process.platform}_${arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch()}`;
  const providerDirectory = join(directory, '.terraform/providers/registry.terraform.io/example/example/0.1.0', platform);
  mkdirSync(providerDirectory, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  const executable = join(providerDirectory, `terraform-provider-example_v0.1.0${process.platform === 'win32' ? '.exe' : ''}`);
  writeFileSync(executable,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${providerFixture}" %*\r\n`
      : `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(providerFixture)}' "$@"\n`,
    { mode: 0o755 });
  chmodSync(executable, 0o755);
  writeFileSync(join(directory, '.terraform.lock.hcl'), `provider "registry.terraform.io/example/example" {\n  version = "0.1.0"\n}\n`);
  lockProviderFixture(directory);
  const main = `terraform {
  required_providers {
    example = { source = "example/example" }
  }
}
provider "example" { region = "west" }
provider "example" {
  alias = "other"
  region = "east"
}
`;
  return {
    directory,
    options(query, overrides = {}) {
      const { main: mainSource = main, ...optionOverrides } = overrides;
      const sources = [mainSource, query];
      const files = sources.map((source, index) => {
        const filename = index === 0 ? 'main.tf' : 'find.tfquery.hcl';
        const parseResult = parseHcl(source, filename);
        assert.deepEqual(parseResult.diagnostics, []);
        return { filename, format: 'hcl', diagnostics: [], parseResult };
      });
      return {
        configuration: { directory, files, diagnostics: [] },
        directory,
        workspace: 'default',
        variables: new Map(),
        cliVariableNames: new Set(),
        generateConfig: false,
        ...optionOverrides,
      };
    },
  };
}

function setFixtureEnvironment(t, name, value) {
  const previous = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

test('runs list queries directly across map, count, empty, warning, callback, and generated-config paths',
  { skip: process.platform === 'win32' }, async (t) => {
    const project = queryProject(t);
    const oldGenerate = process.env.TF_QUERY_FIXTURE_GENERATE_CONFIG;
    process.env.TF_QUERY_FIXTURE_GENERATE_CONFIG = '1';
    t.after(() => {
      if (oldGenerate === undefined) delete process.env.TF_QUERY_FIXTURE_GENERATE_CONFIG;
      else process.env.TF_QUERY_FIXTURE_GENERATE_CONFIG = oldGenerate;
    });

    const starts = [];
    const found = [];
    const completes = [];
    const warnings = [];
    const results = await runResourceQueries(project.options(`list "example_item" "mapped" {
  provider = example
  for_each = { west = "alpha", east = "beta" }
  limit = 1
  config { filter = each.value }
}
list "example_item" "warning" {
  provider = example
  count = 2
  config { filter = "warn-no-identity" }
}
list "example_item" "empty" {
  provider = example
  count = 0
}
list "example_item" "none" {
  provider = example
  for_each = {}
}
`, {
      generateConfig: true,
      callbacks: {
        start: (query) => starts.push(query),
        result: (result) => found.push(result.address),
        complete: (query, found) => completes.push([query.address, found.length]),
        warning: (summary, detail) => warnings.push([summary, detail]),
      },
    }));

    assert.equal(results.length, 2);
    assert.deepEqual(results.map((result) => result.address), [
      'list.example_item.mapped["east"]', 'list.example_item.mapped["west"]',
    ]);
    assert.ok(results.every((result) => result.config?.includes('resource "example_item"')));
    assert.ok(results.every((result) => result.importConfig?.includes('identity =')));
    assert.deepEqual(starts.map((query) => [query.address, query.config.state]), [
      ['list.example_item.mapped["east"]', 'known'], ['list.example_item.mapped["west"]', 'known'],
      ['list.example_item.warning[0]', 'known'], ['list.example_item.warning[1]', 'known'],
    ]);
    assert.deepEqual(completes, [
      ['list.example_item.mapped["east"]', 1], ['list.example_item.mapped["west"]', 1],
      ['list.example_item.warning[0]', 0], ['list.example_item.warning[1]', 0],
    ]);
    assert.deepEqual(found, results.map((result) => result.address));
    assert.deepEqual(warnings, [
      ['No identity available', 'The warning was retained.'],
      ['No identity available', 'The warning was retained.'],
    ]);
  });

test('rejects missing provider aliases, unknown query configuration, and undeclared list references',
  { skip: process.platform === 'win32' }, async (t) => {
    const project = queryProject(t);
    await assert.rejects(runResourceQueries(project.options(`list "example_item" "items" {
  provider = example.missing
}
`)), /Provider configuration "example.missing" is not declared/u);
    await assert.rejects(runResourceQueries(project.options(`list "example_item" "items" {
  provider = absent
}
`)), /requires an installed executable/u);

    const unknownVariable = project.options(`variable "filter" {}
list "example_item" "items" {
  provider = example
  config { filter = var.filter }
}
`, { variables: new Map([['filter', unknownValue(stringType)]]) });
    await assert.rejects(runResourceQueries(unknownVariable), /Query configuration must be known/u);

    await assert.rejects(runResourceQueries(project.options(`list "example_item" "items" {
  provider = example
  config { filter = list.example_item.missing.data[0].identity.id }
}
`)), /List "example_item.missing" is not declared/u);
  });

test('infers a query provider source when configuration has no provider requirement',
  { skip: process.platform === 'win32' }, async (t) => {
    const project = queryProject(t);
    await assert.rejects(runResourceQueries(project.options(`list "example_item" "items" {
  provider = example
}
`, { main: '' })), /requires an installed executable/u);

    const results = await runResourceQueries(project.options(`list "example_item" "items" {
  provider = example
  limit = 1
}
`, { main: `terraform {
  required_providers {
    example = { source = "example/example" }
  }
}
` }));
    assert.equal(results[0]?.resourceType, 'example_item');
  });

test('plans query infrastructure dependencies once and resolves them through locals',
  { skip: process.platform === 'win32' }, async (t) => {
    const project = queryProject(t);
    const plannedReads = [];
    const results = await runResourceQueries(project.options(`list "example_item" "via_local" {
  provider = example
  limit = 1
  config { filter = local.source }
}
list "example_item" "direct" {
  provider = example
  limit = 1
  config { filter = terraform_data.consumer.input }
}
list "example_item" "local_again" {
  provider = example
  limit = 1
  config { filter = local.source }
}
`, {
      main: `terraform {
  required_providers {
    example = { source = "example/example" }
  }
}
resource "terraform_data" "source" { input = "from-resource" }
resource "terraform_data" "consumer" {
  input = local.source
  triggers_replace = [list.example_item.via_local.data[0].identity.id, terraform_data.source.id]
}
locals { source = terraform_data.source.input }
provider "example" { region = terraform_data.source.input }
`,
      callbacks: { dataRead: (event) => plannedReads.push(event) },
    }));
    assert.deepEqual(results.map((result) => result.identity.value.get('id').value), [
      'from-resource-0', 'from-resource-0', 'from-resource-0',
    ]);
    assert.deepEqual(plannedReads, []);
  });

test('resolves a later list once when an earlier list depends on it',
  { skip: process.platform === 'win32' }, async (t) => {
    const project = queryProject(t);
    const results = await runResourceQueries(project.options(`list "example_item" "first" {
  provider = example
  limit = 1
  config { filter = list.example_item.second.data[0].identity.id }
}
list "example_item" "second" {
  provider = example
  limit = 1
  config { filter = "second" }
}
`));
    assert.deepEqual(results.map((result) => result.identity.value.get('id').value), [
      'second-0', 'second-0-0',
    ]);
  });

test('generates imports with an explicitly selected provider alias',
  { skip: process.platform === 'win32' }, async (t) => {
    const project = queryProject(t);
    setFixtureEnvironment(t, 'TF_QUERY_FIXTURE_GENERATE_CONFIG', '1');
    const results = await runResourceQueries(project.options(`list "example_item" "items" {
  provider = example.other
  limit = 1
  config { filter = "alias" }
}
`, { generateConfig: true }));
    assert.match(results[0].config, /provider = example\.other/u);
    assert.match(results[0].importConfig, /provider = example\.other/u);
  });

test('plans provider data dependencies and forwards the query data-read callback',
  { skip: process.platform === 'win32' }, async (t) => {
    const project = queryProject(t);
    const reads = [];
    const results = await runResourceQueries(project.options(`list "example_item" "items" {
  provider = example
  limit = 1
  config { filter = data.example_lookup.source.id }
}
`, {
      main: `terraform {
  required_providers {
    example = { source = "example/example" }
  }
}
provider "example" { region = "west" }
data "example_lookup" "source" { filter = "planned" }
`,
      callbacks: { dataRead: (event) => reads.push(event) },
    }));
    assert.equal(results[0].identity.value.get('id').value, 'data-planned-0');
    assert.equal(reads.length, 2);
    assert.ok(reads.every((event) => event.address === 'data.example_lookup.source'));
  });

test('handles unsupported identity schemas and query provider result failures',
  { skip: process.platform === 'win32' }, async (t) => {
    const unsupported = queryProject(t);
    setFixtureEnvironment(t, 'TF_QUERY_FIXTURE_IDENTITY_MODE', 'unimplemented');
    await assert.rejects(runResourceQueries(unsupported.options(`list "example_item" "items" {
  provider = example
}
`)), /does not support listing/u);

    process.env.TF_QUERY_FIXTURE_IDENTITY_MODE = 'error';
    await assert.rejects(runResourceQueries(unsupported.options(`list "example_item" "items" {
  provider = example
}
`)), /identity schema unavailable/u);
    delete process.env.TF_QUERY_FIXTURE_IDENTITY_MODE;

    const missingIdentity = queryProject(t);
    await assert.rejects(runResourceQueries(missingIdentity.options(`list "example_item" "items" {
  provider = example
  config { filter = "no-identity" }
}
`)), /returned no identity/u);

    const missingGenerated = queryProject(t);
    setFixtureEnvironment(t, 'TF_QUERY_FIXTURE_GENERATE_CONFIG', '1');
    setFixtureEnvironment(t, 'TF_QUERY_FIXTURE_MISSING_GENERATED_CONFIG', '1');
    await assert.rejects(runResourceQueries(missingGenerated.options(`list "example_item" "items" {
  provider = example
  config { filter = "generated" }
}
`, { generateConfig: true })), /returned no generated configuration/u);
  });

test('handles query traversal errors, omitted list config, and provider display-name fallback',
  { skip: process.platform === 'win32' }, async (t) => {
    const project = queryProject(t);
    await assert.rejects(runResourceQueries(project.options(`list "example_item" "items" {
  provider = example
  config { filter = local.missing }
}
`)), /Local value "missing" is not declared/u);
    await assert.rejects(runResourceQueries(project.options(`locals {
  first = local.second
  second = local.first
}
list "example_item" "items" {
  provider = example
  config { filter = local.first }
}
`)), /dependency cycle/u);
    await assert.rejects(runResourceQueries(project.options(`list "example_item" "items" {
  provider = example
  config { filter = list.example_item[0].data }
}
`)), /must include a resource type and name/u);

    setFixtureEnvironment(t, 'TF_QUERY_FIXTURE_INVALID_DISPLAY_NAME', '1');
    const results = await runResourceQueries(project.options(`list "example_item" "items" {
  provider = example
  limit = 1
}
`));
    assert.equal(results[0].displayName, '');
    assert.equal(results[0].state.state, 'null');
  });

test('rejects unknown values nested in provider identities and returned resource state',
  { skip: process.platform === 'win32' }, async (t) => {
    const project = queryProject(t);
    setFixtureEnvironment(t, 'TF_QUERY_FIXTURE_UNKNOWN_IDENTITY', '1');
    await assert.rejects(runResourceQueries(project.options(`list "example_item" "items" {
  provider = example
  limit = 1
}
`)), /unknown query result/u);

    delete process.env.TF_QUERY_FIXTURE_UNKNOWN_IDENTITY;
    setFixtureEnvironment(t, 'TF_QUERY_FIXTURE_UNKNOWN_STATE', '1');
    await assert.rejects(runResourceQueries(project.options(`list "example_item" "items" {
  provider = example
  limit = 1
  include_resource = true
}
`)), /unknown query result/u);
  });
