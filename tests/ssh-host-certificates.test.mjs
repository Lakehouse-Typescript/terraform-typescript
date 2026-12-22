import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import ssh2 from 'ssh2';
import { verifyHostKeyOrCertificate } from '../dist/operations/ssh-host-certificates.js';

const SSH_CERTIFICATE_SUFFIX = '-cert-v01@openssh.com';
const INFINITY = 0xffff_ffff_ffff_ffffn;

function sshString(value) {
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(value.length);
  return Buffer.concat([prefix, value]);
}

function text(value) {
  return sshString(Buffer.from(value));
}

function uint32(value) {
  const encoded = Buffer.alloc(4);
  encoded.writeUInt32BE(value);
  return encoded;
}

function uint64(value) {
  const encoded = Buffer.alloc(8);
  encoded.writeBigUInt64BE(BigInt(value));
  return encoded;
}

function parsedKey(value) {
  const parsed = ssh2.utils.parseKey(value);
  assert.ok(!(parsed instanceof Error), parsed instanceof Error ? parsed.message : 'expected a parsed SSH key');
  return parsed;
}

function publicKeyParts(value) {
  const key = parsedKey(value);
  const blob = key.getPublicSSH();
  const typeLength = blob.readUInt32BE(0);
  const typeEnd = 4 + typeLength;
  const fields = [];
  let cursor = typeEnd;
  while (cursor < blob.length) {
    const length = blob.readUInt32BE(cursor);
    const start = cursor + 4;
    const end = start + length;
    fields.push(blob.subarray(start, end));
    cursor = end;
  }
  return { key, type: blob.subarray(4, typeEnd).toString('ascii'), fields };
}

function mpint(value) {
  let normalized = value;
  while (normalized.length > 1 && normalized[0] === 0) normalized = normalized.subarray(1);
  if (normalized[0] !== undefined && (normalized[0] & 0x80) !== 0) normalized = Buffer.concat([Buffer.from([0]), normalized]);
  return normalized;
}

function signedBytes(algorithm, data, privateKey) {
  if (algorithm === 'ssh-ed25519') return sign(null, data, privateKey);
  const digest = algorithm === 'rsa-sha2-256' || algorithm === 'ecdsa-sha2-nistp256' ? 'sha256'
    : algorithm === 'rsa-sha2-512' || algorithm === 'ecdsa-sha2-nistp521' ? 'sha512'
      : algorithm === 'ecdsa-sha2-nistp384' ? 'sha384' : 'sha1';
  if (algorithm === 'ssh-dss') return sign(digest, data, { key: privateKey, dsaEncoding: 'ieee-p1363' });
  if (!algorithm.startsWith('ecdsa-')) return sign(digest, data, privateKey);
  const p1363 = sign(digest, data, { key: privateKey, dsaEncoding: 'ieee-p1363' });
  const size = p1363.length / 2;
  return Buffer.concat([sshString(mpint(p1363.subarray(0, size))), sshString(mpint(p1363.subarray(size)))]);
}

function certificate({
  hostPublicKey,
  caPublicKey,
  caPrivateKey,
  algorithm,
  certificateBaseType,
  principal = 'host.example.test',
  principals,
  certificateType = 2,
  validAfter = Math.floor(Date.now() / 1000) - 10,
  validBefore = INFINITY,
  criticalOptions = Buffer.alloc(0),
  signature,
  signatureBlob: customSignatureBlob,
  subjectFields: customSubjectFields,
}) {
  const host = publicKeyParts(hostPublicKey);
  const ca = publicKeyParts(caPublicKey);
  const subjectFields = customSubjectFields ?? host.fields;
  const principalsBlob = principals ?? text(principal);
  const signedData = Buffer.concat([
    text((certificateBaseType ?? host.type) + SSH_CERTIFICATE_SUFFIX),
    sshString(Buffer.alloc(16, 7)),
    ...subjectFields.map(sshString),
    uint64(1),
    uint32(certificateType),
    text('fixture host certificate'),
    sshString(principalsBlob),
    uint64(validAfter),
    uint64(validBefore),
    sshString(criticalOptions),
    sshString(Buffer.alloc(0)),
    sshString(Buffer.alloc(0)),
    sshString(ca.key.getPublicSSH()),
  ]);
  const signatureBytes = signature ?? signedBytes(algorithm, signedData, caPrivateKey);
  const signatureBlob = customSignatureBlob ?? Buffer.concat([text(algorithm), sshString(signatureBytes)]);
  return Buffer.concat([signedData, sshString(signatureBlob)]);
}

