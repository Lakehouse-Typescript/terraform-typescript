import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import { convertValueToType } from '../runtime/type-constraints.js';
import { isWhollyKnown } from '../runtime/terraform-provider-functions.js';
import { terraformValuesEqual, unknownValue, type TerraformType, type TerraformValue } from '../runtime/value.js';
import { decodeDynamicValue, encodeDynamicValue, terraformTypeFromConstraintJson, type ProtocolDynamicValue } from './dynamic-value.js';
import { startProviderPlugin, type ProviderPluginConnection } from './process.js';
import { findVerifiedInstalledProvider, readLockedProviderVersions } from './schema.js';

interface CallRequest {
  readonly operation: 'call';
  readonly directory: string;
  readonly source: string;
  readonly name: string;
  readonly args: readonly TerraformValue[];
}

interface Provider {
  readonly connection: ProviderPluginConnection;
  readonly functions: Readonly<Record<string, unknown>>;
}

interface Parameter {
  readonly name: string;
  readonly type: TerraformType;
  readonly allowNull: boolean;
  readonly allowUnknown: boolean;
}

const providers = new Map<string, Promise<Provider>>();
const locks = new Map<string, ReturnType<typeof readLockedProviderVersions>>();
const previousResults = new Map<string, TerraformValue>();
const port = (workerData as { port: MessagePort }).port;

if (!parentPort) throw new Error('Provider function worker requires a parent.');
parentPort.on('message', (message: {
  readonly request: CallRequest | { readonly operation: 'close' };
  readonly signal: Int32Array;
}) => {
  void handle(message.request).then(
    (value) => port.postMessage({ ok: true, value }),
    (error: unknown) => port.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) }),
  ).finally(() => {
    Atomics.store(message.signal, 0, 1);
    Atomics.notify(message.signal, 0);
  });
});

async function handle(request: CallRequest | { readonly operation: 'close' }): Promise<TerraformValue | undefined> {
  if (request.operation === 'close') {
    await Promise.allSettled([...providers.values()].map(async (provider) => (await provider).connection.close()));
    providers.clear();
    return undefined;
  }
  const key = request.directory + '\0' + request.source;
  let provider = providers.get(key);
  if (!provider) {
    provider = loadProvider(request.directory, request.source);
    providers.set(key, provider);
  }
  const { connection, functions } = await provider;
  const definition = record(functions[request.name]);
  if (!definition) throw new Error('Provider ' + JSON.stringify(request.source)
    + ' has no function named ' + JSON.stringify(request.name) + '.');
  const parameters = Array.isArray(definition.parameters) ? definition.parameters.map(parameter) : [];
  const variadic = definition.variadic_parameter ? parameter(definition.variadic_parameter) : undefined;
  const returnDefinition = record(definition.return);
  if (!returnDefinition) throw new Error('Provider function has no return type.');
  const returnType = constraint(returnDefinition.type);
  if (request.args.length < parameters.length || (!variadic && request.args.length !== parameters.length)) {
    throw new Error(variadic
      ? 'At least ' + parameters.length + ' arguments are required.'
      : 'Exactly ' + parameters.length + ' arguments are required.');
  }

  const argumentsToSend: ProtocolDynamicValue[] = [];
  let unknown = false;
  for (const [index, value] of request.args.entries()) {
    const param = parameters[index] ?? variadic!;
    let converted: TerraformValue;
    try {
      converted = convertValueToType(value, param.type);
    } catch (error) {
      throw new Error('Invalid value for ' + JSON.stringify(param.name) + ' parameter: '
        + (error instanceof Error ? error.message : String(error)), { cause: error });
    }
    if (converted.state === 'null' && !param.allowNull) {
      throw new Error('Invalid value for ' + JSON.stringify(param.name) + ' parameter: argument must not be null.');
    }
    if (!param.allowUnknown && !isWhollyKnown(converted)) unknown = true;
    argumentsToSend.push(encodeDynamicValue(converted, param.type));
  }
  if (unknown) return unknownValue(returnType);
  const response = await connection.call('callFunction', { name: request.name, arguments: argumentsToSend });
  const error = record(response.error);
  if (error?.text) {
    const argument = error.function_argument;
    const index = argument === undefined || argument === null ? undefined : Number(argument);
    const param = index === undefined ? undefined : parameters[index] ?? (index >= parameters.length ? variadic : undefined);
    throw new Error((param ? 'Invalid value for ' + JSON.stringify(param.name) + ' parameter: ' : '') + String(error.text));
  }
  const result = record(response.result);
  if (!result) throw new Error('Provider function returned no result.');
  const value = decodeDynamicValue(result as ProtocolDynamicValue, returnType);
  if (request.args.every(isWhollyKnown)) {
    const resultKey = key + '\0' + request.name + '\0'
      + argumentsToSend.map((arg) => Buffer.from(arg.msgpack ?? []).toString('base64')).join('.');
    const previous = previousResults.get(resultKey);
    if (previous && !terraformValuesEqual(previous, value)) {
      throw new Error('Provider function returned inconsistent results for the same arguments.');
    }
    previousResults.set(resultKey, value);
  }
  return value;
}

async function loadProvider(directory: string, source: string): Promise<Provider> {
  let locked = locks.get(directory);
  if (!locked) {
    locked = readLockedProviderVersions(directory);
    locks.set(directory, locked);
  }
  const installed = await findVerifiedInstalledProvider(directory, source, (await locked).get(source));
  if (!installed) throw new Error('Provider ' + JSON.stringify(source) + ' must be installed to use its functions.');
  const connection = await startProviderPlugin(installed.executable);
  try {
    const schema = await connection.getProviderSchema();
    const diagnostics = Array.isArray(schema.diagnostics) ? schema.diagnostics.map(record)
      .filter((item): item is Record<string, unknown> => item !== undefined) : [];
    const errors = diagnostics.filter((item) => item.severity === 'ERROR' || item.severity === 1);
    if (errors.length) throw new Error(errors.map((item) => String(item.summary ?? item.detail)).join('; '));
    return { connection, functions: record(schema.functions) ?? {} };
  } catch (error) {
    await connection.close();
    throw error;
  }
}

function parameter(value: unknown): Parameter {
  const param = record(value);
  if (!param || typeof param.name !== 'string') throw new Error('Invalid provider function parameter.');
  return {
    name: param.name,
    type: constraint(param.type),
    allowNull: param.allow_null_value === true,
    allowUnknown: param.allow_unknown_values === true,
  };
}

function constraint(value: unknown): TerraformType {
  if (!(value instanceof Uint8Array)) throw new Error('Invalid provider function type constraint.');
  return terraformTypeFromConstraintJson(JSON.parse(Buffer.from(value).toString('utf8')) as unknown);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}
