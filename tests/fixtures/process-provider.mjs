import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { decode, encode } from '@msgpack/msgpack';
import { fileURLToPath } from 'node:url';

const mode = process.env.TF_PROCESS_FIXTURE_MODE ?? 'normal';
const handshakes = {
  core: '2|6|tcp|127.0.0.1:1|grpc\n',
  protocol: '1|7|tcp|127.0.0.1:1|grpc\n',
  network: '1|6|udp|127.0.0.1:1|grpc\n',
  address: '1|6|tcp||grpc\n',
  transport: '1|6|tcp|127.0.0.1:1|http\n',
};
if (handshakes[mode]) {
  process.stdout.write(handshakes[mode]);
  process.exit(0);
}
if (mode === 'oversize') {
  process.stdout.write(`${'x'.repeat(65 * 1024)}\n`);
  process.exit(0);
}
if (mode === 'exit') process.exit(17);
if (process.env.TF_PROCESS_FIXTURE_IGNORE_SIGTERM === '1') process.on('SIGTERM', () => {});

const proto = fileURLToPath(new URL('../../proto/tfplugin6.proto', import.meta.url));
const definition = protoLoader.loadSync(proto, { keepCase: true });
const service = grpc.loadPackageDefinition(definition).tfplugin6.Provider.service;
const wire = (value) => ({ msgpack: Buffer.from(encode(value)) });
const value = (dynamic) => dynamic?.msgpack?.length ? decode(dynamic.msgpack) : null;
const server = new grpc.Server();
server.addService(service, {
  GetProviderSchema: (_call, done) => {
    if (mode === 'rpc-error') {
      done({ code: grpc.status.INTERNAL, message: 'Schema RPC failed.' });
      return;
    }
    done(null, {
      provider: { block: {} },
      resource_schemas: {},
    });
  },
  GetResourceIdentitySchemas: (_call, done) => done(null, { identity_schemas: {} }),
  StopProvider: (_call, done) => done(
    process.env.TF_PROCESS_FIXTURE_STOP_ERROR === '1'
      ? { code: grpc.status.INTERNAL, message: 'Stop RPC failed.' } : null,
    {},
  ),
  ListResource: (call) => {
    const requestMode = value(call.request.config)?.mode;
    if (requestMode === 'no-diagnostic') {
      call.write({ identity: { identity_data: wire({ id: 'plain' }) }, display_name: 'plain' });
      call.end();
      return;
    }
    if (requestMode === 'error') {
      call.write({ diagnostic: [{ severity: 'ERROR', summary: 'List failed.' }] });
      call.end();
      return;
    }
    if (requestMode === 'warning-empty') {
      call.write({ diagnostic: [{ severity: 'WARNING', summary: 'No identity.' }] });
      call.end();
      return;
    }
    if (requestMode === 'stream-error') {
      call.emit('error', new Error('List stream failed.'));
      return;
    }
    call.write({ diagnostic: [{ severity: 'WARNING', summary: 'List warning.' }] });
    call.write({ identity: { identity_data: wire({ id: 'one' }) }, display_name: 'one' });
    call.write({ identity: { identity_data: wire({ id: 'two' }) }, display_name: 'two' });
    call.end();
  },
  InvokeAction: (call) => {
    const requestMode = value(call.request.config)?.mode;
    if (requestMode === 'completion-no-diagnostics') {
      call.write({ completed: {} });
      call.end();
      return;
    }
    if (requestMode === 'empty') {
      call.end();
      return;
    }
    if (requestMode === 'stream-error') {
      call.emit('error', new Error('Action stream failed.'));
      return;
    }
    call.write({ progress: requestMode === 'progress-empty' ? {} : { message: 'Action started.' } });
    call.write({ completed: { diagnostics: [{ severity: 'WARNING', summary: 'Action completed.' }] } });
    if (requestMode === 'after-complete') call.write({ progress: { message: 'Too late.' } });
    call.end();
  },
});

server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, port) => {
  if (error) throw error;
  process.stdout.write(`1|6|tcp|127.0.0.1:${port}|grpc\n`);
});
