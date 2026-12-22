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
