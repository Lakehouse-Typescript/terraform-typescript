import type { Block, TraversalExpression } from '../hcl/ast.js';
import { isHclIdentifier } from '../hcl/lexer.js';
import { referencesInBody, referencesInExpression } from '../hcl/references.js';
import type { ConfigurationLoadResult } from '../config/loader.js';
import { makeModuleScope } from '../modules/outputs.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { withProviderFunctionRuntime, withProviderFunctionScope } from '../runtime/provider-functions.js';
import { integerFromNumber, type TerraformNumber } from '../runtime/number.js';
import { convertValueToType } from '../runtime/type-constraints.js';
import {
  boolType, nullValue, numberType, objectValue, stringValue, tupleValue,
  type TerraformValue,
} from '../runtime/value.js';
import { evaluateProviderBlock } from '../providers/configuration.js';
import { decodeDynamicValue, encodeDynamicValue, type ProtocolDynamicValue } from '../providers/dynamic-value.js';
import { configureProvider, prepareProviderConfiguration, startProviderPlugin, type ProviderPluginConnection } from '../providers/process.js';
import { collectProviderRequirements, findVerifiedInstalledProvider, normalizeProviderSource, readLockedProviderVersions } from '../providers/schema.js';
import { markProviderSensitiveValues, parseProviderProtocolSchema, type ProviderProtocolSchema } from '../providers/schema-model.js';
import { TERRAFORM_CORE_VERSION } from '../version.js';
import { renderConfigLiteral, renderImportedResource } from './generated-import-config.js';
import { collectLocals, collectVariables, expandBlockInstances, PlanningError } from './planning.js';
import { createProviderConfigurationBindings, selectProvider, type PlannedDataReadEvent, type ProviderConfigurationBinding } from './provider-planning.js';
import { planQueryInfrastructure, queryInfrastructureReferences } from './query-infrastructure.js';
import { QueryError } from '../error-definitions.js';


export interface QueryStart {
  readonly address: string;
  readonly resourceType: string;
  readonly config: TerraformValue;
}

export interface QueryResult {
  readonly address: string;
  readonly resourceType: string;
  readonly identity: TerraformValue;
  readonly identityVersion: number;
  readonly displayName: string;
  readonly state: TerraformValue;
  readonly config?: string;
  readonly importConfig?: string;
}

export interface QueryCallbacks {
  readonly dataRead?: (event: PlannedDataReadEvent) => void;
  readonly start?: (query: QueryStart) => void;
  readonly result?: (result: QueryResult) => void;
  readonly complete?: (query: QueryStart, results: readonly QueryResult[]) => void;
  readonly warning?: (summary: string, detail: string) => void;
}

export function queryDiagnostics(
  value: unknown,
  source: string,
  onWarning?: QueryCallbacks['warning'],
): boolean {
  let warned = false;
  if (!Array.isArray(value)) return warned;
  const errors: string[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) throw new Error(`Provider ${source} returned an invalid diagnostic.`);
    const diagnostic = item as Record<string, unknown>;
    const summary = typeof diagnostic.summary === 'string' ? diagnostic.summary : 'Provider error';
    const detail = typeof diagnostic.detail === 'string' ? diagnostic.detail : '';
    if (String(diagnostic.severity).toLowerCase() === 'warning') {
      warned = true;
      onWarning?.(summary, detail);
    } else errors.push(`${summary}${detail ? `\n${detail}` : ''}`);
  }
  if (errors.length) throw new Error(`Provider ${source}: ${errors.join('\n')}`);
  return warned;
}

export { QueryError } from '../error-definitions.js';

interface QueryProvider {
  readonly connection: ProviderPluginConnection;
  readonly schema: ProviderProtocolSchema;
  readonly capabilities: unknown;
}

interface ResourceQueryOptions {
  readonly configuration: ConfigurationLoadResult;
  readonly directory: string;
  readonly workspace: string;
  readonly variables: ReadonlyMap<string, TerraformValue>;
  readonly cliVariableNames: ReadonlySet<string>;
  readonly generateConfig: boolean;
  readonly callbacks?: QueryCallbacks;
}

export async function runResourceQueries(options: ResourceQueryOptions): Promise<readonly QueryResult[]> {
  return withProviderFunctionRuntime(() => withProviderFunctionScope(options.configuration, options.directory,
    () => runResourceQueriesInRuntime(options)));
}

