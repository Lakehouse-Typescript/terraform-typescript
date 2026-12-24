import assert from 'node:assert/strict';
import test from 'node:test';
import {
  absoluteNumber, addNumbers, ceilNumber, floorNumber, negateNumber, numberFromFloat64,
  numberFromFraction, numberToString, parseTerraformNumber,
} from '../dist/runtime/number.js';

test('formats terminating fifth-based decimals and normalizes negative denominators', () => {
  assert.equal(numberToString({ numerator: 1n, denominator: 5n }, 12), '0.2');
  assert.equal(numberFromFraction(1n, 5n).numerator > 0n, true);
  assert.equal(floorNumber({ numerator: 1n, denominator: -2n }).numerator, -1n);
  assert.equal(ceilNumber({ numerator: 1n, denominator: -2n }).numerator, 0n);
});

test('covers signed-zero precision, absolute values, and both infinity operand orders', () => {
  assert.equal(numberToString(negateNumber(numberFromFloat64(0))), '-0');
  assert.equal(numberToString(absoluteNumber(parseTerraformNumber('2'))), '2');
  assert.equal(numberToString(addNumbers(parseTerraformNumber('Inf'), parseTerraformNumber('2'))), '+Inf');
  assert.equal(numberToString(addNumbers(parseTerraformNumber('2'), parseTerraformNumber('Inf'))), '+Inf');
});
