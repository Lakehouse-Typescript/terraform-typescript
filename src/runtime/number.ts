export interface TerraformNumber {
  readonly numerator: bigint;
  readonly denominator: bigint;
  readonly negativeZero?: boolean;
  readonly precision?: number;
}

export function parseTerraformNumber(raw: string): TerraformNumber {
  const text = raw;
  if (/^[+-]?(?:Inf|inf)$/u.test(text)) return infiniteNumber(text.startsWith('-'));
  const negative = text.startsWith('-');
  const value = /^[+-]/u.test(text) ? text.slice(1) : text;
  const match = value.match(/^([0-9]*)(?:\.([0-9]*))?(?:[eE]([+-]?[0-9]+))?$/);
  if (!match || (match[1] === '' && (match[2] ?? '') === '')) {
    throw new Error(`Invalid number literal: ${raw}`);
  }
  const whole = match[1] ?? '';
  const fraction = match[2] ?? '';
  const exponent = Number(match[3] ?? '0');
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 100_000) {
    throw new Error('Number exponent is outside the supported range.');
  }
  const digits = `${whole || '0'}${fraction}`;
  let numerator = BigInt(digits || '0');
  let scale = fraction.length - exponent;
  if (scale < 0) {
    numerator *= 10n ** BigInt(-scale);
    scale = 0;
  }
  if (numerator === 0n && negative) return { numerator: 0n, denominator: 1n, negativeZero: true };
  return roundTerraformNumber(normalize(negative ? -numerator : numerator, 10n ** BigInt(scale)));
}

export function isInfiniteNumber(value: TerraformNumber): boolean {
  return value.denominator === 0n;
}

function isNegativeNumber(value: TerraformNumber): boolean {
  return value.numerator < 0n || value.negativeZero === true;
}

function infiniteNumber(negative: boolean): TerraformNumber {
  return { numerator: negative ? -1n : 1n, denominator: 0n };
}

function signedZero(negative: boolean): TerraformNumber {
  return negative ? { numerator: 0n, denominator: 1n, negativeZero: true } : { numerator: 0n, denominator: 1n };
}

export function negateNumber(value: TerraformNumber): TerraformNumber {
  if (value.numerator === 0n) return { ...signedZero(!isNegativeNumber(value)), ...(value.precision ? { precision: value.precision } : {}) };
  return { ...value, numerator: -value.numerator };
}

export function absoluteNumber(value: TerraformNumber): TerraformNumber {
  return isNegativeNumber(value) ? negateNumber(value) : value;
}

export function numberFromFraction(numerator: bigint, denominator: bigint): TerraformNumber {
  if (denominator === 0n) throw new Error('Division by zero.');
  return roundTerraformNumber(normalize(numerator, denominator));
}

export function addNumbers(left: TerraformNumber, right: TerraformNumber): TerraformNumber {
  if (isInfiniteNumber(left) || isInfiniteNumber(right)) {
    if (isInfiniteNumber(left) && isInfiniteNumber(right) && isNegativeNumber(left) !== isNegativeNumber(right)) {
      throw new Error('The result of adding opposite infinities is undefined.');
    }
    return isInfiniteNumber(left) ? left : right;
  }
  if (left.numerator === 0n && right.numerator === 0n) return withArithmeticPrecision(signedZero(isNegativeNumber(left) && isNegativeNumber(right)), left, right);
  return roundArithmetic(normalize(
    left.numerator * right.denominator + right.numerator * left.denominator,
    left.denominator * right.denominator,
  ), left, right);
}

export function subtractNumbers(left: TerraformNumber, right: TerraformNumber): TerraformNumber {
  return addNumbers(left, negateNumber(right));
}

export function multiplyNumbers(left: TerraformNumber, right: TerraformNumber): TerraformNumber {
  const negative = isNegativeNumber(left) !== isNegativeNumber(right);
  if (isInfiniteNumber(left) || isInfiniteNumber(right)) {
    if (left.numerator === 0n || right.numerator === 0n) throw new Error('Multiplying zero by infinity is undefined.');
    return infiniteNumber(negative);
  }
  if (left.numerator === 0n || right.numerator === 0n) return withArithmeticPrecision(signedZero(negative), left, right);
  return roundArithmetic(normalize(left.numerator * right.numerator, left.denominator * right.denominator), left, right);
}

