import assert from 'node:assert/strict';
import test from 'node:test';
import {
  absoluteNumber, addNumbers, ceilNumber, compareNumbers, divideNumbers, floorNumber,
  integerFromNumber, isInfiniteNumber, moduloNumbers, multiplyNumbers, negateNumber,
  numberFromFloat64, numberFromFraction, numberToJs, numberToSignificantString,
  numberToString, numbersEqual, parseTerraformNumber, subtractNumbers,
} from '../dist/runtime/number.js';

const parse = parseTerraformNumber;
const render = (value) => numberToString(value);

test('parses decimal numbers, exponents, signed zero and infinities', () => {
  for (const [source, expected] of [
    ['+12.50', '12.5'], ['-.125e2', '-12.5'], ['1e-4', '0.0001'],
    ['1000000000000000000000000000001', '1000000000000000000000000000001'],
    ['-0', '-0'], ['-0.000e9', '-0'], ['+Inf', '+Inf'], ['-inf', '-Inf'],
  ]) assert.equal(render(parse(source)), expected, source);
  for (const source of ['', '.', '+', '1e', '1.2.3', 'NaN', ' 1', '1e100001']) {
    assert.throws(() => parse(source), /Invalid number|exponent/);
  }
  assert.equal(isInfiniteNumber(parse('Inf')), true);
  assert.equal(isInfiniteNumber(parse('42')), false);
});

test('calculates signed arithmetic and integer rounding', () => {
  for (const [operation, left, right, expected] of [
    [addNumbers, '1.25', '2.5', '3.75'], [subtractNumbers, '1', '2.5', '-1.5'],
    [multiplyNumbers, '-1.5', '4', '-6'], [divideNumbers, '7', '2', '3.5'],
    [moduloNumbers, '-7', '2', '-1'], [moduloNumbers, '7', '-2', '1'],
    [moduloNumbers, '7', '0', '7'], [addNumbers, '-0', '-0', '-0'],
    [multiplyNumbers, '-0', '2', '-0'], [divideNumbers, '0', '-2', '-0'],
    [divideNumbers, '2', '-0', '-Inf'], [divideNumbers, '2', '-Inf', '-0'],
    [addNumbers, '2', 'Inf', '+Inf'], [multiplyNumbers, '-2', 'Inf', '-Inf'],
  ]) assert.equal(render(operation(parse(left), parse(right))), expected, `${left}, ${right}`);
  for (const [input, floor, ceil] of [['-2.3', '-3', '-2'], ['2.3', '2', '3'], ['-2', '-2', '-2'], ['Inf', '+Inf', '+Inf']]) {
    assert.equal(render(floorNumber(parse(input))), floor);
    assert.equal(render(ceilNumber(parse(input))), ceil);
  }
  assert.equal(render(absoluteNumber(parse('-0'))), '0');
  assert.equal(render(negateNumber(parse('0'))), '-0');
  assert.equal(render(negateNumber(parse('-Inf'))), '+Inf');
  assert.throws(() => addNumbers(parse('Inf'), parse('-Inf')), /undefined/);
  assert.throws(() => multiplyNumbers(parse('0'), parse('Inf')), /undefined/);
  assert.throws(() => divideNumbers(parse('0'), parse('0')), /undefined/);
  assert.throws(() => divideNumbers(parse('Inf'), parse('Inf')), /undefined/);
  assert.throws(() => moduloNumbers(parse('Inf'), parse('2')), /undefined/);
  assert.throws(() => moduloNumbers(parse('2'), parse('Inf')), /undefined/);
});

test('compares values and converts whole numbers and fractions', () => {
  for (const [left, right, expected] of [['-Inf', '0', -1], ['Inf', '-Inf', 1], ['1.5', '1.25', 1], ['-0', '0', 0]]) {
    assert.equal(compareNumbers(parse(left), parse(right)), expected);
  }
  assert.equal(compareNumbers(parse('-Inf'), parse('Inf')), -1);
  assert.equal(compareNumbers(parse('Inf'), parse('Inf')), 0);
  assert.equal(compareNumbers(parse('-Inf'), parse('-Inf')), 0);
  assert.equal(numbersEqual(parse('1.50'), parse('1.5')), true);
  assert.equal(numbersEqual(parse('Inf'), parse('+inf')), true);
  assert.equal(numbersEqual(parse('1'), parse('1.0001')), false);
  assert.equal(integerFromNumber(parse('42.0')), 42n);
  assert.throws(() => integerFromNumber(parse('1.5')), /whole number/);
  assert.throws(() => integerFromNumber(parse('Inf')), /finite whole number/);
  assert.throws(() => numberFromFraction(1n, 0n), /Division by zero/);
  assert.equal(render(numberFromFraction(3n, -8n)), '-0.375');
  assert.equal(numberToString(parse('1.25'), 2), '1.25');
});

