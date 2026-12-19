import type { Block } from '../hcl/ast.js';
import type { ModuleInstallationResult, ModuleNode } from '../modules/installer.js';
import { terraformModuleAddress } from '../modules/address.js';
import {
  configurationItems, evaluateModuleInputs, instantiateModuleNode, makeModuleScope,
  moduleBlockEachMode, moduleInstanceGroupValue, orderModulesByInput, resolveLocalsAvailable,
} from '../modules/outputs.js';
import { decodeStateProviderValues, loadProviderSchemas, loadStateProviderSchemas } from './plan-json-output.js';
import { collectLocals, collectVariables, evaluateOutputs, expandBlockInstances, resolveLocals, type InstanceKey } from './planning.js';
import { selectProvider } from './provider-planning.js';
import { collectProviderRequirements, findInstalledProvider, normalizeProviderSource, readLockedProviderVersions } from '../providers/schema.js';
import { markProviderSensitiveValues, type ProviderBlockSchema } from '../providers/schema-model.js';
import { dynamicType, objectValue, stringType, unknownValue, type TerraformType, type TerraformValue } from '../runtime/value.js';
import { withProviderFunctionScope } from '../runtime/provider-functions.js';
import { readTerraformDataAttributes, terraformDataType } from '../state/terraform-data.js';
import { readTerraformRemoteStateAttributes } from '../state/terraform-remote-state.js';
import type { StateFileV4, StateInstanceV4, StateResourceV4 } from '../state/statefile.js';

export type ConsoleScope = Readonly<Record<string, TerraformValue>>;

export async function buildConsoleStateScopes(options: {
  readonly directory: string;
  readonly workspace: string;
  readonly installation: ModuleInstallationResult;
  readonly state: StateFileV4;
  readonly variables: ReadonlyMap<string, TerraformValue>;
}): Promise<ReadonlyMap<string, ConsoleScope>> {
  const schemas = await loadStateProviderSchemas(options.directory, options.state);
  const providerValues = decodeStateProviderValues(options.state, schemas);
  const configuredSchemas = await loadConsoleResourceSchemas(options.directory, options.installation, schemas);
  const scopes = new Map<string, ConsoleScope>();

  function visit(node: ModuleNode, inputs: ReadonlyMap<string, TerraformValue>, isRoot: boolean): ReadonlyMap<string, TerraformValue> {
    return withProviderFunctionScope(node.configuration, options.directory, () => visitNode(node, inputs, isRoot));
  }

  function visitNode(node: ModuleNode, inputs: ReadonlyMap<string, TerraformValue>, isRoot: boolean): ReadonlyMap<string, TerraformValue> {
    const address = isRoot ? '' : terraformModuleAddress(node.address);
    const items = configurationItems(node);
    const variables = isRoot ? inputs : collectVariables(items, inputs);
    const expressions = collectLocals(items);
    const types = new Set<string>();
    const resources = new Map<string, Map<string, TerraformValue>>();
    const data = new Map<string, Map<string, TerraformValue>>();
    for (const item of items) {
      if (item.kind !== 'block' || (item.type !== 'resource' && item.type !== 'data')) continue;
      const [type, name] = item.labels;
      if (!type || !name) continue;
      if (item.type === 'resource') types.add(type);
      const group = options.state.resources.find((resource) => resource.module === (address || undefined)
        && resource.mode === (item.type === 'data' ? 'data' : 'managed') && resource.type === type && resource.name === name);
      const value = group?.instances.some((instance) => !instance.deposed)
        ? stateGroupValue(group, providerValues) : unknownResourceValue(item, configuredSchemas.get(item));
      const namespace = item.type === 'data' ? data : resources;
      const values = namespace.get(type) ?? new Map<string, TerraformValue>();
      values.set(name, value);
      namespace.set(type, values);
    }
    const resourceTypes = new Map([...resources].map(([type, values]) => [type, objectValue(values)]));
    const modules = new Map<string, TerraformValue>();
    const scope: Record<string, TerraformValue> = {
      ...makeModuleScope(options.directory, node.directory, options.workspace, variables, new Map(), modules),
      ...Object.fromEntries(resourceTypes),
      resource: objectValue(resourceTypes),
      data: objectValue(new Map([...data].map(([type, values]) => [type, objectValue(values)]))),
    };

    for (const child of orderModulesByInput(node.children, expressions, items)) {
      if (!child.callBlock) continue;
      scope.module = objectValue(modules);
      scope.local = objectValue(resolveLocalsAvailable(expressions, scope, modules, types, true));
      const instances = expandBlockInstances(child.callBlock, scope);
      const values = instances.map((instance) => {
        const childNode = instantiateModuleNode(child, node.address, instance.key, instance.eachMode);
        const childInputs = evaluateModuleInputs(child.callBlock!, childNode, instance.scope);
        return { ...(instance.key ? { key: instance.key } : {}), value: objectValue(visit(childNode, childInputs, false)) };
      });
      modules.set(child.name, moduleInstanceGroupValue(moduleBlockEachMode(child.callBlock), values, child));
    }
    scope.module = objectValue(modules);
    scope.local = objectValue(resolveLocals(expressions, scope, true));
    scopes.set(address, scope);
    if (isRoot) return new Map();
    const outputs = items.filter((item): item is Block => item.kind === 'block' && item.type === 'output');
    return new Map([...evaluateOutputs(outputs, scope, true, 'skip')].map(([name, output]) => [name, output.value]));
  }

  visit(options.installation.root, options.variables, true);
  return scopes;
}

