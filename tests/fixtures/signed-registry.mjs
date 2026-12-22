import * as openpgp from '../../dist/vendor/openpgpjs/openpgp.mjs';

let key;
const signatures = new Map();

export async function signRegistryManifest(contents) {
  key ??= openpgp.generateKey({
    type: 'ecc', curve: 'curve25519', userIDs: [{ name: 'Registry fixture' }], format: 'armored',
  });
  let signature = signatures.get(contents);
  if (!signature) {
    signature = (async () => {
      const { privateKey, publicKey } = await key;
      const message = await openpgp.createMessage({ binary: new TextEncoder().encode(contents) });
      const signed = await openpgp.sign({
        message, signingKeys: await openpgp.readPrivateKey({ armoredKey: privateKey }), detached: true, format: 'armored',
      });
      return { signature: signed, publicKey };
    })();
    signatures.set(contents, signature);
  }
  return signature;
}
