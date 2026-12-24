import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/query-provider.mjs', import.meta.url));

function project(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-query-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const platform = `${process.platform}_${process.arch === 'x64' ? 'amd64' : process.arch}`;
  const bin = join(directory, '.terraform/providers/registry.terraform.io/example/example/0.1.0', platform);
  mkdirSync(bin, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  writeFileSync(join(bin, 'terraform-provider-example_v0.1.0'),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(fixture)}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(directory, 'main.tf'), `terraform {
  required_providers {
    example = { source = "example/example" }
  }
}
`);
  writeFileSync(join(directory, '.terraform.lock.hcl'), `provider "registry.terraform.io/example/example" {
  version = "0.1.0"
}
`);
  lockProviderFixture(directory);
  const config = join(directory, 'cli.tfrc');
  writeFileSync(config, 'provider_installation {\n  direct {}\n}\n');
  const run = (args, reference = false, extra = {}) => {
    const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath,
      reference ? args : [cli, ...args], { cwd: directory, encoding: 'utf8', timeout: 90_000,
        env: { ...process.env, TF_CLI_CONFIG_FILE: config, TF_DATA_DIR: join(directory, '.terraform'),
          CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', ...extra } });
    assert.ifError(result.error);
    return result;
  };
  return { directory, run };
}

function events(output) {
  return output.trim().split('\n').filter(Boolean).map((line) => {
    const event = JSON.parse(line);
    delete event['@timestamp'];
    return event;
  });
}

function eventsWithoutElapsedTime(output) {
  return events(output).map((event) => {
    if (event.hook && typeof event.hook.elapsed_seconds === 'number') event.hook.elapsed_seconds = 0;
    if (typeof event['@message'] === 'string') event['@message'] = event['@message'].replace(/ after \d+s$/, ' after <elapsed>s');
    return event;
  });
}

test('query streams provider results, resolves query dependencies, and matches Terraform',
  { skip: process.platform === 'win32' }, (t) => {
    const { directory, run } = project(t);
    writeFileSync(join(directory, 'first.tfquery.hcl'), `variable "prefix" { default = "first" }
variable "token" {
  default   = "private"
  sensitive = true
}
locals { prefix = var.prefix }
provider "example" {
  alias  = "other"
  region = "west"
}
list "example_item" "first" {
  provider         = example
  limit            = 1
  include_resource = true
  config {
    filter = local.prefix
    token  = var.token
  }
}
`);
    writeFileSync(join(directory, 'second.tfquery.json'), JSON.stringify({ list: { example_item: { second: {
      provider: 'example.other', limit: 1,
      config: { filter: '${list.example_item.first.data[0].state.id}' },
    } } } }));
    const trace = join(directory, 'trace.jsonl');
    const args = ['query', '-json', '-generate-config-out=generated.tf', '-var=prefix=changed'];
    const native = run(args, false, { TF_QUERY_FIXTURE_TRACE: trace });
    assert.equal(native.status, 0, native.stdout + native.stderr);
    const actual = events(native.stdout);
    assert.equal(existsSync(join(directory, 'generated.tf')), false);
    assert.deepEqual(actual.map((event) => event.type), [
      'version', 'list_start', 'list_resource_found', 'list_complete', 'list_start', 'list_resource_found', 'list_complete',
    ]);
    assert.deepEqual(actual[1].list_start.sensitive_attribute_paths, ['.token']);
    assert.equal(actual[2].list_resource_found.identity.id, 'changed-0');
    assert.equal(actual[5].list_resource_found.identity.id, 'changed-0-0');
    assert.match(actual[5].list_resource_found.config, /provider = example\.other/);
    assert.doesNotMatch(actual[5].list_resource_found.config, /hidden/);
    const calls = readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(calls.filter((call) => call.event === 'list').map(({ include, limit }) => ({ include, limit })),
      [{ include: true, limit: '1' }, { include: true, limit: '1' }]);
    if (process.env.TERRAFORM_REFERENCE) {
      const reference = run(['query', '-json', '-generate-config-out=reference-generated.txt', '-var=prefix=changed'], true);
      assert.equal(reference.status, 0, reference.stdout + reference.stderr);
      assert.deepEqual(actual, events(reference.stdout));
      const nativeSchema = run(['providers', 'schema', '-json']);
      const referenceSchema = run(['providers', 'schema', '-json'], true);
      assert.equal(nativeSchema.status, 0, nativeSchema.stderr);
      assert.equal(referenceSchema.status, 0, referenceSchema.stderr);
      assert.deepEqual(JSON.parse(nativeSchema.stdout), JSON.parse(referenceSchema.stdout));
    }
    const human = run(['query', '-generate-config-out=generated.tf', '-var=prefix=changed']);
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /list\.example_item\.first\s+id=changed-0\s+Name 0/);
    assert.match(readFileSync(join(directory, 'generated.tf'), 'utf8'), /import \{/);
    const existing = run(['query', '-generate-config-out=generated.tf']);
    assert.equal(existing.status, 1);
    assert.match(existing.stderr, /already exists/);
  });

test('query expands instances, respects limits, and reports provider errors',
  { skip: process.platform === 'win32' }, (t) => {
    const { directory, run } = project(t);
    const queryFile = join(directory, 'find.tfquery.hcl');
    const writeQuery = (source) => writeFileSync(queryFile, source);
    writeQuery(`list "example_item" "items" {
  provider = example
  for_each = { a = "alpha", b = "beta" }
  limit = 2
  config { filter = each.value }
}
list "example_item" "empty" {
  provider = example
  limit = 0
  config { filter = "empty" }
}
`);
    const result = run(['query', '-json']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const found = events(result.stdout).filter((event) => event.type === 'list_resource_found');
    assert.deepEqual(found.map((event) => [event.list_resource_found.address, event.list_resource_found.identity.id]), [
      ['list.example_item.items["a"]', 'alpha-0'], ['list.example_item.items["a"]', 'alpha-1'],
      ['list.example_item.items["b"]', 'beta-0'], ['list.example_item.items["b"]', 'beta-1'],
    ]);
    assert.ok(found.every((event) => !('resource_object' in event.list_resource_found)));
    const human = run(['query']);
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /list\.example_item\.empty.*returned 0 results/);
    writeQuery('list "example_item" "bad" {\n provider = example\n limit = -1\n}\n');
    assert.match(run(['query']).stderr, /non-negative/);
    writeQuery('list "example_item" "bad" {\n provider = example\n config { filter = "invalid" }\n}\n');
    const invalid = run(['query', '-json']);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stdout, /Invalid filter/);
    writeQuery('list "example_item" "bad" {\n provider = example\n config { filter = "error" }\n}\n');
    assert.match(run(['query']).stderr, /Query failed/);
    writeQuery(`list "example_item" "cycle" {
  provider = example
  config { filter = list.example_item.cycle.data[0].identity.id }
}
`);
    assert.match(run(['query']).stderr, /dependency cycle/);
    assert.match(run(['query', '-policies=policies']).stderr, /policy evaluation is unavailable/);
  });

test('query preserves warning-only results and uses provider-generated configuration',
  { skip: process.platform === 'win32' }, (t) => {
    const { directory, run } = project(t);
    const query = join(directory, 'find.tfquery.hcl');
    writeFileSync(query, 'list "example_item" "warning" {\n  provider = example\n  config { filter = "warn-no-identity" }\n}\n');
    const warning = run(['query', '-json']);
    assert.equal(warning.status, 0, warning.stdout + warning.stderr);
    assert.match(warning.stdout, /No identity available/);
    assert.match(warning.stdout, /list_complete/);

    writeFileSync(query, 'list "example_item" "items" {\n  provider = example\n  config { filter = "generated" }\n}\n');
    const generated = run(['query', '-generate-config-out=generated.tf'], false,
      { TF_QUERY_FIXTURE_GENERATE_CONFIG: '1' });
    assert.equal(generated.status, 0, generated.stdout + generated.stderr);
    const source = readFileSync(join(directory, 'generated.tf'), 'utf8');
    assert.match(source, /resource "example_item"/);
    assert.match(source, /name\s*=\s*"Name 0"/);
  });

test('query human output formats typed identity fields and missing display names',
  { skip: process.platform === 'win32' }, (t) => {
    const { directory, run } = project(t);
    writeFileSync(join(directory, 'find.tfquery.hcl'),
      'list "example_item" "items" {\n  provider = example\n  config { filter = "incomplete" }\n}\n');

    const result = run(['query'], false, {
      TF_QUERY_FIXTURE_COMPLEX_IDENTITY: '1',
      TF_QUERY_FIXTURE_INVALID_DISPLAY_NAME: '1',
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /list\.example_item\.items\s+count=1,enabled=true,id=incomplete-0/u);
  });

test('query evaluates planned dependencies without applying or writing state',
  { skip: process.platform === 'win32' }, (t) => {
    const { directory, run } = project(t);
    const main = join(directory, 'main.tf');
    writeFileSync(main, `terraform {
  required_providers {
    example = { source = "example/example" }
  }
}
variable "allow_unrelated" { default = false }
resource "terraform_data" "source" {
  input = sensitive("from-resource")
}
resource "terraform_data" "unrelated" {
  input = "unused"
  lifecycle {
    precondition {
      condition = var.allow_unrelated
      error_message = "Unrelated resource should not be planned."
    }
  }
}
locals {
  filter = terraform_data.source.input
  unused = terraform_data.unrelated.id
}
`);
    const query = join(directory, 'find.tfquery.hcl');
    writeFileSync(query, `list "example_item" "items" {
  provider = example
  limit = 1
  config { filter = local.filter }
}
`);
    const native = run(['query', '-json']);
    assert.equal(native.status, 0, native.stdout + native.stderr);
    const actual = events(native.stdout);
    assert.deepEqual(actual.find((event) => event.type === 'list_start').list_start.sensitive_attribute_paths, ['.filter', '.token']);
    assert.equal(actual.find((event) => event.type === 'list_resource_found').list_resource_found.identity.id, 'from-resource-0');
    assert.equal(existsSync(join(directory, 'terraform.tfstate')), false);
    assert.equal(existsSync(join(directory, 'terraform.tfstate.lock')), false);
    if (process.env.TERRAFORM_REFERENCE) {
      const reference = run(['query', '-json'], true);
      assert.equal(reference.status, 0, reference.stdout + reference.stderr);
      assert.deepEqual(actual, events(reference.stdout));
      assert.equal(existsSync(join(directory, 'terraform.tfstate')), false);
    }
    writeFileSync(query, `list "example_item" "items" {
  provider = example
  config { filter = terraform_data.source.id }
}
`);
    const unknown = run(['query', '-json']);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stdout, /must be known/);
    assert.equal(existsSync(join(directory, 'terraform.tfstate')), false);
  });

test('query reads module outputs and data sources without changing state',
  { skip: process.platform === 'win32' }, (t) => {
    const { directory, run } = project(t);
    mkdirSync(join(directory, 'child'));
    mkdirSync(join(directory, '.terraform/modules'), { recursive: true });
    writeFileSync(join(directory, '.terraform/modules/modules.json'), JSON.stringify({ Modules: [
      { Key: '', Source: '', Dir: '.' }, { Key: 'child', Source: './child', Dir: 'child' },
    ] }));
    writeFileSync(join(directory, 'child/main.tf'), `variable "name" { type = string }
output "name" { value = "${'${var.name}'}-child" }
`);
    writeFileSync(join(directory, 'external.tfstate'), JSON.stringify({
      version: 4, terraform_version: '1.17.3', serial: 1, lineage: 'external-fixture', resources: [],
      outputs: { name: { value: 'from-state', type: 'string', sensitive: true } },
    }));
    writeFileSync(join(directory, 'main.tf'), `terraform {
  required_providers {
    example = { source = "example/example" }
  }
}
module "child" {
  source = "./child"
  name = "from-module"
}
data "terraform_remote_state" "existing" {
  backend = "local"
  config = { path = "${'${path.module}'}/external.tfstate" }
}
`);
    writeFileSync(join(directory, 'find.tfquery.hcl'), `list "example_item" "items" {
  provider = example
  limit = 1
  config { filter = format("%s-%s", module.child.name, data.terraform_remote_state.existing.outputs.name) }
}
`);
    const native = run(['query', '-json']);
    assert.equal(native.status, 0, native.stdout + native.stderr);
    const actual = events(native.stdout);
    assert.equal(actual.find((event) => event.type === 'list_resource_found').list_resource_found.identity.id,
      'from-module-child-from-state-0');
    assert.equal(existsSync(join(directory, 'terraform.tfstate')), false);
    if (process.env.TERRAFORM_REFERENCE) {
      const reference = run(['query', '-json'], true);
      assert.equal(reference.status, 0, reference.stdout + reference.stderr);
      assert.deepEqual(eventsWithoutElapsedTime(native.stdout), eventsWithoutElapsedTime(reference.stdout));
    }
  });

test('query results can flow through planned resources into later queries',
  { skip: process.platform === 'win32' }, (t) => {
    const { directory, run } = project(t);
    writeFileSync(join(directory, 'main.tf'), `terraform {
  required_providers {
    example = { source = "example/example" }
  }
}
locals {
  previous = list.example_item.first.data[0].identity.id
  future = list.example_item.second.data[0].identity.id
}
resource "terraform_data" "consumer" {
  input = local.previous
}
`);
    const query = join(directory, 'find.tfquery.hcl');
    writeFileSync(query, `list "example_item" "first" {
  provider = example
  limit = 1
  config { filter = "first" }
}
list "example_item" "second" {
  provider = example
  limit = 1
  config { filter = terraform_data.consumer.input }
}
list "example_item" "third" {
  provider = example
  limit = 1
  config { filter = local.future }
}
`);
    const native = run(['query', '-json']);
    assert.equal(native.status, 0, native.stdout + native.stderr);
    const actual = events(native.stdout);
    assert.deepEqual(actual.filter((event) => event.type === 'list_resource_found')
      .map((event) => event.list_resource_found.identity.id), ['first-0', 'first-0-0', 'first-0-0-0']);
    assert.equal(existsSync(join(directory, 'terraform.tfstate')), false);
    if (process.env.TERRAFORM_REFERENCE) {
      const reference = run(['query', '-json'], true);
      assert.equal(reference.status, 0, reference.stdout + reference.stderr);
      assert.deepEqual(actual, events(reference.stdout));
    }
    writeFileSync(query, `list "example_item" "first" {
  provider = example
  config { filter = terraform_data.consumer.input }
}
`);
    const cycle = run(['query', '-json']);
    assert.equal(cycle.status, 1);
    assert.match(cycle.stdout, /dependency cycle/);
  });

test('query validates list traversals before contacting providers',
  { skip: process.platform === 'win32' }, (t) => {
    const { directory, run } = project(t);
    const query = join(directory, 'find.tfquery.hcl');
    const trace = join(directory, 'trace.jsonl');
    const cases = [
      ['list.example_item.first.config.filter', 'first', 'data'],
      ['list.example_item.first.data.name', 'second', 'index'],
      ['list.example_item.first.data[0].display_name', 'third', 'state'],
    ];
    for (const [expression, step, expected] of cases) {
      writeFileSync(query, `list "example_item" "first" {
  provider = example
}
list "example_item" "second" {
  provider = example
  config { filter = ${expression} }
}
`);
      const result = run(['validate', '-query', '-json'], false, { TF_QUERY_FIXTURE_TRACE: trace });
      assert.equal(result.status, 1, step);
      const diagnostic = JSON.parse(result.stdout).diagnostics.find((entry) => entry.summary === 'Invalid list resource traversal');
      assert.ok(diagnostic, result.stdout);
      assert.match(diagnostic.detail, new RegExp(expected));
      assert.equal(existsSync(trace), false);
      if (process.env.TERRAFORM_REFERENCE) {
        const reference = run(['validate', '-query', '-json'], true);
        assert.equal(reference.status, 1, reference.stdout + reference.stderr);
        const other = JSON.parse(reference.stdout).diagnostics.find((entry) => entry.summary === diagnostic.summary);
        assert.ok(other, reference.stdout);
        assert.equal(diagnostic.detail, other.detail);
        assert.deepEqual(diagnostic.range, other.range);
      }
    }
    writeFileSync(query, `list "example_item" "first" {
  provider = example
  for_each = { east = "east" }
}
list "example_item" "second" {
  provider = example
  config { filter = list.example_item.first["east"].data.invalid }
}
`);
    const expanded = run(['validate', '-query', '-json']);
    assert.equal(expanded.status, 1, expanded.stdout + expanded.stderr);
    assert.ok(JSON.parse(expanded.stdout).diagnostics.some((entry) => entry.summary === 'Invalid list resource traversal'));

    writeFileSync(query, `list "example_item" "first" {
  provider = example
  limit = 1
  config { filter = "first" }
}
list "example_item" "second" {
  provider = example
  limit = 1
  config { filter = join(",", list.example_item.first.data[*].display_name) }
}
`);
    const native = run(['query', '-json']);
    assert.equal(native.status, 0, native.stdout + native.stderr);
    if (process.env.TERRAFORM_REFERENCE) {
      const reference = run(['query', '-json'], true);
      assert.equal(reference.status, 0, reference.stdout + reference.stderr);
      assert.deepEqual(events(native.stdout), events(reference.stdout));
    }
  });

test('query validation is opt-in and validates provider configuration without listing resources',
  { skip: process.platform === 'win32' }, (t) => {
    const { directory, run } = project(t);
    const query = join(directory, 'find.tfquery.hcl');
    const trace = join(directory, 'trace.jsonl');
    writeFileSync(query, `variable "filter" { default = "valid" }
list "example_item" "items" {
  provider = example
  limit = 2
  config { filter = var.filter }
}
`);
    const valid = run(['validate', '-query', '-json'], false, { TF_QUERY_FIXTURE_TRACE: trace });
    assert.equal(valid.status, 0, valid.stdout + valid.stderr);
    assert.equal(JSON.parse(valid.stdout).valid, true);
    const calls = readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(calls.some((call) => call.event === 'validate'));
    assert.ok(calls.every((call) => call.event !== 'list'));
    if (process.env.TERRAFORM_REFERENCE) {
      const reference = run(['validate', '-query', '-json'], true);
      assert.equal(reference.status, 0, reference.stdout + reference.stderr);
      assert.equal(JSON.parse(reference.stdout).valid, true);
    }
    writeFileSync(query, `list "example_item" "items" {
  provider = example
  config { filter = "invalid" }
}
`);
    const invalid = run(['validate', '-query', '-json']);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stdout, /Invalid filter/);
    const ignored = run(['validate', '-json']);
    assert.equal(ignored.status, 0, ignored.stdout + ignored.stderr);
    writeFileSync(query, 'resource "example_item" "bad" {}\n');
    assert.equal(run(['validate', '-query', '-json']).status, 1);
    assert.equal(run(['validate', '-query=false', '-json']).status, 0);
  });