export function divideNumbers(left: TerraformNumber, right: TerraformNumber): TerraformNumber {
  const negative = isNegativeNumber(left) !== isNegativeNumber(right);
  if ((left.numerator === 0n && right.numerator === 0n) || (isInfiniteNumber(left) && isInfiniteNumber(right))) {
    throw new Error('Dividing zero by zero or infinity by infinity is undefined.');
  }
  if (right.numerator === 0n || isInfiniteNumber(left)) return infiniteNumber(negative);
  if (left.numerator === 0n || isInfiniteNumber(right)) return withArithmeticPrecision(signedZero(negative), left, right);
  return roundArithmetic(normalize(left.numerator * right.denominator, left.denominator * right.numerator), left, right);
}

export function moduloNumbers(left: TerraformNumber, right: TerraformNumber): TerraformNumber {
  if (right.numerator === 0n) return left;
  if (isInfiniteNumber(left) || isInfiniteNumber(right)) throw new Error('Modulo with infinity is undefined.');
  const quotient = divideNumbers(left, right);
  const integer = quotient.numerator / quotient.denominator;
  return subtractNumbers(left, multiplyNumbers(right, normalize(integer, 1n)));
}

export function compareNumbers(left: TerraformNumber, right: TerraformNumber): number {
  if (isInfiniteNumber(left) || isInfiniteNumber(right)) {
    if (isInfiniteNumber(left) && isInfiniteNumber(right)) return left.numerator < right.numerator ? -1 : left.numerator > right.numerator ? 1 : 0;
    return isInfiniteNumber(left) ? (isNegativeNumber(left) ? -1 : 1) : (isNegativeNumber(right) ? 1 : -1);
  }
  const difference = left.numerator * right.denominator - right.numerator * left.denominator;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

export function floorNumber(value: TerraformNumber): TerraformNumber {
  if (isInfiniteNumber(value)) return value;
  return normalize(floorFraction(value.numerator, value.denominator), 1n);
}

export function ceilNumber(value: TerraformNumber): TerraformNumber {
  if (isInfiniteNumber(value)) return value;
  return normalize(-floorFraction(-value.numerator, value.denominator), 1n);
}

export function numberToString(value: TerraformNumber, precision?: number): string {
  if (isInfiniteNumber(value)) return value.numerator < 0n ? '-Inf' : '+Inf';
  if (value.numerator === 0n && value.negativeZero && precision === undefined) return '-0';
  if (precision !== undefined) return decimalNumberToString(value, precision);
  const rounded = roundTerraformNumber(value);
  if (rounded.numerator === 0n) return '0';
  const negative = rounded.numerator < 0n;
  const numerator = negative ? -rounded.numerator : rounded.numerator;
  const denominator = rounded.denominator;
  const sign = negative ? '-' : '';
  const bits = rounded.precision ?? 512;
  if (denominator === 1n && numerator.toString(2).length <= bits) return sign + numerator.toString();

  const binaryExponent = ratioExponent(numerator, denominator, 2);
  const shift = binaryExponent - (bits - 1);
  const unitNumerator = shift >= 0 ? 1n << BigInt(shift) : 1n;
  const unitDenominator = shift < 0 ? 1n << BigInt(-shift) : 1n;
  const mantissa = (numerator * unitDenominator) / (denominator * unitNumerator);
  const lower = 4n * mantissa - (mantissa === (1n << BigInt(bits - 1)) ? 1n : 2n);
  const upper = 4n * mantissa + 2n;
  const boundDenominator = 4n * unitDenominator;
  const boundMultiplier = unitNumerator;
  const inclusive = mantissa % 2n === 0n;
  const decimalExponent = ratioExponent(numerator, denominator, 10);
  const decimalMultiplier = decimalExponent < 0 ? 10n ** BigInt(-decimalExponent) : 1n;
  const decimalDivisor = decimalExponent > 0 ? 10n ** BigInt(decimalExponent) : 1n;
  const scaledNumerator = numerator * decimalMultiplier;
  const scaledDenominator = denominator * decimalDivisor;
  const lowerScaled = lower * boundMultiplier * decimalMultiplier;
  const upperScaled = upper * boundMultiplier * decimalMultiplier;
  const candidateDenominator = boundDenominator * decimalDivisor;
  let scale = 1n;
  let digits = 0n;
  let places = 0;
  const inside = (candidate: bigint): boolean => {
    const value = candidate * candidateDenominator;
    const low = lowerScaled * scale;
    const high = upperScaled * scale;
    return inclusive ? value >= low && value <= high : value > low && value < high;
  };
  let scaled = scaledNumerator;
  for (; places < Math.ceil(bits * Math.LOG10E * Math.LN2) + 3; places += 1) {
    digits = roundRatio(scaled, scaledDenominator);
    if (inside(digits)) break;
    if (inside(digits - 1n)) { digits -= 1n; break; }
    if (inside(digits + 1n)) { digits += 1n; break; }
    scaled *= 10n;
    scale *= 10n;
  }
  const exponent = decimalExponent - places;
  const text = digits.toString();
  if (exponent >= 0) return sign + text + '0'.repeat(exponent);
  const padded = text.padStart(-exponent + 1, '0');
  return sign + (padded.slice(0, exponent) + '.' + padded.slice(exponent)).replace(/0+$/u, '').replace(/\.$/u, '');
}

export function numberToSignificantString(value: TerraformNumber, precision: number): string {
  if (isInfiniteNumber(value)) return value.numerator < 0n ? '-Inf' : '+Inf';
  if (value.numerator === 0n) return value.negativeZero ? '-0' : '0';
  const negative = value.numerator < 0n;
  const numerator = negative ? -value.numerator : value.numerator;
  let exponent = ratioExponent(numerator, value.denominator, 10);
  const shift = precision - exponent - 1;
  let rounded = shift >= 0
    ? roundRatio(numerator * 10n ** BigInt(shift), value.denominator)
    : roundRatio(numerator, value.denominator * 10n ** BigInt(-shift));
  if (rounded >= 10n ** BigInt(precision)) {
    rounded /= 10n;
    exponent += 1;
  }
  const digits = rounded.toString().padStart(precision, '0').replace(/0+$/u, '');
  let result: string;
  if (exponent < -4 || exponent >= precision) {
    const mantissa = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    result = `${mantissa}e${exponent < 0 ? '-' : '+'}${Math.abs(exponent).toString().padStart(2, '0')}`;
  } else if (exponent < 0) {
    result = `0.${'0'.repeat(-exponent - 1)}${digits}`;
  } else if (exponent + 1 >= digits.length) {
    result = digits.padEnd(exponent + 1, '0');
  } else {
    result = `${digits.slice(0, exponent + 1)}.${digits.slice(exponent + 1)}`;
  }
  return negative ? `-${result}` : result;
}

function decimalNumberToString(value: TerraformNumber, precision: number): string {
  const negative = value.numerator < 0n;
  const numerator = negative ? -value.numerator : value.numerator;
  const denominator = value.denominator;
  let remaining = denominator;
  let twos = 0;
  let fives = 0;
  while (remaining % 2n === 0n) {
    remaining /= 2n;
    twos += 1;
  }
  while (remaining % 5n === 0n) {
    remaining /= 5n;
    fives += 1;
  }

  const finite = remaining === 1n;
  const scale = finite ? Math.max(twos, fives) : precision;
  const whole = numerator / denominator;
  let remainder = numerator % denominator;
  let fraction = '';
  for (let index = 0; index < scale && remainder !== 0n; index += 1) {
    remainder *= 10n;
    fraction += (remainder / denominator).toString();
    remainder %= denominator;
  }
  if (finite && scale > 0) {
    const multiplier = 10n ** BigInt(scale);
    const scaled = (numerator * multiplier) / denominator;
    fraction = (scaled % multiplier).toString().padStart(scale, '0');
  }
  fraction = fraction.replace(/0+$/, '');
  const sign = negative && numerator !== 0n ? '-' : '';
  return fraction.length === 0 ? `${sign}${whole}` : `${sign}${whole}.${fraction}`;
}

export function numberToJs(value: TerraformNumber): number {
  if (isInfiniteNumber(value)) return value.numerator < 0n ? -Infinity : Infinity;
  if (value.numerator === 0n && value.negativeZero) return -0;
  if (value.numerator === 0n) return 0;
  const negative = value.numerator < 0n;
  const numerator = negative ? -value.numerator : value.numerator;
  const exponent = ratioExponent(numerator, value.denominator, 2);
  if (exponent > 1023) return negative ? -Infinity : Infinity;
  if (exponent < -1075) return negative ? -0 : 0;
  const shift = Math.max(-1074, exponent - 52);
  const mantissa = shift < 0
    ? roundRatio(numerator << BigInt(-shift), value.denominator)
    : roundRatio(numerator, value.denominator << BigInt(shift));
  const result = Number(mantissa) * 2 ** shift;
  return negative ? -result : result;
}

export function numberFromFloat64(value: number): TerraformNumber {
  if (Number.isNaN(value)) throw new Error('The result is not a number.');
  if (!Number.isFinite(value)) return infiniteNumber(value < 0);
  if (value === 0) return { ...signedZero(Object.is(value, -0)), precision: 53 };
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, value);
  const raw = bits.getBigUint64(0);
  const exponent = Number((raw >> 52n) & 0x7ffn);
  const fraction = raw & ((1n << 52n) - 1n);
  const mantissa = (exponent === 0 ? fraction : fraction | (1n << 52n)) * (value < 0 ? -1n : 1n);
  const shift = exponent === 0 ? -1074 : exponent - 1075;
  const exact = shift < 0 ? normalize(mantissa, 1n << BigInt(-shift)) : normalize(mantissa << BigInt(shift), 1n);
  return { ...exact, precision: 53 };
}

