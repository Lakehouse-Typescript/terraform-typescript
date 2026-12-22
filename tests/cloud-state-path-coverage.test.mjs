import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cloudBoolean,
  cloudRecord,
  cloudStatePath,
  cloudString,
} from '../dist/state/cloud-state-path.js';

test('validates cloud state path and setting shapes', () => {
  assert.throws(() => cloudStatePath({ prefix: 3 }, 'env', 'test'), /prefix setting must be a string/);
  assert.throws(() => cloudStatePath({ prefix: '../outside' }, 'env', 'test'), /prefix must be a relative path/);
  assert.throws(() => cloudStatePath({ key: 'nested/../state' }, 'env', 'test'), /key must be a relative object path/);
  assert.throws(() => cloudString({ name: false }, 'name'), /name setting must be a string/);
  assert.throws(() => cloudBoolean({ enabled: 'true' }, 'enabled', false), /enabled setting must be a boolean/);
  assert.equal(cloudRecord([]), false);
});
