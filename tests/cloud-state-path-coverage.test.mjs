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
  assert.equal(cloudBoolean({}, 'enabled', true), true);
  assert.equal(cloudBoolean({ enabled: false }, 'enabled', true), false);
  assert.equal(cloudRecord([]), false);
});

test('reads the first configured cloud environment fallback', () => {
  const name = 'TERRAFORM_TS_CLOUD_STATE_TEST';
  const previous = process.env[name];
  process.env[name] = 'from-environment';
  try {
    assert.equal(cloudString({ name: '' }, 'name', [name], 'fallback'), 'from-environment');
    assert.equal(cloudString({ name: 'configured' }, 'name', [name], 'fallback'), 'configured');
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
});
