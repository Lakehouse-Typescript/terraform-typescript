import { TERRAFORM_CORE_VERSION } from '../version.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Diagnostic } from '../hcl/diagnostic.js';
import {
  parseHclJson,
  type JsonArray,
  type JsonObject,
  type JsonObjectProperty,
  type JsonValue,
} from '../hcl/json.js';

export interface StateInstanceV4 {
  readonly indexKey?: JsonValue;
  readonly status?: string;
  readonly deposed?: string;
  readonly createBeforeDestroy?: boolean;
  readonly schemaVersion: bigint;
  readonly attributes?: JsonValue;
  readonly sensitiveAttributes?: JsonValue;
  readonly dependencies: readonly string[];
  readonly raw: JsonObject;
}

export interface StateResourceV4 {
  readonly module?: string;
  readonly mode: string;
  readonly type: string;
  readonly name: string;
  readonly eachMode?: string;
  readonly provider: string;
  readonly instances: readonly StateInstanceV4[];
  readonly raw: JsonObject;
}

export interface StateFileV4 {
  readonly version: 4;
  readonly terraformVersion: string;
  readonly serial: bigint;
  readonly lineage: string;
  readonly outputs: JsonObject;
  readonly resources: readonly StateResourceV4[];
  readonly document: JsonObject;
}

export interface StateReadResult {
  readonly state?: StateFileV4;
  readonly source: string;
  readonly found: boolean;
  readonly diagnostics: readonly Diagnostic[];
}

export function advanceStateSerial(state: StateFileV4): string {
  const range = state.document.range;
  let document = replaceProperty(state.document, 'serial', { kind: 'number', raw: (state.serial + 1n).toString(), range }, range);
  if (!state.lineage) document = replaceProperty(document, 'lineage', { kind: 'string', value: randomUUID(), range }, range);
  return renderJson(document);
}

export function stateWithMetadata(state: StateFileV4, serial: bigint, lineage: string): string {
  const range = state.document.range;
  const document = replaceProperty(state.document, 'serial', { kind: 'number', raw: serial.toString(), range }, range);
  return renderJson(replaceProperty(document, 'lineage', { kind: 'string', value: lineage, range }, range));
}

export async function readStateFile(filename: string): Promise<StateReadResult> {
  let source: string;
  try {
    source = await readFile(filename, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) {
      const emptySource = emptyStateSource();
      const empty = parseStateFile(emptySource);
      return { ...(empty.state ? { state: empty.state } : {}), source: emptySource, found: false, diagnostics: empty.diagnostics };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      source: '',
      found: false,
      diagnostics: [{ severity: 'error', summary: `Unable to read state file: ${detail}` }],
    };
  }
  const parsed = parseStateFile(source, filename);
  return { ...(parsed.state ? { state: parsed.state } : {}), source, found: true, diagnostics: parsed.diagnostics };
}