async function loadConsoleResourceSchemas(
  directory: string,
  installation: ModuleInstallationResult,
  existing: ReadonlyMap<string, import('../providers/schema-model.js').ProviderProtocolSchema>,
): Promise<ReadonlyMap<Block, ProviderBlockSchema>> {
  const sources = new Map<Block, string>();
  for (const configuration of installation.configurations) {
    const requirements = collectProviderRequirements(configuration);
    for (const file of configuration.files) {
      for (const item of file.parseResult?.body.items ?? []) {
        if (item.kind !== 'block' || (item.type !== 'resource' && item.type !== 'data') || !item.labels[0]) continue;
        const type = item.labels[0];
        if ((item.type === 'resource' && type === 'terraform_data') || (item.type === 'data' && type === 'terraform_remote_state')) continue;
        const selected = selectProvider(item, type, requirements);
        const source = requirements.find((entry) => entry.localName === selected.localName)?.source
          ?? normalizeProviderSource(`hashicorp/${selected.localName}`);
        sources.set(item, source);
      }
    }
  }
  const missing = new Set([...sources.values()].filter((source) => !existing.has(source)));
  const selections = new Map<string, string>();
  if (missing.size) {
    const locked = await readLockedProviderVersions(directory);
    for (const source of missing) {
      const installed = await findInstalledProvider(directory, source, locked.get(source));
      if (!installed) throw new Error(`Provider ${JSON.stringify(source)} must be installed to evaluate this configuration.`);
      selections.set(source, installed.version);
    }
  }
  const schemas = new Map([...existing, ...await loadProviderSchemas(directory, selections)]);
  const result = new Map<Block, ProviderBlockSchema>();
  for (const [block, source] of sources) {
    const type = block.labels[0]!;
    const schema = (block.type === 'data' ? schemas.get(source)?.dataSources : schemas.get(source)?.resources)?.get(type);
    if (!schema) throw new Error(`Provider ${JSON.stringify(source)} has no schema for ${JSON.stringify(type)}.`);
    result.set(block, schema);
  }
  return result;
}

const remoteStateType: TerraformType = {
  kind: 'object', attributes: new Map([
    ['backend', stringType], ['config', dynamicType], ['defaults', dynamicType],
    ['outputs', dynamicType], ['workspace', stringType],
  ]),
};

function unknownResourceValue(block: Block, schema: ProviderBlockSchema | undefined): TerraformValue {
  if (block.body.items.some((item) => item.kind === 'attribute' && (item.name === 'count' || item.name === 'for_each'))) {
    return unknownValue();
  }
  const type = schema?.valueType ?? (block.type === 'data' ? remoteStateType : terraformDataType);
  if (type.kind !== 'object') return unknownValue(type);
  const value = objectValue(new Map([...type.attributes].map(([name, child]) => [name, unknownValue(child)])));
  return schema ? markProviderSensitiveValues(value, schema) : value;
}

function stateGroupValue(resource: StateResourceV4, providerValues: ReadonlyMap<StateInstanceV4, TerraformValue>): TerraformValue {
  const instances = resource.instances.filter((instance) => !instance.deposed).map((instance) => {
    const attributes = instance.attributes;
    let value = providerValues.get(instance);
    if (!value && attributes?.kind === 'object') {
      if (resource.mode === 'managed' && resource.type === 'terraform_data') {
        value = readTerraformDataAttributes(attributes, instance.sensitiveAttributes);
      } else if (resource.mode === 'data' && resource.type === 'terraform_remote_state') {
        value = readTerraformRemoteStateAttributes(attributes, instance.sensitiveAttributes);
      }
    }
    const key = stateInstanceKey(instance);
    return { ...(key ? { key } : {}), value: value ?? unknownValue() };
  });
  if (!instances.length) return unknownValue();
  instances.sort((left, right) => {
    if (left.key?.kind === 'number' && right.key?.kind === 'number') return left.key.value - right.key.value;
    return String(left.key?.value ?? '').localeCompare(String(right.key?.value ?? ''));
  });
  const mode = resource.eachMode === 'list' || resource.eachMode === 'map' ? resource.eachMode
    : instances[0]?.key?.kind === 'number' ? 'list' : instances[0]?.key ? 'map' : undefined;
  return moduleInstanceGroupValue(mode, instances);
}

function stateInstanceKey(instance: StateInstanceV4): InstanceKey | undefined {
  const key = instance.indexKey;
  if (key?.kind === 'string') return { kind: 'string', value: key.value };
  if (key?.kind === 'number' && Number.isSafeInteger(Number(key.raw))) return { kind: 'number', value: Number(key.raw) };
  return undefined;
}
