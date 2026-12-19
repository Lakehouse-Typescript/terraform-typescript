import { parseHclJson, type JsonObject, type JsonValue } from '../hcl/json.js';
import { renderJson, type StateFileV4, type StateInstanceV4, type StateResourceV4 } from './statefile.js';
import { parseTerraformProviderAddress } from '../modules/address.js';
import { dynamicType, isSensitiveMark, type TerraformValue } from '../runtime/value.js';
import { numberToString, type TerraformNumber } from '../runtime/number.js';
import { readTerraformDataAttributes } from './terraform-data.js';
import { readTerraformRemoteStateAttributes } from './terraform-remote-state.js';
import { checkResultsFromState, checkResultsJson } from '../operations/checks.js';

interface ModuleSnapshot {
  readonly address?: string;
  readonly resources: string[];
  readonly children: Map<string, ModuleSnapshot>;
}

type SensitiveTree = true | Map<string, SensitiveTree>;

export interface PlannedResourceValue {
  readonly address: string;
  readonly moduleAddress?: string;
  readonly mode: 'managed' | 'data';
  readonly type: string;
  readonly name: string;
  readonly index?: JsonValue;
  readonly providerName: string;
  readonly schemaVersion: number;
  readonly dependencies: readonly string[];
  readonly value: TerraformValue;
}

export function renderStateJsonOutput(state: StateFileV4, stateValues?: ReadonlyMap<StateInstanceV4, TerraformValue>): string {
  if (state.resources.length === 0 && state.outputs.properties.length === 0) {
    return '{"format_version":"1.0"}';
  }

  return objectJson([
    ['format_version', '"1.0"'],
    ['terraform_version', JSON.stringify(state.terraformVersion)],
    ['values', renderStateValues(state, undefined, undefined, false, stateValues)],
    ...(checkResultsFromState(state).length ? [['checks', JSON.stringify(checkResultsJson(checkResultsFromState(state)))] as const] : []),
  ]);
}

export function renderStateRepresentation(
  state: StateFileV4,
  resources?: ReadonlyMap<string, PlannedResourceValue | null>,
  outputs?: string,
  stateValues?: ReadonlyMap<StateInstanceV4, TerraformValue>,
): string {
  return objectJson([
    ['format_version', '"1.0"'],
    ['values', renderStateValues(state, resources, outputs, false, stateValues)],
    ...(checkResultsFromState(state).length ? [['checks', JSON.stringify(checkResultsJson(checkResultsFromState(state)))] as const] : []),
    ['terraform_version', JSON.stringify(state.terraformVersion)],
  ]);
}

export function renderStateValues(
  state: StateFileV4,
  plannedValues?: ReadonlyMap<string, PlannedResourceValue | null>,
  plannedOutputs?: string | null,
  planView = false,
  stateValues?: ReadonlyMap<StateInstanceV4, TerraformValue>,
): string {
  const modules = new Map<string, ModuleSnapshot>();
  const root: ModuleSnapshot = { resources: [], children: new Map() };
  const renderedAddresses = new Set<string>();
  for (const resource of state.resources) {
    for (const instance of resource.instances) {
      if (instance.deposed && plannedValues) continue;
      const address = stateResourceAddress(state, resource, instance);
      const hasPlannedValue = plannedValues?.has(address) ?? false;
      const plannedValue = plannedValues?.get(address);
      if (hasPlannedValue) renderedAddresses.add(address);
      if (hasPlannedValue && !plannedValue) continue;
      const moduleAddress = plannedValue?.moduleAddress ?? resource.module;
      const module = moduleAddress ? ensureModule(moduleAddress, root, modules) : root;
      module.resources.push(renderResource(state, resource, instance, plannedValue ?? undefined, planView, stateValues?.get(instance)));
    }
  }
  for (const [address, plannedValue] of plannedValues ?? []) {
    if (!plannedValue || renderedAddresses.has(address)) continue;
    const module = plannedValue.moduleAddress ? ensureModule(plannedValue.moduleAddress, root, modules) : root;
    module.resources.push(renderPlannedResource(plannedValue, planView));
  }

  const outputValues = plannedOutputs === null
    ? undefined
    : plannedOutputs === undefined
      ? (state.outputs.properties.length ? renderOutputs(state.outputs) : undefined)
      : plannedOutputs === '{}' ? undefined : plannedOutputs;
  const values = objectJson([
    ...(outputValues ? [['outputs', outputValues] as const] : []),
    ['root_module', renderModule(root)] as const,
  ]);
  return values;
}