async function runResourceQueriesInRuntime(options: ResourceQueryOptions): Promise<readonly QueryResult[]> {
  const items = options.configuration.files.flatMap((file) => file.parseResult?.body.items ?? []);
  const blocks = items.filter((item): item is Block => item.kind === 'block');
  const variables = collectVariables(items, options.variables, false, options.cliVariableNames);
  const localExpressions = collectLocals(items);
  const locals = new Map<string, TerraformValue>();
  const lists = new Map<string, Block>();
  const listValues = new Map<string, TerraformValue>();
  const providerKeys = new Set<string>();
  for (const block of blocks) {
    if (block.type === 'provider') {
      const alias = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'alias');
      const key = `${block.labels[0]}.${alias?.kind === 'attribute' && alias.value.kind === 'literal' ? String(alias.value.value) : ''}`;
      if (providerKeys.has(key)) throw new PlanningError(`Provider configuration ${JSON.stringify(key)} is declared more than once.`, block);
      providerKeys.add(key);
    }
    if (block.type !== 'list') continue;
    validateListBlock(block);
    const key = `${block.labels[0]}.${block.labels[1]}`;
    if (lists.has(key)) throw new PlanningError(`List ${JSON.stringify(key)} is declared more than once.`, block);
    lists.set(key, block);
  }
  if (!lists.size) throw new QueryError('No resources to query', 'The configuration does not contain any resources that can be queried.');
  const requirements = collectProviderRequirements(options.configuration);
  const baseScope = makeModuleScope(options.directory, options.directory, options.workspace, variables, locals, new Map());
  const bindings = createProviderConfigurationBindings(options.configuration, requirements, baseScope);
  const infrastructureReferences = queryInfrastructureReferences(blocks, localExpressions);
  const plannedTargets = new Set<string>();
  let infrastructure: Readonly<Record<string, TerraformValue>> = {};
  const locks = await readLockedProviderVersions(options.directory);
  const providers = new Map<string, QueryProvider>();
  const active = new Set<string>();
  const results: QueryResult[] = [];

  const listScope = (): TerraformValue => {
    const byType = new Map<string, Map<string, TerraformValue>>();
    for (const [key, value] of listValues) {
      const [type, name] = key.split('.');
      const group = byType.get(type!) ?? new Map<string, TerraformValue>();
      group.set(name!, value);
      byType.set(type!, group);
    }
    return objectValue(new Map([...byType].map(([type, values]) => [type, objectValue(values)])));
  };
  const scope = (): Record<string, TerraformValue> => {
    return {
      ...baseScope,
      ...infrastructure,
      local: objectValue(locals),
      list: listScope(),
    };
  };

  function listsRequiredBy(target: string): ReadonlySet<string> {
    const required = new Set<string>();
    const visited = new Set<string>();
    const visit = (references: readonly TraversalExpression[]): void => {
      for (const reference of references) {
        const first = reference.steps[0];
        const second = reference.steps[1];
        if (reference.root === 'list' && first?.kind === 'attribute' && second?.kind === 'attribute') {
          required.add(`${first.name}.${second.name}`);
        } else if (reference.root === 'local' && first?.kind === 'attribute') {
          const key = `local.${first.name}`;
          const expression = localExpressions.get(first.name);
          if (expression && !visited.has(key)) {
            visited.add(key);
            visit(referencesInExpression(expression));
          }
        } else {
          const dependency = infrastructureReferences.targetFor(reference);
          if (dependency) visitTarget(dependency);
        }
      }
    };
    const visitTarget = (address: string): void => {
      if (visited.has(address)) return;
      visited.add(address);
      const block = infrastructureReferences.blockFor(address);
      if (!block) return;
      visit(referencesInBody(block));
      const type = block.labels[0];
      if (type && ['resource', 'data', 'ephemeral'].includes(block.type) && type !== 'terraform_data' && type !== 'terraform_remote_state') {
        const selected = selectProvider(block, type, requirements);
        const binding = bindings.get(`${selected.localName}.${selected.alias ?? ''}`);
        if (binding?.block) visit(referencesInBody(binding.block));
      }
    };
    visitTarget(target);
    return required;
  }

  async function planTarget(target: string): Promise<void> {
    if (plannedTargets.has(target)) return;
    const key = `plan.${target}`;
    enter(key);
    try {
      for (const list of listsRequiredBy(target)) await resolveList(list);
      const targets = [...plannedTargets, target];
      infrastructure = await planQueryInfrastructure({
        configuration: options.configuration, directory: options.directory, workspace: options.workspace,
        variables: options.variables, cliVariableNames: options.cliVariableNames, targets,
        listValues, queryListValues: listScope(),
        ...(options.callbacks?.dataRead ? { onDataRead: options.callbacks.dataRead } : {}),
      });
      plannedTargets.add(target);
    } finally { active.delete(key); }
  }

  const diagnostics = (value: unknown, source: string): boolean =>
    queryDiagnostics(value, source, options.callbacks?.warning);

  const enter = (key: string): void => {
    if (active.has(key)) throw new Error(`Query dependency cycle includes ${JSON.stringify(key)}.`);
    active.add(key);
  };

  async function dependencies(references: readonly TraversalExpression[]): Promise<void> {
    for (const reference of references) {
      const target = infrastructureReferences.targetFor(reference);
      if (target) await planTarget(target);
      const first = reference.steps[0];
      if (reference.root === 'local' && first?.kind === 'attribute') await resolveLocal(first.name);
      if (reference.root === 'list' && first?.kind === 'attribute') {
        const second = reference.steps[1];
        if (second?.kind !== 'attribute') throw new Error('A list reference must include a resource type and name.');
        await resolveList(`${first.name}.${second.name}`);
      }
    }
  }

  async function resolveLocal(name: string): Promise<void> {
    if (locals.has(name)) return;
    const expression = localExpressions.get(name);
    if (!expression) throw new Error(`Local value ${JSON.stringify(name)} is not declared.`);
    const key = `local.${name}`;
    enter(key);
    try {
      await dependencies(referencesInExpression(expression));
      locals.set(name, evaluateExpression(expression, { scope: scope() }));
    } finally { active.delete(key); }
  }

  async function provider(binding: ProviderConfigurationBinding): Promise<QueryProvider> {
    const key = `${binding.localName}.${binding.alias ?? ''}`;
    const cached = providers.get(key);
    if (cached) return cached;
    if (binding.block) await dependencies(referencesInBody(binding.block));
    const installed = await findVerifiedInstalledProvider(options.directory, binding.source, locks.get(binding.source));
    if (!installed) throw new Error(`Provider ${JSON.stringify(binding.source)} requires an installed executable for this platform.`);
    const connection = await startProviderPlugin(installed.executable);
    try {
      const response = await connection.getProviderSchema();
      diagnostics(response.diagnostics, binding.source);
      let identities: Record<string, unknown> = {};
      try {
        identities = await connection.getResourceIdentitySchemas();
        diagnostics(identities.diagnostics, binding.source);
      } catch (error) {
        if (!unimplemented(error)) throw error;
      }
      const schema = parseProviderProtocolSchema(response, identities);
      const value = evaluateProviderBlock(binding.block, schema.provider, scope(), { role: 'provider' });
      const wire = encodeDynamicValue(value, schema.provider.valueType);
      if (binding.block && binding.block.body.items.length) {
        const prepared = await prepareProviderConfiguration(connection, wire);
        diagnostics(prepared.diagnostics, binding.source);
      }
      const configured = await configureProvider(connection, TERRAFORM_CORE_VERSION, wire);
      diagnostics(configured.diagnostics, binding.source);
      const runtime = { connection, schema, capabilities: response.server_capabilities };
      providers.set(key, runtime);
      return runtime;
    } catch (error) {
      await connection.close();
      throw error;
    }
  }

  async function resolveList(key: string): Promise<void> {
    if (listValues.has(key)) return;
    const block = lists.get(key);
    if (!block) throw new Error(`List ${JSON.stringify(key)} is not declared.`);
    const activeKey = `list.${key}`;
    enter(activeKey);
    try {
      await dependencies(referencesInBody(block));
      const type = block.labels[0]!;
      const name = block.labels[1]!;
      const selection = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'provider');
      if (!selection) throw new PlanningError('A list block requires a provider reference.', block);
      const selected = selectProvider(block, type, requirements);
      const bindingKey = `${selected.localName}.${selected.alias ?? ''}`;
      let binding = bindings.get(bindingKey);
      if (!binding) {
        if (selected.alias) throw new PlanningError(`Provider configuration ${JSON.stringify(bindingKey)} is not declared.`, selection);
        const source = requirements.find((entry) => entry.localName === selected.localName)?.source
          ?? normalizeProviderSource(`hashicorp/${selected.localName}`);
        binding = { localName: selected.localName, source, scope: baseScope };
        bindings.set(bindingKey, binding);
      }
      const runtime = await provider(binding);
      const configSchema = runtime.schema.listResources.get(type);
      const resourceSchema = runtime.schema.resources.get(type);
      const identitySchema = runtime.schema.resourceIdentities.get(type);
      if (!configSchema || !resourceSchema || !identitySchema) {
        throw new PlanningError(`Provider ${JSON.stringify(binding.source)} does not support listing ${JSON.stringify(type)} with a resource identity.`, block);
      }
      const configBlock = block.body.items.find((item): item is Block => item.kind === 'block' && item.type === 'config');
      const instances = expandBlockInstances(block, scope());
      const instanceValues: TerraformValue[] = [];
      for (const [instanceIndex, instance] of instances.entries()) {
        const address = `list.${key}${instance.key ? `[${JSON.stringify(instance.key.value)}]` : ''}`;
        const config = evaluateProviderBlock(configBlock, configSchema, instance.scope, { role: 'list' });
        if (containsUnknown(config)) throw new PlanningError('Query configuration must be known.', block);
        const include = queryArgument(block, 'include_resource', instance.scope, boolType, false) || options.generateConfig;
        const limit = queryLimit(block, instance.scope);
        const start = { address, resourceType: type, config: configBlock ? config : { ...nullValue(), type: configSchema.valueType } };
        options.callbacks?.start?.(start);
        const wire = encodeDynamicValue(config, configSchema.valueType);
        const validation = await runtime.connection.call('validateListResourceConfig', { type_name: type, config: wire });
        diagnostics(validation.diagnostics, binding.source);
        const events = await runtime.connection.listResource({
          type_name: type, config: wire, include_resource_object: include, limit: limit.toString(),
        }, limit);
        const found: QueryResult[] = [];
        for (const event of events) {
          const warned = diagnostics(event.diagnostic, binding.source);
          const identityEnvelope = record(event.identity);
          const identityWire = dynamic(identityEnvelope?.identity_data);
          if (!identityWire) {
            if (warned) continue;
            throw new Error(`Provider ${binding.source} returned no identity for ${address}.`);
          }
          const identity = decodeDynamicValue(identityWire, identitySchema.valueType);
          const stateWire = include ? dynamic(event.resource_object) : undefined;
          const state = stateWire
            ? markProviderSensitiveValues(decodeDynamicValue(stateWire, resourceSchema.valueType), resourceSchema)
            : { ...nullValue(), type: resourceSchema.valueType };
          if (containsUnknown(state) || identity.state !== 'known' || containsUnknown(identity)) throw new Error(`Provider ${binding.source} returned an unknown query result for ${address}.`);
          const displayName = typeof event.display_name === 'string' ? event.display_name : '';
          let generated: { config: string; importConfig: string } | undefined;
          if (options.generateConfig) {
            const generatedName = `${name}_${instance.key ? `${instanceIndex}_` : ''}${found.length}`;
            let configValue = state;
            if (record(runtime.capabilities)?.generate_resource_config === true) {
              const generatedResponse = await runtime.connection.call('generateResourceConfig', {
                type_name: type, state: encodeDynamicValue(state, resourceSchema.valueType),
              });
              diagnostics(generatedResponse.diagnostics, binding.source);
              const generatedWire = dynamic(generatedResponse.config);
              if (!generatedWire) throw new Error(`Provider ${binding.source} returned no generated configuration for ${address}.`);
              configValue = decodeDynamicValue(generatedWire, resourceSchema.valueType);
            }
            const providerRef = selected.alias ? `${selected.localName}.${selected.alias}` : selected.localName;
            const configText = renderImportedResource(type, generatedName, configValue, resourceSchema, providerRef);
            const importConfig = `import {\n  to       = ${type}.${generatedName}\n  provider = ${providerRef}\n  identity = ${renderConfigLiteral(identity, 2)}\n}`;
            generated = { config: configText, importConfig };
          }
          const result: QueryResult = { address, resourceType: type, identity, identityVersion: identitySchema.version, displayName, state, ...generated };
          found.push(result);
          results.push(result);
        }
        for (const result of found) options.callbacks?.result?.(result);
        options.callbacks?.complete?.(start, found);
        const data = tupleValue(found.map((result) => objectValue(new Map([
          ['display_name', stringValue(result.displayName)], ['identity', result.identity], ['state', result.state],
        ]))));
        instanceValues.push(objectValue(new Map([['data', data], ['config', start.config]])));
      }
      const value = instances[0]?.eachMode === 'map'
        ? objectValue(new Map(instances.map((instance, index) => [String(instance.key!.value), instanceValues[index]!])) )
        : instances[0]?.eachMode === 'list' || (!instances.length && block.body.items.some((item) => item.kind === 'attribute' && item.name === 'count'))
          ? tupleValue(instanceValues)
          : instances.length ? instanceValues[0]! : objectValue(new Map());
      listValues.set(key, value);
    } finally { active.delete(activeKey); }
  }

  try {
    for (const key of lists.keys()) await resolveList(key);
    return results;
  } finally {
    await Promise.all([...providers.values()].map((provider) => provider.connection.close()));
  }
}

