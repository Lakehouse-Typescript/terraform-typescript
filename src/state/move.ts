import { randomUUID } from 'node:crypto';
import type { JsonObject, JsonValue } from '../hcl/json.js';
import { parseTerraformModuleAddress, parseTerraformProviderAddress } from '../modules/address.js';
import { renderJson, stateInstances, type StateFileV4, type StateInstanceV4, type StateResourceV4 } from './statefile.js';

export interface StateMoveResult {
  readonly source: string;
  readonly moves: readonly { readonly from: string; readonly to: string }[];
}

interface StateAddress {
  readonly module?: string;
  readonly mode: 'managed' | 'data';
  readonly type: string;
  readonly name: string;
  readonly indexKey?: { readonly kind: 'number' | 'string'; readonly value: number | string; readonly json: JsonValue };
}

export interface StateAddressDetails {
  readonly module?: string;
  readonly mode: 'managed' | 'data';
  readonly type: string;
  readonly name: string;
  readonly indexKey?: { readonly kind: 'number' | 'string'; readonly value: number | string };
}

interface MutableResource {
  readonly resource: StateResourceV4;
  readonly instances: readonly JsonObject[];
  readonly raw: JsonObject;
}

export function moveStateAddress(
  state: StateFileV4,
  sourceAddress: string,
  destinationAddress: string,
  options: { readonly allowProviderRebinding?: boolean; readonly allowMixedInstanceModes?: boolean; readonly sourceInstanceOnly?: boolean } = {},
): StateMoveResult {
  const source = parseStateAddress(sourceAddress);
  const destination = parseStateAddress(destinationAddress);
  if (source.mode !== destination.mode) throw new Error('Source and destination must have the same resource mode.');
  if (source.type !== destination.type) throw new Error('Source and destination resources must use the same resource type.');
  if (sourceAddress === destinationAddress) throw new Error('Source and destination addresses must be different.');

  const entries = stateInstances(state);
  const sourceBase = addressBase(source);
  const selected = entries.filter((entry) => source.indexKey || options.sourceInstanceOnly
    ? entry.address === sourceAddress
    : addressBase(parseStateAddress(entry.address)) === sourceBase);
  if (selected.length === 0) throw new Error(`No resource instances match source address ${JSON.stringify(sourceAddress)}.`);
  if (new Set(selected.map((entry) => entry.resource)).size !== 1) {
    throw new Error(`Source address ${JSON.stringify(sourceAddress)} matches more than one state resource. Select a specific instance.`);
  }

  const sourceResource = selected[0]!.resource;
  const instanceGroups = groupStateInstances(selected);
  const sourceWholeResource = !options.sourceInstanceOnly && source.indexKey === undefined
    && (instanceGroups.size > 1 || sourceResource.eachMode !== undefined || selected.some((entry) => entry.instance.indexKey !== undefined));
  const selectedInstances = new Set(selected.map((entry) => entry.instance));
  const moves = [...instanceGroups].map(([from, instances]) => {
    const destinationKey = destination.indexKey
      ?? (sourceWholeResource ? stateIndexKey(instances[0]!.indexKey) : undefined);
    const to = addressForInstance(destination, destinationKey);
    return { from, to, instances, destinationKey };
  });
  if (new Set(moves.map((move) => move.to)).size !== moves.length) {
    throw new Error('The destination address maps multiple source instances to the same instance.');
  }
  for (const move of moves) {
    if (entries.some((entry) => entry.address === move.to && !selectedInstances.has(entry.instance))) {
      throw new Error(`Destination address ${JSON.stringify(move.to)} is already present in state.`);
    }
  }

  const sourceProviderAddress = parseTerraformProviderAddress(sourceResource.provider);
  if (!options.allowProviderRebinding && sourceResource.module !== destination.module && sourceProviderAddress?.moduleAddress) {
    throw new Error('Moving this resource to a different module requires resolving the destination module provider configuration.');
  }

  const range = state.document.range;
  const groups: MutableResource[] = [];
  for (const resource of state.resources) {
    const removed = selected.filter((entry) => entry.resource === resource).map((entry) => entry.instance);
    if (removed.length === 0) {
      groups.push({ resource, instances: resource.instances.map((instance) => instance.raw), raw: resource.raw });
      continue;
    }
    const remaining = resource.instances.filter((instance) => !removed.includes(instance));
    if (remaining.length > 0) {
      const raw = replaceJsonProperty(resource.raw, 'instances', {
        kind: 'array',
        items: remaining.map((instance) => instance.raw),
        range: resource.raw.range,
      });
      groups.push({ resource, instances: remaining.map((instance) => instance.raw), raw });
    }
  }

  const byDestination = new Map<string, typeof moves>();
  for (const move of moves) {
    const key = resourceGroupKey(destination);
    const group = byDestination.get(key) ?? [];
    group.push(move);
    byDestination.set(key, group);
  }
  for (const destinationMoves of byDestination.values()) {
    const destinationResource = groups.find((group) => resourceGroupKey(resourceAddressFromState(group.resource)) === resourceGroupKey(destination));
    const movedInstances = destinationMoves.flatMap((move) =>
      move.instances.map((instance) => moveInstance(instance, move.destinationKey)));
    const targetMode = targetEachMode(
      destination,
      sourceWholeResource ? sourceResource.eachMode : undefined,
      destinationMoves.map((move) => move.destinationKey),
    );
    if (destinationResource) {
      if (!options.allowProviderRebinding && destinationResource.resource.provider !== sourceResource.provider) {
        throw new Error(`Destination resource ${JSON.stringify(addressBase(destination))} uses a different provider configuration.`);
      }
      if (destinationResource.resource.eachMode && targetMode && destinationResource.resource.eachMode !== targetMode) {
        throw new Error(`Destination resource ${JSON.stringify(addressBase(destination))} uses a different instance mode.`);
      }
      const mixedInstanceModes = options.allowMixedInstanceModes && destinationMoves.some((move) => !move.destinationKey)
        && destinationResource.instances.some((instance) => jsonProperty(instance, 'index_key') !== undefined);
      if (!options.allowMixedInstanceModes && destinationResource.resource.eachMode && destinationMoves.some((move) => !move.destinationKey)) {
        throw new Error(`Destination resource ${JSON.stringify(addressBase(destination))} requires an instance key.`);
      }
      if (!destinationResource.resource.eachMode && targetMode
        && destinationResource.instances.some((instance) => jsonProperty(instance, 'index_key') === undefined)) {
        throw new Error(`Destination resource ${JSON.stringify(addressBase(destination))} already has a single unkeyed instance.`);
      }
      const nextInstances = [...destinationResource.instances, ...movedInstances];
      const eachMode = mixedInstanceModes ? undefined : destinationResource.resource.eachMode ?? targetMode;
      const raw = updateResourceGroup(destinationResource.raw, destination, nextInstances, eachMode, range);
      const index = groups.indexOf(destinationResource);
      groups[index] = { ...destinationResource, instances: nextInstances, raw };
      continue;
    }
    const raw = updateResourceGroup(sourceResource.raw, destination, movedInstances, targetMode, range);
    groups.push({ resource: sourceResource, instances: movedInstances, raw });
  }

  let document = replaceJsonProperty(state.document, 'resources', {
    kind: 'array',
    items: groups.map((group) => group.raw),
    range,
  });
  document = replaceJsonProperty(document, 'serial', { kind: 'number', raw: (state.serial + 1n).toString(), range });
  if (!state.lineage) document = replaceJsonProperty(document, 'lineage', { kind: 'string', value: randomUUID(), range });
  return {
    source: renderJson(document),
    moves: moves.map(({ from, to }) => ({ from, to })),
  };
}