export function renderSensitiveValuesJson(attributes: JsonValue | undefined, paths: JsonValue | undefined): string | undefined {
  return sensitiveValues(attributes, paths);
}

function renderOutputs(outputs: JsonObject): string {
  return objectJson(outputs.properties.map(({ key, value }) => {
    if (value.kind !== 'object') return [key, '{}'] as const;
    const fields = new Map(value.properties.map((property) => [property.key, property.value]));
    const rawValue = fields.get('value');
    const rawType = fields.get('type');
    const sensitive = fields.get('sensitive');
    return [key, objectJson([
      ['sensitive', sensitive?.kind === 'boolean' ? String(sensitive.value) : 'false'],
      ...(rawValue ? [['value', rawJson(rawValue)] as const] : []),
      ...(rawType ? [['type', rawJson(rawType)] as const] : []),
    ])] as const;
  }));
}

function ensureModule(address: string, root: ModuleSnapshot, modules: Map<string, ModuleSnapshot>): ModuleSnapshot {
  const components = address.split(/\.module\./);
  let parent = root;
  let prefix = '';
  for (const [index, component] of components.entries()) {
    prefix = index === 0 ? component : `${prefix}.module.${component}`;
    let current = modules.get(prefix);
    if (!current) {
      current = { address: prefix, resources: [], children: new Map() };
      modules.set(prefix, current);
      parent.children.set(prefix, current);
    }
    parent = current;
  }
  return parent;
}

function renderModule(module: ModuleSnapshot): string {
  const resources = [...module.resources].sort((left, right) => left.localeCompare(right));
  const children = [...module.children.values()]
    .sort((left, right) => (left.address ?? '').localeCompare(right.address ?? ''))
    .map(renderModule);
  return objectJson([
    ...(module.address ? [['address', JSON.stringify(module.address)] as const] : []),
    ...(resources.length ? [['resources', arrayJson(resources)] as const] : []),
    ...(children.length ? [['child_modules', arrayJson(children)] as const] : []),
  ]);
}

function renderResource(
  state: StateFileV4,
  resource: StateResourceV4,
  instance: StateResourceV4['instances'][number],
  plannedValue?: PlannedResourceValue,
  planView = false,
  stateValue?: TerraformValue,
): string {
  const providerName = plannedValue?.providerName ?? parseTerraformProviderAddress(resource.provider)?.source;
  if (!providerName) throw new Error(`State provider address ${JSON.stringify(resource.provider)} is invalid.`);
  const attributes = property(instance.raw, 'attributes');
  const value = plannedValue?.value ?? stateValue ?? (attributes?.kind === 'object'
    ? resource.type === 'terraform_data' ? readTerraformDataAttributes(attributes, instance.sensitiveAttributes)
      : resource.mode === 'data' && resource.type === 'terraform_remote_state'
        ? readTerraformRemoteStateAttributes(attributes, instance.sensitiveAttributes) : undefined
    : undefined);
  const renderedAttributes = value ? renderTerraformValueJson(value) : undefined;
  const sensitive = value
    ? resource.type === 'terraform_data' ? renderTerraformDataSensitiveValuesJson(value)
      : renderTerraformSensitiveValuesJson(value, true)
    : sensitiveValues(attributes, instance.sensitiveAttributes);
  const dependencyPrefix = plannedValue?.moduleAddress ?? resource.module;
  const qualifiedDependencyPrefix = dependencyPrefix ? `${dependencyPrefix}.` : undefined;
  const dependencies = (plannedValue?.dependencies ?? instance.dependencies).map((address) => qualifiedDependencyPrefix && address.startsWith(qualifiedDependencyPrefix)
    ? address.slice(qualifiedDependencyPrefix.length)
    : address);
  const identity = identityJson(instance.raw);
  const identitySchemaVersion = property(instance.raw, 'identity_schema_version');
  return objectJson([
    ['address', JSON.stringify(plannedValue?.address ?? stateResourceAddress(state, resource, instance))],
    ['mode', JSON.stringify(plannedValue?.mode ?? resource.mode)],
    ['type', JSON.stringify(plannedValue?.type ?? resource.type)],
    ['name', JSON.stringify(plannedValue?.name ?? resource.name)],
    ...((plannedValue?.index ?? instance.indexKey) ? [['index', rawJson((plannedValue?.index ?? instance.indexKey)!)] as const] : []),
    ['provider_name', JSON.stringify(providerName)],
    ['schema_version', plannedValue?.schemaVersion.toString() ?? instance.schemaVersion.toString()],
    ...(value
      ? (renderedAttributes ? [['values', renderedAttributes] as const] : [])
      : attributes?.kind === 'object' ? [['values', rawJson(attributes)] as const] : []),
    ...(sensitive || attributes?.kind === 'object' ? [['sensitive_values', sensitive ?? '{}'] as const] : []),
    ...(!planView && dependencies.length ? [['depends_on', JSON.stringify(dependencies)] as const] : []),
    ...(instance.status === 'tainted' ? [['tainted', 'true'] as const] : []),
    ...(instance.deposed ? [['deposed_key', JSON.stringify(instance.deposed)] as const] : []),
    ...(identity && identitySchemaVersion ? [['identity_schema_version', rawJson(identitySchemaVersion)] as const] : []),
    ...(identity ? [['identity', identity] as const] : []),
  ]);
}