export function parseStateFile(source: string, filename = 'terraform.tfstate'): {
  readonly state?: StateFileV4;
  readonly diagnostics: readonly Diagnostic[];
} {
  const parsed = parseHclJson(source, filename);
  if (parsed.diagnostics.length > 0) return { diagnostics: parsed.diagnostics };
  if (!parsed.value || parsed.value.kind !== 'object') {
    return { diagnostics: [{ severity: 'error', summary: 'Terraform state must be a JSON object.' }] };
  }
  const root = parsed.value;
  const diagnostics: Diagnostic[] = [];
  const version = getProperty(root, 'version');
  const terraformVersion = getProperty(root, 'terraform_version');
  const serial = getProperty(root, 'serial');
  const lineage = getProperty(root, 'lineage');
  const outputs = getProperty(root, 'outputs');
  const resources = getProperty(root, 'resources');

  if (version?.kind !== 'number' || version.raw !== '4') {
    diagnostics.push({
      severity: 'error',
      summary: `State format version ${version?.kind === 'number' ? version.raw : 'unknown'} is not supported.`,
      detail: 'This state reader currently supports Terraform state format version 4.',
      range: version?.range ?? root.range,
    });
  }
  if (terraformVersion?.kind !== 'string') diagnostics.push({ severity: 'error', summary: 'State is missing its Terraform version.', range: root.range });
  if (serial?.kind !== 'number' || !/^\d+$/.test(serial.raw)) diagnostics.push({ severity: 'error', summary: 'State serial must be a non-negative integer.', range: serial?.range ?? root.range });
  if (lineage?.kind !== 'string') diagnostics.push({ severity: 'error', summary: 'State lineage must be a string.', range: lineage?.range ?? root.range });
  if (outputs?.kind !== 'object') diagnostics.push({ severity: 'error', summary: 'State outputs must be a JSON object.', range: outputs?.range ?? root.range });
  if (resources && resources.kind !== 'array') diagnostics.push({ severity: 'error', summary: 'State resources must be a JSON array.', range: resources.range });

  for (const required of ['version', 'terraform_version', 'serial', 'lineage', 'outputs', 'resources']) {
    const count = root.properties.filter((property) => property.key === required).length;
    if (count > 1) diagnostics.push({ severity: 'error', summary: `State defines ${JSON.stringify(required)} more than once.`, range: root.range });
  }
  if (diagnostics.length > 0 || terraformVersion?.kind !== 'string' || serial?.kind !== 'number'
    || lineage?.kind !== 'string' || outputs?.kind !== 'object') {
    return { diagnostics };
  }

  const stateResources: StateResourceV4[] = [];
  if (resources?.kind === 'array') {
    for (const [index, value] of resources.items.entries()) {
      const resource = parseResource(value, index, diagnostics);
      if (resource) stateResources.push(resource);
    }
  }
  if (diagnostics.length > 0) return { diagnostics };
  return {
    state: {
      version: 4,
      terraformVersion: terraformVersion.value,
      serial: BigInt(serial.raw),
      lineage: lineage.value,
      outputs,
      resources: stateResources,
      document: root,
    },
    diagnostics,
  };
}

export function stateResourceAddress(resource: StateResourceV4, instance?: StateInstanceV4): string {
  const module = resource.module ? `${resource.module}.` : '';
  const modePrefix = resource.mode === 'data' ? 'data.' : resource.mode === 'ephemeral' ? 'ephemeral.' : '';
  const base = `${module}${modePrefix}${resource.type}.${resource.name}`;
  if (!instance?.indexKey) return base;
  if (instance.indexKey.kind === 'string') return `${base}[${JSON.stringify(instance.indexKey.value)}]`;
  if (instance.indexKey.kind === 'number') return `${base}[${instance.indexKey.raw}]`;
  return base;
}

export function stateInstances(state: StateFileV4): readonly {
  readonly address: string;
  readonly resource: StateResourceV4;
  readonly instance: StateInstanceV4;
}[] {
  const result: Array<{ address: string; resource: StateResourceV4; instance: StateInstanceV4 }> = [];
  for (const resource of state.resources) {
    for (const instance of resource.instances) {
      result.push({ address: stateResourceAddress(resource, instance), resource, instance });
    }
  }
  return result.sort((left, right) => left.address.localeCompare(right.address));
}

export function updateStateInstanceStatus(
  state: StateFileV4,
  address: string,
  status: string,
): string {
  const target = stateInstances(state).find((entry) => entry.address === address && entry.instance.deposed === undefined);
  if (!target) throw new Error(`State instance ${address} is unavailable.`);
  const resources = getProperty(state.document, 'resources');
  if (resources?.kind !== 'array') throw new Error('State resources must be an array.');
  const range = state.document.range;
  const updatedInstance = status === 'ready'
    ? {
      ...target.instance.raw,
      properties: target.instance.raw.properties.filter((property) => property.key !== 'status'),
    }
    : replaceProperty(
      target.instance.raw,
      'status',
      { kind: 'string', value: status, range },
      range,
    );
  const updatedResource = replaceProperty(
    target.resource.raw,
    'instances',
    {
      kind: 'array',
      items: resourcesForResource(target.resource.raw, resources.items).map((instance) =>
        instance === target.instance.raw ? updatedInstance : instance),
      range,
    },
    range,
  );
  const updatedResources = resources.items.map((resource) =>
    resource === target.resource.raw ? updatedResource : resource);
  const withResources = replaceProperty(
    state.document,
    'resources',
    { kind: 'array', items: updatedResources, range },
    range,
  );
  const withSerial = replaceProperty(withResources, 'serial', {
    kind: 'number',
    raw: `${state.serial + 1n}`,
    range,
  }, range);
  const withLineage = state.lineage
    ? withSerial
    : replaceProperty(withSerial, 'lineage', { kind: 'string', value: randomUUID(), range }, range);
  return renderJson(withLineage);
}

