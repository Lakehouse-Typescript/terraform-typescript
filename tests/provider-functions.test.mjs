import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { callTerraformBuiltinFunction, isWhollyKnown, renderExpression } from '../dist/runtime/terraform-provider-functions.js';
import { booleanValue, dynamicType, listValue, numberValue, objectValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(root, 'dist/cli.js');
const fixture = join(root, 'tests/fixtures/function-provider.mjs');
const reference = process.env.TERRAFORM_REFERENCE;

function project(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-functions-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const trace = join(directory, 'trace.jsonl');
  const config = join(directory, 'cli.tfrc');
  writeFileSync(config, 'provider_installation {\n  direct {}\n}\n');
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  const install = (name, mode = '', providerFixture = fixture) => {
    const arch = process.arch === 'x64' ? 'amd64' : process.arch;
    const bin = join(directory, '.terraform/providers/registry.terraform.io/example', name, '0.1.0', process.platform + '_' + arch);
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'terraform-provider-' + name + '_v0.1.0'),
      '#!/bin/sh\nexport TF_FUNCTION_FIXTURE_MODE=' + quote(mode) + '\nexec '
      + quote(process.execPath) + ' ' + quote(providerFixture) + ' "$@"\n', { mode: 0o755 });
  };
  const lock = (names) => {
    writeFileSync(join(directory, '.terraform.lock.hcl'), names.map((name) =>
      'provider "registry.terraform.io/example/' + name + '" {\n  version = "0.1.0"\n}\n').join(''));
    for (const name of names) lockProviderFixture(directory, 'registry.terraform.io/example/' + name);
  };
  const run = (args, { input = '', terraform = false, env = {} } = {}) => {
    const result = spawnSync(terraform ? reference : process.execPath, terraform ? args : [cli, ...args], {
      cwd: directory, input, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, TF_DATA_DIR: join(directory, '.terraform'), TF_CLI_CONFIG_FILE: config,
        CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', TF_FUNCTION_FIXTURE_TRACE: trace, ...env },
    });
    assert.ifError(result.error);
    return result;
  };
  const console = (expression, options = {}) => run(['console', '-no-color'], { input: expression + '\n', ...options });
  const events = () => {
    try { return readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); }
    catch { return []; }
  };
  return { directory, install, lock, run, console, events };
}

function requirements(name) {
  return 'terraform {\n  required_providers {\n    example = { source = "example/' + name + '" }\n  }\n}\n';
}

test('built-in provider functions encode and decode Terraform expressions', (t) => {
  const { directory, console } = project(t);
  writeFileSync(join(directory, 'main.tf'), 'terraform {\n  required_providers {\n    terraform = { source = "terraform.io/builtin/terraform" }\n  }\n}\n');
  const expressions = [
    'provider::terraform::encode_expr({ a = [1, true, null], b = "hi" })',
    'jsonencode(provider::terraform::encode_tfvars({z = 1, a = "hello", b = [1, 2]}))',
    'provider::terraform::decode_tfvars("x = 42\\ny = [true, false]")',
    'jsonencode(provider::terraform::encode_expr({ "foo-bar" = 1, "123" = 2, "a b" = 3, "é" = 4 }))',
    'jsonencode(provider::terraform::encode_expr([{a = 1}, {b = 2}]))',
    'jsonencode(provider::terraform::encode_tfvars({ a = 1, longer = 2, z = { a = 1, longest = 3 } }))',
    'jsonencode(provider::terraform::encode_expr({ a = [[{x=1},{y=2}],[{z=3},{k=4}]], b = [{x={a=1,b=2}},{y=2}] }))',
    'jsonencode(provider::terraform::encode_expr("$${hello} %%{hi}"))',
    'provider::terraform::encode_expr(sensitive("secret"))',
  ];
  for (const expression of expressions) {
    const actual = console(expression);
    assert.equal(actual.status, 0, actual.stderr);
    assert.equal(actual.stderr, '', expression);
    if (reference) {
      const expected = console(expression, { terraform: true });
      assert.equal(actual.stdout, expected.stdout, expression);
      assert.equal(expected.stderr, '', expression);
    }
  }
  assert.match(console('provider::terraform::encode_tfvars({ "bad key" = 1 })').stderr, /invalid variable name/i);
  assert.match(console('provider::terraform::decode_tfvars("x = upper(\\"hi\\")")').stderr, /function calls/i);
  assert.match(console('provider::terraform::encode_expr(null)').stderr, /null/i);
  writeFileSync(join(directory, 'main.tf'), '');
  assert.match(console('provider::terraform::encode_expr("x")').stderr, /required_providers/);
});