export function moveStateAddressWithTransform(
  state: StateFileV4,
  sourceAddress: string,
  destinationAddress: string,
  targetProviderAddress: string,
  transformInstance: (instance: StateInstanceV4) => JsonObject,
  options: { readonly sourceInstanceOnly?: boolean } = {},
): StateMoveResult {
  const source = parseStateAddress(sourceAddress);
  const destination = parseStateAddress(destinationAddress);
  if (source.mode !== 'managed' || destination.mode !== 'managed') {
    throw new Error('Provider state migrations can move only managed resources.');
  }
  if (source.type === destination.type) {
    throw new Error('Provider state migrations require different source and destination resource types.');
  }
  if (sourceAddress === destinationAddress) throw new Error('Source and destination addresses must be different.');

  const entries = stateInstances(state);
  const sourceBase = addressBase(source);
  const selected = entries.filter((entry) => source.indexKey || options.sourceInstanceOnly
    ? entry.address === sourceAddress
    : addressBase(parseStateAddress(entry.address)) === sourceBase);
  if (selected.length === 0) throw new Error(`No resource instances match source address ${JSON.stringify(sourceAddress)}.`);
  if (new Set(selected.map((entry) => entry.resource)).size !== 1) {
    throw new Error(`Source address ${JSON.stringify(sourceAddress)} matches more than one state resource. Select a specific instance.`);
  }

  const sourceResource = selected[0]!.resource;
  const instanceGroups = groupStateInstances(selected);
  const sourceWholeResource = !options.sourceInstanceOnly && source.indexKey === undefined
    && (instanceGroups.size > 1 || sourceResource.eachMode !== undefined || selected.some((entry) => entry.instance.indexKey !== undefined));
  const selectedInstances = new Set(selected.map((entry) => entry.instance));
  const moves = [...instanceGroups].map(([from, instances]) => {
    const destinationKey = destination.indexKey
      ?? (sourceWholeResource ? stateIndexKey(instances[0]!.indexKey) : undefined);
    const to = addressForInstance(destination, destinationKey);
    return {
      from,
      to,
      destinationKey,
      raw: instances.map((instance) => withIndexKey(
        instance.deposed !== undefined ? instance.raw : transformInstance(instance), destinationKey?.json, state.document.range,
      )),
    };
  });
  if (new Set(moves.map((move) => move.to)).size !== moves.length) {
    throw new Error('The destination address maps multiple source instances to the same instance.');
  }
  for (const move of moves) {
    if (entries.some((entry) => entry.address === move.to && !selectedInstances.has(entry.instance))) {
      throw new Error(`Destination address ${JSON.stringify(move.to)} is already present in state.`);
    }
  }

  const range = state.document.range;
  const groups: MutableResource[] = [];
  for (const resource of state.resources) {
    const removed = selected.filter((entry) => entry.resource === resource).map((entry) => entry.instance);
    if (removed.length === 0) {
      groups.push({ resource, instances: resource.instances.map((instance) => instance.raw), raw: resource.raw });
      continue;
    }
    const remaining = resource.instances.filter((instance) => !removed.includes(instance));
    if (remaining.length > 0) {
      const raw = replaceJsonProperty(resource.raw, 'instances', {
        kind: 'array',
        items: remaining.map((instance) => instance.raw),
        range: resource.raw.range,
      });
      groups.push({ resource, instances: remaining.map((instance) => instance.raw), raw });
    }
  }

  const targetGroup = groups.find((group) => resourceGroupKey(resourceAddressFromState(group.resource)) === resourceGroupKey(destination));
  const movedInstances = moves.flatMap((move) => move.raw);
  const targetMode = targetEachMode(
    destination,
    sourceWholeResource ? sourceResource.eachMode : undefined,
    moves.map((move) => move.destinationKey),
  );
  if (targetGroup) {
    if (targetGroup.resource.provider !== targetProviderAddress) {
      throw new Error(`Destination resource ${JSON.stringify(addressBase(destination))} uses a different provider configuration.`);
    }
    if (targetGroup.resource.eachMode && targetMode && targetGroup.resource.eachMode !== targetMode) {
      throw new Error(`Destination resource ${JSON.stringify(addressBase(destination))} uses a different instance mode.`);
    }
    if (targetGroup.resource.eachMode && moves.some((move) => !move.destinationKey)) {
      throw new Error(`Destination resource ${JSON.stringify(addressBase(destination))} requires an instance key.`);
    }
    if (!targetGroup.resource.eachMode && targetMode
      && targetGroup.instances.some((instance) => jsonProperty(instance, 'index_key') === undefined)) {
      throw new Error(`Destination resource ${JSON.stringify(addressBase(destination))} already has a single unkeyed instance.`);
    }
    const nextInstances = [...targetGroup.instances, ...movedInstances];
    const eachMode = targetGroup.resource.eachMode ?? targetMode;
    const raw = updateResourceGroup(targetGroup.raw, destination, nextInstances, eachMode, range, targetProviderAddress);
    groups[groups.indexOf(targetGroup)] = { ...targetGroup, instances: nextInstances, raw };
  } else {
    const raw = updateResourceGroup(sourceResource.raw, destination, movedInstances, targetMode, range, targetProviderAddress);
    groups.push({ resource: sourceResource, instances: movedInstances, raw });
  }

  let document = replaceJsonProperty(state.document, 'resources', {
    kind: 'array',
    items: groups.map((group) => group.raw),
    range,
  });
  document = replaceJsonProperty(document, 'serial', { kind: 'number', raw: (state.serial + 1n).toString(), range });
  if (!state.lineage) document = replaceJsonProperty(document, 'lineage', { kind: 'string', value: randomUUID(), range });
  return {
    source: renderJson(document),
    moves: moves.map(({ from, to }) => ({ from, to })),
  };
}