export function updateStateResourceProvider(
  state: StateFileV4,
  module: string | undefined,
  type: string,
  name: string,
  provider: string,
): string {
  const target = state.resources.find((resource) => resource.mode === 'managed'
    && resource.module === module && resource.type === type && resource.name === name);
  if (!target) throw new Error('The resource provider binding is unavailable.');
  if (target.provider === provider) return renderJson(state.document);
  const range = state.document.range;
  const resource = replaceProperty(target.raw, 'provider', { kind: 'string', value: provider, range }, range);
  const resources = getProperty(state.document, 'resources');
  if (resources?.kind !== 'array') throw new Error('State resources must be an array.');
  const root = replaceProperty(state.document, 'resources', {
    kind: 'array', items: resources.items.map((item) => item === target.raw ? resource : item), range,
  }, range);
  const serial = replaceProperty(root, 'serial', { kind: 'number', raw: (state.serial + 1n).toString(), range }, range);
  return renderJson(state.lineage ? serial
    : replaceProperty(serial, 'lineage', { kind: 'string', value: randomUUID(), range }, range));
}

export function clearStateDependencies(state: StateFileV4, matches: (address: string) => boolean): string {
  const range = state.document.range;
  const resources = state.resources.map((resource) => {
    const instances = resource.instances.map((instance) => {
      if (instance.deposed !== undefined || !instance.dependencies.some(matches)) return instance.raw;
      return { ...instance.raw, properties: instance.raw.properties.filter((property) => property.key !== 'dependencies') };
    });
    return replaceProperty(resource.raw, 'instances', { kind: 'array', items: instances, range }, range);
  });
  return renderJson(replaceProperty(state.document, 'resources', { kind: 'array', items: resources, range }, range));
}

function resourcesForResource(resource: JsonObject, entries: readonly JsonValue[]): readonly JsonValue[] {
  const matched = entries.find((entry) => entry === resource);
  if (matched?.kind !== 'object') throw new Error('State resource is unavailable.');
  const instances = getProperty(matched, 'instances');
  if (instances?.kind !== 'array') throw new Error('State resource instances must be an array.');
  return instances.items;
}

export function renderJson(value: JsonValue, indentation = 2, depth = 0): string {
  const space = ' '.repeat(indentation * depth);
  const childSpace = ' '.repeat(indentation * (depth + 1));
  switch (value.kind) {
    case 'string': return JSON.stringify(value.value);
    case 'number': return value.raw;
    case 'boolean': return String(value.value);
    case 'null': return 'null';
    case 'array': {
      if (value.items.length === 0) return '[]';
      const items = value.items.map((item) => `${childSpace}${renderJson(item, indentation, depth + 1)}`);
      return `[\n${items.join(',\n')}\n${space}]`;
    }
    case 'object': {
      if (value.properties.length === 0) return '{}';
      const entries = value.properties.map((property) =>
        `${childSpace}${JSON.stringify(property.key)}: ${renderJson(property.value, indentation, depth + 1)}`,
      );
      return `{\n${entries.join(',\n')}\n${space}}`;
    }
  }
}

export function emptyStateSource(lineage = ''): string {
  return JSON.stringify({
    version: 4,
    terraform_version: TERRAFORM_CORE_VERSION,
    serial: 0,
    lineage,
    outputs: {},
    resources: [],
  });
}

