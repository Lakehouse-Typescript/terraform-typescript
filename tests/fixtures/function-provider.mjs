import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { decode, encode, ExtData } from '@msgpack/msgpack';
import forge from 'node-forge';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const version = process.env.TF_FUNCTION_FIXTURE_PROTOCOL === '5' ? 5 : 6;
const proto = fileURLToPath(new URL('../../proto/tfplugin' + version + '.proto', import.meta.url));
const definition = protoLoader.loadSync(proto, { keepCase: true });
const service = grpc.loadPackageDefinition(definition)['tfplugin' + version].Provider.service;
const type = (name) => Buffer.from(JSON.stringify(name));
const parameter = (name, constraint = 'string', flags = {}) => ({ name, type: type(constraint), ...flags });
const result = { type: type('string') };
const functions = {
  echo: { parameters: [parameter('value')], return: result },
  join: { parameters: [parameter('separator')], variadic_parameter: parameter('part'), return: result },
  nullable: { parameters: [parameter('value', 'string', { allow_null_value: true })], return: result },
  inspect: { parameters: [parameter('value', 'dynamic', { allow_unknown_values: true })], return: result },
  known: { parameters: [parameter('value', 'dynamic')], return: result },
  fail: { parameters: [parameter('value')], return: result },
  changing: { parameters: [], return: result },
  decorate: { parameters: [parameter('value')], return: result },
};
if (process.env.TF_FUNCTION_FIXTURE_WORKER_EDGE_CASES === '1') {
  Object.assign(functions, {
    no_parameters: { parameters: null, return: result },
    empty: { parameters: [], return: result },
    bad_return: { parameters: [] },
    bad_type: { parameters: [], return: { type: 'string' } },
    fail_unknown: { parameters: [], return: result },
    fail_bad_index: { parameters: [parameter('value')], return: result },
    fail_variadic: { parameters: [parameter('separator')], variadic_parameter: parameter('part'), return: result },
  });
}
const trace = (event) => {
  if (process.env.TF_FUNCTION_FIXTURE_TRACE) {
    appendFileSync(process.env.TF_FUNCTION_FIXTURE_TRACE, JSON.stringify({ event, pid: process.pid }) + '\n');
  }
};
trace('start');
let count = 0;
const server = new grpc.Server();
server.addService(service, {
  GetProviderSchema: (_call, done) => {
    trace('schema');
    done(null, {
      provider: { block: {} }, functions,
      ...(process.env.TF_FUNCTION_FIXTURE_SCHEMA_ERROR === '1'
        ? { diagnostics: [{ severity: 'ERROR', summary: 'fixture schema failure' }] } : {}),
      ...(process.env.TF_FUNCTION_FIXTURE_EMPTY_SCHEMA === '1' ? { functions: undefined } : {}),
    });
  },
  GetSchema: (_call, done) => {
    trace('schema');
    done(null, {
      provider: { block: {} }, functions,
      ...(process.env.TF_FUNCTION_FIXTURE_SCHEMA_ERROR === '1'
        ? { diagnostics: [{ severity: 'ERROR', summary: 'fixture schema failure' }] } : {}),
      ...(process.env.TF_FUNCTION_FIXTURE_EMPTY_SCHEMA === '1' ? { functions: undefined } : {}),
    });
  },
  CallFunction: (call, done) => {
    const { name, arguments: args } = call.request;
    trace(name);
    const values = (args ?? []).map((arg) => decode(arg.msgpack));
    let value;
    switch (name) {
      case 'echo': value = values[0]; break;
      case 'join': value = values.slice(1).join(values[0]); break;
      case 'nullable': value = values[0] === null ? 'null' : values[0]; break;
      case 'inspect': value = hasUnknown(values[0]) ? 'unknown' : 'known'; break;
      case 'known': value = 'called'; break;
      case 'fail': done(null, { error: { text: 'fixture rejected the value', function_argument: 0 } }); return;
      case 'fail_unknown': done(null, { error: { text: 'fixture rejected without an argument' } }); return;
      case 'fail_bad_index': done(null, { error: { text: 'fixture rejected with an unknown argument index', function_argument: 1 } }); return;
      case 'fail_variadic': done(null, { error: { text: 'fixture rejected the variadic value', function_argument: 1 } }); return;
      case 'empty': done(null, {}); return;
      case 'no_parameters': value = 'no-parameters'; break;
      case 'changing': value = String(++count); break;
      case 'decorate': value = (process.env.TF_FUNCTION_FIXTURE_MODE ?? '') + values[0]; break;
      default: done(null, { error: { text: 'unknown function' } }); return;
    }
    done(null, { result: { msgpack: Buffer.from(encode(value)) } });
  },
  StopProvider: (_call, done) => done(null, {}),
  Stop: (_call, done) => done(null, {}),
});

function hasUnknown(value) {
  if (value instanceof ExtData) return true;
  if (Array.isArray(value)) return value.some(hasUnknown);
  if (value && typeof value === 'object' && !(value instanceof Uint8Array)) return Object.values(value).some(hasUnknown);
  return false;
}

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
  process.stdout.write('1|' + version + '|tcp|127.0.0.1:' + port + '|grpc'
    + (certificate ? '|' + certificate : '') + '\n');
});