export function stateAddressDetails(address: string): StateAddressDetails {
  const { module, mode, type, name, indexKey } = parseStateAddress(address);
  return {
    ...(module ? { module } : {}),
    mode,
    type,
    name,
    ...(indexKey ? { indexKey: { kind: indexKey.kind, value: indexKey.value } } : {}),
  };
}

export function compareStateResourceAddresses(left: string, right: string): number {
  const a = parseStateAddress(left);
  const b = parseStateAddress(right);
  const am = a.module ? parseTerraformModuleAddress(a.module) ?? [] : [];
  const bm = b.module ? parseTerraformModuleAddress(b.module) ?? [] : [];
  if (am.length !== bm.length) return am.length - bm.length;
  for (let index = 0; index < am.length; index++) {
    const x = am[index]!;
    const y = bm[index]!;
    const name = compareAddressText(x.name, y.name);
    if (name) return name;
    const key = compareAddressKeys(x.key, y.key);
    if (key) return key;
  }
  if (a.mode !== b.mode) return a.mode === 'data' ? -1 : 1;
  return compareAddressText(a.type, b.type) || compareAddressText(a.name, b.name)
    || compareAddressKeys(a.indexKey, b.indexKey);
}

function compareAddressText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareAddressKeys(
  left: { readonly kind: 'number' | 'string'; readonly value: number | string } | undefined,
  right: { readonly kind: 'number' | 'string'; readonly value: number | string } | undefined,
): number {
  if (!left || !right) return left ? 1 : right ? -1 : 0;
  if (left.kind !== right.kind) return left.kind === 'number' ? -1 : 1;
  if (left.kind === 'number') return Number(left.value) - Number(right.value);
  return compareAddressText(String(left.value), String(right.value));
}

