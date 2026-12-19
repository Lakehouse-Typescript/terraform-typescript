import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { decode, encode } from '@msgpack/msgpack';
import forge from 'node-forge';
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const proto = fileURLToPath(new URL('../../proto/tfplugin6.proto', import.meta.url));
const include = dirname(require('google-proto-files').getProtoPath('protobuf'));
const definition = protoLoader.loadSync(proto, { keepCase: true, includeDirs: [include] });
const service = grpc.loadPackageDefinition(definition).tfplugin6.Provider.service;
const attribute = (name, flags) => ({ name, type: Buffer.from('"string"'), ...flags });
const wire = (value) => ({ msgpack: Buffer.from(encode(value)) });
const trace = (event, request) => {
  if (process.env.TF_QUERY_FIXTURE_TRACE) appendFileSync(process.env.TF_QUERY_FIXTURE_TRACE,
    JSON.stringify({ event, ...request }) + '\n');
};
const server = new grpc.Server();
server.addService(service, {
  GetProviderSchema: (_call, done) => done(null, {
    provider: { block: { attributes: [attribute('region', { optional: true })] } },
    resource_schemas: { example_item: { version: 1, block: { attributes: [
      attribute('id', { computed: true }), attribute('name', { required: true }), attribute('secret', { optional: true, sensitive: true }),
    ] } } },
    list_resource_schemas: { example_item: { version: 1, block: { attributes: [
      attribute('filter', { optional: true }), attribute('token', { optional: true, sensitive: true }),
    ] } } },
  }),
  GetResourceIdentitySchemas: (_call, done) => done(null, { identity_schemas: {
    example_item: { version: 2, identity_attributes: [
      { name: 'id', type: Buffer.from('"string"'), required_for_import: true },
    ] },
  } }),
  ValidateProviderConfig: (_call, done) => done(null, {}),
  ConfigureProvider: (_call, done) => done(null, {}),
  ValidateListResourceConfig: (call, done) => {
    const config = decode(call.request.config.msgpack);
    trace('validate', { config });
    done(null, config.filter === 'invalid' ? { diagnostics: [{ severity: 1, summary: 'Invalid filter', detail: 'Choose another filter.' }] } : {});
  },
  ListResource: (call) => {
    const config = decode(call.request.config.msgpack);
    trace('list', { config, include: call.request.include_resource_object, limit: String(call.request.limit) });
    if (config.filter === 'warn') call.write({ diagnostic: [{ severity: 2, summary: 'Query warning', detail: 'A warning from the fixture.' }] });
    if (config.filter === 'error') {
      call.write({ diagnostic: [{ severity: 1, summary: 'Query failed', detail: 'The fixture failed.' }] });
      call.end();
      return;
    }
    if (config.filter !== 'empty') {
      for (let index = 0; index < 3; index++) {
        const id = `${config.filter ?? 'item'}-${index}`;
        call.write({ identity: { identity_data: wire({ id }) }, display_name: `Name ${index}`,
          ...(call.request.include_resource_object ? { resource_object: wire({ id, name: `Name ${index}`, secret: 'hidden' }) } : {}) });
      }
    }
    call.end();
  },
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
