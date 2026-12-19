export function readQuotedEscape(source: string, index: number): { readonly value: string; readonly next: number } | undefined {
  const character = source[index + 1];
  const escapes: Readonly<Record<string, string>> = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' };
  if (character && Object.hasOwn(escapes, character)) {
    return { value: escapes[character]!, next: index + 2 };
  }
  if (character !== 'u' && character !== 'U') return undefined;
  const length = character === 'u' ? 4 : 8;
  const digits = source.slice(index + 2, index + 2 + length);
  if (digits.length !== length || !/^[0-9a-fA-F]+$/u.test(digits)) return undefined;
  const codePoint = Number.parseInt(digits, 16);
  if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return undefined;
  return { value: String.fromCodePoint(codePoint), next: index + 2 + length };
}
