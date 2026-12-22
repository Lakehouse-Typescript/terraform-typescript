import assert from 'node:assert/strict';
import test from 'node:test';
import { listValue, mergeValueMarks, objectValue, setValue, stringValue, withSensitivePath } from '../dist/runtime/value.js';

test('hashes set strings with control and noncharacter escapes', () => {
  for (const value of ['\u0001', '\u0080', '\u{e0001}']) {
    const set = setValue([stringValue(value)]);
    assert.equal(set.type.kind, 'set');
    assert.equal(set.value.length, 1);
  }
});

test('merges sensitive marks through matching objects, lists, and set elements', () => {
  const plain = stringValue('value');
  const marked = stringValue('value', true);
  const leftObject = objectValue(new Map([['field', plain]]));
  const rightObject = objectValue(new Map([['field', marked]]));
  assert.equal(mergeValueMarks(leftObject, rightObject).value.get('field').sensitive, true);

  const leftList = listValue([plain]);
  const rightList = listValue([marked]);
  assert.equal(mergeValueMarks(leftList, rightList).value[0].sensitive, true);

  const leftSet = setValue([plain]);
  const rightSet = setValue([marked]);
  assert.equal(mergeValueMarks(leftSet, rightSet).sensitive, true);
});

test('applies sensitivity paths to matching set elements and leaves missing elements intact', () => {
  const values = setValue([stringValue('first'), stringValue('second')]);
  const marked = withSensitivePath(values, [{ kind: 'index', key: stringValue('second') }]);
  assert.equal(marked.sensitive, true);
  const missing = withSensitivePath(values, [{ kind: 'index', key: stringValue('absent') }]);
  assert.equal(missing.sensitive, false);
});
