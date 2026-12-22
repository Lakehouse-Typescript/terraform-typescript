import assert from 'node:assert/strict';
import test from 'node:test';
import { findTemplateSequenceEnd, parseTemplateFor } from '../dist/hcl/template-scanner.js';

test('parses Unicode template loop names and rejects malformed loops', () => {
  assert.deepEqual(parseTemplateFor('key, value in var.items'), {
    keyVariable: 'key',
    valueVariable: 'value',
    collection: 'var.items',
  });
  assert.deepEqual(parseTemplateFor('значение in var.items'), {
    valueVariable: 'значение',
    collection: 'var.items',
  });
  for (const invalid of ['', 'value', 'key, value in ', '1value in items', 'key,, value in items']) {
    assert.equal(parseTemplateFor(invalid), undefined, invalid);
  }
});

test('finds template sequence ends through nested expressions and comments', () => {
  const cases = [
    '${value}',
    '${outer({ inner = 1 })}',
    '${"quoted } and \\u0024\\u007b text"}',
    '${"escaped $${marker} and %%{marker}"}',
    '${value # comment with }\n + other}',
    '${value // comment with }\r\n + other}',
    '${value /* comment with } */ + other}',
    '${<<EOF\nline with }\nEOF\n}',
    '${<<-EOF\n  line with }\n  EOF\n}',
  ];
  for (const source of cases) assert.equal(findTemplateSequenceEnd(source, 2), source.lastIndexOf('}'), source);
  assert.equal(findTemplateSequenceEnd('%{# comment #}', 2), '%{# comment #}'.lastIndexOf('}'));
  assert.equal(findTemplateSequenceEnd('%{~# comment #~}', 2), '%{~# comment #~}'.lastIndexOf('}'));
  assert.equal(findTemplateSequenceEnd('%{~# first #~} then #}', 2), '%{~# first #~} then #}'.indexOf('#~}') + 2);
  assert.equal(findTemplateSequenceEnd('%{# first #} then #~}', 2), '%{# first #} then #}'.indexOf('#}') + 1);
  assert.equal(findTemplateSequenceEnd('%{~# no closing marker', 2), -1);
});

test('returns -1 for malformed, unterminated, or excessively nested expressions', () => {
  for (const source of ['${"unterminated}', '${"line\nbreak"}', '${value /* missing', '${<<EOF\nmissing}']) {
    assert.equal(findTemplateSequenceEnd(source, 2), -1, source);
  }
  let nested = 'value';
  for (let index = 0; index < 260; index += 1) nested = `"\${${nested}}"`;
  assert.equal(findTemplateSequenceEnd(`\${${nested}}`, 2), -1);
});
