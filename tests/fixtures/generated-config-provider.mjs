import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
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
const server = new grpc.Server();
server.addService(service, {
  GetProviderSchema: (_call, done) => done(null, {
    server_capabilities: { generate_resource_config: true },
    provider: { block: {} },
    resource_schemas: { example_item: { block: { attributes: [
      attribute('id', { computed: true }), attribute('name', { required: true }),
      attribute('secret', { optional: true, sensitive: true }),
    ] } } },
  }),
  GetResourceIdentitySchemas: (_call, done) => done(null, {}),
  ConfigureProvider: (_call, done) => done(null, {}),
  ImportResourceState: (call, done) => done(null, { imported_resources: [{
    type_name: call.request.type_name,
    state: dynamic({ id: call.request.id, name: 'remote', secret: 'private-value' }),
  }] }),
  ReadResource: (call, done) => done(null, { new_state: call.request.current_state }),
  GenerateResourceConfig: (_call, done) => done(null, {
    config: dynamic({ id: null, name: 'provider-generated', secret: 'private-value' }),
  }),
  StopProvider: (_call, done) => done(null, {}),
});
server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, port) => {
  if (error) throw error;
  process.stdout.write(`1|6|tcp|127.0.0.1:${port}|grpc\n`);
});
