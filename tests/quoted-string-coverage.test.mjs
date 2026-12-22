import assert from 'node:assert/strict';
import test from 'node:test';
import { readQuotedEscape } from '../dist/hcl/quoted-string.js';

test('decodes simple and Unicode quoted-string escapes', () => {
  for (const [escape, expected] of [
    ['n', '\n'],
    ['r', '\r'],
    ['t', '\t'],
    ['"', '"'],
    ['\\', '\\'],
  ]) {
    assert.deepEqual(readQuotedEscape(`\\${escape}`, 0), { value: expected, next: 2 });
  }

  assert.deepEqual(readQuotedEscape('\\u03bb', 0), { value: 'λ', next: 6 });
  assert.deepEqual(readQuotedEscape('\\U0001F600', 0), { value: '😀', next: 10 });
  assert.deepEqual(readQuotedEscape('\\U0010FFFF', 0), { value: String.fromCodePoint(0x10ffff), next: 10 });
});

test('rejects unknown, malformed, and invalid Unicode escapes', () => {
  for (const source of ['', '\\q', '\\u12', '\\u0x00', '\\U00110000', '\\uD800', '\\uDFFF']) {
    assert.equal(readQuotedEscape(source, 0), undefined, JSON.stringify(source));
  }

  assert.deepEqual(readQuotedEscape('\\uE000', 0), { value: '\uE000', next: 6 });
});