function parseResource(value: JsonValue, index: number, diagnostics: Diagnostic[]): StateResourceV4 | undefined {
  if (value.kind !== 'object') {
    diagnostics.push({ severity: 'error', summary: `State resource ${index} must be a JSON object.`, range: value.range });
    return undefined;
  }
  const mode = getProperty(value, 'mode');
  const type = getProperty(value, 'type');
  const name = getProperty(value, 'name');
  const provider = getProperty(value, 'provider');
  const instances = getProperty(value, 'instances');
  if (mode?.kind !== 'string' || type?.kind !== 'string' || name?.kind !== 'string' || provider?.kind !== 'string') {
    diagnostics.push({ severity: 'error', summary: `State resource ${index} is missing a string mode, type, name, or provider.`, range: value.range });
    return undefined;
  }
  if (instances && instances.kind !== 'array') {
    diagnostics.push({ severity: 'error', summary: `Instances for state resource ${JSON.stringify(type.value)}.${JSON.stringify(name.value)} must be an array.`, range: instances.range });
    return undefined;
  }
  const parsedInstances: StateInstanceV4[] = [];
  for (const [instanceIndex, instance] of (instances?.kind === 'array' ? instances.items : []).entries()) {
    const parsed = parseInstance(instance, type.value, name.value, instanceIndex, diagnostics);
    if (parsed) parsedInstances.push(parsed);
  }
  const module = getProperty(value, 'module');
  const eachMode = getProperty(value, 'each');
  return {
    ...(module?.kind === 'string' ? { module: module.value } : {}),
    mode: mode.value,
    type: type.value,
    name: name.value,
    ...(eachMode?.kind === 'string' ? { eachMode: eachMode.value } : {}),
    provider: provider.value,
    instances: parsedInstances,
    raw: value,
  };
}

function parseInstance(
  value: JsonValue,
  type: string,
  name: string,
  index: number,
  diagnostics: Diagnostic[],
): StateInstanceV4 | undefined {
  if (value.kind !== 'object') {
    diagnostics.push({ severity: 'error', summary: `Instance ${index} of ${JSON.stringify(type)}.${JSON.stringify(name)} must be a JSON object.`, range: value.range });
    return undefined;
  }
  const schemaVersion = getProperty(value, 'schema_version');
  if (schemaVersion?.kind !== 'number' || !/^\d+$/.test(schemaVersion.raw)) {
    diagnostics.push({ severity: 'error', summary: `Instance ${index} of ${JSON.stringify(type)}.${JSON.stringify(name)} has an invalid schema version.`, range: schemaVersion?.range ?? value.range });
    return undefined;
  }
  const indexKey = getProperty(value, 'index_key');
  const status = getProperty(value, 'status');
  const deposed = getProperty(value, 'deposed');
  const createBeforeDestroy = getProperty(value, 'create_before_destroy');
  const attributes = getProperty(value, 'attributes');
  const sensitiveAttributes = getProperty(value, 'sensitive_attributes');
  const dependencies = getProperty(value, 'dependencies');
  const dependencyAddresses = dependencies?.kind === 'array'
    ? dependencies.items.flatMap((item) => item.kind === 'string' ? [item.value] : [])
    : [];
  return {
    ...(indexKey === undefined ? {} : { indexKey }),
    ...(status?.kind === 'string' ? { status: status.value } : {}),
    ...(deposed?.kind === 'string' ? { deposed: deposed.value } : {}),
    ...(createBeforeDestroy?.kind === 'boolean' ? { createBeforeDestroy: createBeforeDestroy.value } : {}),
    schemaVersion: BigInt(schemaVersion.raw),
    ...(attributes === undefined ? {} : { attributes }),
    ...(sensitiveAttributes === undefined ? {} : { sensitiveAttributes }),
    dependencies: dependencyAddresses,
    raw: value,
  };
}

function getProperty(object: JsonObject, name: string): JsonValue | undefined {
  return object.properties.find((property) => property.key === name)?.value;
}

function replaceProperty(object: JsonObject, name: string, value: JsonValue, range: JsonObject['range']): JsonObject {
  const properties = object.properties.filter((property) => property.key !== name);
  properties.push({ key: name, value, range });
  return { ...object, properties, range };
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
