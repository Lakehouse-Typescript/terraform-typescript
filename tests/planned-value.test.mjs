import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesPlannedValue } from '../dist/operations/planned-value.js';
import { objectValue, setValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';

test('matches partially known sets and permits resolved elements to coalesce', () => {
  const a = stringValue('a');
  const b = stringValue('b');
  const unknown = unknownValue(stringType);
  assert.equal(matchesPlannedValue(setValue([unknown, a]), setValue([a, b])), true);
  assert.equal(matchesPlannedValue(setValue([unknown, a]), setValue([a])), true);
  assert.equal(matchesPlannedValue(setValue([a, b]), setValue([a])), false);
  assert.equal(matchesPlannedValue(setValue([unknown]), setValue([a, b])), false);
  const item = (name, id) => objectValue(new Map([['name', name], ['id', id]]));
  assert.equal(matchesPlannedValue(
    setValue([item(a, unknown), item(b, a)]),
    setValue([item(b, a), item(a, b)]),
  ), true);
});
