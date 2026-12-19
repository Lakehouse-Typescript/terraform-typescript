import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfiguration } from '../dist/config/loader.js';
import { loadVariableFile } from '../dist/config/variables.js';
import { installModuleTree } from '../dist/modules/installer.js';
import { collectVariables, parseVariableOverride } from '../dist/operations/planning.js';
import { parseHcl, parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import { formatValue } from '../dist/runtime/value.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function fixture(t, files) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-inputs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const filename = join(directory, name);
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, content);
  }
  return directory;
}

function variables(configuration, ...assignments) {
  const parsed = parseHcl(configuration, 'main.tf');
  assert.deepEqual(parsed.diagnostics, []);
  const overrides = new Map(assignments.map((assignment) => {
    const { name, value } = parseVariableOverride(assignment);
    return [name, value];
  }));
  return collectVariables(parsed.body.items, overrides);
}

function run(directory, args, options = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, TF_IN_AUTOMATION: '1', NO_COLOR: '1', ...options.env },
    ...options,
  });
  assert.ifError(result.error);
  return result;
}

test('text inputs use literal parsing for primitive and untyped variables', () => {
  for (const source of ['001', 'true', 'null', '"quoted"', '[1, 2]', '  spaced  ', '']) {
    for (const declaration of ['variable "value" {}', 'variable "value" { type = string }']) {
      const value = variables(declaration, `value=${source}`).get('value');
      assert.equal(value.type.kind, 'string');
      assert.equal(value.value, source);
    }
  }
  assert.equal(formatValue(variables('variable "value" { type = number }', 'value=001').get('value')), '1');
  assert.equal(variables('variable "value" { type = bool }', 'value=true').get('value').value, true);
});

test('complex and any constraints parse text as HCL and reject function calls', () => {
  const value = variables('variable "value" { type = list(string) }', 'value=[1, 2]').get('value');
  assert.equal(value.type.kind, 'list');
  assert.deepEqual(value.value.map((item) => item.value), ['1', '2']);
  assert.equal(variables('variable "value" { type = any }', 'value={ name = "example" }').get('value').type.kind, 'object');
  assert.throws(() => variables('variable "value" { type = any }', 'value=upper("hello")'), /Function calls are not allowed/);
  assert.throws(() => variables('variable "value" { type = list(string) }', 'value=[invalid'), /Invalid value for variable/);
});

test('primitive conversion follows Terraform boolean and numeric rules', () => {
  assert.equal(variables('variable "value" { type = bool }', 'value=1').get('value').value, true);
  assert.equal(variables('variable "value" { type = bool }', 'value=0').get('value').value, false);
  assert.throws(() => variables('variable "value" { type = bool }', 'value=TRUE'), /Invalid value for variable/);
  for (const [source, expected] of [
    ['"2" + "3"', '5'], ['"10" < "2"', 'false'], ['"false" || "true"', 'true'],
    ['"true" ? "yes" : "no"', '"yes"'], ['!"0"', 'true'],
  ]) {
    const parsed = parseHclExpression(source);
    assert.deepEqual(parsed.diagnostics, []);
    assert.equal(formatValue(evaluateExpression(parsed.expression)), expected);
  }
  const parsed = parseHclExpression('"hello" + "world"');
  assert.throws(() => evaluateExpression(parsed.expression), /Expected a number/);
});

test('collection constraints resolve any to one compatible element type', () => {
  const list = variables('variable "value" { type = list(any) }', 'value=["a", 1, true]').get('value');
  assert.equal(list.type.elementType.kind, 'string');
  assert.deepEqual(list.value.map((item) => item.value), ['a', '1', 'true']);
  const map = variables('variable "value" { type = map }', 'value={ a = "one", b = 2 }').get('value');
  assert.equal(map.type.elementType.kind, 'string');
  assert.equal(map.value.get('b').value, '2');
  const nested = variables('variable "value" { type = list(object({ item = any })) }',
    'value=[{ item = 1 }, { item = "two" }]').get('value');
  assert.equal(nested.type.elementType.attributes.get('item').kind, 'string');
  assert.equal(nested.value[0].value.get('item').value, '1');
  assert.throws(() => variables('variable "value" { type = list(any) }', 'value=[true, 1]'), /single compatible type/);
  assert.throws(() => variables('variable "value" { type = list(any) }', 'value=["a", [], "b"]'), /single compatible type/);
});

