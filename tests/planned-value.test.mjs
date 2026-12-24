import assert from 'node:assert/strict';
import test from 'node:test';
import { assertFinalPlanConsistency, matchesPlannedValue } from '../dist/operations/planned-value.js';
import { listValue, mapValue, nullValue, numberValue, objectValue, setValue, stringType, stringValue, tupleValue, unknownValue } from '../dist/runtime/value.js';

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

test('rejects changed state and value types', () => {
  assert.equal(matchesPlannedValue(stringValue('planned'), unknownValue(stringType)), false);
  assert.equal(matchesPlannedValue(stringValue('planned'), numberValue(1n)), false);
});

test('checks final provider plans across unknown, scalar, and null values', () => {
  assert.doesNotThrow(() => assertFinalPlanConsistency(unknownValue(stringType), stringValue('resolved'), 'example.item'));
  assert.doesNotThrow(() => assertFinalPlanConsistency(unknownValue(), numberValue(1n), 'example.item'));
  assert.throws(() => assertFinalPlanConsistency(unknownValue(stringType), numberValue(1n), 'example.item'), /wrong type/u);
  assert.throws(() => assertFinalPlanConsistency(stringValue('planned'), nullValue(), 'example.item'), /changed a known planned value/u);
  assert.doesNotThrow(() => assertFinalPlanConsistency(nullValue(), nullValue(), 'example.item'));
  assert.throws(() => assertFinalPlanConsistency(stringValue('planned'), stringValue('changed'), 'example.item'), /changed a known planned value/u);
});

test('checks final provider object and map shapes recursively', () => {
  const planned = objectValue(new Map([['name', stringValue('planned')], ['id', unknownValue(stringType)]]));
  const resolved = objectValue(new Map([['name', stringValue('planned')], ['id', stringValue('one')]]));
  assert.doesNotThrow(() => assertFinalPlanConsistency(planned, resolved, 'example.item'));
  assert.throws(() => assertFinalPlanConsistency(planned, stringValue('wrong shape'), 'example.item'), /changed a known planned value/u);
  assert.throws(() => assertFinalPlanConsistency(planned, objectValue(new Map([['name', stringValue('planned')]])), 'example.item'), /changed known planned attributes/u);
  assert.throws(() => assertFinalPlanConsistency(
    objectValue(new Map([['name', stringValue('planned')]])),
    objectValue(new Map([['renamed', stringValue('planned')]])),
    'example.item',
  ), /removed the planned attribute example.item\.name/u);
  assert.throws(() => assertFinalPlanConsistency(
    mapValue(new Map([['key', numberValue(1n)]])),
    mapValue(new Map([['key', numberValue(2n)]])),
    'example.item',
  ), /changed a known planned value at example\.item\.key/u);
});

test('checks final provider tuple, list, and set shapes', () => {
  assert.throws(() => assertFinalPlanConsistency(tupleValue([stringValue('one')]), stringValue('one'), 'example.item'), /changed a known planned value/u);
  assert.throws(() => assertFinalPlanConsistency(listValue([stringValue('one')]), listValue([]), 'example.item'), /changed the planned collection length/u);
  assert.throws(() => assertFinalPlanConsistency(
    tupleValue([stringValue('planned')]), tupleValue([stringValue('changed')]), 'example.item',
  ), /changed a known planned value at example\.item\[0\]/u);
  assert.throws(() => assertFinalPlanConsistency(setValue([stringValue('planned')]), setValue([stringValue('changed')]), 'example.item'), /changed a known planned set/u);
});
