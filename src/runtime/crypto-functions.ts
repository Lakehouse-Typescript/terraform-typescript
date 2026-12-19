import forge from 'node-forge';
import ssh2 from 'ssh2';
import { decodeTerraformBase64Bytes } from './text-encoding.js';

const sshUtils = ssh2.utils;

export function decryptTerraformRsa(ciphertext: string, privateKeySource: string): string {
  let encrypted: Buffer;
  try {
    encrypted = decodeTerraformBase64Bytes(ciphertext);
  } catch {
    throw new Error(`failed to decode input ${JSON.stringify(ciphertext)}: cipher text must be base64-encoded`);
  }

  const normalizedKey = privateKeySource.trim();
  if (!/^-----BEGIN (?:OPENSSH |RSA |EC |DSA )?PRIVATE KEY-----/u.test(normalizedKey)) {
    throw new Error('invalid private key: unsupported key format');
  }
  const parsedKey = sshUtils.parseKey(normalizedKey);
  if (parsedKey instanceof Error) throw new Error(`invalid private key: ${parsedKey.message}`);
  if (!parsedKey.isPrivateKey()) throw new Error('invalid private key: input does not contain private key data');
  if (parsedKey.type !== 'ssh-rsa') throw new Error(`invalid private key type ${parsedKey.type}`);

  let rsaPrivateKey: forge.pki.rsa.PrivateKey;
  try {
    rsaPrivateKey = forge.pki.privateKeyFromPem(parsedKey.getPrivatePEM());
  } catch {
    throw new Error('invalid private key: unable to parse RSA private key');
  }

  let plaintext: string;
  try {
    plaintext = rsaPrivateKey.decrypt(encrypted.toString('binary'), 'RSAES-PKCS1-V1_5');
  } catch (error) {
    throw new Error(`failed to decrypt: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(plaintext, 'binary'));
  } catch {
    throw new Error('decrypted plaintext is not valid UTF-8.');
  }
}
