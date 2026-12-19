import { terraformFloatExp, terraformFloatLog } from './float-math.js';

function splitFloat(value: number): [number, number] {
  if (value === 0 || !Number.isFinite(value)) return [value, 0];
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, value);
  const high = bits.getUint32(0);
  const exponent = (high >>> 20) & 0x7ff;
  if (exponent === 0) {
    const [fraction, scaledExponent] = splitFloat(value * 2 ** 54);
    return [fraction, scaledExponent - 54];
  }
  bits.setUint32(0, (high & 0x800fffff) | (1022 << 20));
  return [bits.getFloat64(0), exponent - 1022];
}

function scaleFloat(value: number, exponent: number): number {
  const [fraction, adjustment] = splitFloat(value);
  const total = exponent + adjustment;
  if (total > 1024) return Math.sign(fraction) * Infinity;
  if (total < -1075) return Math.sign(fraction) * 0;
  if (total === 1024) return fraction * 2 ** 1023 * 2;
  if (total < -1022) return fraction * 2 ** (total + 1074) * Number.MIN_VALUE;
  return fraction * 2 ** total;
}

export function terraformFloatPow(base: number, power: number): number {
  if (power === 0 || base === 1) return 1;
  if (power === 1) return base;
  if (!Number.isFinite(base) || !Number.isFinite(power) || base === 0) {
    if (base === -1 && !Number.isFinite(power)) return 1;
    return Math.pow(base, power);
  }
  if (power === 0.5) return Math.sqrt(base);
  if (power === -0.5) return 1 / Math.sqrt(base);
  let whole = Math.floor(Math.abs(power));
  let fraction = Math.abs(power) - whole;
  if (fraction !== 0 && base < 0) return NaN;
  if (whole >= 2 ** 63) {
    if (Math.abs(base) === 1) return 1;
    return (Math.abs(base) < 1) === (power > 0) ? 0 : Infinity;
  }

  let product = 1;
  let exponent = 0;
  if (fraction !== 0) {
    if (fraction > 0.5) { fraction -= 1; whole += 1; }
    product = terraformFloatExp(fraction * terraformFloatLog(base));
  }
  let [factor, factorExponent] = splitFloat(base);
  for (let remaining = whole; remaining !== 0; remaining = Math.floor(remaining / 2)) {
    if (Math.abs(factorExponent) > 4096) { exponent += factorExponent; break; }
    if (remaining % 2 === 1) {
      product *= factor;
      exponent += factorExponent;
    }
    factor *= factor;
    factorExponent *= 2;
    if (factor < 0.5) { factor *= 2; factorExponent -= 1; }
  }
  if (power < 0) { product = 1 / product; exponent = -exponent; }
  return scaleFloat(product, exponent);
}
