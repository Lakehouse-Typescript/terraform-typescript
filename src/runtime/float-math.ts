// The reference uses Go's amd64 logarithm and exponential approximations.
// Copyright 2009, 2010 The Go Authors. See THIRD_PARTY_NOTICES.md.

const bits = new DataView(new ArrayBuffer(8));
const fractionMask = (1n << 52n) - 1n;

function binaryParts(value: number): [bigint, number] {
  bits.setFloat64(0, value);
  const raw = bits.getBigUint64(0);
  const exponent = Number((raw >> 52n) & 0x7ffn);
  const fraction = raw & fractionMask;
  const mantissa = exponent === 0 ? fraction : fraction | (1n << 52n);
  return [raw >> 63n ? -mantissa : mantissa, exponent === 0 ? -1074 : exponent - 1075];
}

function roundedBinary(mantissa: bigint, exponent: number): number {
  if (mantissa === 0n) return 0;
  const sign = mantissa < 0n ? -1 : 1;
  if (mantissa < 0n) mantissa = -mantissa;
  const shift = Math.max(0, mantissa.toString(2).length - 53, -1074 - exponent);
  if (shift > 0) {
    const count = BigInt(shift);
    const high = mantissa >> count;
    const remainder = mantissa - (high << count);
    const halfway = 1n << (count - 1n);
    mantissa = high + (remainder > halfway || (remainder === halfway && high % 2n !== 0n) ? 1n : 0n);
    exponent += shift;
  }
  return sign * Number(mantissa) * 2 ** exponent;
}

// Evaluate a*b+c with the single rounding provided by a fused multiply-add.
function fusedMultiplyAdd(a: number, b: number, c: number): number {
  if (a === 0 || b === 0 || c === 0) return a * b + c;
  const [am, ae] = binaryParts(a);
  const [bm, be] = binaryParts(b);
  const [cm, ce] = binaryParts(c);
  const productExponent = ae + be;
  const exponent = Math.min(productExponent, ce);
  const sum = ((am * bm) << BigInt(productExponent - exponent)) + (cm << BigInt(ce - exponent));
  return roundedBinary(sum, exponent);
}

function roundEven(value: number): number {
  const lower = Math.floor(value);
  const remainder = value - lower;
  return remainder < 0.5 ? lower : remainder > 0.5 ? lower + 1 : lower % 2 === 0 ? lower : lower + 1;
}

export function terraformFloatExp(value: number): number {
  if (!Number.isFinite(value) || value > 709.782712893384 || value < -745.1332191019411) return Math.exp(value);
  const exponent = roundEven(value * 1.4426950408889634);
  let reduced = fusedMultiplyAdd(-exponent, 0.6931471805596629565, value);
  reduced = fusedMultiplyAdd(-exponent, 2.8235290563031577e-13, reduced) * 0.0625;
  let polynomial = 2.48015873015873e-5;
  for (const coefficient of [1.984126984126984e-4, 1.388888888888889e-3, 8.333333333333333e-3,
    4.166666666666667e-2, 1.6666666666666667e-1, 0.5, 1]) {
    polynomial = fusedMultiplyAdd(polynomial, reduced, coefficient);
  }
  let result = reduced * polynomial;
  for (let i = 0; i < 3; i += 1) result *= 2 + result;
  result = fusedMultiplyAdd(result, 2 + result, 1);
  if (exponent > 1023) return Infinity;
  if (exponent < -1022) return result * 2 ** (exponent + 1022) * 2 ** -1022;
  return result * 2 ** exponent;
}

export function terraformFloatLog(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return Math.log(value);
  bits.setFloat64(0, value);
  const raw = bits.getBigUint64(0);
  let exponent = Number((raw >> 52n) & 0x7ffn) - 1022;
  bits.setBigUint64(0, (raw & fractionMask) | (1022n << 52n));
  let fraction = bits.getFloat64(0);
  if (fraction < Math.SQRT1_2) {
    exponent -= 1;
    fraction *= 2;
  }
  const offset = fraction - 1;
  const ratio = offset / (2 + offset);
  const square = ratio * ratio;
  const fourth = square * square;
  const odd = square * (6.666666666666735e-1 + fourth * (2.857142874366239e-1
    + fourth * (1.818357216161805e-1 + fourth * 1.4798198605116586e-1)));
  const even = fourth * (3.999999999940942e-1 + fourth * (2.2222198432149784e-1 + fourth * 1.5313837699209373e-1));
  const halfSquare = 0.5 * offset * offset;
  return exponent * 6.931471803691238e-1
    - ((halfSquare - (ratio * (halfSquare + (odd + even)) + exponent * 1.9082149292705877e-10)) - offset);
}
