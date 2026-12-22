import assert from 'node:assert/strict';
import test from 'node:test';
import { terraformFloatPow } from '../dist/runtime/float-functions.js';
import { terraformFloatExp, terraformFloatLog } from '../dist/runtime/float-math.js';

test('handles identity powers, special values, and fractional powers', () => {
  assert.equal(terraformFloatPow(7, 0), 1);
  assert.equal(terraformFloatPow(1, 1_000), 1);
  assert.equal(terraformFloatPow(7, 1), 7);
  assert.equal(terraformFloatPow(0, 3), 0);
  assert.equal(terraformFloatPow(0, -3), Infinity);
  assert.equal(terraformFloatPow(-1, Infinity), 1);
  assert.equal(terraformFloatPow(-1, Number.NaN), 1);
  assert.equal(terraformFloatPow(Infinity, 2), Infinity);
  assert.equal(terraformFloatPow(2, Infinity), Infinity);
  assert.equal(terraformFloatPow(9, 0.5), 3);
  assert.equal(terraformFloatPow(9, -0.5), 1 / 3);
  assert.ok(Number.isNaN(terraformFloatPow(-2, 0.25)));
  assert.ok(Math.abs(terraformFloatPow(2, 1.75) - 2 ** 1.75) < 1e-12);
  assert.ok(Math.abs(terraformFloatPow(2, -1.75) - 2 ** -1.75) < 1e-12);
});

test('handles very large whole powers and signed reciprocal outcomes', () => {
  const boundary = 2 ** 63;
  assert.equal(terraformFloatPow(-1, boundary), 1);
  assert.equal(terraformFloatPow(0.5, boundary), 0);
  assert.equal(terraformFloatPow(2, boundary), Infinity);
  assert.equal(terraformFloatPow(0.5, -boundary), Infinity);
  assert.equal(terraformFloatPow(2, -boundary), 0);
  assert.equal(terraformFloatPow(-2, 3), -8);
});

test('scales powers across normal, subnormal, overflow, and underflow boundaries', () => {
  assert.equal(terraformFloatPow(2, 512), 2 ** 512);
  assert.equal(terraformFloatPow(2, 1_024), Infinity);
  assert.equal(terraformFloatPow(2, 100_000), Infinity);
  assert.equal(terraformFloatPow(0.5, 1_022), 2 ** -1_022);
  assert.equal(terraformFloatPow(0.5, 1_023), 2 ** -1_023);
  assert.equal(terraformFloatPow(0.5, 1_075), 0);
  assert.equal(terraformFloatPow(0.5, 2_000), 0);
  assert.equal(terraformFloatPow(Number.MIN_VALUE, 2), 0);
  assert.ok(Number.isFinite(terraformFloatPow(1.999999999999, 1_024)));
});

test('covers exponential and logarithmic range boundaries', () => {
  assert.equal(terraformFloatExp(0), 1);
  assert.equal(terraformFloatExp(0.6931471805596629565), 1.9999999999994353);
  assert.equal(terraformFloatExp(709.5), Infinity);
  assert.equal(terraformFloatExp(710), Math.exp(710));
  assert.equal(terraformFloatExp(-710), Math.exp(-710));
  assert.equal(terraformFloatExp(-746), Math.exp(-746));
  assert.equal(terraformFloatExp(-709.089565712825), Math.exp(-709.089565712825));
  assert.equal(terraformFloatExp(Math.LN2 / 2), Math.exp(Math.LN2 / 2));
  assert.equal(terraformFloatExp(5.5 * Math.LN2), Math.exp(5.5 * Math.LN2));
  const roundedTie = terraformFloatExp(-50.68487610667944);
  assert.ok(Math.abs(roundedTie / Math.exp(-50.68487610667944) - 1) < 1e-15);
  assert.equal(terraformFloatExp(1e-310), Math.exp(1e-310));
  assert.equal(terraformFloatExp(-1e-310), Math.exp(-1e-310));
  assert.ok(Number.isNaN(terraformFloatExp(Number.NaN)));

  assert.equal(terraformFloatLog(1), 0);
  assert.equal(terraformFloatLog(2), Math.log(2));
  assert.equal(terraformFloatLog(Number.MIN_VALUE), -709.0895657128241);
  assert.equal(terraformFloatLog(Infinity), Infinity);
  assert.equal(terraformFloatLog(0), -Infinity);
  assert.ok(Number.isNaN(terraformFloatLog(-1)));
  assert.ok(Number.isNaN(terraformFloatLog(Number.NaN)));
});