export function containsUnknown(value: TerraformValue): boolean {
  if (value.state === 'unknown') return true;
  if (value.state !== 'known') return false;
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    return [...(value.value as ReadonlyMap<string, TerraformValue>).values()].some(containsUnknown);
  }
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    return (value.value as readonly TerraformValue[]).some(containsUnknown);
  }
  return false;
}

export function validateListBlock(block: Block): void {
  if (block.labels.length !== 2 || !block.labels[0] || !block.labels[1] || !isHclIdentifier(block.labels[1])) {
    throw new PlanningError('A list block requires a type and a valid name label.', block);
  }
  const attributes = new Set<string>();
  let config = false;
  for (const item of block.body.items) {
    if (item.kind === 'attribute') {
      if (!['provider', 'count', 'for_each', 'include_resource', 'limit'].includes(item.name)) throw new PlanningError(`Unsupported list argument ${JSON.stringify(item.name)}.`, item);
      if (attributes.has(item.name)) throw new PlanningError(`List argument ${JSON.stringify(item.name)} is declared more than once.`, item);
      attributes.add(item.name);
    } else {
      if (item.type !== 'config' || item.labels.length || config) throw new PlanningError('A list block accepts at most one config block.', item);
      config = true;
    }
  }
  if (!attributes.has('provider')) throw new PlanningError('A list block requires a provider reference.', block);
  if (attributes.has('count') && attributes.has('for_each')) throw new PlanningError('A list block cannot set both count and for_each.', block);
}

