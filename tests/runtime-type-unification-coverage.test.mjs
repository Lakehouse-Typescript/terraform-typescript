import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import {
  dynamicType,
  listValue,
  mapValue,
  numberValue,
  objectValue,
  setValue,
  stringValue,
  tupleValue,
  unknownValue,
} from '../dist/runtime/value.js';

function evaluate(source, variables = {}) {
  const parsed = parseHclExpression(source, 'type-unification.tf');
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return evaluateExpression(parsed.expression, { scope: { var: objectValue(new Map(Object.entries(variables))) } });
}

test('unifies primitive, sequence, tuple, map, and object conditional types', () => {
  const cases = [
    ['true ? 1 : "one"', 'string'],
    ['true ? [1] : [2, 3]', 'list'],
    ['true ? [1] : [2]', 'tuple'],
    ['true ? toset([1]) : [2]', 'set'],
    ['true ? [1] : toset([2])', 'set'],
    ['true ? toset([1]) : toset([2])', 'set'],
    ['true ? { first = 1 } : tomap({ second = 2 })', 'map'],
    ['true ? tomap({ first = 1 }) : { second = "two" }', 'map'],
    ['true ? { first = 1 } : { second = "two" }', 'map'],
    ['true ? { first = 1 } : { first = "one" }', 'object'],
  ];

  for (const [source, expectedKind] of cases) {
    assert.equal(evaluate(source).type.kind, expectedKind, source);
  }
});

test('checks collection and nested type compatibility for unknown index values', () => {
  const knownValue = (type) => {
    switch (type.kind) {
      case 'string': return stringValue('needle');
      case 'number': return numberValue(1n);
      case 'bool': return { state: 'known', type, value: true };
      case 'dynamic': return { ...stringValue('needle'), type: dynamicType };
      case 'null': return { state: 'known', type, value: null };
      case 'list': return { ...listValue([]), type };
      case 'set': return { ...setValue([]), type };
      case 'tuple': return tupleValue([]);
      case 'map': return { ...mapValue(new Map()), type };
      case 'object': return { ...objectValue(new Map()), type };
    }
  };
  const cases = [
    [{ kind: 'number' }, { kind: 'string' }, true],
    [{ kind: 'number' }, { kind: 'bool' }, true],
    [{ kind: 'list', elementType: { kind: 'number' } }, { kind: 'set', elementType: { kind: 'string' } }, true],
    [{ kind: 'tuple', elements: [{ kind: 'number' }] }, { kind: 'tuple', elements: [{ kind: 'string' }] }, true],
    [{ kind: 'tuple', elements: [{ kind: 'number' }] }, { kind: 'tuple', elements: [{ kind: 'string' }, { kind: 'bool' }] }, true],
    [{ kind: 'map', elementType: { kind: 'number' } }, { kind: 'object', attributes: new Map([['value', { kind: 'string' }]]) }, true],
    [{ kind: 'object', attributes: new Map([['value', { kind: 'number' }]]) }, { kind: 'object', attributes: new Map([['value', { kind: 'string' }]]) }, true],
    [{ kind: 'object', attributes: new Map([['left', { kind: 'number' }]]) }, { kind: 'object', attributes: new Map([['right', { kind: 'string' }]]) }, true],
    [{ kind: 'dynamic' }, { kind: 'object', attributes: new Map() }, true],
    [{ kind: 'null' }, { kind: 'number' }, true],
    [{ kind: 'list', elementType: { kind: 'number' } }, { kind: 'map', elementType: { kind: 'number' } }, false],
    [{ kind: 'object', attributes: new Map([['value', { kind: 'number' }]]) }, { kind: 'tuple', elements: [{ kind: 'number' }] }, false],
  ];

  for (const [itemType, soughtType, compatible] of cases) {
    const source = 'index([var.item], var.sought)';
    const evaluateCase = () => evaluate(source, {
      item: unknownValue(itemType),
      sought: knownValue(soughtType),
    });
    if (compatible) assert.equal(evaluateCase().state, 'unknown', `${JSON.stringify(itemType)} vs ${JSON.stringify(soughtType)}`);
    else assert.throws(evaluateCase, /is not present in the list/);
  }
});
