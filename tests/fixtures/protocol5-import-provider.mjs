import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { fileURLToPath } from 'node:url';

const proto = fileURLToPath(new URL('../../proto/tfplugin5.proto', import.meta.url));
const definition = protoLoader.loadSync(proto, { keepCase: true });
const service = grpc.loadPackageDefinition(definition).tfplugin5.Provider.service;
const attribute = (name, flags) => ({ name, type: Buffer.from('"string"'), ...flags });
const server = new grpc.Server();
server.addService(service, {
  GetSchema: (_call, done) => done(null, {
    provider: { block: {} },
    resource_schemas: { example_item: { version: 0, block: { attributes: [
      attribute('id', { computed: true }), attribute('name', { required: true }),
    ] } } },
  }),
  GetResourceIdentitySchemas: (_call, done) => done(null, { identity_schemas: {} }),
  PrepareProviderConfig: (_call, done) => done(null, {}),
  Configure: (_call, done) => done(null, {}),
  Stop: (_call, done) => done(null, {}),
});
server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, port) => {
  if (error) throw error;
  process.stdout.write(`1|5|tcp|127.0.0.1:${port}|grpc\n`);
});
