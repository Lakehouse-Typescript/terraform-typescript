import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { parseReplaceTriggers, replaceTriggeredBy } from '../dist/operations/replace-triggers.js';
import {
  listValue,
  numberValue,
  objectValue,
  stringType,
  stringValue,
  tupleValue,
  unknownValue,
} from '../dist/runtime/value.js';

function expression(source) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return parsed.expression;
}

function resource(trigger) {
  const lifecycle = trigger === undefined ? '' : `
  lifecycle {
    replace_triggered_by = ${trigger}
  }
`;
  const parsed = parseHcl(`resource "terraform_data" "target" {${lifecycle}}`);
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.body.items[0];
}

function change(action, before, after, attributes) {
  return { action, before, after, ...(attributes ? { attributes: new Set(attributes) } : {}) };
}

const sourceResource = 'terraform_data.source';
const resources = new Set([sourceResource, 'terraform_data.target']);
const scalarChange = (action = 'update', before = stringValue('old'), after = stringValue('new'), attributes = ['input']) =>
  new Map([[sourceResource, change(action, before, after, attributes)]]);

test('parses managed-resource replacement references and validates constant indexes', () => {
  assert.deepEqual(parseReplaceTriggers(expression('[terraform_data.source, terraform_data.other.input]'))
    .map((reference) => [reference.resource, reference.path.length]), [
    ['terraform_data.source', 0], ['terraform_data.other', 1],
  ]);
  for (const source of [
    'var.value',
    'local.value',
    'terraform_data[0]',
    'terraform_data.source[*].input',
    'terraform_data.source[var.region]',
    'terraform_data.source["prefix-${var.region}"]',
    'terraform_data.source[count.other]',
    'terraform_data.source[each.value]',
  ]) assert.throws(() => parseReplaceTriggers(expression('[' + source + ']')));
  assert.throws(() => parseReplaceTriggers(expression('terraform_data.source')), /requires a list/);

  assert.equal(parseReplaceTriggers(expression('[terraform_data.source[2].input]'))[0].index.kind, 'literal');
  assert.equal(parseReplaceTriggers(expression('[terraform_data.source["east"].input]'))[0].path.length, 1);
  assert.equal(parseReplaceTriggers(expression('[terraform_data.source[count.index].input]'))[0].path.length, 1);
  assert.equal(parseReplaceTriggers(expression('[terraform_data.source[each.key].input]'))[0].path.length, 1);
});

test('skips absent and deferred triggers and reports invalid resource dependencies', () => {
  assert.equal(replaceTriggeredBy(resource(undefined), 'terraform_data.target', {}, resources, new Map()), undefined);
  assert.equal(replaceTriggeredBy(resource('[terraform_data.source]'), 'terraform_data.target', {}, resources, new Map(), new Set([sourceResource])), undefined);
  assert.throws(() => replaceTriggeredBy(resource('[terraform_data.missing]'), 'terraform_data.target', {}, resources, new Map()), /undeclared resource/);
  assert.throws(() => replaceTriggeredBy(resource('[terraform_data.target]'), 'terraform_data.target', {}, resources, new Map()), /cannot trigger its own replacement/);
  assert.throws(() => replaceTriggeredBy(resource('[terraform_data.source]'), 'terraform_data.target', {}, resources, new Map()), /No change found/);
  assert.equal(replaceTriggeredBy(resource('[terraform_data.source]'), 'terraform_data.target', {}, resources,
    scalarChange('create')), undefined);
  assert.equal(replaceTriggeredBy(resource('[terraform_data.source]'), 'terraform_data.target', {}, resources,
    scalarChange('delete')), undefined);
  assert.equal(replaceTriggeredBy(resource('[terraform_data.source]'), 'terraform_data.target', {}, resources,
    scalarChange('no-op')), undefined);
  assert.equal(replaceTriggeredBy(resource('[terraform_data.source]'), 'terraform_data.target', {}, resources,
    scalarChange('replace')), sourceResource);
});

