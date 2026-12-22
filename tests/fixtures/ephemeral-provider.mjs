import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import forge from 'node-forge';
import { decode, encode, ExtData } from '@msgpack/msgpack';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const proto = fileURLToPath(new URL('../../proto/tfplugin6.proto', import.meta.url));
const definition = protoLoader.loadSync(proto, { keepCase: true });
const service = grpc.loadPackageDefinition(definition).tfplugin6.Provider.service;
const attribute = (name, flags) => ({ name, type: Buffer.from('"string"'), ...flags });
const unpack = (value) => value?.msgpack?.length ? decode(value.msgpack)
  : value?.json?.length ? JSON.parse(value.json.toString('utf8')) : null;
const packed = (value) => ({ msgpack: Buffer.from(encode(value)) });
const event = (type, value, details = {}) => {
  if (process.env.TERRAFORM_EPHEMERAL_EVENTS) {
    appendFileSync(process.env.TERRAFORM_EPHEMERAL_EVENTS, JSON.stringify({ type, value, ...details }) + '\n');
  }
};
const server = new grpc.Server();
server.addService(service, {
  GetProviderSchema: (_call, done) => done(null, {
    provider: { block: { attributes: [attribute('token', { optional: true, sensitive: true })] } },
    ephemeral_resource_schemas: process.env.TF_EPHEMERAL_FIXTURE_OMIT_SCHEMA === '1' ? {} : { example_token: { version: Number(process.env.TF_EPHEMERAL_FIXTURE_VERSION ?? 0), block: { attributes: [
      attribute('seed', { optional: true }), attribute('result', { computed: true }),
    ] } } },
    resource_schemas: { example_item: { block: { attributes: [
      attribute('id', { computed: true }), attribute('name', { required: true }),
      attribute('password_wo', { optional: true, sensitive: true, write_only: true }),
    ] } } },
  }),
  GetResourceIdentitySchemas: (_call, done) => done(null, {}),
  ValidateProviderConfig: (_call, done) => done(null, {}),
  ConfigureProvider: (call, done) => {
    event('configure', unpack(call.request.config)?.token ?? null);
    done(null, {});
  },
  ValidateEphemeralResourceConfig: (_call, done) => done(null, {}),
  OpenEphemeralResource: (call, done) => {
    const token = randomBytes(12).toString('hex');
    const seed = unpack(call.request.config)?.seed ?? null;
    event('open', token, { seed });
    if (process.env.TF_EPHEMERAL_FIXTURE_DEFER_OPEN === '1') {
      done(null, { deferred: { reason: 1 } });
      return;
    }
    const result = process.env.TF_EPHEMERAL_FIXTURE_INCOMPLETE_RESULT === '1'
      ? new ExtData(0, Uint8Array.of(0)) : token;
    done(null, { result: packed({ seed, result }), private: Buffer.from(token) });
  },
  CloseEphemeralResource: (call, done) => {
    event('close', call.request.private?.toString('utf8'));
    if (process.env.TF_EPHEMERAL_FIXTURE_CLOSE_ERROR === '1') {
      done(new Error('Fixture could not close the ephemeral resource.'));
      return;
    }
    done(null, {});
  },
  ValidateResourceConfig: (_call, done) => done(null, {}),
  UpgradeResourceState: (call, done) => {
    const raw = call.request.raw_state;
    done(null, { upgraded_state: packed(raw.json?.length ? JSON.parse(raw.json.toString('utf8')) : null) });
  },
  ReadResource: (call, done) => done(null, { new_state: call.request.current_state }),
  PlanResourceChange: (call, done) => {
    const proposed = unpack(call.request.proposed_new_state);
    done(null, { planned_state: packed(proposed === null ? null : { ...proposed, id: proposed.id ?? new ExtData(0, new Uint8Array()), password_wo: null }) });
  },
  ApplyResourceChange: (call, done) => {
    const config = unpack(call.request.config);
    const planned = unpack(call.request.planned_state);
    event('apply', config?.password_wo);
    done(null, { new_state: packed(planned === null ? null : { ...planned, id: 'id-' + planned.name, password_wo: null }) });
  },
  StopProvider: (_call, done) => done(null, {}),
});
let credentials = grpc.ServerCredentials.createInsecure();
let certificate = '';
if (process.env.PLUGIN_CLIENT_CERT) {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } });
  const keys = { publicKey: forge.pki.publicKeyFromPem(pair.publicKey), privateKey: forge.pki.privateKeyFromPem(pair.privateKey) };
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 3_600_000);
  cert.setSubject([{ name: 'commonName', value: 'localhost' }]);
  cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, keyCertSign: true },
    { name: 'extKeyUsage', serverAuth: true, clientAuth: true },
    { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }] },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  credentials = grpc.ServerCredentials.createSsl(Buffer.from(process.env.PLUGIN_CLIENT_CERT), [{
    private_key: Buffer.from(forge.pki.privateKeyToPem(keys.privateKey)),
    cert_chain: Buffer.from(forge.pki.certificateToPem(cert)),
  }], true);
  certificate = Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(), 'binary')
    .toString('base64').replace(/=+$/, '');
}
server.bindAsync('127.0.0.1:0', credentials, (error, port) => {
  if (error) throw error;
  process.stdout.write(`1|6|tcp|127.0.0.1:${port}|grpc${certificate ? `|${certificate}` : ''}\n`);
});
