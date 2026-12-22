#!/usr/bin/env node
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { decode } from '@msgpack/msgpack';

const proto = fileURLToPath(new URL('../../proto/tfplugin6.proto', import.meta.url));
const definition = protoLoader.loadSync(proto, { keepCase: true });
const service = grpc.loadPackageDefinition(definition).tfplugin6.Provider.service;
const attribute = (name, flags, type = '"string"') => ({ name, type: Buffer.from(type), ...flags });
const value = (dynamic) => dynamic?.msgpack?.length ? decode(dynamic.msgpack) : null;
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
  }),
  GetResourceIdentitySchemas: (_call, done) => done(null, {}),
  ValidateProviderConfig: (_call, done) => done(null, {}),
  ConfigureProvider: (call, done) => {
    providerToken = String(value(call.request.config)?.token ?? '');
    done(null, {});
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

server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, port) => {
  if (error) throw error;
  process.stdout.write(`1|6|tcp|127.0.0.1:${port}|grpc\n`);
});
