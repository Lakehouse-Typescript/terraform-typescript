import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';

const reference = process.env.TERRAFORM_REFERENCE;
const cases = [
  ['x {}', true],
  ['x foo "bar" { a = 1 }', true],
  ['x { a = { b = 1 } }', true],
  ['x { a = [\n  1,\n  2,\n] }', true],
  ['x { # comment\n  nested {}\n}', true],
  ['x { a = 1 /* comment\ncontinued */ }', true],
  ['x { a = (\n  1\n  + 2\n) }', true],
  ['x { a = f(\n  1\n, 2\n) }', true],
  ['x { a = [1\n, 2\n] }', true],
  ['x { a = item[\n  0\n] }', true],
  ['x = [for\n  item in [1] : item]', true],
  ['x = {for\n  key,\n  value in {a = 1} : key => value\n}', true],
  ['x = f(1)\ny = 2', true],
  ['x "$${literal}" {}', true],
  ['x { nested {} }', false],
  ['x { a = 1 b = 2 }', false],
  ['x { a = 1\n}', false],
  ['x {\n  a = 1 }', false],
  ['x {\n  nested {} }', false],
  ['x\n{}', false],
  ['x "label"\n{}', false],
  ['x { a = 1 +\n2 }', false],
  ['x { a = [1\n2] }', false],
  ['x "label${var.name}" {}', false],
];

test('enforces HCL block line boundaries and accepts legacy labels', () => {
  for (const [source, valid] of cases) {
    const result = parseHcl(source + '\n');
    assert.equal(result.diagnostics.length === 0, valid, source);
  }
  assert.deepEqual(parseHcl('x foo "bar" {}').body.items[0].labels, ['foo', 'bar']);
  assert.deepEqual(parseHcl('x "$${literal}" {}').body.items[0].labels, ['${literal}']);
});

test('matches Terraform for HCL block line boundaries', { skip: !reference }, () => {
  for (const [source, valid] of cases) {
    const result = spawnSync(reference, ['fmt', '-no-color', '-'], {
      input: source + '\n', encoding: 'utf8', timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status === 0, valid, source + result.stderr);
  }
});
