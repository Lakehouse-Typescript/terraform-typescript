import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import forge from 'node-forge';
import { fileURLToPath } from 'node:url';

const proto = fileURLToPath(new URL('../../proto/tfplugin6.proto', import.meta.url));
const definition = protoLoader.loadSync(proto, { keepCase: true });
const service = grpc.loadPackageDefinition(definition).tfplugin6.Provider.service;
const attribute = (name, flags) => ({ name, type: Buffer.from('"string"'), ...flags });
const nested = (type_name, nesting, block) => ({ type_name, nesting, block });
const child = { attributes: [attribute('value', { optional: true, sensitive: true }), attribute('plain', { optional: true })] };
const server = new grpc.Server();
server.addService(service, {
  GetProviderSchema: (_call, done) => done(null, {
    provider: { block: { block_types: [nested('settings', 1, child)] } },
    resource_schemas: { example_item: { version: 2, block: {
      attributes: [attribute('name', { required: true })],
      block_types: [nested('single', 1, child), nested('replica', 2, child),
        nested('tags', 3, child), nested('rule', 4, child)],
    } } },
  }),
  GetResourceIdentitySchemas: (_call, done) => done(null, {}),
  ValidateProviderConfig: (_call, done) => {
    if (process.env.TF_NESTED_PROVIDER_CONFIG_ERROR === '1') {
      done(new Error('Fixture provider configuration failure.'));
      return;
    }
    done(null, process.env.TF_NESTED_PROVIDER_CONFIG_WARNING === '1'
      ? { diagnostics: [{ severity: 'WARNING', summary: 'Fixture provider configuration warning.' }] }
      : {});
  },
  ConfigureProvider: (_call, done) => done(null, {}),
  ValidateResourceConfig: (_call, done) => done(null, {}),
  UpgradeResourceState: (call, done) => done(null, { upgraded_state: { json: call.request.raw_state.json } }),
  ReadResource: (call, done) => done(null, { new_state: call.request.current_state }),
  PlanResourceChange: (call, done) => done(null, { planned_state: call.request.proposed_new_state }),
  ApplyResourceChange: (call, done) => done(null, { new_state: call.request.planned_state }),
  StopProvider: (_call, done) => done(null, {}),
});
let credentials = grpc.ServerCredentials.createInsecure();
let certificate = '';
if (process.env.PLUGIN_CLIENT_CERT) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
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
