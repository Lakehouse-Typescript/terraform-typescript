import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { decodeTerraformYaml } from '../dist/runtime/yaml-functions.js';
import { toJsonText } from '../dist/runtime/value.js';

const cases = [
  ['---', 'null'],
  ['!!str true', '"true"'],
  ['!!null true', 'true'],
  ['!!int false', 'false'],
  ['!!bool 12', '12'],
  ['!!timestamp 1.5', '1.5'],
  ['!!int "123"', '"123"'],
  ['!!null "hello"', 'null'],
  ['!!null "true"', '"true"'],
  ['!!int 0b101', '5'],
  ['!!float 0o12', '10'],
  ['0b101', '"0b101"'],
  ['!!binary YWJj', '"YWJj"'],
  ['|-\n  true', '"true"'],
  ['!!map {a: 1}', '{"a":1}'],
  ['!!seq [a, b]', '["a","b"]'],
  ['x: {<<: {a: 1}, a: 2}', '{"x":{"a":2}}'],
  ['x: {a: 2, <<: {a: 1}}', '{"x":{"a":1}}'],
  ['base: &d {track: "007"}\nservice: {"<<": *d}', '{"base":{"track":"007"},"service":{"track":"007"}}'],
  ["x: {'<<': {a: 1}}", '{"x":{"a":1}}'],
  ['x: {!!str <<: {a: 1}}', '{"x":{"<<":{"a":1}}}'],
  ['[&v 9007199254740993, *v, &v false, *v, &v null, *v]', '[9007199254740993,9007199254740993,false,false,null,null]'],
  ['a: &k {before: &k 2}\nafter: *k', '{"a":{"before":2},"after":{"before":2}}'],
  ['a: &k 1\nentry: {&k key: app}\nafter: *k', '{"a":1,"entry":{"key":"app"},"after":1}'],
  ['value: <<', '{"value":"<<"}'],
  ['|-\n  one\u2028  two\n  end\n', '"one\u2028two\\nend"'],
];

const invalid = [
  '', ' ', '# comment', '...', '! true', '!!int hello', '!!bool hello',
  '!!timestamp hello', '!!map foo', '!!seq foo', '!!merge <<',
  '!!binary not-base64', 'x: {<<: [{a: 1}, {b: 2}]}',
  '---\na: 1\n---\nb: 2',
  'x: {"<<": "bad"}', '&key app: retail\nname: *key', '[*missing, &missing 1]',
  'a: &k {b: &k 1, c: *k}', 'a: &k 1\nb: &k [*k]',
];

test('decodes YAML scalar tags and mappings using Terraform rules', () => {
  for (const [source, expected] of cases) {
    assert.equal(toJsonText(decodeTerraformYaml(source)), expected, source);
  }
  for (const source of invalid) assert.throws(() => decodeTerraformYaml(source), undefined, source);
});

test('YAML decoding matches Terraform', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-yaml-parity-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sources = [...cases.map(([source]) => source), ...invalid];
  const input = 'jsonencode([' + sources.map((source) =>
    'try(jsonencode(yamldecode(' + JSON.stringify(source) + ')), "error")').join(',') + '])\n';
  const reference = spawnSync(process.env.TERRAFORM_REFERENCE, ['console', '-no-color'], {
    cwd: directory, input, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1' },
  });
  assert.ifError(reference.error);
  assert.equal(reference.status, 0, reference.stderr);
  const expected = JSON.parse(JSON.parse(reference.stdout.trim()));
  for (let index = 0; index < sources.length; index += 1) {
    let actual;
    try { actual = toJsonText(decodeTerraformYaml(sources[index])); }
    catch { actual = 'error'; }
    if (actual === 'error' || expected[index] === 'error') {
      assert.equal(actual, expected[index], sources[index]);
    } else {
      assert.deepEqual(JSON.parse(actual), JSON.parse(expected[index]), sources[index]);
    }
  }
});