function renderPlannedResource(value: PlannedResourceValue, planView: boolean): string {
  const renderedAttributes = renderTerraformValueJson(value.value);
  const sensitive = value.type === 'terraform_data' ? renderTerraformDataSensitiveValuesJson(value.value)
    : renderTerraformSensitiveValuesJson(value.value, true);
  const dependencyPrefix = value.moduleAddress ? `${value.moduleAddress}.` : '';
  const dependencies = value.dependencies.map((address) => address.startsWith(dependencyPrefix)
    ? address.slice(dependencyPrefix.length)
    : address);
  return objectJson([
    ['address', JSON.stringify(value.address)],
    ['mode', JSON.stringify(value.mode)],
    ['type', JSON.stringify(value.type)],
    ['name', JSON.stringify(value.name)],
    ...(value.index ? [['index', rawJson(value.index)] as const] : []),
    ['provider_name', JSON.stringify(value.providerName)],
    ['schema_version', String(value.schemaVersion)],
    ...(renderedAttributes && !(planView && renderedAttributes === '{}' && hasUnknownValue(value.value))
      ? [['values', renderedAttributes] as const] : []),
    ['sensitive_values', sensitive ?? '{}'] as const,
    ...(!planView && dependencies.length ? [['depends_on', JSON.stringify(dependencies)] as const] : []),
  ]);
}

export function renderTerraformValueJson(value: TerraformValue): string | undefined {
  if (value.state === 'unknown') return undefined;
  if (value.state === 'null') return 'null';
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    const entries: Array<readonly [string, string]> = [];
    for (const [name, child] of value.value as ReadonlyMap<string, TerraformValue>) {
      const rendered = renderTerraformValueJson(child);
      if (rendered !== undefined) entries.push([name, rendered]);
    }
    return objectJson(entries);
  }
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    return arrayJson((value.value as readonly TerraformValue[]).map((child) => renderTerraformValueJson(child) ?? 'null'));
  }
  if (value.type.kind === 'string') return JSON.stringify(value.value);
  if (value.type.kind === 'bool') return String(value.value);
  if (value.type.kind === 'number') return numberToString(value.value as TerraformNumber);
  return 'null';
}

export function renderTerraformUnknownValuesJson(value: TerraformValue): string {
  return hasUnknownValue(value) ? terraformMaskJson(value, 'unknown') ?? '{}' : '{}';
}

export function renderTerraformSensitiveValuesJson(value: TerraformValue, includeCollections = false): string | undefined {
  return terraformMaskJson(value, 'sensitive', includeCollections);
}

