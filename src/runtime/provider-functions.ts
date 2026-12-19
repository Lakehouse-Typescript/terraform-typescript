import { AsyncLocalStorage } from 'node:async_hooks';
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from 'node:worker_threads';
import type { ConfigurationLoadResult } from '../config/loader.js';
import type { Block, BodyItem, Expression } from '../hcl/ast.js';
import { referencesInExpression } from '../hcl/references.js';
import { parseTerraformModuleAddress } from '../modules/address.js';
import { builtinTerraformProviderSource, declaredProviderSources } from '../providers/schema.js';
import { callTerraformBuiltinFunction, terraformBuiltinFunctions } from './terraform-provider-functions.js';
import { containsEphemeralValue, withEphemeral, withSensitive, type TerraformValue } from './value.js';

interface FunctionScope {
  readonly runtime: ProviderFunctionRuntime;
  readonly directory?: string;
  readonly sources?: ReadonlyMap<string, string>;
  readonly modules?: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

interface FunctionPlanModule {
  readonly address: string;
  readonly blocks: readonly Block[];
  readonly children: readonly FunctionPlanModule[];
}

const scopes = new AsyncLocalStorage<FunctionScope>();
const sourceCache = new WeakMap<ConfigurationLoadResult, ReadonlyMap<string, string>>();

export async function withProviderFunctionRuntime<T>(work: () => T | Promise<T>): Promise<T> {
  if (scopes.getStore()) return work();
  const runtime = new ProviderFunctionRuntime();
  try {
    return await scopes.run({ runtime }, work);
  } finally {
    await runtime.close();
  }
}

export function withProviderFunctionScope<T>(
  configuration: ConfigurationLoadResult,
  directory: string,
  work: () => T,
): T {
  let sources = sourceCache.get(configuration);
  if (!sources) {
    const blocks = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
      .filter((item): item is Block => item.kind === 'block');
    sources = declaredProviderSources(blocks);
    sourceCache.set(configuration, sources);
  }
  return withProviderFunctionSources(sources, directory, work);
}

export function withProviderFunctionSources<T>(sources: ReadonlyMap<string, string>, directory: string, work: () => T): T {
  const current = scopes.getStore();
  if (!current) return work();
  return scopes.run({ ...current, directory, sources }, work);
}

export function withProviderFunctionPlan<T>(
  directory: string,
  root: FunctionPlanModule | undefined,
  work: () => T,
): T {
  const current = scopes.getStore();
  if (!current || !root) return work();
  const modules = new Map<string, ReadonlyMap<string, string>>();
  const visit = (node: FunctionPlanModule): void => {
    modules.set(staticModuleKey(node.address), declaredProviderSources(node.blocks));
    node.children.forEach(visit);
  };
  visit(root);
  return scopes.run({ ...current, directory, modules, sources: modules.get('') ?? new Map() }, work);
}

export function withProviderFunctionModule<T>(address: string | undefined, work: () => T): T {
  const current = scopes.getStore();
  if (!current?.modules) return work();
  return scopes.run({ ...current, sources: current.modules.get(staticModuleKey(address ?? '')) ?? new Map() }, work);
}

function staticModuleKey(address: string): string {
  if (!address) return '';
  return (parseTerraformModuleAddress(address) ?? []).map((step) => step.name).join('.');
}

export function invokeProviderFunction(name: string, args: readonly TerraformValue[]): TerraformValue {
  const match = /^provider::([^:]+)::([^:]+)$/u.exec(name);
  const scope = scopes.getStore();
  const source = match && scope?.sources?.get(match[1]!);
  if (!match || !source || !scope?.directory) {
    throw new Error('There is no function named ' + JSON.stringify(name)
      + '. Ensure that the provider is declared in this module\'s required_providers block.');
  }
  const functionName = match[2]!;
  let result: TerraformValue;
  if (source === builtinTerraformProviderSource) {
    if (!terraformBuiltinFunctions.has(functionName)) throw new Error('The provider has no function named ' + JSON.stringify(functionName) + '.');
    result = callTerraformBuiltinFunction(functionName, args);
  } else {
    result = scope.runtime.call(scope.directory, source, functionName, args);
  }
  return withEphemeral(withSensitive(result, args.some((value) => value.sensitive)), args.some(containsEphemeralValue));
}

export function configurationMayUseProviderFunctions(configuration: ConfigurationLoadResult): boolean {
  const blocks = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .filter((item): item is Block => item.kind === 'block');
  const hasDeclaredProviders = declaredProviderSources(blocks).size > 0;
  const containsCall = (items: readonly BodyItem[]): boolean => items.some((item) => {
    if (item.kind === 'block') return containsCall(item.body.items);
    const calls = functionCalls(item.value);
    return [...calls].some((name) => name.startsWith('provider::')
      || hasDeclaredProviders && ['templatefile', 'templatestring'].includes(name.replace(/^core::/u, '')));
  });
  return configuration.files.some((file) => containsCall(file.parseResult?.body.items ?? []));
}

export function expressionUsesProviderFunctions(expression: Expression): boolean {
  return [...functionCalls(expression)].some((name) => name.startsWith('provider::'));
}

function functionCalls(expression: Expression): ReadonlySet<string> {
  const calls = new Set<string>();
  referencesInExpression(expression, undefined, calls);
  return calls;
}

type WorkerResponse<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

class ProviderFunctionRuntime {
  private worker: Worker | undefined;
  private port: MessagePort | undefined;
  private workerError: Error | undefined;

  call(directory: string, source: string, name: string, args: readonly TerraformValue[]): TerraformValue {
    return this.request({ operation: 'call', directory, source, name, args });
  }

  private request<T>(request: Record<string, unknown>, timeout = 90_000): T {
    if (this.workerError) throw this.workerError;
    if (!this.worker) {
      const { port1, port2 } = new MessageChannel();
      this.port = port1;
      this.worker = new Worker(new URL('../providers/function-worker.js', import.meta.url), {
        workerData: { port: port2 }, transferList: [port2],
      });
      this.worker.on('error', (error) => { this.workerError = error; });
      this.worker.on('exit', (code) => {
        if (code !== 0) this.workerError = new Error('Provider function worker exited with code ' + code + '.');
      });
      this.worker.unref();
      port1.unref();
    }
    const signal = new Int32Array(new SharedArrayBuffer(4));
    this.worker.postMessage({ request, signal });
    if (Atomics.wait(signal, 0, 0, timeout) === 'timed-out') {
      throw new Error('Timed out while calling a provider function.');
    }
    const message = receiveMessageOnPort(this.port!);
    if (!message) throw new Error('Provider function worker returned no response.');
    const response = message.message as WorkerResponse<T>;
    if (!response.ok) throw new Error(response.error);
    return response.value;
  }

  async close(): Promise<void> {
    if (!this.worker) return;
    try {
      this.request({ operation: 'close' }, 10_000);
    } catch {
      // Termination still releases the worker if its provider stopped responding.
    } finally {
      this.port?.close();
      await this.worker.terminate();
    }
  }
}