export function validateListArguments(block: Block, scope: Readonly<Record<string, TerraformValue>>): void {
  for (const name of ['limit', 'include_resource', 'count', 'for_each']) {
    const argument = block.body.items.find((item) => item.kind === 'attribute' && item.name === name);
    if (argument?.kind !== 'attribute') continue;
    const raw = evaluateExpression(argument.value, { scope });
    if (raw.state === 'unknown') continue;
    if (raw.state === 'null') throw new PlanningError(`The ${JSON.stringify(name)} argument cannot be null.`, argument);
    if (name === 'limit' || name === 'count') {
      const value = convertValueToType(raw, numberType);
      if (value.state !== 'known' || value.type.kind !== 'number') throw new PlanningError(`The ${JSON.stringify(name)} argument must be a whole number.`, argument);
      const number = integerFromNumber(value.value as TerraformNumber);
      if (number < 0n || number > 9223372036854775807n) throw new PlanningError(`The ${JSON.stringify(name)} argument must be a non-negative 64-bit integer.`, argument);
    } else if (name === 'include_resource') {
      const value = convertValueToType(raw, boolType);
      if (value.state !== 'known') throw new PlanningError('The include_resource argument must be a known bool.', argument);
    } else if (!['object', 'map', 'set'].includes(raw.type.kind)) {
      throw new PlanningError('The for_each argument must be a map or a set of strings.', argument);
    }
  }
}