export function renderTerraformDataUnknownValuesJson(value: TerraformValue): string {
  return renderTerraformUnknownValuesJson(terraformDataMaskValue(value, 'unknown'));
}

export function renderTerraformDataSensitiveValuesJson(value: TerraformValue): string | undefined {
  return renderTerraformSensitiveValuesJson(terraformDataMaskValue(value, 'sensitive'), true);
}

function terraformDataMaskValue(value: TerraformValue, mask: 'unknown' | 'sensitive'): TerraformValue {
  if (value.state !== 'known' || value.type.kind !== 'object') return value;
  const fields = new Map(value.value as ReadonlyMap<string, TerraformValue>);
  const maskDynamic = (child: TerraformValue): TerraformValue => {
    if (child.state !== 'unknown') return child;
    if (mask === 'unknown') return { ...child, type: dynamicType };
    if (child.type.kind === 'object' || child.type.kind === 'map') return { ...child, state: 'known', value: new Map() };
    if (child.type.kind === 'tuple' || child.type.kind === 'list' || child.type.kind === 'set') {
      return { ...child, state: 'known', value: [] };
    }
    return child;
  };
  for (const name of ['input', 'output', 'triggers_replace']) {
    const child = fields.get(name);
    if (child) fields.set(name, maskDynamic(child));
  }
  const store = fields.get('store');
  if (store?.state === 'known' && store.type.kind === 'object') {
    if (mask === 'unknown' && !hasUnknownValue(value)) {
      fields.delete('store');
      return { ...value, value: fields };
    }
    const attributes = new Map(store.value as ReadonlyMap<string, TerraformValue>);
    for (const name of ['output', 'sensitive_output']) {
      const child = attributes.get(name);
      if (child) attributes.set(name, maskDynamic(child));
    }
    fields.set('store', { ...store, value: attributes });
  }
  return { ...value, value: fields };
}

function hasUnknownValue(value: TerraformValue): boolean {
  if (value.state === 'unknown') return true;
  if (value.state !== 'known') return false;
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    return [...(value.value as ReadonlyMap<string, TerraformValue>).values()].some(hasUnknownValue);
  }
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    return (value.value as readonly TerraformValue[]).some(hasUnknownValue);
  }
  return false;
}

function terraformMaskJson(value: TerraformValue, mask: 'unknown' | 'sensitive', includeCollections = false): string | undefined {
  if (mask === 'sensitive' && isSensitiveMark(value)) return 'true';
  if (mask === 'sensitive' && includeCollections && value.state === 'unknown') {
    if (value.type.kind === 'object' || value.type.kind === 'map') return '{}';
    if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') return '[]';
  }
  if (mask === 'unknown' && value.state === 'unknown') {
    if (value.type.kind !== 'object') return 'true';
    return objectJson([...value.type.attributes].map(([name, type]) => [
      name,
      terraformMaskJson({ type, state: 'unknown', sensitive: false }, 'unknown') ?? 'false',
    ] as const));
  }
  if (value.state === 'null' || value.state === 'unknown') return mask === 'unknown' ? 'false' : undefined;
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    const properties: Array<readonly [string, string]> = [];
    for (const [name, child] of value.value as ReadonlyMap<string, TerraformValue>) {
      const rendered = terraformMaskJson(child, mask, includeCollections);
      if (rendered !== undefined && (mask !== 'unknown' || rendered !== 'false')) properties.push([name, rendered]);
    }
    if (mask === 'sensitive' && properties.length === 0 && !includeCollections) return undefined;
    return objectJson(properties);
  }
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    const items = (value.value as readonly TerraformValue[]).map((child) => terraformMaskJson(child, mask, includeCollections) ?? 'false');
    if (mask === 'sensitive' && items.every((item) => item === 'false') && !includeCollections) return undefined;
    return arrayJson(items);
  }
  if (mask === 'unknown') return 'false';
  return undefined;
}

function stateResourceAddress(
  state: StateFileV4,
  resource: StateResourceV4,
  instance: StateResourceV4['instances'][number],
): string {
  const modulePrefix = resource.module ? `${resource.module}.` : '';
  const modePrefix = resource.mode === 'data' ? 'data.' : resource.mode === 'ephemeral' ? 'ephemeral.' : '';
  const base = `${modulePrefix}${modePrefix}${resource.type}.${resource.name}`;
  if (!instance.indexKey) return base;
  if (instance.indexKey.kind === 'string') return `${base}[${JSON.stringify(instance.indexKey.value)}]`;
  if (instance.indexKey.kind === 'number') return `${base}[${instance.indexKey.raw}]`;
  return base;
}

