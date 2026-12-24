import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl, parseHclExpression } from '../dist/hcl/parser.js';
import {
  actionConfiguration,
  actionReferenceKey,
  parseActionReference,
  parseActionTrigger,
  parseInvokeActionAddress,
  validateActionReferences,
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
    'action_trigger { actions = [action.test.run] }',
    'action_trigger { events = [after_create] }',
    'action_trigger { events = ["after_create"]; actions = [action.test.run] }',
    'action_trigger { events = [after_create, after_create]; actions = [action.test.run] }',
    'action_trigger { events = [before_destroy]; actions = [action.test.run]; condition = true }',
    'action_trigger { events = [after_create]; actions = [action.test.run]; on_failure = "halt" }',
    'action_trigger { events = [after_create]; actions = [action.test.run]; on_failure = "retry" }',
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
  assert.equal(actionReferenceKey(parseActionReference(expression('action.test.run')), {}), undefined);
  assert.equal(parseActionTrigger(actionTrigger(
    'action_trigger { events = [after_create]; actions = [action.test.run]; condition = true; on_failure = continue }',
  )).onFailure, 'continue');

  const bareTraversal = actionTrigger('action_trigger { events = [after_create]; actions = [action.test.run] }');
  const events = bareTraversal.body.items.find((item) => item.kind === 'attribute' && item.name === 'events');
  events.value.items[0] = { kind: 'traversal', root: 'after_create', steps: [], range: events.value.items[0].range };
  assert.deepEqual(parseActionTrigger(bareTraversal).events, ['after_create']);

  const duplicate = actionTrigger('action_trigger { events = [after_create]; actions = [action.test.run] }');
  const eventAttribute = duplicate.body.items.find((item) => item.kind === 'attribute' && item.name === 'events');
  duplicate.body.items.push(eventAttribute);
  assert.throws(() => parseActionTrigger(duplicate), /specified more than once/);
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
  assert.throws(() => parseInvokeActionAddress('module.child[unknown].action.test.run'), PlanningError);
  assert.equal(parseInvokeActionAddress('action.test.run'), 'action.test.run');
  assert.equal(parseInvokeActionAddress('module.child.action.test.run'), 'module.child.action.test.run');
  assert.equal(parseInvokeActionAddress('module.child["a"].action.test.run[2]'),
    'module.child["a"].action.test.run[2]');
});

test('validates duplicate action declarations and action instance requirements', () => {
  const duplicate = blocks(`
    action "test" "run" {}
    action "test" "run" {}
  `);
  assert.throws(() => validateActionReferences(duplicate), /declared more than once/);

  const missingIndex = blocks(`
    action "test" "run" { count = 1 }
    resource "test" "item" {
      lifecycle {
        action_trigger { events = [after_create]; actions = [action.test.run] }
      }
    }
  `);
  assert.throws(() => validateActionReferences(missingIndex), /requires an instance key/);

  const unexpectedIndex = blocks(`
    action "test" "run" {}
    resource "test" "item" {
      lifecycle {
        action_trigger { events = [after_create]; actions = [action.test.run[0]] }
      }
    }
  `);
  assert.throws(() => validateActionReferences(unexpectedIndex), /cannot have an instance key/);

  const valid = blocks(`
    action "test" "run" {}
    resource "test" "item" {
      lifecycle {
        action_trigger { events = [after_create]; actions = [action.test.run] }
      }
    }
  `);
  assert.deepEqual([...validateActionReferences(valid)], ['test.run']);

  const expanded = blocks(`
    action "test" "run" { for_each = { blue = true } }
    resource "test" "item" {
      lifecycle {
        action_trigger { events = [after_create]; actions = [action.test.run["blue"]] }
      }
    }
  `);
  assert.deepEqual([...validateActionReferences(expanded)], ['test.run']);

  const missingAction = blocks(`
    resource "test" "item" {
      lifecycle {
        action_trigger { events = [after_create]; actions = [action.test.run] }
      }
    }
  `);
  assert.throws(() => validateActionReferences(missingAction), /not declared in this module/);
});