test('covers numeric formatting boundaries and arithmetic identities', () => {
  assert.equal(render(parse('.5')), '0.5');
  assert.equal(render(parse('5.')), '5');
  assert.equal(render(parse('1e+3')), '1000');
  assert.equal(render(parse('-0e-8')), '-0');
  assert.equal(render(numberFromFraction(0n, 9n)), '0');
  assert.equal(render(absoluteNumber(parse('2'))), '2');
  assert.equal(render(negateNumber(numberFromFloat64(-0))), '0');
  assert.equal(negateNumber(numberFromFloat64(-0)).precision, 53);

  assert.equal(render(addNumbers(parse('Inf'), parse('Inf'))), '+Inf');
  assert.equal(render(addNumbers(parse('-Inf'), parse('-Inf'))), '-Inf');
  assert.equal(render(divideNumbers(parse('Inf'), parse('-2'))), '-Inf');
  assert.equal(render(divideNumbers(parse('-Inf'), parse('-2'))), '+Inf');
  assert.equal(compareNumbers(parse('-Inf'), parse('-Inf')), 0);
  assert.equal(compareNumbers(parse('3'), parse('3')), 0);
  assert.equal(compareNumbers(parse('3'), parse('4')), -1);
  assert.equal(compareNumbers(parse('Inf'), parse('2')), 1);
  assert.equal(compareNumbers(parse('2'), parse('Inf')), -1);
  assert.equal(compareNumbers(parse('2'), parse('-Inf')), 1);
  assert.equal(numbersEqual(parse('3'), parse('3')), true);
  assert.equal(numbersEqual(parse('1.5'), parse('1.5')), true);

  assert.equal(numberToSignificantString(parse('12'), 4), '12');
  assert.equal(numberToSignificantString(parse('12.34'), 4), '12.34');
  assert.equal(numberToSignificantString(parse('0.0012'), 4), '0.0012');
  assert.equal(numberToSignificantString(parse('-0'), 4), '-0');
  assert.equal(numberToSignificantString(parse('-Inf'), 4), '-Inf');
  assert.equal(numberToString({ numerator: 1n, denominator: 3n }, 5), '0.33333');
  assert.equal(numberToString({ numerator: -1n, denominator: 3n }, 5), '-0.33333');
  assert.equal(numberToString({ numerator: 1n, denominator: 5n }, 3), '0.2');
  assert.equal(numberToString(parse('-1.25'), 2), '-1.25');
  assert.equal(numberToString(parse('0.0001')), '0.0001');
  assert.equal(numberToString(parse('1000000')), '1000000');
  assert.equal(render(floorNumber({ numerator: 3n, denominator: -2n })), '-2');
  assert.equal(render(ceilNumber({ numerator: 3n, denominator: -2n })), '-1');
});

test('shortest decimal strings round-trip deterministic floating-point values', () => {
  const values = [Number.MIN_VALUE, Number.MAX_VALUE, 1e-300, -1e-300, 1e20, -1e20, Math.PI, -Math.E];
  for (let index = 1; index <= 64; index += 1) {
    const magnitude = 10 ** ((index % 25) - 12);
    values.push((index % 2 === 0 ? -1 : 1) * (Math.sqrt(index) + index / 17) * magnitude);
  }

  let seed = 0x1234abcd;
  const bits = new DataView(new ArrayBuffer(8));
  for (let index = 0; index < 512; index += 1) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    const high = seed >>> 0;
    seed = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
    const low = seed;
    const exponent = BigInt((high >>> 20) % 2047);
    const fraction = (BigInt(high & 0xfffff) << 32n) | BigInt(low);
    const sign = BigInt(high & 0x80000000 ? 1 : 0);
    bits.setBigUint64(0, (sign << 63n) | (exponent << 52n) | fraction);
    const value = bits.getFloat64(0);
    if (Number.isFinite(value)) values.push(value);
  }

  for (const value of values) {
    const rendered = numberToString(numberFromFloat64(value));
    assert.ok(numbersEqual(numberFromFloat64(Number(rendered)), numberFromFloat64(value)), `${value} -> ${rendered}`);
  }
});

test('round-trips floating-point limits and formats significant digits', () => {
  for (const value of [0, -0, 0.1, -1.5, Number.MIN_VALUE, -Number.MIN_VALUE, Number.MAX_VALUE, Infinity, -Infinity]) {
    assert.ok(Object.is(numberToJs(numberFromFloat64(value)), value), String(value));
  }
  assert.throws(() => numberFromFloat64(NaN), /not a number/);
  assert.equal(numberToJs(parse('1e400')), Infinity);
  assert.equal(numberToJs(parse('-1e400')), -Infinity);
  assert.equal(numberToJs(parse('1e-400')), 0);
  assert.ok(Object.is(numberToJs(parse('-1e-400')), -0));
  for (const [source, precision, expected] of [
    ['12345', 3, '1.23e+04'], ['0.000012345', 3, '1.23e-05'],
    ['-0.125', 3, '-0.125'], ['999.9', 3, '1e+03'], ['0', 3, '0'], ['Inf', 3, '+Inf'],
  ]) assert.equal(numberToSignificantString(parse(source), precision), expected);
  assert.equal(numberToString(parse('-0'), 10), '0');
  assert.equal(numberToString(addNumbers(numberFromFloat64(0.1), numberFromFloat64(0.2))), '0.30000000000000004');
});