export function normalizeStateAddress(address: string): string {
  const parsed = parseStateAddress(address);
  return addressForInstance(parsed, parsed.indexKey);
}

function groupStateInstances(
  entries: readonly { readonly address: string; readonly instance: StateInstanceV4 }[],
): Map<string, StateInstanceV4[]> {
  const groups = new Map<string, StateInstanceV4[]>();
  for (const { address, instance } of entries) {
    const group = groups.get(address) ?? [];
    group.push(instance);
    groups.set(address, group);
  }
  return groups;
}

function parseStateAddress(address: string): StateAddress {
  const segments = splitAddressSegments(address);
  let index = 0;
  const moduleSegments: string[] = [];
  while (segments[index] === 'module') {
    const name = segments[index + 1];
    if (!name || !/^[A-Za-z_][A-Za-z0-9_-]*(?:\[(?:\d+|"(?:[^"\\]|\\.)*")\])?$/.test(name)) {
      throw new Error(`Invalid module address ${JSON.stringify(address)}.`);
    }
    moduleSegments.push(`module.${name}`);
    index += 2;
  }
  const mode = segments[index] === 'data' ? 'data' : 'managed';
  if (mode === 'data') index += 1;
  if (segments.length - index !== 2) {
    throw new Error(`Address ${JSON.stringify(address)} must identify a resource or resource instance.`);
  }
  const type = segments[index];
  const indexedName = segments[index + 1];
  if (!type || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(type) || !indexedName) {
    throw new Error(`Invalid resource address ${JSON.stringify(address)}.`);
  }
  const opening = indexedName.indexOf('[');
  const name = opening < 0 ? indexedName : indexedName.slice(0, opening);
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) throw new Error(`Invalid resource address ${JSON.stringify(address)}.`);
  let indexKey: StateAddress['indexKey'];
  if (opening >= 0) {
    if (!indexedName.endsWith(']')) throw new Error(`Invalid resource instance address ${JSON.stringify(address)}.`);
    const raw = indexedName.slice(opening + 1, -1);
    if (/^\d+$/.test(raw)) {
      const value = Number(raw);
      if (!Number.isSafeInteger(value)) throw new Error(`Resource instance index in ${JSON.stringify(address)} is too large.`);
      indexKey = { kind: 'number', value, json: { kind: 'number', raw, range: syntheticRange() } };
    } else {
      let value: unknown;
      try {
        value = JSON.parse(raw) as unknown;
      } catch {
        throw new Error(`Invalid string instance key in ${JSON.stringify(address)}.`);
      }
      if (typeof value !== 'string') throw new Error(`Resource instance key in ${JSON.stringify(address)} must be a string or a whole number.`);
      indexKey = { kind: 'string', value, json: { kind: 'string', value, range: syntheticRange() } };
    }
  }
  return {
    ...(moduleSegments.length > 0 ? { module: moduleSegments.join('.') } : {}),
    mode,
    type,
    name,
    ...(indexKey ? { indexKey } : {}),
  };
}