export function numbersEqual(left: TerraformNumber, right: TerraformNumber): boolean {
  if (isInfiniteNumber(left) || isInfiniteNumber(right)) return compareNumbers(left, right) === 0;
  const leftInteger = left.denominator === 1n;
  const rightInteger = right.denominator === 1n;
  if (leftInteger || rightInteger) return leftInteger && rightInteger && compareNumbers(left, right) === 0;
  return numberToString(left) === numberToString(right);
}

export function integerFromNumber(value: TerraformNumber): bigint {
  if (isInfiniteNumber(value)) throw new Error('Expected a finite whole number.');
  if (value.numerator % value.denominator !== 0n) throw new Error('Expected a whole number.');
  return value.numerator / value.denominator;
}

function roundTerraformNumber(value: TerraformNumber): TerraformNumber {
  if (value.numerator === 0n) return { numerator: 0n, denominator: 1n };
  const negative = value.numerator < 0n;
  const numerator = negative ? -value.numerator : value.numerator;
  const denominator = value.denominator;
  const precision = value.precision ?? 512;
  if ((denominator & (denominator - 1n)) === 0n && numerator.toString(2).length <= precision) return value;
  const shift = precision - 1 - ratioExponent(numerator, denominator, 2);
  const mantissa = shift >= 0
    ? roundRatio(numerator << BigInt(shift), denominator)
    : roundRatio(numerator, denominator << BigInt(-shift));
  const signed = negative ? -mantissa : mantissa;
  const result = shift >= 0
    ? normalize(signed, 1n << BigInt(shift))
    : normalize(signed << BigInt(-shift), 1n);
  return value.precision ? { ...result, precision } : result;
}

