import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { decryptTerraformRsa } from '../dist/runtime/crypto-functions.js';

function pemPair(kind) {
  if (kind === 'ec') return generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  return generateKeyPairSync(kind);
}

test('rejects invalid private key material and non-RSA private keys', () => {
  assert.throws(() => decryptTerraformRsa('AA==', '-----BEGIN PRIVATE KEY-----\ninvalid\n-----END PRIVATE KEY-----'), /invalid private key/);
  const ed25519 = pemPair('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.throws(() => decryptTerraformRsa('AA==', ed25519), /invalid private key type ssh-ed25519/);
  const ec = pemPair('ec').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.throws(() => decryptTerraformRsa('AA==', ec), /invalid private key/);
});

test('reports RSA decryption failures for malformed ciphertext', () => {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 1024,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  assert.throws(() => decryptTerraformRsa(Buffer.from('short').toString('base64'), privateKey), /failed to decrypt/);
});
