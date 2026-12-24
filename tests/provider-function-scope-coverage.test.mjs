import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl, parseHclExpression } from '../dist/hcl/parser.js';
import {
  configurationMayUseProviderFunctions,
  expressionUsesProviderFunctions,
  invokeProviderFunction,
  withProviderFunctionModule,
  withProviderFunctionPlan,
  withProviderFunctionRuntime,
  withProviderFunctionScope,
  withProviderFunctionSources,
} from '../dist/runtime/provider-functions.js';
import { builtinTerraformProviderSource } from '../dist/providers/schema.js';
import { stringValue, withEphemeral, withSensitive } from '../dist/runtime/value.js';

function configuration(source) {
  const parseResult = parseHcl(source, 'provider-functions-scope.tf');
  assert.deepEqual(parseResult.diagnostics, []);
  return { files: [{ filename: 'provider-functions-scope.tf', parseResult }] };
}

function blocks(source) {
  return configuration(source).files[0].parseResult.body.items.filter((item) => item.kind === 'block');
}

const builtinConfiguration = configuration(`terraform {
  required_providers {
    terraform = { source = "terraform.io/builtin/terraform" }
  }
}`);

test('scopes provider functions to declared configuration and module plans', async () => {
  assert.equal(await withProviderFunctionRuntime(() => withProviderFunctionRuntime(() => 'nested')), 'nested');
  assert.equal(withProviderFunctionSources(new Map(), '/tmp', () => 'outside'), 'outside');
  assert.throws(() => withProviderFunctionSources(new Map(), '/tmp', () =>
    invokeProviderFunction('provider::terraform::encode_expr', [stringValue('x')])), /There is no function named/u);
  assert.throws(() => invokeProviderFunction('not-a-provider-function', []), /There is no function named/u);
  await assert.rejects(withProviderFunctionRuntime(() => withProviderFunctionSources(
    new Map([['terraform', builtinTerraformProviderSource]]), '/tmp', () =>
      invokeProviderFunction('provider::terraform::missing', []))), /provider has no function named/iu);

  const encoded = await withProviderFunctionRuntime(() => withProviderFunctionScope(
    builtinConfiguration, '/tmp', () => invokeProviderFunction('provider::terraform::encode_expr', [stringValue('ready')]),
  ));
  assert.equal(encoded.value, '"ready"');
  const wrapped = await withProviderFunctionRuntime(() => withProviderFunctionScope(
    builtinConfiguration, '/tmp', () => invokeProviderFunction('provider::terraform::encode_expr', [
      withEphemeral(withSensitive(stringValue('private'), true), true),
    ]),
  ));
  assert.equal(wrapped.sensitive, true);
  assert.equal(wrapped.ephemeral, true);

  const root = { address: '', blocks: [], children: [
    { address: 'module.child[0]', blocks: blocks(`terraform {
      required_providers {
        terraform = { source = "terraform.io/builtin/terraform" }
      }
    }`), children: [] },
  ] };
  const childResult = await withProviderFunctionRuntime(() => withProviderFunctionPlan('/tmp', root, () =>
    withProviderFunctionModule('module.child[0]', () =>
      invokeProviderFunction('provider::terraform::encode_expr', [stringValue('child')]))));
  assert.equal(childResult.value, '"child"');
  await assert.rejects(withProviderFunctionRuntime(() => withProviderFunctionPlan('/tmp', root, () =>
    withProviderFunctionModule('module.missing', () =>
      invokeProviderFunction('provider::terraform::encode_expr', [stringValue('child')])))), /There is no function named/u);
  assert.equal(withProviderFunctionPlan('/tmp', undefined, () => 'no plan'), 'no plan');
});

test('detects provider and template function calls from parsed configuration', () => {
  assert.equal(expressionUsesProviderFunctions(parseHclExpression('upper("value")').expression), false);
  assert.equal(expressionUsesProviderFunctions(parseHclExpression('provider::example::lookup("value")').expression), true);
  assert.equal(configurationMayUseProviderFunctions(configuration('output "value" { value = upper("x") }')), false);
  assert.equal(configurationMayUseProviderFunctions(configuration(
    'output "value" { value = provider::example::lookup("x") }',
  )), true);
  assert.equal(configurationMayUseProviderFunctions(configuration(`terraform {
    required_providers { example = { source = "example/example" } }
  }
  output "value" { value = templatestring("hello", {}) }`)), true);
  assert.equal(configurationMayUseProviderFunctions({ files: [{ filename: 'missing.tf' }] }), false);
});