export function queryArgument<T extends boolean>(block: Block, name: string, scope: Record<string, TerraformValue>, type: typeof boolType, fallback: T): boolean {
  const argument = block.body.items.find((item) => item.kind === 'attribute' && item.name === name);
  if (argument?.kind !== 'attribute') return fallback;
  const value = convertValueToType(evaluateExpression(argument.value, { scope }), type);
  if (value.state !== 'known' || value.type.kind !== 'bool') throw new PlanningError(`The ${JSON.stringify(name)} argument must be a known bool.`, argument);
  return value.value as boolean;
}

export function queryLimit(block: Block, scope: Record<string, TerraformValue>): bigint {
  const argument = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'limit');
  if (argument?.kind !== 'attribute') return 100n;
  const value = convertValueToType(evaluateExpression(argument.value, { scope }), numberType);
  if (value.state !== 'known' || value.type.kind !== 'number') throw new PlanningError('The limit argument must be a known whole number.', argument);
  const limit = integerFromNumber(value.value as TerraformNumber);
  if (limit < 0n || limit > 9223372036854775807n) throw new PlanningError('The limit argument must be a non-negative 64-bit integer.', argument);
  return limit;
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function dynamic(value: unknown): ProtocolDynamicValue | undefined {
  const item = record(value);
  if (!item) return undefined;
  const msgpack = item.msgpack instanceof Uint8Array && item.msgpack.length ? item.msgpack : undefined;
  const json = item.json instanceof Uint8Array && item.json.length ? item.json : undefined;
  return msgpack || json ? { ...(msgpack ? { msgpack } : {}), ...(json ? { json } : {}) } : undefined;
}

export function unimplemented(error: unknown): boolean {
  return error instanceof Error && ((error as Error & { code?: unknown }).code === 12 || /UNIMPLEMENTED/.test(error.message));
}
