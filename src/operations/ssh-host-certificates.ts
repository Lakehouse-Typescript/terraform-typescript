import { createPublicKey, verify as verifySignature } from 'node:crypto';
import ssh2 from 'ssh2';
import type { ParsedKey } from 'ssh2';

const { utils } = ssh2;

interface SshString {
  readonly value: Buffer;
  readonly end: number;
}

interface OpenSshCertificate {
  readonly subjectKey: Buffer;
  readonly certificateType: number;
  readonly principals: readonly string[];
  readonly validAfter: bigint;
  readonly validBefore: bigint;
  readonly criticalOptions: Buffer;
  readonly signatureKey: Buffer;
  readonly signature: Buffer;
  readonly signedData: Buffer;
}

const CERTIFICATE_SUFFIX = '-cert-v01@openssh.com';
const CERTIFICATE_TIME_INFINITY = 0xffff_ffff_ffff_ffffn;

export function verifyHostKeyOrCertificate(
  presentedKey: Buffer,
  expectedKey: ParsedKey,
  hostname: string,
): boolean {
  try {
    const certificate = parseOpenSshCertificate(presentedKey);
    if (!certificate || certificate.certificateType !== 2) return false;
    const subject = utils.parseKey(certificate.subjectKey);
    if (subject instanceof Error) return false;
    const expectedPublicKey = expectedKey.getPublicSSH();

    // A pinned host public key remains valid when the server sends its
    // certificate instead of the unwrapped key during key exchange.
    if (subject.getPublicSSH().equals(expectedPublicKey)) return true;

    const signatureKey = utils.parseKey(certificate.signatureKey);
    if (signatureKey instanceof Error || !signatureKey.getPublicSSH().equals(expectedPublicKey)) return false;
    if (!hostname || certificate.principals.length === 0 || !certificate.principals.includes(hostname)) return false;
    if (certificate.criticalOptions.length > 0) return false;

    const now = BigInt(Math.floor(Date.now() / 1000));
    if (certificate.validAfter > now) return false;
    if (certificate.validBefore !== CERTIFICATE_TIME_INFINITY && now >= certificate.validBefore) return false;
    return verifyCertificateSignature(signatureKey, certificate.signedData, certificate.signature);
  } catch {
    return false;
  }
}

function parseOpenSshCertificate(blob: Buffer): OpenSshCertificate | undefined {
  const keyType = readSshString(blob, 0);
  if (!keyType) return undefined;
  const certificateTypeName = keyType.value.toString('ascii');
  if (!certificateTypeName.endsWith(CERTIFICATE_SUFFIX)) return undefined;
  const baseType = certificateTypeName.slice(0, -CERTIFICATE_SUFFIX.length);
  const subjectType = basePublicKeyType(baseType);
  const keyFieldCount = publicKeyFieldCount(subjectType);
  let cursor = readSshString(blob, keyType.end)?.end;
  if (cursor === undefined) return undefined;
  const publicKeyFields: Buffer[] = [];
  for (let index = 0; index < keyFieldCount; index += 1) {
    const field = readSshString(blob, cursor);
    if (!field) return undefined;
    publicKeyFields.push(field.value);
    cursor = field.end;
  }
  const subjectKey = Buffer.concat([encodeSshString(Buffer.from(subjectType)), ...publicKeyFields.map(encodeSshString)]);

  const serial = readUInt64(blob, cursor);
  if (serial === undefined) return undefined;
  cursor += 8;
  const certificateType = readUInt32(blob, cursor);
  if (certificateType === undefined) return undefined;
  cursor += 4;
  const keyId = readSshString(blob, cursor);
  if (!keyId) return undefined;
  cursor = keyId.end;
  const principalsValue = readSshString(blob, cursor);
  if (!principalsValue) return undefined;
  const principals = parseSshStringList(principalsValue.value);
  if (!principals) return undefined;
  cursor = principalsValue.end;
  const validAfter = readUInt64(blob, cursor);
  if (validAfter === undefined) return undefined;
  cursor += 8;
  const validBefore = readUInt64(blob, cursor);
  if (validBefore === undefined) return undefined;
  cursor += 8;
  const criticalOptions = readSshString(blob, cursor);
  if (!criticalOptions) return undefined;
  cursor = criticalOptions.end;
  const extensions = readSshString(blob, cursor);
  if (!extensions) return undefined;
  cursor = extensions.end;
  const reserved = readSshString(blob, cursor);
  if (!reserved) return undefined;
  cursor = reserved.end;
  const signatureKey = readSshString(blob, cursor);
  if (!signatureKey) return undefined;
  cursor = signatureKey.end;
  const signatureOffset = cursor;
  const signature = readSshString(blob, cursor);
  if (!signature || signature.end !== blob.length) return undefined;

  return {
    subjectKey,
    certificateType,
    principals,
    validAfter,
    validBefore,
    criticalOptions: criticalOptions.value,
    signatureKey: signatureKey.value,
    signature: signature.value,
    signedData: blob.subarray(0, signatureOffset),
  };
}

function basePublicKeyType(certificateType: string): string {
  if (certificateType === 'rsa-sha2-256' || certificateType === 'rsa-sha2-512') return 'ssh-rsa';
  return certificateType;
}

