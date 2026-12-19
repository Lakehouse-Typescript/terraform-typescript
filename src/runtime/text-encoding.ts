import iconv from 'iconv-lite';

export function encodeTerraformTextBase64(value: string, name: string): string {
  const { encoding, displayName } = resolveTerraformEncoding(name);
  const encoded = iconv.encode(value, encoding, { addBOM: false });
  if (iconv.decode(encoded, encoding, { stripBOM: false }) !== value) {
    throw new Error(`the given string contains characters that cannot be represented in ${displayName}`);
  }
  return encoded.toString('base64');
}

export function decodeTerraformTextBase64(value: string, name: string): string {
  const { encoding, displayName } = resolveTerraformEncoding(name);
  const decoded = iconv.decode(decodeTerraformBase64Bytes(value), encoding, { stripBOM: false });
  if (decoded.includes('\uFFFD')) {
    throw new Error(`the given string contains symbols that are not defined for ${displayName}`);
  }
  return decoded;
}

export function decodeTerraformBase64Bytes(value: string): Buffer {
  const encoded = value.replace(/[\r\n]/gu, '');
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)) {
    throw new Error(`Invalid Base64 string ${JSON.stringify(value)}.`);
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) throw new Error(`Invalid Base64 string ${JSON.stringify(value)}.`);
  return bytes;
}

function resolveTerraformEncoding(name: string): { encoding: iconv.Encoding; displayName: string } {
  const trimmed = name.trim();
  if (!iconv.encodingExists(trimmed)) {
    throw new Error(`${JSON.stringify(trimmed)} is not a supported IANA encoding name or alias in this Terraform version.`);
  }
  return { encoding: trimmed, displayName: trimmed };
}
