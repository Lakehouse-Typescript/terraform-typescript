import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import type { ProtocolDynamicValue } from './dynamic-value.js';

const MAGIC_COOKIE = 'd602bf8f470bc67ca7faa0386276bbdd4330efaf76d1a219cb4d6991ca9872b2';
const PROTOCOL_VERSIONS = '6,5';
const MAX_MESSAGE_BYTES = 256 * 1024 * 1024;
const START_TIMEOUT_MS = 12_000;

export interface ProviderPluginConnection {
  readonly protocolVersion: 5 | 6;
  call(methodName: string, request: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
  invokeAction(typeName: string, config: ProtocolDynamicValue, onProgress?: (message: string) => void): Promise<readonly unknown[]>;
  listResource(request: Record<string, unknown>, limit: bigint): Promise<readonly Record<string, unknown>[]>;
  getProviderSchema(): Promise<Record<string, unknown>>;
  getResourceIdentitySchemas(): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

type ProviderRpc = (
  request: Record<string, unknown>,
  metadata: grpc.Metadata,
  options: grpc.CallOptions,
  callback: (error: grpc.ServiceError | null, response: unknown) => void,
) => grpc.ClientUnaryCall;

interface ProviderGrpcClient extends grpc.Client {
  [methodName: string]: unknown;
}

interface ProviderPackageFiles {
  getProtoPath(...paths: string[]): string;
}

type DynamicPackage = Record<string, unknown>;

export async function startProviderPlugin(executable: string): Promise<ProviderPluginConnection> {
  const child = spawn(executable, [], {
    env: {
      ...process.env,
      TF_PLUGIN_MAGIC_COOKIE: MAGIC_COOKIE,
      PLUGIN_PROTOCOL_VERSIONS: PROTOCOL_VERSIONS,
      PLUGIN_MIN_PORT: '10000',
      PLUGIN_MAX_PORT: '25000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', () => undefined);

  let client: ProviderGrpcClient | undefined;
  try {
    const handshake = await readHandshake(child, START_TIMEOUT_MS);
    const [coreProtocol, protocolText, network, address, transport] = handshake.split('|');
    if (coreProtocol !== '1') throw new Error(`Provider ${executable} uses unsupported plugin core protocol ${JSON.stringify(coreProtocol)}.`);
    if (protocolText !== '5' && protocolText !== '6') {
      throw new Error(`Provider ${executable} selected unsupported Terraform provider protocol ${JSON.stringify(protocolText)}.`);
    }
    if (!network || !address || (network !== 'unix' && network !== 'tcp')) {
      throw new Error(`Provider ${executable} returned an invalid plugin address.`);
    }
    if (transport !== 'grpc') throw new Error(`Provider ${executable} selected unsupported transport ${JSON.stringify(transport)}.`);

    const protocolVersion = Number(protocolText) as 5 | 6;
    const target = network === 'unix' ? `unix:${address}` : address;
    client = createProviderClient(protocolVersion, target);
    const providerClient = client;

    return {
      protocolVersion,
      call: (methodName, request, timeoutMs = 60_000) => invoke(providerClient, methodName, request, timeoutMs),
      invokeAction: (typeName, config, onProgress) => invokeAction(providerClient, typeName, config, onProgress),
      listResource: (request, limit) => listResource(providerClient, request, limit),
      getProviderSchema: () => invoke(providerClient, protocolVersion === 5 ? 'getSchema' : 'getProviderSchema', {}, 60_000),
      getResourceIdentitySchemas: () => invoke(providerClient, 'getResourceIdentitySchemas', {}, 60_000),
      close: async () => {
        await invoke(providerClient, protocolVersion === 5 ? 'stop' : 'stopProvider', {}, 3_000).catch(() => undefined);
        providerClient.close();
        await stopProcess(child);
      },
    };
  } catch (error) {
    client?.close();
    await stopProcess(child);
    throw error;
  }
}

function listResource(
  client: ProviderGrpcClient,
  request: Record<string, unknown>,
  limit: bigint,
): Promise<readonly Record<string, unknown>[]> {
  return new Promise((resolvePromise, rejectPromise) => {
    const method = client.listResource;
    if (typeof method !== 'function') {
      rejectPromise(new Error('Provider protocol does not support resource queries.'));
      return;
    }
    const stream = (method as (
      request: Record<string, unknown>, metadata: grpc.Metadata, options: grpc.CallOptions,
    ) => grpc.ClientReadableStream<Record<string, unknown>>).call(
      client, request, new grpc.Metadata(), { deadline: new Date(Date.now() + 60 * 60 * 1000) },
    );
    const events: Record<string, unknown>[] = [];
    let finished = false;
    let results = 0n;
    const finish = () => {
      if (finished) return;
      finished = true;
      resolvePromise(events);
    };
    if (limit === 0n) {
      finish();
      stream.cancel();
    }
    stream.on('data', (event: Record<string, unknown>) => {
      if (finished) return;
      events.push(event);
      const diagnostics = Array.isArray(event.diagnostic) ? event.diagnostic : [];
      if (diagnostics.some((item) => typeof item === 'object' && item !== null
        && String((item as Record<string, unknown>).severity).toLowerCase() !== 'warning')) {
        finish();
        stream.cancel();
        return;
      }
      if ((event.identity as Record<string, unknown> | undefined)?.identity_data) results++;
      if (results >= limit) {
        finish();
        stream.cancel();
      }
    });
    stream.on('error', (error) => {
      if (!finished) {
        finished = true;
        rejectPromise(error);
      }
    });
    stream.on('end', finish);
  });
}

export function prepareProviderConfiguration(
  connection: ProviderPluginConnection,
  config: ProtocolDynamicValue,
): Promise<Record<string, unknown>> {
  const method = connection.protocolVersion === 5 ? 'prepareProviderConfig' : 'validateProviderConfig';
  return connection.call(method, { config });
}

export function configureProvider(
  connection: ProviderPluginConnection,
  terraformVersion: string,
  config: ProtocolDynamicValue,
): Promise<Record<string, unknown>> {
  const method = connection.protocolVersion === 5 ? 'configure' : 'configureProvider';
  return connection.call(method, { terraform_version: terraformVersion, config });
}

export function validateProviderResourceConfiguration(
  connection: ProviderPluginConnection,
  typeName: string,
  config: ProtocolDynamicValue,
): Promise<Record<string, unknown>> {
  const method = connection.protocolVersion === 5 ? 'validateResourceTypeConfig' : 'validateResourceConfig';
  return connection.call(method, { type_name: typeName, config });
}

export function validateProviderDataConfiguration(
  connection: ProviderPluginConnection,
  typeName: string,
  config: ProtocolDynamicValue,
): Promise<Record<string, unknown>> {
  const method = connection.protocolVersion === 5 ? 'validateDataSourceConfig' : 'validateDataResourceConfig';
  return connection.call(method, { type_name: typeName, config });
}

export function validateProviderEphemeralConfiguration(
  connection: ProviderPluginConnection,
  typeName: string,
  config: ProtocolDynamicValue,
): Promise<Record<string, unknown>> {
  return connection.call('validateEphemeralResourceConfig', { type_name: typeName, config });
}

export function validateProviderActionConfiguration(
  connection: ProviderPluginConnection,
  typeName: string,
  config: ProtocolDynamicValue,
): Promise<Record<string, unknown>> {
  return connection.call('validateActionConfig', { type_name: typeName, config });
}

export function planProviderAction(
  connection: ProviderPluginConnection,
  typeName: string,
  config: ProtocolDynamicValue,
): Promise<Record<string, unknown>> {
  return connection.call('planAction', { action_type: typeName, config, client_capabilities: {} });
}

function invokeAction(
  client: ProviderGrpcClient,
  typeName: string,
  config: ProtocolDynamicValue,
  onProgress?: (message: string) => void,
): Promise<readonly unknown[]> {
  return new Promise((resolvePromise, rejectPromise) => {
    const method = client.invokeAction;
    if (typeof method !== 'function') {
      rejectPromise(new Error('Provider protocol does not support action invocation.'));
      return;
    }
    const stream = (method as (
      request: Record<string, unknown>, metadata: grpc.Metadata, options: grpc.CallOptions,
    ) => grpc.ClientReadableStream<Record<string, unknown>>).call(
      client, { action_type: typeName, config, client_capabilities: {} }, new grpc.Metadata(),
      { deadline: new Date(Date.now() + 60 * 60 * 1000) },
    );
    let completed = false;
    let diagnostics: readonly unknown[] = [];
    stream.on('data', (event: Record<string, unknown>) => {
      if (event.progress && typeof event.progress === 'object' && !completed) {
        const message = (event.progress as Record<string, unknown>).message;
        if (typeof message === 'string') onProgress?.(message);
      } else if (event.completed && typeof event.completed === 'object' && !completed) {
        completed = true;
        const value = (event.completed as Record<string, unknown>).diagnostics;
        diagnostics = Array.isArray(value) ? value : [];
      } else {
        rejectPromise(new Error('Provider returned an invalid action event.'));
        stream.cancel();
      }
    });
    stream.on('error', rejectPromise);
    stream.on('end', () => completed
      ? resolvePromise(diagnostics)
      : rejectPromise(new Error('Provider ended the action stream without a completion event.')));
  });
}

export function openProviderEphemeralResource(
  connection: ProviderPluginConnection,
  typeName: string,
  config: ProtocolDynamicValue,
): Promise<Record<string, unknown>> {
  return connection.call('openEphemeralResource', { type_name: typeName, config });
}

export function renewProviderEphemeralResource(
  connection: ProviderPluginConnection,
  typeName: string,
  privateState: Buffer,
): Promise<Record<string, unknown>> {
  return connection.call('renewEphemeralResource', { type_name: typeName, private: privateState });
}

export function closeProviderEphemeralResource(
  connection: ProviderPluginConnection,
  typeName: string,
  privateState: Buffer,
): Promise<Record<string, unknown>> {
  return connection.call('closeEphemeralResource', { type_name: typeName, private: privateState });
}

function createProviderClient(protocolVersion: 5 | 6, target: string): ProviderGrpcClient {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const protocolFile = resolve(projectRoot, 'proto', `tfplugin${protocolVersion}.proto`);
  const require = createRequire(import.meta.url);
  const googleProtoFiles = require('google-proto-files') as ProviderPackageFiles;
  const googleProtoRoot = dirname(googleProtoFiles.getProtoPath('protobuf'));
  const definition = protoLoader.loadSync(protocolFile, {
    keepCase: true,
    longs: String,
    enums: String,
    bytes: Buffer,
    defaults: true,
    oneofs: true,
    includeDirs: [googleProtoRoot],
  });
  const root = grpc.loadPackageDefinition(definition) as unknown as DynamicPackage;
  const packageName = `tfplugin${protocolVersion}`;
  const protocolPackage = asRecord(root[packageName], `Missing ${packageName} protocol package.`);
  const provider = protocolPackage.Provider;
  if (typeof provider !== 'function') throw new Error(`Missing ${packageName}.Provider service.`);
  const Provider = provider as unknown as new (
    address: string,
    credentials: grpc.ChannelCredentials,
    options: grpc.ChannelOptions,
  ) => ProviderGrpcClient;

  return new Provider(target, grpc.credentials.createInsecure(), {
    'grpc.max_receive_message_length': MAX_MESSAGE_BYTES,
    'grpc.max_send_message_length': MAX_MESSAGE_BYTES,
  });
}

function invoke(
  client: ProviderGrpcClient,
  methodName: string,
  request: Record<string, unknown>,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const deadline = new Date(Date.now() + timeoutMs);
    const method = client[methodName];
    if (typeof method !== 'function') {
      rejectPromise(new Error(`Provider protocol does not support the ${methodName} RPC.`));
      return;
    }
    (method as ProviderRpc).call(client, request, new grpc.Metadata(), { deadline }, (error, response) => {
      if (error) {
        rejectPromise(new Error(`Provider ${methodName} RPC failed: ${error.message}`, { cause: error }));
        return;
      }
      try {
        resolvePromise(asRecord(response, `Provider ${methodName} RPC returned an invalid response.`));
      } catch (decodeError) {
        rejectPromise(decodeError);
      }
    });
  });
}

function readHandshake(child: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    let buffered = '';
    let settled = false;
    const finish = (error?: Error, line?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('error', onError);
      if (error) rejectPromise(error);
      else resolvePromise(line ?? '');
    };
    const onStdout = (chunk: Buffer | string): void => {
      if (settled) return;
      buffered += chunk.toString();
      if (buffered.length > 64 * 1024) {
        finish(new Error(`Provider ${child.spawnfile} did not return a valid startup handshake.`));
        return;
      }
      const newline = buffered.indexOf('\n');
      if (newline >= 0) finish(undefined, buffered.slice(0, newline).trim());
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      finish(new Error(`Provider ${child.spawnfile} exited before its startup handshake (code ${code ?? 'none'}, signal ${signal ?? 'none'}).`));
    };
    const onError = (error: Error): void => finish(new Error(`Unable to start provider ${child.spawnfile}: ${error.message}`, { cause: error }));
    const timer = setTimeout(() => finish(new Error(`Timed out waiting for provider ${child.spawnfile} to start.`)), timeoutMs);
    timer.unref();

    child.stdout?.on('data', onStdout);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  if (await waitForExit(child, 1_500)) return;
  child.kill(process.platform === 'win32' ? 'SIGTERM' : 'SIGKILL');
  await waitForExit(child, 1_500);
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolvePromise) => {
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    const finish = (exited: boolean): void => {
      clearTimeout(timer);
      child.off('exit', onExit);
      resolvePromise(exited);
    };
    child.once('exit', onExit);
  });
}

function asRecord(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}
