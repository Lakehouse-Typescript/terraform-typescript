import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { decode, encode, ExtData } from '@msgpack/msgpack';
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
const dynamic = (value) => ({ json: Buffer.from(JSON.stringify(value)) });
const unpack = (value) => value?.msgpack?.length ? decode(value.msgpack) : null;
const itemSchema = { block: { attributes: [
  attribute('id', { computed: true }), attribute('name', { required: true }),
  attribute('parent', { optional: true }),
] } };
const event = (method, phase, name) => {
  if (process.env.TERRAFORM_CONCURRENCY_LOG) {
    appendFileSync(process.env.TERRAFORM_CONCURRENCY_LOG, JSON.stringify({ method, phase, name }) + '\n');
  }
};
const delay = () => new Promise((resolve) => setTimeout(resolve, 120));
const server = new grpc.Server();
server.addService(service, {
  GetProviderSchema: (_call, done) => done(null, {
    server_capabilities: { move_resource_state: true },
    provider: { block: { attributes: [attribute('region', { optional: true })] } },
    resource_schemas: { example_item: itemSchema, example_renamed: itemSchema },
    data_source_schemas: { example_lookup: { block: { attributes: [
      attribute('id', { computed: true }), attribute('name', { required: true }),
      attribute('parent', { optional: true }),
    ] } } },
  }),
  GetResourceIdentitySchemas: (_call, done) => done(null, {}),
  ValidateProviderConfig: (_call, done) => done(null, {}),
  ConfigureProvider: (call, done) => {
    const region = unpack(call.request.config)?.region;
    const value = typeof region === 'string' ? region : region == null ? 'default' : 'unknown';
    event('configure', 'start', value);
    event('configure', 'end', value);
    if (process.env.TERRAFORM_REQUIRE_KNOWN_REGION && value === 'unknown') {
      done(null, { diagnostics: [{ severity: 'ERROR', summary: 'Region must be known' }] });
      return;
    }
    done(null, {});
  },
  ValidateResourceConfig: (_call, done) => done(null, {}),
  MoveResourceState: (call, done) => {
    const request = call.request;
    event('move', 'start', request.source_provider_address);
    if (request.source_provider_address !== 'registry.terraform.io/acme/example' || request.source_type_name !== 'example_item') {
      done(null, { diagnostics: [{ severity: 'ERROR', summary: 'Unexpected source provider or resource type' }] });
      return;
    }
    const state = JSON.parse(request.source_state.json.toString('utf8'));
    done(null, { target_state: dynamic(state), target_private: request.source_private });
  },
  ValidateDataResourceConfig: (_call, done) => done(null, {}),
  ReadDataSource: async (call, done) => {
    const config = unpack(call.request.config);
    event('read', 'start', config.name);
    await delay();
    event('read', 'end', config.name);
    done(null, { state: dynamic({ ...config, id: 'id-' + config.name }) });
  },
  ReadResource: (call, done) => done(null, { new_state: call.request.current_state }),
  PlanResourceChange: async (call, done) => {
    const proposed = unpack(call.request.proposed_new_state);
    const prior = unpack(call.request.prior_state);
    const name = (proposed ?? prior)?.name ?? 'unknown';
    event('plan', 'start', name);
    await delay();
    event('plan', 'end', name);
    const planned = proposed === null ? null : { ...proposed, id: proposed.id ?? new ExtData(0, new Uint8Array()) };
    done(null, { planned_state: { msgpack: Buffer.from(encode(planned)) } });
  },
  ApplyResourceChange: async (call, done) => {
    const planned = unpack(call.request.planned_state);
    const prior = unpack(call.request.prior_state);
    const name = (planned ?? prior)?.name ?? 'unknown';
    event('apply', 'start', name);
    await delay();
    event('apply', 'end', name);
    if (process.env.TERRAFORM_CONCURRENCY_FAIL === name) {
      done(null, { new_state: dynamic(prior), diagnostics: [{ severity: 'ERROR', summary: 'Deliberate failure' }] });
      return;
    }
    done(null, { new_state: dynamic(planned === null ? null : {
      ...planned, id: typeof planned.id === 'string' ? planned.id : 'id-' + name,
    }) });
  },
  StopProvider: (_call, done) => done(null, {}),
});
server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, port) => {
  if (error) throw error;
  process.stdout.write(`1|6|tcp|127.0.0.1:${port}|grpc\n`);
});