function ed25519Pair() {
  const pair = generateKeyPairSync('ed25519');
  const rawKey = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { publicKey: Buffer.concat([text('ssh-ed25519'), sshString(rawKey)]), privateKey: pair.privateKey };
}

function rsaPair() {
  const pair = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  const jwk = createPublicKey(pair.publicKey).export({ format: 'jwk' });
  const publicKey = Buffer.concat([
    text('ssh-rsa'),
    sshString(mpint(Buffer.from(jwk.e, 'base64url'))),
    sshString(mpint(Buffer.from(jwk.n, 'base64url'))),
  ]);
  return { publicKey, privateKey: pair.privateKey };
}

function ecdsaPair(curve = 'prime256v1') {
  const pair = generateKeyPairSync('ec', {
    namedCurve: curve,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const curveName = curve === 'prime256v1' ? 'nistp256' : curve === 'secp384r1' ? 'nistp384' : 'nistp521';
  const jwk = createPublicKey(pair.publicKey).export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
  return {
    publicKey: Buffer.concat([text(`ecdsa-sha2-${curveName}`), text(curveName), sshString(point)]),
    privateKey: pair.privateKey,
  };
}

function readDerElement(buffer, offset = 0) {
  let cursor = offset;
  const tag = buffer[cursor++];
  let length = buffer[cursor++];
  if ((length & 0x80) !== 0) {
    const lengthBytes = length & 0x7f;
    length = 0;
    for (let index = 0; index < lengthBytes; index += 1) length = (length << 8) | buffer[cursor++];
  }
  const end = cursor + length;
  return { tag, value: buffer.subarray(cursor, end), end };
}

function dsaPair() {
  const pair = generateKeyPairSync('dsa', {
    modulusLength: 1024,
    divisorLength: 160,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const subjectPublicKeyInfo = readDerElement(pair.publicKey);
  const algorithm = readDerElement(subjectPublicKeyInfo.value);
  const oid = readDerElement(algorithm.value);
  const parameters = readDerElement(algorithm.value, oid.end);
  const fields = [];
  for (let cursor = 0; cursor < parameters.value.length;) {
    const integer = readDerElement(parameters.value, cursor);
    fields.push(integer.value);
    cursor = integer.end;
  }
  const subjectPublicKey = readDerElement(subjectPublicKeyInfo.value, algorithm.end);
  const y = readDerElement(subjectPublicKey.value.subarray(1));
  fields.push(y.value);
  return {
    publicKey: Buffer.concat([text('ssh-dss'), ...fields.map((field) => sshString(mpint(field)))]),
    privateKey: pair.privateKey,
  };
}

test('verifies signed host certificates across Ed25519, RSA and ECDSA keys', () => {
  const edHost = ed25519Pair();
  const edCa = ed25519Pair();
  const edCertificate = certificate({
    hostPublicKey: edHost.publicKey, caPublicKey: edCa.publicKey, caPrivateKey: edCa.privateKey,
    algorithm: 'ssh-ed25519',
  });
  const edExpected = parsedKey(edCa.publicKey);
  assert.equal(verifyHostKeyOrCertificate(edCertificate, edExpected, 'host.example.test'), true);
  assert.equal(verifyHostKeyOrCertificate(edCertificate, parsedKey(edHost.publicKey), 'other.example.test'), true);

  const rsaHost = rsaPair();
  const rsaCa = rsaPair();
  const rsaCertificate = certificate({
    hostPublicKey: rsaHost.publicKey, caPublicKey: rsaCa.publicKey, caPrivateKey: rsaCa.privateKey,
    algorithm: 'rsa-sha2-256', certificateBaseType: 'rsa-sha2-256',
  });
  assert.equal(verifyHostKeyOrCertificate(rsaCertificate, parsedKey(rsaCa.publicKey), 'host.example.test'), true);

  const ecdsaHost = ecdsaPair();
  const ecdsaCa = ecdsaPair();
  const ecdsaCertificate = certificate({
    hostPublicKey: ecdsaHost.publicKey, caPublicKey: ecdsaCa.publicKey, caPrivateKey: ecdsaCa.privateKey,
    algorithm: 'ecdsa-sha2-nistp256',
  });
  assert.equal(verifyHostKeyOrCertificate(ecdsaCertificate, parsedKey(ecdsaCa.publicKey), 'host.example.test'), true);
});

test('rejects certificates with invalid trust, principal, type or validity', () => {
  const host = ed25519Pair();
  const ca = ed25519Pair();
  const otherCa = ed25519Pair();
  const expected = parsedKey(ca.publicKey);
  const makeCertificate = (options = {}) => certificate({
    hostPublicKey: host.publicKey, caPublicKey: ca.publicKey, caPrivateKey: ca.privateKey,
    algorithm: 'ssh-ed25519', ...options,
  });

  assert.equal(verifyHostKeyOrCertificate(makeCertificate(), parsedKey(otherCa.publicKey), 'host.example.test'), false);
  assert.equal(verifyHostKeyOrCertificate(makeCertificate({ principal: 'another.example.test' }), expected, 'host.example.test'), false);
  assert.equal(verifyHostKeyOrCertificate(makeCertificate({ principal: '' }), expected, 'host.example.test'), false);
  assert.equal(verifyHostKeyOrCertificate(makeCertificate({ certificateType: 1 }), expected, 'host.example.test'), false);
  assert.equal(verifyHostKeyOrCertificate(makeCertificate({ criticalOptions: text('force-command') }), expected, 'host.example.test'), false);
  assert.equal(verifyHostKeyOrCertificate(makeCertificate({ validAfter: Math.floor(Date.now() / 1000) + 60 }), expected, 'host.example.test'), false);
  assert.equal(verifyHostKeyOrCertificate(makeCertificate({ validBefore: Math.floor(Date.now() / 1000) - 1 }), expected, 'host.example.test'), false);
  assert.equal(verifyHostKeyOrCertificate(makeCertificate({ validBefore: BigInt(Math.floor(Date.now() / 1000)) }), expected, 'host.example.test'), false);
  assert.equal(verifyHostKeyOrCertificate(makeCertificate({ algorithm: 'unsupported', signature: Buffer.from('fake') }), expected, 'host.example.test'), false);
  assert.equal(verifyHostKeyOrCertificate(makeCertificate({ signature: Buffer.from('invalid') }), expected, 'host.example.test'), false);
  assert.equal(verifyHostKeyOrCertificate(Buffer.from('not a certificate'), expected, 'host.example.test'), false);
});

test('handles malformed OpenSSH fields and unsupported certificate key types', () => {
  const host = ed25519Pair();
  const ca = ed25519Pair();
  const expected = parsedKey(ca.publicKey);
  const malformedPrincipals = Buffer.from([0, 0, 0, 4, 0]);
  const malformed = certificate({
    hostPublicKey: host.publicKey, caPublicKey: ca.publicKey, caPrivateKey: ca.privateKey,
    algorithm: 'ssh-ed25519', principals: malformedPrincipals,
  });
  assert.equal(verifyHostKeyOrCertificate(malformed, expected, 'host.example.test'), false);

  const unsupported = certificate({
    hostPublicKey: host.publicKey, caPublicKey: ca.publicKey, caPrivateKey: ca.privateKey,
    algorithm: 'ssh-ed25519', certificateBaseType: 'unknown-key-type',
  });
  assert.equal(verifyHostKeyOrCertificate(unsupported, expected, 'host.example.test'), false);

  const malformedSubject = certificate({
    hostPublicKey: host.publicKey, caPublicKey: ca.publicKey, caPrivateKey: ca.privateKey,
    algorithm: 'ssh-ed25519', subjectFields: [Buffer.alloc(1)],
  });
  assert.equal(verifyHostKeyOrCertificate(malformedSubject, expected, 'host.example.test'), false);
});

test('covers additional certificate signature algorithms and DER lengths', () => {
  const host = ed25519Pair();
  const rsaCa = rsaPair();
  const rsaSha1 = certificate({
    hostPublicKey: host.publicKey, caPublicKey: rsaCa.publicKey, caPrivateKey: rsaCa.privateKey,
    algorithm: 'ssh-rsa',
  });
  assert.equal(verifyHostKeyOrCertificate(rsaSha1, parsedKey(rsaCa.publicKey), 'host.example.test'), true);

  const rsaSha512 = certificate({
    hostPublicKey: host.publicKey, caPublicKey: rsaCa.publicKey, caPrivateKey: rsaCa.privateKey,
    algorithm: 'rsa-sha2-512',
  });
  assert.equal(verifyHostKeyOrCertificate(rsaSha512, parsedKey(rsaCa.publicKey), 'host.example.test'), true);

  for (const [curve, algorithm] of [
    ['secp384r1', 'ecdsa-sha2-nistp384'],
    ['secp521r1', 'ecdsa-sha2-nistp521'],
  ]) {
    const ca = ecdsaPair(curve);
    const signed = certificate({
      hostPublicKey: host.publicKey, caPublicKey: ca.publicKey, caPrivateKey: ca.privateKey,
      algorithm,
    });
    assert.equal(verifyHostKeyOrCertificate(signed, parsedKey(ca.publicKey), 'host.example.test'), true);
  }

  const dsaHost = dsaPair();
  const dsaCa = dsaPair();
  const dsaCertificate = certificate({
    hostPublicKey: dsaHost.publicKey, caPublicKey: dsaCa.publicKey, caPrivateKey: dsaCa.privateKey,
    algorithm: 'ssh-dss',
  });
  assert.equal(verifyHostKeyOrCertificate(dsaCertificate, parsedKey(dsaCa.publicKey), 'host.example.test'), true);
  const malformedDsa = certificate({
    hostPublicKey: dsaHost.publicKey, caPublicKey: dsaCa.publicKey, caPrivateKey: dsaCa.privateKey,
    algorithm: 'ssh-dss', signature: Buffer.alloc(39),
  });
  assert.equal(verifyHostKeyOrCertificate(malformedDsa, parsedKey(dsaCa.publicKey), 'host.example.test'), false);

  const ecdsaCa = ecdsaPair();
  const malformedSignatures = [
    Buffer.alloc(0),
    sshString(Buffer.alloc(0)),
    Buffer.concat([sshString(Buffer.alloc(0)), sshString(Buffer.alloc(0))]),
    Buffer.concat([sshString(Buffer.from([0, 0, 1])), sshString(Buffer.from([0x80]))]),
    Buffer.concat([sshString(Buffer.alloc(200, 1)), sshString(Buffer.alloc(200, 1))]),
    Buffer.concat([sshString(Buffer.alloc(0)), sshString(Buffer.alloc(0)), Buffer.from([0])]),
  ];
  for (const signature of malformedSignatures) {
    const signed = certificate({
      hostPublicKey: host.publicKey, caPublicKey: ecdsaCa.publicKey, caPrivateKey: ecdsaCa.privateKey,
      algorithm: 'ecdsa-sha2-nistp256', signature,
    });
    assert.equal(verifyHostKeyOrCertificate(signed, parsedKey(ecdsaCa.publicKey), 'host.example.test'), false);
  }

  const noAlgorithm = certificate({
    hostPublicKey: host.publicKey, caPublicKey: rsaCa.publicKey, caPrivateKey: rsaCa.privateKey,
    algorithm: 'ssh-rsa', signatureBlob: Buffer.alloc(0),
  });
  assert.equal(verifyHostKeyOrCertificate(noAlgorithm, parsedKey(rsaCa.publicKey), 'host.example.test'), false);

  const noSignature = certificate({
    hostPublicKey: host.publicKey, caPublicKey: rsaCa.publicKey, caPrivateKey: rsaCa.privateKey,
    algorithm: 'ssh-rsa', signatureBlob: text('ssh-rsa'),
  });
  assert.equal(verifyHostKeyOrCertificate(noSignature, parsedKey(rsaCa.publicKey), 'host.example.test'), false);
});

test('covers every truncated certificate field and supported key layouts', () => {
  const host = ed25519Pair();
  const ca = ed25519Pair();
  const expected = parsedKey(ca.publicKey);
  const valid = certificate({
    hostPublicKey: host.publicKey, caPublicKey: ca.publicKey, caPrivateKey: ca.privateKey,
    algorithm: 'ssh-ed25519',
  });
  for (let length = 0; length < valid.length; length += 1) {
    assert.equal(verifyHostKeyOrCertificate(valid.subarray(0, length), expected, 'host.example.test'), false);
  }

  assert.equal(verifyHostKeyOrCertificate(text('ssh-ed25519'), expected, 'host.example.test'), false);
  for (const certificateBaseType of [
    'ssh-dss',
    'sk-ssh-ed25519@openssh.com',
    'sk-ecdsa-sha2-nistp256@openssh.com',
  ]) {
    const unsupportedLayout = certificate({
      hostPublicKey: host.publicKey, caPublicKey: ca.publicKey, caPrivateKey: ca.privateKey,
      algorithm: 'ssh-ed25519', certificateBaseType,
    });
    assert.equal(verifyHostKeyOrCertificate(unsupportedLayout, expected, 'host.example.test'), false);
  }

  const trailingBytes = Buffer.concat([valid, Buffer.from([0])]);
  assert.equal(verifyHostKeyOrCertificate(trailingBytes, expected, 'host.example.test'), false);
});