test('unknown dynamic values retain their concrete type on the provider wire', () => {
  const encoded = encodeDynamicValue(unknownValue(stringType), dynamicType);
  assert.equal(Buffer.from(encoded.msgpack).toString('hex'), '92c40822737472696e6722d40000');
});

test('rejects malformed built-in provider function inputs', () => {
  assert.throws(() => callTerraformBuiltinFunction('decode_tfvars', [stringValue('value =')]), /Invalid tfvars syntax/);
  assert.throws(() => callTerraformBuiltinFunction('decode_tfvars', [stringValue('resource "example" {}')]), /blocks are not allowed/);
  assert.throws(() => callTerraformBuiltinFunction('encode_tfvars', [stringValue('value')]), /must be an object/);
});

test('provider function helpers preserve marks and render complete HCL value shapes', () => {
  const unknown = unknownValue(stringType);
  assert.equal(isWhollyKnown(unknown), false);
  assert.equal(isWhollyKnown(objectValue(new Map([['nested', listValue([unknown])]]))), false);
  assert.equal(isWhollyKnown(objectValue(new Map())), true);
  assert.throws(() => renderExpression(numberValue('Inf')), /Cannot encode infinity/u);
  assert.equal(renderExpression(booleanValue(false)), 'false');
  assert.equal(renderExpression(stringValue('${value}%{if true}\n')), '"$${value}%%{if true}\\n"');
  assert.equal(renderExpression(objectValue(new Map([
    ['z-key', stringValue('last')], ['a', numberValue(2n)],
  ]))), '{\na = 2\nz-key = "last"\n}');
  assert.throws(() => renderExpression(unknownValue()), /unknown value/u);
  assert.throws(() => callTerraformBuiltinFunction('unknown', [stringValue('value')]), /Unknown provider function/u);
  assert.throws(() => callTerraformBuiltinFunction('encode_expr', []), /Exactly one argument/u);
  assert.throws(() => callTerraformBuiltinFunction('encode_expr', [stringValue('a'), stringValue('b')]), /Exactly one argument/u);
  assert.equal(callTerraformBuiltinFunction('decode_tfvars', [unknown]).state, 'unknown');
  assert.equal(callTerraformBuiltinFunction('encode_expr', [unknown]).state, 'unknown');

  const ephemeral = stringValue('value');
  ephemeral.ephemeral = true;
  const encoded = callTerraformBuiltinFunction('encode_expr', [ephemeral]);
  assert.equal(encoded.value, '"value"');
  assert.equal(encoded.ephemeral, true);
});

test('provider functions in dynamic templates survive saved plans', (t) => {
  const { directory, run } = project(t);
  writeFileSync(join(directory, 'main.tf'), [
    'terraform {',
    '  required_providers { terraform = { source = "terraform.io/builtin/terraform" } }',
    '}',
    'variable "template" { default = "$${provider::terraform::encode_expr({ a = 1 })}" }',
    'output "result" {',
    '  value = [templatestring(var.template, {}), core::templatefile("${path.module}/input.tftpl", {})]',
    '}',
  ].join('\n'));
  writeFileSync(join(directory, 'input.tftpl'), '${provider::terraform::encode_expr({ a = 1 })}');
  let expected;
  if (reference) {
    const planned = run(['plan', '-input=false', '-out=reference.bin', '-no-color'], { terraform: true });
    assert.equal(planned.status, 0, planned.stderr);
    const shown = run(['show', '-json', 'reference.bin'], { terraform: true });
    assert.equal(shown.status, 0, shown.stderr);
    expected = JSON.parse(shown.stdout).planned_values.outputs.result.value;
  }
  const planned = run(['plan', '-input=false', '-out=plan.bin', '-no-color']);
  assert.equal(planned.status, 0, planned.stderr);
  const applied = run(['apply', '-no-color', 'plan.bin']);
  assert.equal(applied.status, 0, applied.stderr);
  const outputs = run(['output', '-json']);
  assert.equal(outputs.status, 0, outputs.stderr);
  const value = JSON.parse(outputs.stdout).result.value;
  assert.deepEqual(value, ['{\n  a = 1\n}', '{\n  a = 1\n}']);
  if (expected) assert.deepEqual(value, expected);
});