test('matches indexed changes and nested values while respecting changed attributes', () => {
  const indexed = resource('[terraform_data.source[0].input]');
  const indexedResources = new Set([...resources, 'terraform_data.source[0]']);
  const indexedChanges = new Map([['terraform_data.source[0]', change('update',
    objectValue(new Map([['input', stringValue('old')]])),
    objectValue(new Map([['input', stringValue('new')]])), ['input'])]]);
  assert.equal(replaceTriggeredBy(indexed, 'terraform_data.target', {}, indexedResources, indexedChanges), 'terraform_data.source[0]');
  assert.throws(() => replaceTriggeredBy(indexed, 'terraform_data.target', {}, indexedResources,
    new Map([['terraform_data.source[0]', change('update', stringValue('old'), stringValue('new'), ['other'])]])), /has no attribute/);

  const same = new Map([[sourceResource, change('update', stringValue('same'), stringValue('same'), ['input'])]]);
  assert.equal(replaceTriggeredBy(resource('[terraform_data.source.input]'), 'terraform_data.target', {}, resources, same), undefined);
  assert.equal(replaceTriggeredBy(resource('[terraform_data.source.input]'), 'terraform_data.target', {}, resources,
    new Map([[sourceResource, change('update', objectValue(new Map([['input', stringValue('old')]])),
      objectValue(new Map([['input', stringValue('new')]])))]])), sourceResource);

  const collectionBefore = objectValue(new Map([['items', listValue([stringValue('old')])]]));
  const collectionAfter = objectValue(new Map([['items', listValue([stringValue('new')])]]));
  const nested = resource('[terraform_data.source.items[0]]');
  assert.equal(replaceTriggeredBy(nested, 'terraform_data.target', {}, resources,
    new Map([[sourceResource, change('update', collectionBefore, collectionAfter)]])), sourceResource);
  assert.equal(replaceTriggeredBy(resource('[terraform_data.source.missing]'), 'terraform_data.target', {}, resources,
    new Map([[sourceResource, change('update', collectionBefore, collectionAfter)]])), undefined);
});

test('validates dynamic indexes and follows unknown object, map, tuple, and list values', () => {
  assert.throws(() => replaceTriggeredBy(resource('[terraform_data.source[count.index]]'), 'terraform_data.target', {}, resources,
    scalarChange()), /unavailable in this context/);
  const keyed = resource('[terraform_data.source[each.key]]');
  assert.throws(() => replaceTriggeredBy(keyed, 'terraform_data.target', {
    each: objectValue(new Map([['key', numberValue('1')]])),
  }, resources, scalarChange()), /No change found/);
  assert.throws(() => replaceTriggeredBy(resource('[terraform_data.source[count.index]]'), 'terraform_data.target', {
    count: objectValue(new Map([['index', numberValue('1.5')]])),
  }, resources, scalarChange()), /whole number/);
  assert.throws(() => replaceTriggeredBy(resource('[terraform_data.source[count.index]]'), 'terraform_data.target', {
    count: objectValue(new Map([['index', numberValue('-1')]])),
  }, resources, scalarChange()), /non-negative integer or string/);
  assert.throws(() => replaceTriggeredBy(resource('[terraform_data.source[count.index]]'), 'terraform_data.target', {
    count: objectValue(new Map([['index', unknownValue({ kind: 'number' })]])),
  }, resources, scalarChange()), /must be known/);

  for (const [address, before, after] of [
    ['terraform_data.source.object.value', unknownValue({ kind: 'object', attributes: new Map([['value', stringType]]) }),
      unknownValue({ kind: 'object', attributes: new Map([['value', stringType]]) })],
    ['terraform_data.source.map.value', unknownValue({ kind: 'map', elementType: stringType }),
      unknownValue({ kind: 'map', elementType: stringType })],
  ]) {
    const reference = address.includes('.object.') ? '[terraform_data.source.object.value]' : '[terraform_data.source.map.value]';
    assert.equal(replaceTriggeredBy(resource(reference), 'terraform_data.target', {}, resources,
      new Map([[sourceResource, change('update', before, after)]])), undefined);
  }

  const tupleReference = resource('[terraform_data.source.items[0]]');
  const tupleValueBefore = unknownValue({ kind: 'object', attributes: new Map([['items', { kind: 'tuple', elements: [stringType] }]]) });
  assert.equal(replaceTriggeredBy(tupleReference, 'terraform_data.target', {}, resources,
    new Map([[sourceResource, change('update', tupleValueBefore, tupleValueBefore)]])), undefined);
  const listValueBefore = unknownValue({ kind: 'object', attributes: new Map([['items', { kind: 'list', elementType: stringType }]]) });
  assert.equal(replaceTriggeredBy(tupleReference, 'terraform_data.target', {}, resources,
    new Map([[sourceResource, change('update', listValueBefore, listValueBefore)]])), undefined);
  const mismatch = unknownValue({ kind: 'object', attributes: new Map([['items', stringType]]) });
  assert.equal(replaceTriggeredBy(tupleReference, 'terraform_data.target', {}, resources,
    new Map([[sourceResource, change('update', mismatch, mismatch)]])), undefined);
  const knownMismatch = objectValue(new Map([['items', stringValue('text')]]));
  assert.equal(replaceTriggeredBy(tupleReference, 'terraform_data.target', {}, resources,
    new Map([[sourceResource, change('update', knownMismatch, knownMismatch)]])), undefined);

  assert.throws(() => replaceTriggeredBy(resource('[terraform_data.source[count.index]]'), 'terraform_data.target', {
    count: objectValue(new Map([['index', numberValue('9007199254740992')]])),
  }, resources, scalarChange()), /non-negative integer or string/);
});
