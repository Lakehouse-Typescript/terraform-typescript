import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { formatHcl } from '../dist/hcl/formatter.js';

const reference = process.env.TERRAFORM_REFERENCE;
const cases = [
  '',
  'a=1',
  '\n\n a=1\n\n\n',
  'a=1   ',
  'a=1\n  ',
  '  ',
  'a=1\r\nb=2\r\n',
  'variable "name" { default = "x" }\n',
  'locals { a=1 }\nlocals { longer=2 }\n',
  'resource "thing" "x" {\n name="a"\n long_name = "b"\n}\n',
  'locals {\n a={foo=1,bar=2}\n b=[1,2,3]\n}\n',
  'locals {\n a={\n foo=1\n bar=2\n }\n}\n',
  'locals {\n a=[\n 1,\n 2,\n ]\n}\n',
  'locals {\n a=[for v in var.foo:v.name]\n b={for k,v in var.foo:k=>v...}\n}\n',
  'locals {\n a=foo.bar[0].baz\n b=foo.*.bar\n c=foo[*].bar\n}\n',
  'locals {\n a=var.foo!=null?var.foo:"x"\n b=-1+2*(3+4)\n c=!var.foo\n}\n',
  'locals {\n a=join(",",[\n "a",\n "b",\n ])\n}\n',
  'resource "x" "y" {\n # hi\n foo=1 # first\n longfoo=2 # second\n}\n',
  'a=1 # hi\nlong=2\nthird=3 # c\n',
  'a=<<EOF\nhello\nEOF\nlong_name=1\n',
  'locals {\n foo=<<-EOT\n    hello\n      world\n EOT\n bar="x"\n}\n',
  'a="hi ${ var.x } and ${~ var.y ~}"\n',
  'a="%{ if true }yes%{ else }no%{ endif }"\n',
  'a="x ${{a=1}.a}"\n',
  'a="result: ${{ a = 1 }}"\n',
  'a=<<-EOF\n   hi ${ var.x }\n  EOF\nb=1\n',
  'locals {\n a=true?{a=1}:{b=2}\n}\n',
  'locals {\n a=(1+\n 2)\n}\n',
  'a=1 /* middle */ + 2\nb=3\n',
  'a=1 /* note */\nlonger=2 // first\nb=3 # second\n',
  'a=1 // first\nlonger=2 /* note */\nb=3 // second\n',
  'a=1 /* first */\nlonger=2 /* second */\n',
  'a=1 # first\nb="${\nfoo +\nbar\n}" # second\nc=2 # third\n',
  'a="foo ${\nfoo +\nbar\n}" # first\nlonger=2 # second\n',
  'a="${\nfoo +\nbar\n}" # first\nb="${\nfoo +\nbar\n}" # second\n',
  'a=- 1\nb=2 * -3\n',
  'a="${format("%s", "x")}"\n',
  'a="${var.x}" # value\nb="${1+2}"\n',
  'a={b="${var.x}",c="${var.y}"}\n',
  'a=upper("${var.x}")\nb="${var.x}"+1\n',
  'locals { value="${~ {a=1}.a ~}" }\n',
  'variable foo {}\nresource thing example {}\n',
  'x "fo\\u006f" {}\nx "a\\u0024{literal}" {}\n',
  'x /* header */ foo /* label */ bar {}\n',
  'variable "a" { type = "string" }\nvariable "b" { type = "list" }\n',
  'variable "a" { type = list }\nvariable "b" { type = map }\nvariable "c" { type = set }\n',
  'variable "a" { type = "number" }\nvariable "b" { type = "${string}" }\n',
  'a="${\n foo\n}"\n',
  'a="${foo +\n bar}"\n',
  'a="${(foo +\n bar)}"\n',
  'locals {\n a="${foo(\n 1,\n 2,\n)}"\n}\n',
  'a="${[\n 1,\n 2,\n]}"\n',
  'a="${{\n a=1\n b=2\n}}"\n',
  'a="${foo # hi\n}"\n',
  'a="${~foo +\n bar~}"\n',
  'locals {\n short="${first +\n second}"\n longer="${first ?\n second : third}"\n}\n',
];

test('formats inline and multiline HCL without changing its layout', () => {
  const result = formatHcl('locals {\n a={foo=1,bar=2}\n longer=[1,2]\n}\n');
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.formatted, 'locals {\n  a      = { foo = 1, bar = 2 }\n  longer = [1, 2]\n}\n');
  assert.equal(formatHcl('variable "x" { default=1 }\n').formatted, 'variable "x" { default = 1 }\n');
});

test('formats templates, heredocs, and expressions idempotently', () => {
  for (const source of cases) {
    const result = formatHcl(source);
    assert.deepEqual(result.diagnostics, [], source);
    const normalized = formatHcl(result.formatted).formatted;
    if (!/[ \t]+$/u.test(source)) assert.equal(normalized, result.formatted, source);
    assert.equal(formatHcl(normalized).formatted, normalized, source);
  }
});

test('preserves escaped template markers and template comments', () => {
  const source = 'locals {\n'
    + '  escaped = "path\\\\${var.name} $${literal} %%{ if true }"\n'
    + '  comment = "%{# keep this #}value"\n'
    + '}\n';
  const result = formatHcl(source);

  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.formatted, source);
});

test('keeps indentation when a nested expression closes one level at a time', () => {
  const source = 'locals {\n nested = { child = { key = "value"\n }\n }\n}\n';
  const result = formatHcl(source);

  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.formatted, 'locals {\n  nested = { child = { key = "value"\n    }\n  }\n}\n');
});

test('escapes special labels and preserves heredoc line-ending variants', () => {
  const labels = formatHcl('resource "thing" "quote\\" slash\\\\ line\\n carriage\\r tab\\t control\\u0001" {}');
  assert.deepEqual(labels.diagnostics, []);
  assert.match(labels.formatted, /quote\\" slash\\\\ line\\n carriage\\r tab\\t control\\u0001/u);

  const crlf = formatHcl('value = <<EOF\r\n  first\r\nEOF\r\n');
  assert.deepEqual(crlf.diagnostics, []);
  assert.match(crlf.formatted, /<<EOF\r\n/u);
  const withoutEnding = formatHcl('value = <<EOF\n  first\nEOF');
  assert.deepEqual(withoutEnding.diagnostics, []);
  assert.equal(withoutEnding.formatted.endsWith('\n'), false);
  const invalidTemplate = formatHcl('value = "${');
  assert.ok(invalidTemplate.diagnostics.some((diagnostic) => /Unterminated template sequence/u.test(diagnostic.summary)));
});

test('matches Terraform formatting', { skip: !reference }, () => {
  for (const source of cases) {
    const result = spawnSync(reference, ['fmt', '-no-color', '-'], {
      input: source, encoding: 'utf8', timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, source + result.stderr);
    const formatted = formatHcl(source).formatted;
    assert.equal(formatted.endsWith('\n') ? formatted : formatted + '\n', result.stdout, source);
  }
});
