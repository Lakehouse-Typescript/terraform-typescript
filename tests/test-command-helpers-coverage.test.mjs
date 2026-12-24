import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseHcl, parseHclExpression } from '../dist/hcl/parser.js';
import { EvaluationError } from '../dist/runtime/evaluator.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { boolType, dynamicType, mapValue, numberValue, objectValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';
import { PlanningError } from '../dist/operations/planning-error.js';
import {
  assertRun,
  checkTestFailures,
  matchesFilter,
  parseTestJson,
  parseTestOptions,
  parseMockProviders,
  parseTestPlanOptions,
  parseTestProviderMappings,
  providerConfigurationKey,
  providerConfigurationReference,
  readMockDefaults,
  readMockOverrideDuring,
  testAddressString,
  testErrorDiagnostic,
  testOutputs,
  planScope,
  testResourceAddress,
  typedTestVariables,
} from '../dist/commands/test.js';

function block(source, type = 'run') {
  const parsed = parseHcl(source, 'test-helpers.tftest.hcl');
  assert.deepEqual(parsed.diagnostics, [], source);
  const result = parsed.body.items.find((item) => item.kind === 'block' && item.type === type);
  assert.ok(result, source);
  return result;
}

function expression(source) {
  const parsed = parseHclExpression(source, 'test-helpers.tftest.hcl');
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return parsed.expression;
}

function runWith(body) {
  return block(`run "test" {\n${body}\n}`);
}

test('test command options parse supported forms and reject invalid paths and values', () => {
  const defaults = parseTestOptions([]);
  assert.equal(defaults.directory, process.cwd());
  assert.equal(defaults.testDirectory, 'tests');
  assert.equal(defaults.parallelism, 10);
  assert.equal(defaults.runParallelism, 10);

  const options = parseTestOptions([
    '-test-directory', 'cases', '-filter', 'one.tftest.hcl', '-filter=two.tftest.json',
    '-verbose', '-json', '-parallelism', '4', '-run-parallelism=2', '-no-color',
    '-var', 'count=1', '-var=name="hello"', '-var-file', 'first.tfvars', '-var-file=second.tfvars',
    '-chdir=src',
  ]);
  assert.equal(options.directory, resolve(process.cwd(), 'src'));
  assert.equal(options.testDirectory, 'cases');
  assert.deepEqual(options.filters, ['one.tftest.hcl', 'two.tftest.json']);
  assert.equal(options.verbose, true);
  assert.equal(options.json, true);
  assert.equal(options.parallelism, 4);
  assert.equal(options.runParallelism, 2);
  assert.deepEqual(options.variableArguments.map((value) => value.kind), ['assignment', 'assignment', 'file', 'file']);
  assert.equal(options.variableArguments[0].name, 'count');
  assert.equal(options.variableArguments[0].value.type.kind, 'string');
  assert.equal(options.variableArguments[0].value.value, '1');
  assert.equal(options.variableArguments[1].value.value, '"hello"');
  assert.equal(options.variableArguments[2].filename, 'first.tfvars');
  assert.equal(options.variableArguments[3].filename, 'second.tfvars');
  assert.equal(parseTestOptions(['-parallelism=0', '-run-parallelism', '-2']).parallelism, 10);
  assert.equal(parseTestOptions(['-parallelism=0', '-run-parallelism', '-2']).runParallelism, 10);
  assert.equal(parseTestOptions(['-chdir', 'src']).directory, resolve(process.cwd(), 'src'));

  for (const args of [
    ['-test-directory'], ['-test-directory', '-json'], ['-test-directory='],
    ['-filter'], ['-filter', '-json'], ['-filter='],
    ['-parallelism'], ['-parallelism=x'], ['-parallelism=9007199254740992'],
    ['-run-parallelism', '-verbose'], ['-var'], ['-var', '-json'], ['-var=invalid'],
    ['-var-file'], ['-var-file', '-json'], ['-var-file='], ['-chdir'], ['-unknown'], ['positional'],
    ['-test-directory=../outside'], ['-test-directory=/tmp/outside'],
  ]) assert.throws(() => parseTestOptions(args));
});