function publicKeyFieldCount(type: string): number {
  if (type === 'ssh-rsa') return 2;
  if (type === 'ssh-dss') return 4;
  if (type === 'ssh-ed25519') return 1;
  if (type === 'sk-ssh-ed25519@openssh.com') return 2;
  if (type.startsWith('ecdsa-sha2-nistp')) return 2;
  if (type === 'sk-ecdsa-sha2-nistp256@openssh.com') return 3;
  throw new Error(`Unsupported OpenSSH certificate public key type ${JSON.stringify(type)}.`);
}

function parseSshStringList(value: Buffer): string[] | undefined {
  const result: string[] = [];
  let cursor = 0;
  while (cursor < value.length) {
    const item = readSshString(value, cursor);
    if (!item) return undefined;
    result.push(item.value.toString('utf8'));
    cursor = item.end;
  }
  return result;
}

function readSshString(buffer: Buffer, offset: number): SshString | undefined {
  if (offset < 0 || offset + 4 > buffer.length) return undefined;
  const length = buffer.readUInt32BE(offset);
  const start = offset + 4;
  const end = start + length;
  if (end > buffer.length) return undefined;
  return { value: buffer.subarray(start, end), end };
}

function readUInt32(buffer: Buffer, offset: number): number | undefined {
  if (offset < 0 || offset + 4 > buffer.length) return undefined;
  return buffer.readUInt32BE(offset);
}

function readUInt64(buffer: Buffer, offset: number): bigint | undefined {
  if (offset < 0 || offset + 8 > buffer.length) return undefined;
  return buffer.readBigUInt64BE(offset);
}

function encodeSshString(value: Buffer): Buffer {
  const prefix = Buffer.allocUnsafe(4);
  prefix.writeUInt32BE(value.length);
  return Buffer.concat([prefix, value]);
}

function verifyCertificateSignature(caKey: ParsedKey, data: Buffer, signatureBlob: Buffer): boolean {
  const algorithm = readSshString(signatureBlob, 0);
  if (!algorithm) return false;
  const signature = readSshString(signatureBlob, algorithm.end);
  if (!signature || signature.end !== signatureBlob.length) return false;
  const algorithmName = algorithm.value.toString('ascii');
  const digest = signatureDigest(algorithmName, caKey.type);
  if (digest === undefined) return false;
  const publicKey = createPublicKey(caKey.getPublicPEM());
  const signatureData = algorithmName.startsWith('ecdsa-')
    ? ecdsaSignatureToDer(signature.value)
    : algorithmName === 'ssh-dss'
      ? dsaSignatureToDer(signature.value)
      : signature.value;
  if (!signatureData) return false;
  return verifySignature(digest, data, publicKey, signatureData);
}

function signatureDigest(algorithm: string, keyType: string): string | null | undefined {
  if (algorithm === 'ssh-ed25519' && keyType === 'ssh-ed25519') return null;
  if (algorithm === 'ssh-rsa' && keyType === 'ssh-rsa') return 'sha1';
  if (algorithm === 'rsa-sha2-256' && keyType === 'ssh-rsa') return 'sha256';
  if (algorithm === 'rsa-sha2-512' && keyType === 'ssh-rsa') return 'sha512';
  if (algorithm === 'ssh-dss' && keyType === 'ssh-dss') return 'sha1';
  if (algorithm === 'ecdsa-sha2-nistp256' && keyType === 'ecdsa-sha2-nistp256') return 'sha256';
  if (algorithm === 'ecdsa-sha2-nistp384' && keyType === 'ecdsa-sha2-nistp384') return 'sha384';
  if (algorithm === 'ecdsa-sha2-nistp521' && keyType === 'ecdsa-sha2-nistp521') return 'sha512';
  return undefined;
}

function ecdsaSignatureToDer(signature: Buffer): Buffer | undefined {
  const r = readSshString(signature, 0);
  if (!r) return undefined;
  const s = readSshString(signature, r.end);
  if (!s || s.end !== signature.length) return undefined;
  return encodeDerSequence([encodeDerInteger(r.value), encodeDerInteger(s.value)]);
}

function dsaSignatureToDer(signature: Buffer): Buffer | undefined {
  if (signature.length !== 40) return undefined;
  return encodeDerSequence([
    encodeDerInteger(signature.subarray(0, 20)),
    encodeDerInteger(signature.subarray(20)),
  ]);
}

function encodeDerInteger(value: Buffer): Buffer {
  let normalized = value;
  while (normalized.length > 1 && normalized[0] === 0 && (normalized[1]! & 0x80) === 0) {
    normalized = normalized.subarray(1);
  }
  if (normalized.length === 0) normalized = Buffer.from([0]);
  if ((normalized[0]! & 0x80) !== 0) normalized = Buffer.concat([Buffer.from([0]), normalized]);
  return encodeDerValue(0x02, normalized);
}

function encodeDerSequence(values: readonly Buffer[]): Buffer {
  return encodeDerValue(0x30, Buffer.concat(values));
}

function encodeDerValue(tag: number, value: Buffer): Buffer {
  if (value.length < 0x80) return Buffer.concat([Buffer.from([tag, value.length]), value]);
  if (value.length <= 0xff) return Buffer.concat([Buffer.from([tag, 0x81, value.length]), value]);
  return Buffer.concat([Buffer.from([tag, 0x82, value.length >>> 8, value.length & 0xff]), value]);
}