function sensitiveValues(attributes: JsonValue | undefined, paths: JsonValue | undefined): string | undefined {
  if (attributes?.kind !== 'object' || paths?.kind !== 'array' || paths.items.length === 0) return undefined;
  let tree: SensitiveTree = new Map();
  for (const path of paths.items) {
    if (path.kind !== 'array') continue;
    const keys: string[] = [];
    let current: JsonValue | undefined = attributes;
    let valid = true;
    for (const step of path.items) {
      if (step.kind !== 'object') { valid = false; break; }
      const type = property(step, 'type');
      const value = property(step, 'value');
      if (type?.kind !== 'string' || !value) { valid = false; break; }
      if (type.value === 'get_attr' && value.kind === 'string') {
        keys.push(value.value);
        current = current?.kind === 'object' ? property(current, value.value) : undefined;
      } else if (type.value === 'index') {
        const key = value.kind === 'object' && property(value, 'type') ? property(value, 'value') ?? value : value;
        if (current?.kind === 'array') {
          if (key.kind !== 'number' || !/^\d+$/.test(key.raw)) break;
          const index = Number(key.raw);
          if (!Number.isSafeInteger(index) || index >= current.items.length
            || current.items.some((item, position) => position !== index && item.kind === 'number' && item.raw === key.raw)) break;
          keys.push(key.raw);
          current = current.items[index];
        } else if (key.kind === 'string') {
          keys.push(key.value);
          current = current?.kind === 'object' ? property(current, key.value) : undefined;
        } else { valid = false; break; }
      } else { valid = false; break; }
    }
    if (valid) tree = addSensitivePath(tree, keys);
  }
  const mask = sensitiveMask(attributes, tree);
  return mask === undefined ? undefined : mask;
}

function addSensitivePath(tree: SensitiveTree, keys: readonly string[]): SensitiveTree {
  if (tree === true || keys.length === 0) return true;
  const result = new Map(tree);
  const key = keys[0]!;
  result.set(key, addSensitivePath(result.get(key) ?? new Map(), keys.slice(1)));
  return result;
}

function sensitiveMask(value: JsonValue, tree: SensitiveTree): string | undefined {
  if (tree === true) return 'true';
  if (value.kind === 'object') {
    const properties: Array<readonly [string, string]> = [];
    for (const propertyValue of value.properties) {
      const childTree = tree.get(propertyValue.key);
      if (!childTree) continue;
      const child = sensitiveMask(propertyValue.value, childTree);
      if (child !== undefined) properties.push([propertyValue.key, child]);
    }
    return properties.length ? objectJson(properties) : undefined;
  }
  if (value.kind === 'array') {
    const values = value.items.map((item, index) => sensitiveMask(item, tree.get(String(index)) ?? new Map()) ?? 'false');
    return values.some((item) => item !== 'false') ? arrayJson(values) : undefined;
  }
  return undefined;
}

function identityJson(instance: StateResourceV4['instances'][number]['raw']): string | undefined {
  const identity = property(instance, 'identity');
  if (!identity) return undefined;
  if (identity.kind === 'object') return rawJson(identity);
  if (identity.kind !== 'string') return undefined;
  const decoded = parseHclJson(identity.value, '<state identity>');
  return decoded.value && decoded.diagnostics.length === 0 ? rawJson(decoded.value) : undefined;
}

function property(value: JsonObject, name: string): JsonValue | undefined {
  return value.properties.find((entry) => entry.key === name)?.value;
}

function rawJson(value: JsonValue): string {
  return renderJson(value, 0);
}

function objectJson(properties: readonly (readonly [string, string])[]): string {
  return `{${properties.map(([key, value]) => `${JSON.stringify(key)}:${value}`).join(',')}}`;
}

function arrayJson(values: readonly string[]): string {
  return `[${values.join(',')}]`;
}