test('JSON test parsing and test output scopes handle encoded values and malformed snapshots', () => {
  const parsed = parseTestJson('{"run":{"smoke":{"command":"plan"}}}', 'smoke.tftest.json');
  assert.deepEqual(parsed.diagnostics, []);
  assert.equal(parsed.body.items.find((item) => item.kind === 'block').labels[0], 'smoke');
  assert.ok(parseTestJson('{', 'broken.tftest.json').diagnostics.length > 0);

  const scope = { var: objectValue(new Map([['name', stringValue('terraform')]])) };
  const encodedScope = encodeDynamicValue(objectValue(new Map(Object.entries(scope))), dynamicType);
  const previousRuns = new Map([['first', objectValue(new Map())]]);
  assert.deepEqual([...planScope({ provider_outputs: { scope: Buffer.from(encodedScope.msgpack).toString('base64') } }, previousRuns).run.value], [...previousRuns]);
  assert.throws(() => planScope({}, previousRuns), /did not include an expression scope/u);
  const invalidScope = encodeDynamicValue(stringValue('invalid'), dynamicType);
  assert.throws(() => planScope({ provider_outputs: { scope: Buffer.from(invalidScope.msgpack).toString('base64') } }, previousRuns), /invalid expression scope/u);

  const planned = testOutputs({ planned_outputs: [{
    name: 'greeting', type: JSON.stringify('string'),
    value: Buffer.from(encodeDynamicValue(stringValue('hello'), stringType).msgpack).toString('base64'),
  }] }, scope);
  assert.equal(planned.get('greeting').value, 'hello');
  assert.deepEqual([...scope.output.value], [...planned]);
  assert.throws(() => testOutputs({ planned_outputs: [{ name: 'broken', type: 'bad', value: '' }] }, {}), /invalid saved type information/u);
  const evaluated = testOutputs({ provider_outputs: { blocks: [] } }, {});
  assert.equal(evaluated.size, 0);
  const fromConfiguration = testOutputs({ provider_outputs: { blocks: [block('output "message" { value = "from configuration" }', 'output')] } }, {});
  assert.equal(fromConfiguration.get('message').value, 'from configuration');
});

test('test planning helpers validate modes, refresh values, replacement, and target addresses', () => {
  assert.deepEqual(parseTestPlanOptions(block('run "default" {}'), { scope: {} }), {
    refreshOnly: false, refresh: true, replaceAddresses: [], targets: [],
  });
  const options = parseTestPlanOptions(block(`run "replace" {
  plan_options {
    refresh = false
    replace = [terraform_data.item[0]]
    target = [module.child]
  }
}`), { scope: {} });
  assert.equal(options.refresh, false);
  assert.deepEqual(options.replaceAddresses, ['terraform_data.item[0]']);
  assert.equal(options.targets[0].mode, 'module');
  const refreshOnly = parseTestPlanOptions(runWith('plan_options {\n    mode = refresh-only\n    replace = []\n    target = [terraform_data.item["blue"], module.child[0]]\n  }'), { scope: {} });
  assert.equal(refreshOnly.refreshOnly, true);
  assert.deepEqual(refreshOnly.replaceAddresses, []);
  assert.equal(refreshOnly.targets.length, 2);
  assert.throws(() => parseTestPlanOptions(runWith('plan_options {\n    mode = "normal"\n  }'), { scope: {} }), /must be the unquoted keyword/u);
  assert.throws(() => parseTestPlanOptions(runWith('plan_options {\n    mode = immediate\n  }'), { scope: {} }), /must be normal or refresh-only/u);
  assert.throws(() => parseTestPlanOptions(runWith('plan_options {\n    refresh = 1\n  }'), { scope: {} }), /known boolean/u);
  assert.throws(() => parseTestPlanOptions(runWith('plan_options {\n    replace = "terraform_data.item"\n  }'), { scope: {} }), /list of resource addresses/u);
  assert.throws(() => parseTestPlanOptions(runWith('plan_options {\n    target = "terraform_data.item"\n  }'), { scope: {} }), /list of resource or module addresses/u);
  assert.throws(() => parseTestPlanOptions(runWith('plan_options {\n    target = [1]\n  }'), { scope: {} }), /resource address reference/u);
  assert.throws(() => parseTestPlanOptions(runWith('plan_options {\n    target = [invalid.address.extra]\n  }'), { scope: {} }), /Invalid target address/u);
  assert.throws(() => parseTestPlanOptions(runWith('plan_options {\n    replace = [data.example.item]\n  }'), { scope: {} }), /managed resource address/u);
  assert.throws(() => parseTestPlanOptions(runWith('plan_options {\n    mode = refresh-only\n    refresh = false\n  }'), { scope: {} }), /cannot be combined/u);
  assert.throws(() => parseTestPlanOptions(runWith('plan_options {\n    mode = refresh-only\n    replace = [terraform_data.item]\n  }'), { scope: {} }), /cannot be used in refresh-only mode/u);

  const unknownContext = { scope: { var: objectValue(new Map([['enabled', unknownValue(boolType)]])) } };
  assert.throws(() => parseTestPlanOptions(runWith('plan_options {\n    refresh = var.enabled\n  }'), unknownContext), /known boolean/u);
});