export function stateAddressExists(state: StateFileV4, address: string): boolean {
  const parsed = parseStateAddress(address);
  const base = addressBase(parsed);
  return stateInstances(state).some((entry) => parsed.indexKey
    ? entry.address === address
    : addressBase(parseStateAddress(entry.address)) === base);
}

export function isInstanceMove(from: string, to: string): boolean {
  return !!(parseStateAddress(from).indexKey || parseStateAddress(to).indexKey);
}

export function stateMoveSourceMatches(from: string, to: string, candidate: string): boolean {
  const source = parseStateAddress(from);
  const actual = parseStateAddress(candidate);
  return isInstanceMove(from, to)
    ? addressForInstance(source, source.indexKey) === candidate
    : addressBase(source) === addressBase(actual);
}

export function stateMoveSourceExists(state: StateFileV4, from: string, to: string): boolean {
  return stateInstances(state).some((entry) => stateMoveSourceMatches(from, to, entry.address));
}

function addressBase(address: StateAddress): string {
  return `${address.module ? `${address.module}.` : ''}${address.mode === 'data' ? 'data.' : ''}${address.type}.${address.name}`;
}

function addressForInstance(address: StateAddress, key?: StateAddress['indexKey']): string {
  const base = addressBase(address);
  if (!key) return base;
  return key.kind === 'number' ? `${base}[${key.value}]` : `${base}[${JSON.stringify(key.value)}]`;
}

function resourceAddressFromState(resource: StateResourceV4): StateAddress {
  return {
    ...(resource.module ? { module: resource.module } : {}),
    mode: resource.mode === 'data' ? 'data' : 'managed',
    type: resource.type,
    name: resource.name,
  };
}

function resourceGroupKey(address: StateAddress): string {
  return `${address.module ?? ''}\u0000${address.mode}\u0000${address.type}\u0000${address.name}`;
}

