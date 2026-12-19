import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { decode, encode, ExtData } from '@msgpack/msgpack';
import forge from 'node-forge';
import { appendFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const proto = fileURLToPath(new URL('../../proto/tfplugin6.proto', import.meta.url));
const include = dirname(require('google-proto-files').getProtoPath('protobuf'));
const definition = protoLoader.loadSync(proto, { keepCase: true, includeDirs: [include] });
const service = grpc.loadPackageDefinition(definition).tfplugin6.Provider.service;
const wire = (value) => ({ msgpack: Buffer.from(encode(value)) });
const value = (dynamic) => dynamic?.msgpack?.length ? decode(dynamic.msgpack) : null;
const identity = (id) => ({ identity_data: wire({ id }) });
const unknown = () => new ExtData(0, Uint8Array.of(0));
const attribute = (name, flags) => ({ name, type: Buffer.from('"string"'), ...flags });
const trace = (event, request) => {
  if (process.env.TF_IDENTITY_FIXTURE_TRACE) appendFileSync(process.env.TF_IDENTITY_FIXTURE_TRACE,
    JSON.stringify({ event, identity: value((request.current_identity ?? request.prior_identity ?? request.planned_identity ?? request.identity)?.identity_data) }) + '\n');
};
const server = new grpc.Server();
server.addService(service, {
  GetProviderSchema: (_call, done) => done(null, {
    provider: { block: {} },
    resource_schemas: { example_item: { version: 0, block: { attributes: [
      attribute('id', { computed: true }), attribute('name', { required: true }),
    ] } } },
    data_source_schemas: { example_lookup: { block: { attributes: [
      attribute('id', { computed: true }), attribute('name', { required: true }),
    ] } } },
  }),
  GetResourceIdentitySchemas: (_call, done) => done(null, { identity_schemas: {
    example_item: { version: Number(process.env.TF_IDENTITY_FIXTURE_VERSION ?? 0), identity_attributes: [
      { name: 'id', type: Buffer.from('"string"'), required_for_import: true },
    ] },
  } }),
  ValidateProviderConfig: (_call, done) => done(null, {}),
  ConfigureProvider: (_call, done) => done(null, {}),
  ValidateResourceConfig: (_call, done) => done(null, {}),
  ValidateDataResourceConfig: (_call, done) => done(null, {}),
  ReadDataSource: (call, done) => {
    const config = value(call.request.config);
    done(null, { state: wire({ ...config, id: `id-${config.name}` }) });
  },
  UpgradeResourceState: (call, done) => done(null, {
    upgraded_state: wire(JSON.parse(call.request.raw_state.json.toString('utf8'))),
  }),
  UpgradeResourceIdentity: (call, done) => {
    trace('upgrade_identity', call.request);
    done(null, { upgraded_identity: { identity_data: wire(JSON.parse(call.request.raw_identity.json.toString('utf8'))) } });
  },
  PlanResourceChange: (call, done) => {
    const request = call.request;
    trace('plan', request);
    const prior = value(request.prior_state);
    const proposed = value(request.proposed_new_state);
    if (!proposed) return done(null, { planned_state: wire(null) });
    const id = prior?.id ?? unknown();
    const plannedId = process.env.TF_IDENTITY_FIXTURE_KNOWN_PLAN ? prior?.id ?? `id-${proposed.name}` : id;
    done(null, { planned_state: wire({ ...proposed, id }), planned_identity: identity(plannedId) });
  },
  ApplyResourceChange: (call, done) => {
    const request = call.request;
    trace('apply', request);
    const planned = value(request.planned_state);
    if (!planned) return done(null, { new_state: wire(null) });
    const id = typeof planned.id === 'string' ? planned.id : `id-${planned.name}`;
    done(null, { new_state: wire({ ...planned, id }), new_identity: identity(id) });
  },
  ReadResource: (call, done) => {
    const request = call.request;
    trace('read', request);
    const current = value(request.current_state);
    const path = process.env.TERRAFORM_TEST_REFRESH_VALUE_FILE;
    const state = current && path ? { ...current, name: readFileSync(path, 'utf8').trim() } : current;
    done(null, { new_state: wire(state), ...(state ? { new_identity: identity(state.id) } : {}) });
  },
  ImportResourceState: (call, done) => {
    const request = call.request;
    trace('import', request);
    const id = value(request.identity?.identity_data)?.id ?? request.id;
    const state = { id, name: id.replace(/^id-/, '') };
    done(null, { imported_resources: [{ type_name: request.type_name, state: wire(state), identity: identity(id) }] });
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
  cert.setExtensions([{ name: 'basicConstraints', cA: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, keyCertSign: true },
    { name: 'extKeyUsage', serverAuth: true, clientAuth: true },
    { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }] }]);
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