test('test provider mapping helpers accept references and reject malformed mappings', () => {
  assert.equal(parseTestProviderMappings(block('run "empty" {}')), undefined);
  const mappings = parseTestProviderMappings(block('run "mapped" { providers = { example.west = example.east } }'));
  assert.equal(mappings.length, 1);
  assert.equal(providerConfigurationKey(mappings[0].configuration), 'example.west');
  assert.equal(providerConfigurationKey(mappings[0].testConfiguration), 'example.east');
  assert.throws(() => parseTestProviderMappings(block('run "bad" { providers = "example" }')), /must be an object/u);
  assert.throws(() => parseTestProviderMappings(block('run { providers = "example" }')), /run ""/u);
  assert.throws(() => parseTestProviderMappings(block('run "duplicate" { providers = { example.west = example.east, example.west = other.east } }')), /mapped more than once/u);

  const local = providerConfigurationReference(expression('example'), 'provider mapping');
  const alias = providerConfigurationReference(expression('example.west'), 'provider mapping');
  assert.equal(providerConfigurationKey(local), 'example.');
  assert.equal(providerConfigurationKey(alias), 'example.west');
  assert.equal(providerConfigurationKey(providerConfigurationReference(expression('"example.west"'), 'provider mapping')), 'example.west');
  assert.equal(providerConfigurationKey(providerConfigurationReference(expression('"example"'), 'provider mapping')), 'example.');
  assert.throws(() => providerConfigurationReference(expression('"example..west"'), 'provider mapping'), /not a provider configuration reference/u);
  assert.throws(() => providerConfigurationReference(expression('1'), 'provider mapping'), /not a provider configuration reference/u);
  assert.throws(() => providerConfigurationReference(expression('example.west.extra'), 'provider mapping'), /unsupported provider configuration address/u);
  assert.throws(() => providerConfigurationReference(expression('example["west"]'), 'provider mapping'), /unsupported provider configuration address/u);
  assert.throws(() => testAddressString(expression('1'), 'target'), /resource address reference/u);
  assert.equal(testAddressString(expression('module.child'), 'target'), 'module.child');
  assert.equal(testResourceAddress(expression('terraform_data.item'), 'replace'), 'terraform_data.item');
  assert.equal(testAddressString(expression('(terraform_data.item["blue"])'), 'target'), 'terraform_data.item["blue"]');
  assert.equal(testAddressString(expression('terraform_data.item[2]'), 'target'), 'terraform_data.item[2]');
  assert.throws(() => testAddressString(expression('terraform_data.item[-1]'), 'target'), /non-negative integers/u);
  assert.throws(() => testAddressString(expression('terraform_data.item[1.5]'), 'target'), /non-negative integers/u);
  assert.throws(() => testAddressString(expression('terraform_data.item[local.index]'), 'target'), /known strings or non-negative integers/u);
  assert.throws(() => testAddressString(expression('terraform_data.item[*]'), 'target'), /splat resource addresses/u);
  assert.throws(() => testResourceAddress(expression('data.example.item'), 'replace'), /managed resource address/u);
});

