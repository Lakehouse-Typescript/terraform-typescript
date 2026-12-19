import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parseHcl, parseHclExpression } from '../dist/hcl/parser.js';
import { referencesInExpression } from '../dist/hcl/references.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;
const marker = '$' + '{';

function run(directory, args, useReference) {
  const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

function interpolation(t, useReference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-template-interpolation-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), [
    'variable "name" { default = "world" }',
    'variable "groups" { default = [{ name = "group", members = ["a", "b"] }] }',
    'resource "terraform_data" "first" { input = "ready" }',
    'resource "terraform_data" "second" {',
    '  input = "value ' + marker + 'join("", [terraform_data.first.output])}"',
    '}',
    'locals {',
    '  joined = "hello ' + marker + 'join(", ", ["a", "b"])}"',
    '  conditional = "' + marker + 'true ? "yes" : "no"}"',
    '  nested = "' + marker + 'format("%s", "' + marker + 'var.name}")}"',
    '  object = "' + marker + '{ a = "}" }.a}"',
    '  multiline = "' + marker + 'join(',
    '    ", ",',
    '    ["a", "b"]',
    '  )}"',
    '  comment = "' + marker + '1 /* } */ + 2}"',
    '  unicode = "\\u0024{1 + 2}|\\u0025{if true}|\\u0024' + marker + '1 + 2}"',
    '  unicode_brace = "$\\u007b1 + 2}"',
    '  unicode_loop = "%{ for foo-bar, α in [\"a\", \"b\"] }' + marker + 'foo-bar}:' + marker + 'α};%{ endfor }"',
    '  loop = "%{ for group in var.groups }' + marker + 'group.name}:%{ for member in group.members }'
      + marker + 'member}%{ endfor };%{ endfor }"',
    '}',
    'output "values" {',
    '  value = { joined = local.joined, conditional = local.conditional, nested = local.nested,',
    '    object = local.object, multiline = local.multiline, comment = local.comment, loop = local.loop,',
    '    unicode = local.unicode, unicode_brace = local.unicode_brace, unicode_loop = local.unicode_loop }',
    '}',
    'output "dependency" { value = terraform_data.second.output }',
    '',
  ].join('\n'));
  run(directory, ['init', '-no-color'], useReference);
  run(directory, ['apply', '-auto-approve', '-no-color'], useReference);
  const outputs = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8')).outputs;
  assert.deepEqual(outputs.values.value, {
    joined: 'hello a, b', conditional: 'yes', nested: 'world', object: '}',
    multiline: 'a, b', comment: 3, loop: 'group:ab;', unicode: '${1 + 2}|%{if true}|$3', unicode_brace: '${1 + 2}', unicode_loop: '0:a;1:b;',
  });
  assert.equal(outputs.dependency.value, 'value ready');
}

test('evaluates quoted expressions and orders template dependencies', (t) => interpolation(t, false));
test('matches Terraform for quoted expressions', { skip: !reference }, (t) => interpolation(t, true));

test('extracts references inside nested quoted expressions', () => {
  const parsed = parseHclExpression('"' + marker + 'format("%s", "' + marker + 'var.name}")}"');
  assert.deepEqual(parsed.diagnostics, []);
  const references = referencesInExpression(parsed.expression);
  assert.deepEqual(references.map((reference) => reference.root), ['var']);
  assert.ok(parseHcl('x = "' + marker + 'var.name"\n').diagnostics.length);
});

test('keeps template loop variables out of dependency references', () => {
  const source = '"%{ for key, item in var.items }' + marker + 'item.name}%{ for child in item.children }'
    + marker + 'child.name}%{ endfor }%{ endfor }"';
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(referencesInExpression(parsed.expression).map((reference) => reference.root), ['var']);
  const unicode = parseHclExpression('"%{ for foo-bar, α in var.items }' + marker + 'foo-bar}:' + marker + 'α.name}%{ endfor }"');
  assert.deepEqual(unicode.diagnostics, []);
  assert.deepEqual(referencesInExpression(unicode.expression).map((reference) => reference.root), ['var']);
});

test('extracts references from whitespace-trimmed interpolations', () => {
  const parsed = parseHclExpression('"' + marker + '~ terraform_data.first.output ~}"');
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(referencesInExpression(parsed.expression).map((reference) => reference.root), ['terraform_data']);
});

test('ignores escaped template markers when extracting references and labels', () => {
  const parsed = parseHclExpression('"\\u0024{terraform_data.fake.output}' + marker + 'var.name}"');
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(referencesInExpression(parsed.expression).map((reference) => reference.root), ['var']);
  const block = parseHcl('example "\\u0024{literal}" {}');
  assert.deepEqual(block.diagnostics, []);
  assert.deepEqual(block.body.items[0].labels, ['${literal}']);
});
