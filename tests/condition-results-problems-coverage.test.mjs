import assert from 'node:assert/strict';
import test from 'node:test';
import { conditionResultsJson } from '../dist/operations/condition-results.js';

test('includes condition problems in JSON instance results', () => {
  const [result] = conditionResultsJson([{
    kind: 'output',
    config_address: 'module.child.output.result',
    status: 'fail',
    objects: [{
      address: 'module.child.output.result',
      status: 'fail',
      problems: ['The output condition failed.'],
    }],
  }]);

  assert.deepEqual(result.instances[0].problems, [{ message: 'The output condition failed.' }]);
});
