import assert from 'node:assert/strict';
import test from 'node:test';
import { stackTemplateDirectory } from '../dist/stacks/template.js';

test('validates stack template directory names', () => {
  assert.equal(stackTemplateDirectory('/work', 'demo_stack-1'), '/work/demo_stack-1');
  for (const name of ['', '../outside', '.hidden', 'has space']) {
    assert.throws(() => stackTemplateDirectory('/work', name), /valid directory name/);
  }
});