function stateIndexKey(value: JsonValue | undefined): StateAddress['indexKey'] {
  if (value?.kind === 'number') {
    const numeric = Number(value.raw);
    if (!Number.isSafeInteger(numeric)) throw new Error(`State instance index ${value.raw} is too large to move.`);
    return { kind: 'number', value: numeric, json: value };
  }
  if (value?.kind === 'string') return { kind: 'string', value: value.value, json: value };
  return undefined;
}

function targetEachMode(address: StateAddress, prior: string | undefined, keys: readonly (StateAddress['indexKey'] | undefined)[]): string | undefined {
  const modes = new Set(keys.flatMap((key) => key ? [key.kind === 'number' ? 'list' : 'map'] : []));
  if (address.indexKey) modes.add(address.indexKey.kind === 'number' ? 'list' : 'map');
  if (modes.size > 1) throw new Error('Destination instances use incompatible numeric and string keys.');
  const indexedMode = [...modes][0];
  if (prior && indexedMode && prior !== indexedMode) throw new Error('Destination instance keys do not match the source instance mode.');
  return prior ?? indexedMode;
}

function jsonProperty(object: JsonObject, name: string): JsonValue | undefined {
  return object.properties.find((property) => property.key === name)?.value;
}

function moveInstance(instance: StateInstanceV4, key: StateAddress['indexKey'] | undefined): JsonObject {
  if (key) return replaceJsonProperty(instance.raw, 'index_key', key.json);
  return removeJsonProperty(instance.raw, 'index_key');
}

function updateResourceGroup(
  raw: JsonObject,
  address: StateAddress,
  instances: readonly JsonObject[],
  eachMode: string | undefined,
  range: JsonObject['range'],
  provider?: string,
): JsonObject {
  let result = replaceJsonProperty(raw, 'type', { kind: 'string', value: address.type, range });
  result = replaceJsonProperty(result, 'name', { kind: 'string', value: address.name, range });
  if (address.module) result = replaceJsonProperty(result, 'module', { kind: 'string', value: address.module, range });
  else result = removeJsonProperty(result, 'module');
  if (eachMode) result = replaceJsonProperty(result, 'each', { kind: 'string', value: eachMode, range });
  else result = removeJsonProperty(result, 'each');
  if (provider) result = replaceJsonProperty(result, 'provider', { kind: 'string', value: provider, range });
  return replaceJsonProperty(result, 'instances', { kind: 'array', items: instances, range });
}

function withIndexKey(instance: JsonObject, key: JsonValue | undefined, range: JsonObject['range']): JsonObject {
  if (key) return replaceJsonProperty(instance, 'index_key', key);
  return removeJsonProperty(instance, 'index_key');
}

function replaceJsonProperty(object: JsonObject, name: string, value: JsonValue): JsonObject {
  let found = false;
  const properties = object.properties.map((property) => {
    if (property.key !== name) return property;
    found = true;
    return { ...property, value };
  });
  if (!found) properties.push({ key: name, value, range: object.range });
  return { ...object, properties };
}

function removeJsonProperty(object: JsonObject, name: string): JsonObject {
  return { ...object, properties: object.properties.filter((property) => property.key !== name) };
}

function splitAddressSegments(address: string): string[] {
  const segments: string[] = [];
  let current = '';
  let bracketDepth = 0;
  let inString = false;
  let escaped = false;
  for (const character of address) {
    if (inString) {
      current += character;
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"' && bracketDepth > 0) inString = true;
    if (character === '[') bracketDepth += 1;
    else if (character === ']') bracketDepth -= 1;
    if (bracketDepth < 0) throw new Error(`Invalid resource address ${JSON.stringify(address)}.`);
    if (character === '.' && bracketDepth === 0) {
      if (!current) throw new Error(`Invalid resource address ${JSON.stringify(address)}.`);
      segments.push(current);
      current = '';
    } else {
      current += character;
    }
  }
  if (inString || bracketDepth !== 0 || !current) throw new Error(`Invalid resource address ${JSON.stringify(address)}.`);
  segments.push(current);
  return segments;
}

function syntheticRange(): JsonObject['range'] {
  return {
    filename: '<state-mv>',
    start: { line: 1, column: 1, offset: 0 },
    end: { line: 1, column: 1, offset: 0 },
  };
}
