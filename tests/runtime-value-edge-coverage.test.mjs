import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatValue,
  inheritSensitiveMarks,
  listValue,
  mapValue,
  mergeValueMarks,
  booleanValue,
  nullValue,
  numberValue,
  objectValue,
  replaceValueChildren,
  setValue,
  stringValue,
  terraformValuesEqual,
  terraformValuesRawEqual,
  terraformTypeToConstraintJson,
  toJsonText,
  tupleValue,
  unknownValue,
  withEphemeral,
  withSensitive,
  withSensitivePath,
} from '../dist/runtime/value.js';
import { numberType, stringType } from '../dist/runtime/value.js';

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

test('handles value marks, paths, formatting, and structural comparison edge cases', () => {
  const escaped = setValue([stringValue('\x07\b\t\n\v\f\r"\\\x01\u0080\u{e0001}')]);
  assert.equal(escaped.type.kind, 'set');

  const unknownSet = setValue([unknownValue(stringType), unknownValue(numberType)]);
  assert.equal(unknownSet.value.length, 2);
  const ephemeralSet = replaceValueChildren(setValue([stringValue('plain')]), [withEphemeral(stringValue('temporary'), true)]);
  assert.equal(ephemeralSet.ephemeral, true);
  assert.equal(ephemeralSet.value[0].ephemeral, undefined);

  const unknown = unknownValue(stringType);
  assert.equal(withSensitivePath(unknown, [{ kind: 'attribute', name: 'value' }]), unknown);
  assert.equal(withSensitivePath(stringValue('plain'), [{ kind: 'attribute', name: 'value' }]).sensitive, false);
  assert.equal(withSensitivePath(objectValue(new Map([['present', stringValue('value')]])), [
    { kind: 'attribute', name: 'missing' },
  ]).sensitive, false);
  const mapped = mapValue(new Map([['present', stringValue('value')]]));
  assert.equal(withSensitivePath(mapped, [{ kind: 'index', key: numberValue(0n) }]).sensitive, false);
  assert.equal(withSensitivePath(mapped, [{ kind: 'index', key: stringValue('missing') }]).sensitive, false);
  assert.equal(withSensitivePath(mapped, [{ kind: 'index', key: stringValue('present') }]).sensitive, true);
  const indexed = listValue([stringValue('value')]);
  assert.equal(withSensitivePath(indexed, [{ kind: 'index', key: numberValue(-1n) }]).sensitive, false);
  assert.equal(withSensitivePath(indexed, [{ kind: 'index', key: stringValue('0') }]).sensitive, false);
  assert.equal(withSensitivePath(indexed, [{ kind: 'index', key: numberValue(0n) }]).sensitive, true);

  const mismatchedObjects = mergeValueMarks(
    objectValue(new Map([['left', stringValue('value')]])),
    objectValue(new Map([['right', stringValue('value', true)]])),
  );
  assert.equal(mismatchedObjects.value.get('left').sensitive, false);
  const mismatchedLists = mergeValueMarks(listValue([stringValue('value')]), listValue([]));
  assert.equal(mismatchedLists.value.length, 1);
  assert.equal(inheritSensitiveMarks(unknown, stringValue('secret', true)).sensitive, true);
  assert.equal(inheritSensitiveMarks(unknown, stringValue('plain')).sensitive, false);

  const values = [
    withSensitive(stringValue('secret', true), true),
    withEphemeral(stringValue('temporary'), true),
    unknownValue(stringType),
    nullValue(),
    listValue([stringValue('list')]),
    setValue([stringValue('set')]),
    tupleValue([numberValue('1'), stringValue('value')]),
    mapValue(new Map([['field', stringValue('value')]])),
    { type: { kind: 'dynamic' }, state: 'known', value: undefined, sensitive: false },
  ];
  assert.deepEqual(values.map((value) => formatValue(value, true)), [
    '(sensitive value)', '(ephemeral value)', '(known after apply)', 'null', '["list"]', '["set"]',
    '[1, "value"]', '{"field" = "value"}', 'null',
  ]);
  assert.equal(formatValue(objectValue(new Map([['flag', booleanValue(true)]]))), '{"flag" = true}');
  assert.equal(toJsonText(tupleValue([numberValue('1'), nullValue()])), '[1,null]');
  assert.equal(toJsonText(mapValue(new Map([['field', stringValue('value')]]))), '{"field":"value"}');
  assert.equal(toJsonText({ type: { kind: 'dynamic' }, state: 'known', value: undefined, sensitive: false }), 'null');

  assert.equal(terraformValuesEqual(tupleValue([stringValue('value')]), tupleValue([stringValue('value')])), true);
  assert.equal(terraformValuesEqual(objectValue(new Map([['field', stringValue('value')]])),
    objectValue(new Map([['field', stringValue('other')]]))), false);
  assert.equal(terraformValuesEqual(stringValue('value'), numberValue('1')), false);
});

test('covers empty paths, empty and duplicate sets, and value encoding boundaries', () => {
  const plain = stringValue('plain');
  assert.equal(withSensitivePath(plain, []).sensitive, true);
  assert.equal(withSensitivePath(plain, [undefined]), plain);

  const emptySet = setValue([]);
  assert.deepEqual(emptySet.type, { kind: 'set', elementType: { kind: 'dynamic' } });
  assert.equal(emptySet.ephemeral, undefined);
  assert.equal(setValue([plain, stringValue('plain')]).value.length, 1);

  const sourceObject = objectValue(new Map([['name', stringValue('source', true)]]));
  assert.equal(mergeValueMarks(sourceObject, stringValue('other')).sensitive, true);
  assert.equal(terraformValuesRawEqual(numberValue('1'), numberValue('1.0')), true);
  assert.equal(terraformValuesEqual(booleanValue(true), booleanValue(false)), false);
  assert.equal(terraformValuesEqual(listValue([plain]), listValue([])), false);
  assert.equal(terraformValuesEqual(objectValue(new Map([['a', plain]])), objectValue(new Map())), false);

  assert.deepEqual(terraformTypeToConstraintJson({ kind: 'list', elementType: stringType }), ['list', 'string']);
  assert.deepEqual(terraformTypeToConstraintJson({ kind: 'map', elementType: numberType }), ['map', 'number']);
  assert.throws(() => toJsonText(unknownValue()), /Cannot encode an unknown value/u);
  assert.throws(() => toJsonText(numberValue('Inf')), /Cannot encode infinity/u);
});
