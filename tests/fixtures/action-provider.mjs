#!/usr/bin/env node
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { decode, encode } from '@msgpack/msgpack';
import forge from 'node-forge';

const proto = fileURLToPath(new URL('../../proto/tfplugin6.proto', import.meta.url));
const definition = protoLoader.loadSync(proto, { keepCase: true });
const service = grpc.loadPackageDefinition(definition).tfplugin6.Provider.service;
const attribute = (name, flags, type = '"string"') => ({ name, type: Buffer.from(type), ...flags });
const value = (dynamic) => dynamic?.msgpack?.length ? decode(dynamic.msgpack) : null;
const packed = (dynamic) => ({ msgpack: Buffer.from(encode(dynamic)) });
let providerToken = '';
const actionSchema = {
  schema: {
    version: Number(process.env.TF_ACTION_FIXTURE_SCHEMA_VERSION ?? 0),
    block: { attributes: [
      attribute('path', { optional: true }),
      attribute('message', { required: true }),
      attribute('fail', { optional: true }, '"bool"'),
    ] },
  },
};

const server = new grpc.Server();
server.addService(service, {
  GetProviderSchema: (_call, done) => done(null, {
    provider: { block: { attributes: [attribute('token', { optional: true, sensitive: true })] } },
    action_schemas: process.env.TF_ACTION_FIXTURE_OMIT_ACTION === '1' ? {} : {
      example_record: actionSchema,
      test_record: actionSchema,
    },
    data_source_schemas: { example_lookup: { block: { attributes: [
      attribute('id', { computed: true }), attribute('name', { required: true }),
    ] } } },
  }),
  GetResourceIdentitySchemas: (_call, done) => done(null, {}),
  ValidateProviderConfig: (_call, done) => done(null, {}),
  ConfigureProvider: (call, done) => {
    providerToken = String(value(call.request.config)?.token ?? '');
    done(null, {});
  },
  ValidateDataResourceConfig: (_call, done) => done(null, {}),
  ReadDataSource: (call, done) => {
    const config = value(call.request.config);
    const trace = process.env.TERRAFORM_EPHEMERAL_EVENTS;
    if (trace) appendFileSync(trace, JSON.stringify({ type: 'data-read', name: config?.name }) + '\n');
    done(null, { state: packed({ id: `id-${config?.name ?? ''}`, name: config?.name ?? '' }) });
  },
  ValidateActionConfig: (_call, done) => done(null, {}),
  PlanAction: (_call, done) => done(null, {}),
  InvokeAction: (call) => {
    const config = value(call.request.config);
    const trace = process.env.TERRAFORM_EPHEMERAL_EVENTS;
    const message = String(config?.message ?? '');
    const output = providerToken || message;
    call.write({ progress: { message: `recording ${message}` } });
    const failed = process.env.TF_ACTION_FIXTURE_FAIL === '1' || config?.fail === true;
    if (!failed && config?.path) appendFileSync(config.path, output + '\n');
    else if (!failed && trace) appendFileSync(trace, JSON.stringify({ type: 'invoke', message: output }) + '\n');
    const diagnostics = failed
      ? [{ severity: 'ERROR', summary: 'Action invocation failed by fixture.' }]
      : [];
    call.write({ completed: { diagnostics } });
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