test('mock provider helpers retain defaults, aliases, and override timing', async () => {
  const configured = block(`mock_provider "example" {
  alias = "west"
  override_during = plan
  mock_resource "example_item" {
    defaults = { id = "first" }
    override_during = apply
  }
  mock_resource "example_item" {
    defaults = { id = "ignored" }
  }
  mock_data "example_lookup" {
    defaults = { result = "ready" }
  }
  override_resource {
    target = example_item.item
    values = { id = "mocked" }
  }
}` , 'mock_provider');
  const plain = block('mock_provider "plain" {}', 'mock_provider');
  const providers = await parseMockProviders([configured, plain], { scope: {} }, process.cwd());
  assert.equal(providers.size, 2);
  const example = providers.get('example|west');
  assert.equal(example.overrideDuring, 'plan');
  assert.equal(example.resources.get('example_item').overrideDuring, 'apply');
  assert.equal(example.resources.get('example_item').defaults.get('id').value, 'first');
  assert.equal(example.dataSources.get('example_lookup').defaults.get('result').value, 'ready');
  assert.equal(example.overrides.get('example_item.item').values.get('id').value, 'mocked');
  assert.equal(providers.get('plain|').overrideDuring, 'apply');
  assert.equal((await parseMockProviders([block('run "ignored" {}')], { scope: {} }, process.cwd())).size, 0);

  assert.equal(readMockDefaults(block('mock_resource "empty" {}', 'mock_resource'), { scope: {} }).size, 0);
  assert.equal(readMockDefaults(block('mock_resource "defaults" { defaults = { id = "value" } }', 'mock_resource'), { scope: {} }).get('id').value, 'value');
  assert.equal(readMockDefaults(block('mock_resource "map" { defaults = var.defaults }', 'mock_resource'), {
    scope: { var: objectValue(new Map([['defaults', mapValue(new Map([['id', stringValue('mapped')]]))]])) },
  }).get('id').value, 'mapped');
  assert.throws(() => readMockDefaults(block('mock_resource "invalid" { defaults = 1 }', 'mock_resource'), { scope: {} }), /known object/u);
  assert.equal(readMockOverrideDuring(plain, 'plan'), 'plan');
  assert.equal(readMockOverrideDuring(block('mock_provider "plan" { override_during = plan }', 'mock_provider'), 'apply'), 'plan');
  assert.equal(readMockOverrideDuring(block('mock_provider "apply" { override_during = apply }', 'mock_provider'), 'plan'), 'apply');
  assert.throws(() => readMockOverrideDuring(block('mock_provider "bad" { override_during = "plan" }', 'mock_provider'), 'apply'), /unquoted keyword/u);

  await assert.rejects(parseMockProviders([block('mock_provider {}', 'mock_provider')], { scope: {} }, process.cwd()), /requires a provider name/u);
  await assert.rejects(parseMockProviders([
    block('mock_provider "example" {}', 'mock_provider'), block('mock_provider "example" {}', 'mock_provider'),
  ], { scope: {} }, process.cwd()), /declared more than once/u);
  await assert.rejects(parseMockProviders([block('mock_provider "example" { alias = 1 }', 'mock_provider')], { scope: {} }, process.cwd()), /known string/u);
  await assert.rejects(parseMockProviders([block('mock_provider "example" {\n  mock_resource {}\n}', 'mock_provider')], { scope: {} }, process.cwd()), /requires a resource or data source type label/u);
});

