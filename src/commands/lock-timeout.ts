const units: Readonly<Record<string, bigint>> = {
  ns: 1n, us: 1_000n, 'µs': 1_000n, 'μs': 1_000n, ms: 1_000_000n,
  s: 1_000_000_000n, m: 60_000_000_000n, h: 3_600_000_000_000n,
};

export function parseStateLockTimeout(value: string): number {
  const sign = value.startsWith('-') ? -1 : 1;
  const text = /^[+-]/.test(value) ? value.slice(1) : value;
  if (text === '0') return 0;
  const part = /(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)/gy;
  let nanoseconds = 0n;
  let position = 0;
  while (position < text.length) {
    part.lastIndex = position;
    const match = part.exec(text);
    if (!match) throw new Error('Invalid state lock timeout ' + JSON.stringify(value) + '.');
    const [whole = '', fraction = ''] = match[1]!.split('.');
    const scale = 10n ** BigInt(fraction.length);
    nanoseconds += (BigInt(whole || '0') * scale + BigInt(fraction || '0')) * units[match[2]!]! / scale;
    position = part.lastIndex;
  }
  const limit = sign < 0 ? 9_223_372_036_854_775_808n : 9_223_372_036_854_775_807n;
  if (!position || nanoseconds > limit) throw new Error('Invalid state lock timeout ' + JSON.stringify(value) + '.');
  return sign < 0 ? 0 : Number(nanoseconds) / 1_000_000;
}
