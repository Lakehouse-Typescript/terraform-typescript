import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclJson } from '../dist/hcl/json.js';
import {
  applySensitiveAttributePaths,
  serializedSensitiveAttributePaths,
} from '../dist/state/sensitive-attributes.js';
import { isSensitiveMark, listValue, mapValue, objectValue, stringValue } from '../dist/runtime/value.js';

function json(value) {
  const parsed = parseHclJson(JSON.stringify(value));
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.value);
  return parsed.value;
}

function value() {
  return objectValue(new Map([
    ['items', listValue([stringValue('first'), stringValue('second')])],
    ['lookup', mapValue(new Map([['token', stringValue('private')]]))],
  ]));
}

test('applies attribute and legacy index paths to nested state values', () => {
  const original = value();
  assert.strictEqual(applySensitiveAttributePaths(original, undefined), original);
  assert.strictEqual(applySensitiveAttributePaths(original, json('not a path array')), original);
  const marked = applySensitiveAttributePaths(original, json([
    [{ type: 'get_attr', value: 'items' }, { type: 'index', value: 1 }],
    [{ type: 'get_attr', value: 'lookup' }, { type: 'index', value: 'token' }],
  ]));
  assert.equal(isSensitiveMark(marked.value.get('items').value[1]), true);
  assert.equal(isSensitiveMark(marked.value.get('items').value[0]), false);
  assert.equal(isSensitiveMark(marked.value.get('lookup').value.get('token')), true);
  assert.match(serializedSensitiveAttributePaths(marked), /"items"/);
  assert.match(serializedSensitiveAttributePaths(marked), /"lookup"/);
  assert.equal(serializedSensitiveAttributePaths(value()), '[]');
});

test('converts typed numeric and string index keys while retaining legacy fallback', () => {
  const original = value();
  const marked = applySensitiveAttributePaths(original, json([
    [{ type: 'get_attr', value: 'items' }, { type: 'index', value: { type: 'number', value: '0' } }],
    [{ type: 'get_attr', value: 'lookup' }, { type: 'index', value: { type: 'string', value: 'token' } }],
  ]));
  assert.equal(isSensitiveMark(marked.value.get('items').value[0]), true);
  assert.equal(isSensitiveMark(marked.value.get('lookup').value.get('token')), true);

  const fallback = applySensitiveAttributePaths(original, json([
    [{ type: 'get_attr', value: 'items' }, { type: 'index', value: { type: 'unsupported', value: '0' } }],
  ]));
  assert.equal(isSensitiveMark(fallback.value.get('items').value[0]), false);
});

test('ignores malformed paths and paths that cannot apply to the current value type', () => {
  const original = value();
  const malformed = applySensitiveAttributePaths(original, json([
    'not a path',
    [1],
    [{ value: 'items' }],
    [{ type: 'get_attr' }],
    [{ type: 'get_attr', value: 1 }],
    [{ type: 'unknown', value: 'items' }],
    [{ type: 'index', value: null }],
  ]));
  assert.strictEqual(malformed, original);

  const ignored = applySensitiveAttributePaths(original, json([
    [{ type: 'get_attr', value: 'missing' }],
    [{ type: 'index', value: 9 }],
    [{ type: 'get_attr', value: 'items' }, { type: 'index', value: 'one' }],
  ]));
  assert.equal(isSensitiveMark(ignored.value.get('items').value[0]), false);
  assert.equal(isSensitiveMark(ignored.value.get('items').value[1]), false);
});
