import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ssh2Root = dirname(require.resolve('ssh2'));
const ssh2Package = JSON.parse(await readFile(join(ssh2Root, '..', 'package.json'), 'utf8'));
if (ssh2Package.name !== '@electerm/ssh2' || ssh2Package.version !== '1.25.1') {
  throw new Error(`SSH certificate support expects @electerm/ssh2 1.25.1, received ${ssh2Package.name} ${ssh2Package.version}.`);
}
const constantsPath = join(ssh2Root, 'protocol', 'constants.js');
const kexPath = join(ssh2Root, 'protocol', 'kex.js');

const constants = await readFile(constantsPath, 'utf8');
const kex = await readFile(kexPath, 'utf8');
const patchedConstants = patchConstants(constants);
const patchedKex = patchKex(kex);
if (patchedConstants !== constants) await writeFile(constantsPath, patchedConstants, 'utf8');
if (patchedKex !== kex) await writeFile(kexPath, patchedKex, 'utf8');

function patchConstants(source) {
  const marker = '  // Terraform host certificate algorithms';
  if (source.includes(marker)) return source;
  const anchor = 'const DEFAULT_SERVER_HOST_KEY = [\n';
  const algorithms = [
    '  // Terraform host certificate algorithms',
    "  'ssh-ed25519-cert-v01@openssh.com',",
    "  'ecdsa-sha2-nistp256-cert-v01@openssh.com',",
    "  'ecdsa-sha2-nistp384-cert-v01@openssh.com',",
    "  'ecdsa-sha2-nistp521-cert-v01@openssh.com',",
    "  'rsa-sha2-512-cert-v01@openssh.com',",
    "  'rsa-sha2-256-cert-v01@openssh.com',",
    "  'ssh-rsa-cert-v01@openssh.com',",
    "  'ssh-dss-cert-v01@openssh.com',",
  ].join('\n');
  return replaceOnce(source, anchor, `${anchor}${algorithms}\n`);
}

function patchKex(source) {
  const marker = 'function terraformHostSignatureType(algorithm) {';
  if (source.includes(marker)) return source;
  let result = replaceOnce(
    source,
    'const EMPTY_BUFFER = Buffer.alloc(0);\n',
    `const EMPTY_BUFFER = Buffer.alloc(0);\n\n${hostCertificateHelpers()}\n`,
  );
  result = replaceFirst(
    result,
    'if (sigType !== negotiated.serverHostKey) {',
    `const signatureType = terraformHostSignatureType(negotiated.serverHostKey);\n        if (sigType !== negotiated.serverHostKey && sigType !== signatureType) {`,
  );
  result = replaceOnce(
    result,
    'if (!(sigValue = sigSSHToASN1(sigValue, sigType))) {',
    'if (!(sigValue = sigSSHToASN1(sigValue, signatureType))) {',
  );
  result = replaceFirst(
    result,
    '// Check if we need to override the default hash algorithm\n        switch (this.negotiated.serverHostKey) {',
    '// Check if we need to override the default hash algorithm\n        switch (terraformHostSignatureType(this.negotiated.serverHostKey)) {',
  );
  result = replaceOnce(
    result,
    'parsedHostKey = parseDERKey(hostKey, name);',
    `const certificateKey = terraformHostCertificateKey(name, hostKey);\n            parsedHostKey = certificateKey\n              ? parseDERKey(certificateKey.data, certificateKey.type)\n              : parseDERKey(hostKey, name);`,
  );
  result = replaceOnce(
    result,
    'if (hostPubKeyType !== this.negotiated.serverHostKey) {',
    'if (!terraformHostKeyMatches(this.negotiated.serverHostKey, hostPubKeyType)) {',
  );
  return result;
}

function replaceOnce(source, anchor, replacement) {
  const first = source.indexOf(anchor);
  if (first < 0 || source.indexOf(anchor, first + anchor.length) >= 0) {
    throw new Error(`Cannot patch ssh2 host certificate support: expected one ${JSON.stringify(anchor)} anchor.`);
  }
  return `${source.slice(0, first)}${replacement}${source.slice(first + anchor.length)}`;
}

function replaceFirst(source, anchor, replacement) {
  const index = source.indexOf(anchor);
  if (index < 0) throw new Error(`Cannot patch ssh2 host certificate support: missing ${JSON.stringify(anchor)} anchor.`);
  return `${source.slice(0, index)}${replacement}${source.slice(index + anchor.length)}`;
}

function hostCertificateHelpers() {
  return String.raw`function terraformHostSignatureType(algorithm) {
  if (algorithm === 'rsa-sha2-512-cert-v01@openssh.com') return 'rsa-sha2-512';
  if (algorithm === 'rsa-sha2-256-cert-v01@openssh.com') return 'rsa-sha2-256';
  if (algorithm.endsWith('-cert-v01@openssh.com')) return algorithm.slice(0, -'-cert-v01@openssh.com'.length);
  return algorithm;
}

function terraformHostKeyMatches(negotiated, presented) {
  if (negotiated === presented) return true;
  if ((negotiated === 'rsa-sha2-256' || negotiated === 'rsa-sha2-512') && presented === 'ssh-rsa') return true;
  const certificateType = {
    'rsa-sha2-256-cert-v01@openssh.com': 'ssh-rsa-cert-v01@openssh.com',
    'rsa-sha2-512-cert-v01@openssh.com': 'ssh-rsa-cert-v01@openssh.com',
  }[negotiated];
  return certificateType === presented;
}

function terraformHostCertificateKey(type, data) {
  const suffix = '-cert-v01@openssh.com';
  if (!type.endsWith(suffix)) return undefined;
  let keyType = type.slice(0, -suffix.length);
  if (keyType === 'rsa-sha2-256' || keyType === 'rsa-sha2-512') keyType = 'ssh-rsa';
  let fieldCount;
  if (keyType === 'ssh-rsa') fieldCount = 2;
  else if (keyType === 'ssh-dss') fieldCount = 4;
  else if (keyType === 'ssh-ed25519') fieldCount = 1;
  else if (keyType.startsWith('ecdsa-sha2-nistp')) fieldCount = 2;
  else return undefined;

  let offset = 0;
  const nonce = terraformReadString(data, offset);
  if (!nonce) return undefined;
  offset = nonce.end;
  const keyFieldsStart = offset;
  for (let index = 0; index < fieldCount; index++) {
    const field = terraformReadString(data, offset);
    if (!field) return undefined;
    offset = field.end;
  }
  return { type: keyType, data: data.subarray(keyFieldsStart, offset) };
}

function terraformReadString(data, offset) {
  if (offset < 0 || offset + 4 > data.length) return undefined;
  const length = data.readUInt32BE(offset);
  const start = offset + 4;
  const end = start + length;
  if (end > data.length) return undefined;
  return { end };
}`;
}
