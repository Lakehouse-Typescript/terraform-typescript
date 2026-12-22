import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesPlannedValue } from '../dist/operations/planned-value.js';
import { listValue, objectValue, setValue, stringType, stringValue, tupleValue, unknownValue } from '../dist/runtime/value.js';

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

test('matches tuple and list lengths and preserves known values by position', () => {
  const a = stringValue('a');
  const b = stringValue('b');
  const unknown = unknownValue(stringType);

  assert.equal(matchesPlannedValue(tupleValue([unknown, a]), tupleValue([b, a])), true);
  assert.equal(matchesPlannedValue(tupleValue([a]), tupleValue([a, b])), false);
  assert.equal(matchesPlannedValue(listValue([a, unknown]), listValue([a, b])), true);
  assert.equal(matchesPlannedValue(listValue([a]), listValue([a, b])), false);
  assert.equal(matchesPlannedValue(listValue([a, b]), listValue([b, a])), false);
});
