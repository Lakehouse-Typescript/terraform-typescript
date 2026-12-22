import assert from 'node:assert/strict';
import test from 'node:test';
import * as errors from '../dist/error-catalog.js';
import * as api from '../dist/index.js';
import * as hcl from '../dist/hcl/index.js';
import * as runtime from '../dist/runtime/index.js';

test('public entry points expose the expected parser, state, and evaluation APIs', () => {
  assert.equal(api.parseHcl, hcl.parseHcl);
  assert.equal(api.evaluateExpression, runtime.evaluateExpression);
  assert.equal(typeof api.readStateFile, 'function');
  assert.equal(typeof api.stateLocationForBackend, 'function');
  assert.ok(api.TERRAFORM_TYPESCRIPT_VERSION);
});

test('public error entry point exports constructible error classes', () => {
  for (const name of [
    'CustomConditionFailure', 'EvaluationError', 'PlanningError', 'QueryError', 'StackBundleError', 'TypeConstraintError',
  ]) {
    assert.equal(typeof errors[name], 'function', name);
  }

  const query = new errors.QueryError('No resources to query', 'The configuration has no queryable resources.');
  assert.equal(query.message, 'No resources to query');
  assert.equal(query.detail, 'The configuration has no queryable resources.');
  assert.equal(new errors.TypeConstraintError('Invalid type').name, 'TypeConstraintError');
  assert.equal(new errors.PlanningError('Invalid plan').name, 'PlanningError');
  assert.equal(new errors.EvaluationError('Invalid expression').name, 'EvaluationError');
  assert.equal(new errors.StackBundleError({ severity: 'error', summary: 'Invalid bundle', detail: 'Invalid source.' }).message,
    'Invalid source.');
  assert.equal(new errors.CustomConditionFailure('Condition failed', { range: {} }, 'terraform_data.item', {}).name,
    'CustomConditionFailure');
});