test('collection conversion functions use the same type inference', () => {
  for (const source of ['tolist(["a", 1])', 'toset(["a", 1])', 'tomap({ a = "a", b = 1 })']) {
    const parsed = parseHclExpression(source);
    assert.deepEqual(parsed.diagnostics, []);
    assert.equal(evaluateExpression(parsed.expression).type.elementType.kind, 'string');
  }
  const incompatible = parseHclExpression('tolist([true, 1])');
  assert.throws(() => evaluateExpression(incompatible.expression), /single compatible type/);
  for (const [functionName, type] of [
    ['tobool', 'bool'], ['tonumber', 'number'], ['tostring', 'string'],
    ['tolist', 'list'], ['tomap', 'map'], ['toset', 'set'],
  ]) {
    const parsed = parseHclExpression(`${functionName}(null)`);
    const value = evaluateExpression(parsed.expression);
    assert.equal(value.state, 'null');
    assert.equal(value.type.kind, type);
  }
  assert.equal(evaluateExpression(parseHclExpression('tobool("1")').expression).value, true);
});

test('non-nullable variables and optional attributes use their defaults for null', () => {
  const configuration = 'variable "value" {\n'
    + '  type = object({ name = optional(string, "fallback") })\n'
    + '  default = { name = "default" }\n  nullable = false\n}\n';
  assert.equal(variables(configuration, 'value=null').get('value').value.get('name').value, 'default');
  assert.equal(variables(configuration, 'value={ name = null }').get('value').value.get('name').value, 'fallback');
  assert.throws(() => variables('variable "value" {\n type = any\n nullable = false\n}', 'value=null'), /does not accept a null/);
});

test('variable files reject function calls', async (t) => {
  const directory = fixture(t, { 'inputs.tfvars': 'value = upper("hello")\n' });
  await assert.rejects(loadVariableFile(join(directory, 'inputs.tfvars')), /Function calls are not allowed/);
});

test('console and plan share variable precedence and preserve literal values', (t) => {
  const directory = fixture(t, {
    'main.tf': 'variable "value" { type = string }\noutput "result" { value = var.value }\n',
    'terraform.tfvars.json': '{"value":"default"}',
    'inputs.tfvars': 'value = "file"\n',
  });
  const consoleResult = run(directory, ['console', '-var=value=001', '-var-file=inputs.tfvars', '-var=value=002'], {
    input: 'var.value\n', env: { ...process.env, TF_VAR_value: 'environment', NO_COLOR: '1' },
  });
  assert.equal(consoleResult.status, 0, consoleResult.stderr);
  assert.equal(consoleResult.stdout.trim(), '"002"');
  const plan = run(directory, ['plan', '-var=value=001', '-out=plan.bin']);
  assert.equal(plan.status, 0, plan.stdout + plan.stderr);
  const apply = run(directory, ['apply', 'plan.bin', '-var=value=001']);
  assert.equal(apply.status, 0, apply.stdout + apply.stderr);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.outputs.result.value, '001');
});

test('test variable files preserve root and environment precedence', (t) => {
  const directory = fixture(t, {
    'main.tf': 'variable "message" { type = string }\noutput "result" { value = var.message }\n',
    'terraform.tfvars': 'message = "root"\n',
    'tests/root.tftest.hcl': 'run "check" {\n  command = plan\n'
      + '  assert {\n condition = output.result == "root"\n error_message = "Expected root."\n }\n}\n',
  });
  const env = { ...process.env, TF_VAR_message: 'environment', NO_COLOR: '1' };
  const result = run(directory, ['test'], { env });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  writeFileSync(join(directory, 'tests/terraform.tfvars.json'), '{"message":"test-directory"}');
  writeFileSync(join(directory, 'tests/root.tftest.hcl'), 'run "check" {\n  command = plan\n'
    + '  assert {\n condition = output.result == "test-directory"\n error_message = "Expected test directory."\n }\n}\n');
  const local = run(directory, ['test'], { env });
  assert.equal(local.status, 0, local.stdout + local.stderr);
  writeFileSync(join(directory, 'tests/root.tftest.hcl'), 'variables { message = "test-file" }\n'
    + 'run "check" {\n command = plan\n assert {\n condition = output.result == "test-file"\n'
    + ' error_message = "Expected test file."\n }\n}\n');
  const overridden = run(directory, ['test', '-var=message=cli'], { env });
  assert.equal(overridden.status, 0, overridden.stdout + overridden.stderr);
});

test('constant module sources use the declared variable type during installation', async (t) => {
  const directory = fixture(t, {
    'main.tf': 'variable "suffix" { type = string\n const = true }\n'
      + 'module "child" { source = "./child-${var.suffix}" }\n',
    'child-001/main.tf': 'output "name" { value = "child" }\n',
  });
  const configuration = await loadConfiguration(directory);
  const { value } = parseVariableOverride('suffix=001');
  const result = await installModuleTree(configuration, { directory, variables: new Map([['suffix', value]]) });
  assert.equal(result.root.children[0].source, './child-001');
});
