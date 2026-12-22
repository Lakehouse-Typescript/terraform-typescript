import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl, parseHclExpression } from '../dist/hcl/parser.js';
import {
  actionConfiguration,
  actionReferenceKey,
  parseActionReference,
  parseActionTrigger,
  parseInvokeActionAddress,
} from '../dist/operations/action-triggers.js';
import { PlanningError } from '../dist/operations/planning-error.js';
import { unknownValue, numberType } from '../dist/runtime/value.js';

function blocks(source) {
  const formatted = source.replace(/\s*;\s*/g, '\n').replace(/{/g, '{\n').replace(/}/g, '\n}\n');
  const parsed = parseHcl(formatted);
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.body.items;
}

function actionTrigger(source) {
  return blocks(source).find((item) => item.kind === 'block');
}

function expression(source) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.expression;
}

test('validates action trigger attributes, lists, events, and failure policies', () => {
  for (const source of [
    'action_trigger "label" { events = [after_create]; actions = [action.test.run] }',
    'action_trigger { events = [after_create]; actions = [action.test.run]; extra = true }',
    'action_trigger { events = []; actions = [action.test.run] }',
    'action_trigger { events = [after_create]; actions = [] }',
    'action_trigger { events = ["after_create"]; actions = [action.test.run] }',
    'action_trigger { events = [after_create, after_create]; actions = [action.test.run] }',
    'action_trigger { events = [before_destroy]; actions = [action.test.run]; condition = true }',
    'action_trigger { events = [after_create]; actions = [action.test.run]; on_failure = "halt" }',
  ]) {
    assert.throws(() => parseActionTrigger(actionTrigger(source)), PlanningError);
  }

  const parsed = parseActionTrigger(actionTrigger(
    'action_trigger { events = [before_update, after_update]; actions = [action.test.run["blue"]]; on_failure = taint }',
  ));
  assert.deepEqual(parsed.events, ['before_update', 'after_update']);
  assert.equal(parsed.onFailure, 'taint');
  assert.equal(parsed.actions[0].type, 'test');
  assert.equal(parsed.actions[0].name, 'run');
  assert.equal(actionReferenceKey(parsed.actions[0], {})?.value, 'blue');
});

test('validates action references, instance keys, configurations, and invoke addresses', () => {
  for (const source of ['test.run', 'action.test', 'action.test.run.extra', 'action.test.run[*]']) {
    assert.throws(() => parseActionReference(expression(source)), PlanningError);
  }

  const numeric = parseActionReference(expression('action.test.run[2]'));
  assert.deepEqual(actionReferenceKey(numeric, {}), { kind: 'number', value: 2 });
  assert.throws(() => actionReferenceKey(
    parseActionReference(expression('action.test.run[index]')),
    { index: unknownValue(numberType) },
  ), /known non-negative integer or string/);
  assert.throws(() => actionReferenceKey(
    parseActionReference(expression('action.test.run[-1]')),
    {},
  ), /known non-negative integer or string/);

  for (const source of [
    'resource "test" "run" {}',
    'action "test" "run" { config "named" {} }',
    'action "test" "run" { invalid = true }',
    'action "test" "run" { count = 1; for_each = {} }',
    'action "test" "run" { config {}; config {} }',
  ]) {
    const block = actionTrigger(source);
    assert.throws(() => actionConfiguration(block), PlanningError);
  }

  assert.throws(() => parseInvokeActionAddress('resource.test.item'), PlanningError);
  assert.throws(() => parseInvokeActionAddress('action.test.run[unknown]'), PlanningError);
  assert.equal(parseInvokeActionAddress('module.child["a"].action.test.run[2]'),
    'module.child["a"].action.test.run[2]');
});
