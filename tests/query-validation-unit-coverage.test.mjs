import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { loadQueryConfiguration } from '../dist/config/query-loader.js';
import {
  containsUnknown, dynamic, queryArgument, queryDiagnostics, queryLimit, record, runResourceQueries,
  unimplemented, validateListArguments, validateListBlock,
} from '../dist/operations/query.js';
import { QueryError } from '../dist/error-definitions.js';
import {
  booleanValue, boolType, listValue, mapValue, nullValue, numberType, numberValue, objectValue,
  setValue, stringType, stringValue, tupleValue, unknownValue,
} from '../dist/runtime/value.js';

function listBlock(body = '', labels = '"example_item" "items"') {
  const parsed = parseHcl(`list ${labels} {\n${body}\n}`, 'list-validation.tfquery.hcl');
  assert.deepEqual(parsed.diagnostics, []);
  const block = parsed.body.items.find((item) => item.kind === 'block');
  assert.ok(block);
  return block;
}

function queryOptions(source, parseResult = true) {
  const parsed = parseHcl(source, 'query-validation.tfquery.hcl');
  assert.deepEqual(parsed.diagnostics, []);
  return {
    configuration: { files: [{
      filename: 'query-validation.tfquery.hcl', format: 'hcl', diagnostics: [],
      ...(parseResult ? { parseResult: parsed } : {}),
    }] },
    directory: '/tmp/terraform-query-validation',
    workspace: 'default',
    variables: new Map(),
    cliVariableNames: new Set(),
    generateConfig: false,
  };
}

test('rejects duplicate query declarations and configurations with no lists', async () => {
  await assert.rejects(runResourceQueries(queryOptions('', false)), QueryError);
  await assert.rejects(runResourceQueries(queryOptions(`provider "example" {}
provider "example" { alias = "west" }
provider "example" { alias = "west" }
`)), /declared more than once/u);
  await assert.rejects(runResourceQueries(queryOptions(`provider "example" { alias = var.region }
`)), QueryError);
  await assert.rejects(runResourceQueries(queryOptions(`list "example_item" "items" { provider = example }
list "example_item" "items" { provider = example }
`)), /declared more than once/u);
});

test('validates query arguments and recursively finds unknown nested values', () => {
  const scope = {};
  assert.equal(queryArgument(listBlock('provider = example'), 'include_resource', scope, boolType, true), true);
  assert.equal(queryArgument(listBlock('provider = example\ninclude_resource = false'), 'include_resource', scope, boolType, true), false);
  assert.throws(() => queryArgument(listBlock('provider = example\ninclude_resource = null'), 'include_resource', scope, boolType, false), /known bool/u);
  assert.throws(() => queryArgument(listBlock('provider = example\ninclude_resource = var.value'), 'include_resource', {
    var: objectValue(new Map([['value', unknownValue(boolType)]])),
  }, boolType, false), /known bool/u);
  assert.equal(queryLimit(listBlock('provider = example'), scope), 100n);
  assert.equal(queryLimit(listBlock('provider = example\nlimit = 4'), scope), 4n);
  assert.throws(() => queryLimit(listBlock('provider = example\nlimit = 9223372036854775808'), scope), /non-negative 64-bit/u);
  assert.throws(() => queryLimit(listBlock('provider = example\nlimit = var.value'), {
    var: objectValue(new Map([['value', unknownValue(numberType)]])),
  }), /known whole number/u);
  assert.equal(containsUnknown(unknownValue()), true);
  assert.equal(containsUnknown(nullValue()), false);
  assert.equal(containsUnknown(objectValue(new Map([['nested', listValue([unknownValue(stringType)])]]))), true);
  assert.equal(containsUnknown(mapValue(new Map([['known', stringValue('value')]]))), false);
  assert.equal(containsUnknown(tupleValue([stringValue('value')])), false);
  assert.equal(containsUnknown(setValue([unknownValue(stringType)])), true);
  assert.equal(containsUnknown(numberValue(1n)), false);
});

test('normalizes query diagnostics and provider protocol values', () => {
  assert.equal(queryDiagnostics(undefined, 'example'), false);
  assert.throws(() => queryDiagnostics(['invalid'], 'example'), /invalid diagnostic/u);
  const warnings = [];
  assert.equal(queryDiagnostics([{ severity: 'WARNING' }], 'example', (summary, detail) => warnings.push([summary, detail])), true);
  assert.deepEqual(warnings, [['Provider error', '']]);
  assert.throws(() => queryDiagnostics([
    { severity: 'error', summary: 'First error', detail: 'Details' },
    { severity: 'error', summary: 'Second error' },
  ], 'example'), /Provider example: First error\nDetails\nSecond error/u);

  assert.equal(record(null), undefined);
  assert.equal(record(['value']), undefined);
  assert.deepEqual(record({ value: true }), { value: true });
  assert.equal(dynamic(undefined), undefined);
  assert.equal(dynamic({ msgpack: new Uint8Array(0) }), undefined);
  assert.deepEqual(dynamic({ msgpack: new Uint8Array([1]) }), { msgpack: new Uint8Array([1]) });
  assert.deepEqual(dynamic({ json: new Uint8Array([2]) }), { json: new Uint8Array([2]) });
  assert.deepEqual(dynamic({ msgpack: new Uint8Array([1]), json: new Uint8Array([2]) }), {
    msgpack: new Uint8Array([1]), json: new Uint8Array([2]),
  });
  assert.equal(unimplemented(Object.assign(new Error('unsupported'), { code: 12 })), true);
  assert.equal(unimplemented(new Error('UNIMPLEMENTED by provider')), true);
  assert.equal(unimplemented(new Error('other provider error')), false);
  assert.equal(unimplemented('UNIMPLEMENTED'), false);
});