function withArithmeticPrecision(value: TerraformNumber, left: TerraformNumber, right: TerraformNumber): TerraformNumber {
  const precision = Math.max(left.precision ?? 512, right.precision ?? 512);
  return precision === 512 ? value : { ...value, precision };
}

function roundArithmetic(value: TerraformNumber, left: TerraformNumber, right: TerraformNumber): TerraformNumber {
  return roundTerraformNumber(withArithmeticPrecision(value, left, right));
}

function ratioExponent(numerator: bigint, denominator: bigint, radix: 2 | 10): number {
  let exponent = numerator.toString(radix).length - denominator.toString(radix).length;
  const base = BigInt(radix);
  if (exponent >= 0 ? numerator < denominator * base ** BigInt(exponent)
    : numerator * base ** BigInt(-exponent) < denominator) exponent -= 1;
  return exponent;
}

function roundRatio(numerator: bigint, denominator: bigint): bigint {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  const comparison = 2n * remainder - denominator;
  return comparison > 0n || (comparison === 0n && quotient % 2n !== 0n) ? quotient + 1n : quotient;
}

function normalize(numerator: bigint, denominator: bigint): TerraformNumber {
  if (denominator === 0n) throw new Error('Division by zero.');
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  const divisor = greatestCommonDivisor(numerator < 0n ? -numerator : numerator, denominator);
  return { numerator: numerator / divisor, denominator: denominator / divisor };
}

function greatestCommonDivisor(left: bigint, right: bigint): bigint {
  while (right !== 0n) [left, right] = [right, left % right];
  return left || 1n;
}

function floorFraction(numerator: bigint, denominator: bigint): bigint {
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  return numerator < 0n && remainder !== 0n ? quotient - 1n : quotient;
}
