import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclJson } from '../dist/hcl/json.js';

test('recovers from malformed JSON object properties and separators', () => {
  const missingNameQuote = parseHclJson('{name: 1, "kept": 2}');
  assert.match(missingNameQuote.diagnostics[0].summary, /quoted property name/);
  assert.deepEqual(missingNameQuote.value.properties.map(({ key }) => key), ['kept']);

  const missingNameQuoteAtEnd = parseHclJson('{name: 1}');
  assert.match(missingNameQuoteAtEnd.diagnostics[0].summary, /quoted property name/);
  assert.deepEqual(missingNameQuoteAtEnd.value.properties, []);

  const missingColon = parseHclJson('{"broken" nope, "kept": 2}');
  assert.match(missingColon.diagnostics[0].summary, /after property name/);
  assert.deepEqual(missingColon.value.properties.map(({ key }) => key), ['kept']);

  const missingComma = parseHclJson('{"first": 1 "second": 2, "third": 3}');
  assert.match(missingComma.diagnostics[0].summary, /after property value/);
  assert.deepEqual(missingComma.value.properties.map(({ key }) => key), ['first', 'third']);

  const unrecoverable = parseHclJson('{"broken" nope}');
  assert.ok(unrecoverable.diagnostics.some(({ summary }) => /after property name/.test(summary)));
});

test('recovers from malformed JSON array separators and values', () => {
  const missingComma = parseHclJson('[1 2, 3]');
  assert.match(missingComma.diagnostics[0].summary, /after array item/);
  assert.deepEqual(missingComma.value.items.map(({ raw }) => raw), ['1', '3']);

  const unrecoverable = parseHclJson('[1 2]');
  assert.ok(unrecoverable.diagnostics.some(({ summary }) => /after array item/.test(summary)));
  assert.deepEqual(unrecoverable.value.items.map(({ raw }) => raw), ['1']);

  const invalidValue = parseHclJson('[? , true]');
  assert.ok(invalidValue.diagnostics.some(({ summary }) => /Expected a JSON value/.test(summary)));
  assert.deepEqual(invalidValue.value.items.map(({ kind }) => kind), ['boolean']);
});

test('reports invalid strings, numbers, trailing content, and CRLF positions', () => {
  const invalidString = parseHclJson(String.raw`"bad\q"`);
  assert.ok(invalidString.diagnostics.some(({ summary }) => /Invalid escape/.test(summary)));

  const invalidNumber = parseHclJson('-x');
  assert.ok(invalidNumber.diagnostics.some(({ summary }) => /Invalid JSON number/.test(summary)));
  assert.ok(invalidNumber.diagnostics.some(({ summary }) => /Unexpected content/.test(summary)));

  const trailing = parseHclJson('true false');
  assert.match(trailing.diagnostics[0].summary, /Unexpected content/);

  const afterCrLf = parseHclJson('{"value":\r\n?}');
  const expectedValue = afterCrLf.diagnostics.find(({ summary }) => /Expected a JSON value/.test(summary));
  assert.equal(expectedValue.range.start.line, 2);
  assert.equal(expectedValue.range.start.column, 1);

  const afterLf = parseHclJson('{"value":\n?}');
  const expectedValueAfterLf = afterLf.diagnostics.find(({ summary }) => /Expected a JSON value/.test(summary));
  assert.equal(expectedValueAfterLf.range.start.line, 2);
  assert.equal(expectedValueAfterLf.range.start.column, 1);

  assert.deepEqual(parseHclJson('{"one":1,"two":2}').value.properties.map(({ key }) => key), ['one', 'two']);
});

test('reports unterminated JSON containers and strings', () => {
  const object = parseHclJson('{"value": 1');
  assert.ok(object.diagnostics.some(({ summary }) => /close JSON object/u.test(summary)));

  const array = parseHclJson('[1');
  assert.ok(array.diagnostics.some(({ summary }) => /close JSON array/u.test(summary)));

  for (const source of ['"unfinished', '"unfinished\n']) {
    const parsed = parseHclJson(source);
    assert.ok(parsed.diagnostics.some(({ summary }) => /Unterminated JSON string/u.test(summary)));
  }
});