test('validates list block names, allowed arguments, and block structure', () => {
  validateListBlock(listBlock('provider = example\nconfig { filter = "one" }'));
  assert.throws(() => validateListBlock(listBlock('provider = example', 'list')), /type and a valid name label/);
  assert.throws(() => validateListBlock(listBlock('provider = example', 'list "example_item" "bad-name"')),
    /type and a valid name label/);
  assert.throws(() => validateListBlock(listBlock('provider = example\nunsupported = true')),
    /Unsupported list argument/);
  assert.throws(() => validateListBlock(listBlock('provider = example\nconfig "extra" {}')),
    /at most one config block/);
  assert.throws(() => validateListBlock(listBlock('provider = example\nconfig {}\nconfig {}')),
    /at most one config block/);
  assert.throws(() => validateListBlock(listBlock('')), /requires a provider reference/);
  assert.throws(() => validateListBlock(listBlock('provider = example\ncount = 1\nfor_each = {}')),
    /cannot set both count and for_each/);

  const duplicate = listBlock('provider = example');
  const provider = duplicate.body.items.find((item) => item.kind === 'attribute' && item.name === 'provider');
  assert.ok(provider);
  assert.throws(() => validateListBlock({
    ...duplicate,
    body: { ...duplicate.body, items: [...duplicate.body.items, provider] },
  }), /declared more than once/);
});

test('validates list argument values and skips unknown values', () => {
  validateListArguments(listBlock('provider = example'), {});
  const unknownScope = { var: objectValue(new Map([['value', unknownValue(stringType)]])) };
  validateListArguments(listBlock('provider = example\nfor_each = var.value'), unknownScope);
  validateListArguments(listBlock('provider = example\nlimit = 2\ncount = 1\ninclude_resource = true\nfor_each = { blue = "west" }'), {});
  validateListArguments(listBlock('provider = example\nfor_each = toset(["blue"])'), {});

  for (const body of [
    'limit = null',
    'count = "many"',
    'limit = 1.5',
    'limit = -1',
    'count = 9223372036854775808',
    'include_resource = "maybe"',
    'for_each = ["blue"]',
  ]) assert.throws(() => validateListArguments(listBlock(`provider = example\n${body}`), {}), Error, body);

  assert.throws(() => validateListArguments(listBlock('provider = example\nlimit = null'), {}), /cannot be null/);
  assert.throws(() => validateListArguments(listBlock('provider = example\ncount = 1.5'), {}), /whole number/);
  assert.throws(() => validateListArguments(listBlock('provider = example\nlimit = -1'), {}), /non-negative/);
  assert.throws(() => validateListArguments(listBlock('provider = example\ninclude_resource = "maybe"'), {}), /cannot be converted/);
  assert.throws(() => validateListArguments(listBlock('provider = example\nfor_each = ["blue"]'), {}), /map or a set/);
});

test('loads query files and reports invalid list traversals and query block types', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-query-loader-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), `resource "terraform_data" "valid" {
  input = list.example_item.items.data[0].state
}
resource "terraform_data" "bad_data" {
  input = list.example_item.items.other[0].state
}
resource "terraform_data" "bad_index" {
  input = list.example_item.items.data.name.state
}
resource "terraform_data" "bad_result" {
  input = list.example_item.items.data[0].name
}
resource "terraform_data" "missing_list" {
  input = list.example_item.missing.data[0].state
}
resource "terraform_data" "splat_data" {
  input = list.example_item.items.*.state
}
resource "terraform_data" "splat_index" {
  input = list.example_item.items.data.*.state
}
resource "terraform_data" "expanded" {
  input = list.example_item.items["west"].data[0].identity
}
resource "terraform_data" "short_reference" {
  input = list.example_item
}
resource "terraform_data" "multiline_reference" {
  input = (list.example_item.items.data[0].
    name)
}
`);
  writeFileSync(join(directory, 'first.tfquery.hcl'), `list "example_item" "items" {
  provider = example
  for_each = { west = "west" }
}
resource "terraform_data" "invalid" { input = "query files allow lists only" }
unsupported = true
`);
  writeFileSync(join(directory, 'second.tfquery.json'), JSON.stringify({
    list: { example_item: { json_items: { provider: 'example' } } },
  }));
  writeFileSync(join(directory, 'broken.tfquery.json'), '{ invalid');

  const configuration = await loadQueryConfiguration(directory);
  const errors = configuration.diagnostics.map((diagnostic) => diagnostic.summary);
  const traversalDetails = configuration.diagnostics
    .filter((diagnostic) => diagnostic.summary === 'Invalid list resource traversal')
    .map((diagnostic) => diagnostic.detail ?? '');
  assert.equal(configuration.files.some((file) => file.filename === 'second.tfquery.json' && file.format === 'json'), true);
  assert.equal(errors.filter((summary) => summary === 'Invalid list resource traversal').length, 4);
  assert.equal(errors.filter((summary) => summary === 'Invalid block type in query file.').length, 2);
  assert.equal(traversalDetails.some((detail) => /first step.*attribute "data"/u.test(detail)), true);
  assert.equal(traversalDetails.some((detail) => /second step.*index/u.test(detail)), true);
  assert.equal(traversalDetails.some((detail) => /third step.*attribute "state" or "identity"/u.test(detail)), true);
});