test('the built-in provider initializes and reports its schema without a plugin', (t) => {
  const { directory, run } = project(t);
  writeFileSync(join(directory, 'main.tf'), [
    'terraform {',
    '  required_providers {',
    '    terraform = { source = "terraform.io/builtin/terraform" }',
    '  }',
    '}',
    'resource "terraform_data" "example" { input = 1 }',
  ].join('\n'));
  const initialized = run(['init', '-input=false', '-lockfile=readonly', '-no-color']);
  assert.equal(initialized.status, 0, initialized.stderr);
  const actual = run(['providers', 'schema', '-json']);
  assert.equal(actual.status, 0, actual.stderr);
  const schema = JSON.parse(actual.stdout).provider_schemas['terraform.io/builtin/terraform'];
  assert.ok(schema.functions.encode_expr);
  assert.ok(schema.resource_schemas.terraform_data);
  if (reference) {
    const expected = run(['providers', 'schema', '-json'], { terraform: true });
    assert.equal(expected.status, 0, expected.stderr);
    assert.deepEqual(JSON.parse(actual.stdout), JSON.parse(expected.stdout));
  }
});

for (const protocol of ['5', '6']) {
  test('provider protocol ' + protocol + ' functions use one connection and respect parameter rules',
    { skip: process.platform === 'win32' }, (t) => {
      const { directory, install, lock, run, console, events } = project(t);
      install('example');
      lock(['example']);
      writeFileSync(join(directory, 'main.tf'), requirements('example') + 'variable "pending" { type = string }\n');
      const env = { TF_FUNCTION_FIXTURE_PROTOCOL: protocol };
      const expression = 'jsonencode([provider::example::echo(42), provider::example::join(",", ["a", "b"]...), provider::example::nullable(null), provider::example::inspect(var.pending)])';
      const actual = console(expression, { env });
      assert.equal(actual.status, 0, actual.stderr);
      assert.equal(actual.stderr, '');
      assert.equal(actual.stdout.trim(), '"[\\"42\\",\\"a,b\\",\\"null\\",\\"unknown\\"]"');
      const calls = events();
      assert.equal(calls.filter((entry) => entry.event === 'start').length, 1);
      assert.equal(calls.filter((entry) => entry.event === 'schema').length, 1);
      assert.equal(new Set(calls.map((entry) => entry.pid)).size, 1);
      const before = events().filter((entry) => entry.event === 'known').length;
      assert.match(console('provider::example::known({ nested = var.pending })', { env }).stdout, /known after apply/);
      assert.equal(events().filter((entry) => entry.event === 'known').length, before);
      assert.match(console('provider::example::echo(null)', { env }).stderr, /must not be null/i);
      assert.match(console('provider::example::fail("x")', { env }).stderr, /fixture rejected the value/i);
      assert.match(console('provider::example::echo(sensitive("secret"))', { env }).stdout, /sensitive value/);
      assert.match(console('[provider::example::changing(), provider::example::changing()]', { env }).stderr, /inconsistent results/);
      if (reference && protocol === '6') {
        const expected = console(expression, { terraform: true, env });
        assert.equal(actual.stdout, expected.stdout, expected.stderr);
        const actualSchema = run(['providers', 'schema', '-json'], { env });
        const expectedSchema = run(['providers', 'schema', '-json'], { terraform: true, env });
        assert.equal(actualSchema.status, 0, actualSchema.stderr);
        assert.equal(expectedSchema.status, 0, expectedSchema.stderr);
        const source = 'registry.terraform.io/example/example';
        assert.deepEqual(JSON.parse(actualSchema.stdout).provider_schemas[source].functions,
          JSON.parse(expectedSchema.stdout).provider_schemas[source].functions);
      }
    });
}

