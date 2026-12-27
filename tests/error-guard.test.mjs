import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EvaluationError, isEvaluationError,
} from 'terraform-typescript/errors';
import { isEvaluationError as fromRoot } from 'terraform-typescript';

test('isEvaluationError matches the public class', () => {
  assert.equal(fromRoot, isEvaluationError);
  const error = new EvaluationError('Unknown variable');
  assert.ok(isEvaluationError(error));
  assert.equal(isEvaluationError(new Error(error.message)), false);
  assert.equal(isEvaluationError(null), false);
});
