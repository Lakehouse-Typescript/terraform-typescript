import assert from 'node:assert/strict';
import test from 'node:test';
import { ceilNumber, floorNumber, numberFromFraction, numberToString } from '../dist/runtime/number.js';

test('formats terminating fifth-based decimals and normalizes negative denominators', () => {
  assert.equal(numberToString({ numerator: 1n, denominator: 5n }, 12), '0.2');
  assert.equal(numberFromFraction(1n, 5n).numerator > 0n, true);
  assert.equal(floorNumber({ numerator: 1n, denominator: -2n }).numerator, -1n);
  assert.equal(ceilNumber({ numerator: 1n, denominator: -2n }).numerator, 0n);
});