test('module function sources survive saved plans and apply', { skip: process.platform === 'win32' }, (t) => {
  const { directory, install, lock, run, events } = project(t);
  install('one', 'root:');
  install('two', 'child:');
  lock(['one', 'two']);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'main.tf'), requirements('one') + [
    'module "child" { source = "./child" }',
    'locals { value = provider::example::decorate("root") }',
    'output "result" { value = [local.value, module.child.value] }',
  ].join('\n') + '\n');
  writeFileSync(join(directory, 'child/main.tf'), requirements('two') + [
    'variable "template" { default = "$${provider::example::decorate(value)}" }',
    'resource "terraform_data" "seed" { input = "value" }',
    'resource "terraform_data" "next" { input = provider::example::decorate(terraform_data.seed.output) }',
    'output "value" { value = templatestring(var.template, { value = terraform_data.next.output }) }',
  ].join('\n') + '\n');
  const planned = run(['plan', '-out=plan.bin', '-no-color']);
  assert.equal(planned.status, 0, planned.stderr);
  const applied = run(['apply', '-no-color', 'plan.bin']);
  assert.equal(applied.status, 0, applied.stderr);
  const outputs = run(['output', '-json']);
  assert.equal(outputs.status, 0, outputs.stderr);
  assert.deepEqual(JSON.parse(outputs.stdout).result.value, ['root:root', 'child:child:value']);
  assert.ok(events().filter((entry) => entry.event === 'decorate').length >= 3);
});

test('validate resolves provider functions in locals and outputs', { skip: process.platform === 'win32' }, (t) => {
  const { directory, install, lock, run } = project(t);
  install('example');
  lock(['example']);
  writeFileSync(join(directory, 'main.tf'), requirements('example') + [
    'locals { greeting = provider::example::echo("hello") }',
    'resource "terraform_data" "example" { input = local.greeting }',
    'output "greeting" { value = provider::example::echo("hello") }',
  ].join('\n'));
  const valid = run(['validate', '-no-color']);
  assert.equal(valid.status, 0, valid.stderr);
  writeFileSync(join(directory, 'main.tf'), requirements('example') + 'output "bad" { value = provider::example::missing("x") }\n');
  const invalid = run(['validate', '-no-color']);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /missing/);
});

test('test assertions use the configured provider functions', (t) => {
  const { directory, run } = project(t);
  writeFileSync(join(directory, 'main.tf'), [
    'terraform {',
    '  required_providers { terraform = { source = "terraform.io/builtin/terraform" } }',
    '}',
    'output "encoded" { value = provider::terraform::encode_expr({ a = 1 }) }',
  ].join('\n'));
  writeFileSync(join(directory, 'example.tftest.hcl'), [
    'run "check" {',
    '  command = plan',
    '  assert {',
    '    condition = output.encoded == provider::terraform::encode_expr({ a = 1 })',
    '    error_message = "Unexpected value"',
    '  }',
    '}',
  ].join('\n'));
  const actual = run(['test', '-no-color']);
  assert.equal(actual.status, 0, actual.stdout + actual.stderr);
  assert.match(actual.stdout, /1 passed/);
  if (reference) {
    const expected = run(['test', '-no-color'], { terraform: true });
    assert.equal(expected.status, 0, expected.stdout + expected.stderr);
  }
});

test('queries evaluate provider functions in locals', { skip: process.platform === 'win32' }, (t) => {
  const { directory, install, lock, run } = project(t);
  install('example', '', join(root, 'tests/fixtures/query-provider.mjs'));
  lock(['example']);
  writeFileSync(join(directory, 'main.tf'), [
    'terraform {',
    '  required_providers {',
    '    example = { source = "example/example" }',
    '    terraform = { source = "terraform.io/builtin/terraform" }',
    '  }',
    '}',
    'locals { prefix = provider::terraform::decode_tfvars("prefix = \\"first\\"").prefix }',
  ].join('\n'));
  writeFileSync(join(directory, 'example.tfquery.hcl'), [
    'list "example_item" "first" {',
    '  provider = example',
    '  config { filter = local.prefix }',
    '}',
  ].join('\n'));
  const actual = run(['query', '-json']);
  assert.equal(actual.status, 0, actual.stdout + actual.stderr);
  assert.match(actual.stdout, /first-0/);
});