test('test variable and check helpers preserve invalid assignments and expected failures', () => {
  const validVariable = block('variable "count" { type = number }', 'variable');
  const invalidVariable = block('variable "name" { type = string }', 'variable');
  const namelessVariable = { ...validVariable, labels: [] };
  const variables = typedTestVariables(new Map([
    ['count', stringValue('4')],
    ['name', numberValue(3)],
    ['raw', stringValue('preserved')],
    ['missing', stringValue('unused')],
  ]), [validVariable, invalidVariable, block('variable "raw" {}', 'variable'), namelessVariable]);
  assert.equal(variables.get('count').value.numerator, 4n);
  assert.equal(variables.get('name').type.kind, 'number');
  assert.equal(variables.get('raw').value, 'preserved');

  const run = block('run "check" { expect_failures = [check.ready] }');
  assert.deepEqual(checkTestFailures(run), ['The checkable object, check.ready, was expected to report an error but did not.']);
  assert.deepEqual(checkTestFailures(run, undefined, 'check.ready'), []);
  assert.match(checkTestFailures(run, undefined, 'check.other')[0], /check.ready.*expected to report/u);
  assert.deepEqual(checkTestFailures(run, { check_results: [{ address: 'check.ready', status: 'fail', problems: [] }] }), []);
  assert.deepEqual(checkTestFailures(block('run "no_expected" {}'), {
    check_results: [{ address: 'check.other', status: 'error', problems: ['provider failed'] }],
  }), ['provider failed']);
  assert.deepEqual(checkTestFailures(block('run "fallback" {}'), {
    check_results: [{ address: 'check.other', status: 'fail', problems: [] }],
  }), ['check.other: check failed.']);
});

test('test assertions, filters, and diagnostics retain useful locations and details', () => {
  const assertion = block(`run "assertions" {
  assert {
    condition = var.enabled
    error_message = "disabled"
  }
  assert {
    condition = var.disabled
    error_message = var.detail
  }
  assert {
    condition = true
  }
}`, 'run');
  const context = { scope: { var: objectValue(new Map([
    ['enabled', { type: boolType, state: 'known', value: true, sensitive: false }],
    ['disabled', { type: boolType, state: 'known', value: false, sensitive: false }],
    ['detail', numberValue(7n)],
  ])) } };
  const diagnostics = assertRun(assertion, context);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0].detail, /condition evaluated to false/u);
  assert.equal(assertRun(block('run "empty" {\n  assert {\n  }\n}'), context).length, 0);
  const extendedAssertions = block(`run "extended" {
  assert {
    condition = var.disabled
    error_message = "explicit failure"
  }
  assert {
    condition = var.missing
    error_message = "unknown"
  }
  assert {
    condition = "not a bool"
    error_message = "invalid"
  }
  assert {
    condition = missing.value
    error_message = "evaluation failed"
  }
}`);
  const extendedFailures = assertRun(extendedAssertions, context);
  assert.equal(extendedFailures.length, 4);
  assert.ok(extendedFailures.some((diagnostic) => diagnostic.detail === 'explicit failure'));
  assert.ok(extendedFailures.some((diagnostic) => diagnostic.summary === 'Invalid assertion condition'));

  assert.equal(matchesFilter('/project', '/project/tests/basic.tftest.hcl', []).valueOf(), true);
  assert.equal(matchesFilter('/project', '/project/tests/basic.tftest.hcl', ['tests/basic.tftest.hcl']), true);
  assert.equal(matchesFilter('/project', '/project/tests/basic.tftest.hcl', ['basic.tftest.hcl']), true);
  assert.equal(matchesFilter('/project', '/project/tests/basic.tftest.hcl', ['other.tftest.hcl']), false);

  assert.equal(testErrorDiagnostic(new EvaluationError('evaluation failed')).summary, 'evaluation failed');
  const errorRange = expression('missing.value').range;
  assert.equal(testErrorDiagnostic(new EvaluationError('located failure', errorRange)).range, errorRange);
  const planning = new PlanningError('planning failed', undefined, [{ severity: 'error', summary: 'provider failed' }]);
  assert.equal(testErrorDiagnostic(planning).summary, 'provider failed');
  const sourceBlock = block('run "source" {}');
  assert.equal(testErrorDiagnostic(new PlanningError('located planning failure', sourceBlock)).range, sourceBlock.range);
  assert.equal(testErrorDiagnostic(new Error('plain failure')).summary, 'plain failure');
  assert.equal(testErrorDiagnostic('string failure').summary, 'string failure');
});
