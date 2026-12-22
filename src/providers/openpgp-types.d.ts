declare const key: unique symbol;
declare const signature: unique symbol;
declare const message: unique symbol;

interface Key { readonly [key]: true }
interface Signature { readonly [signature]: true }
interface Message { readonly [message]: true }

export interface OpenPgpApi {
  readSignature(options: { armoredSignature: string } | { binarySignature: Uint8Array }): Promise<Signature>;
  readKey(options: { armoredKey: string }): Promise<Key>;
  createMessage(options: { binary: Uint8Array }): Promise<Message>;
  verify(options: { message: Message; signature: Signature; verificationKeys: Key[] }): Promise<{
    signatures: { verified: Promise<true> }[];
  }>;
}
