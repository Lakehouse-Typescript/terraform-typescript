import { randomUUID } from 'node:crypto';
import type { JsonObject, JsonValue } from '../hcl/json.js';
import {
  formatTerraformModuleAddress,
  parseTerraformModuleAddress,
  type TerraformModuleStep,
} from '../modules/address.js';
import { renderJson, stateResourceAddress, type StateFileV4 } from './statefile.js';

export interface StateModuleMoveResult {
  readonly source: string;
  readonly moves: readonly { readonly from: string; readonly to: string }[];
  readonly modules: readonly { readonly from: string; readonly to: string }[];
}

export function relocateModuleAddress(
  address: string,
  sourceAddress: string,
  destinationAddress: string,
  moveCall: boolean,
): string | undefined {
  const actual = parseTerraformModuleAddress(address);
  const source = parseTerraformModuleAddress(sourceAddress);
  const destination = parseTerraformModuleAddress(destinationAddress);
  if (!actual || !source || !destination) throw new Error('Invalid module address.');
  const call = moveCall && !source.at(-1)!.key && !destination.at(-1)!.key;
  if (actual.length < source.length || !source.every((step, index) =>
    step.name === actual[index]?.name && (call && index === source.length - 1 || sameKey(step, actual[index]!)))) return undefined;
  const target = [...destination];
  if (call) {
    const key = actual[source.length - 1]?.key;
    target[target.length - 1] = { name: target.at(-1)!.name, ...(key ? { key } : {}) };
  }
  return formatTerraformModuleAddress([...target, ...actual.slice(source.length)]);
}

export function moveStateModuleAddress(
  state: StateFileV4,
  sourceAddress: string,
  destinationAddress: string,
  moveCall = false,
): StateModuleMoveResult | undefined {
  const source = parseTerraformModuleAddress(sourceAddress);
  const destination = parseTerraformModuleAddress(destinationAddress);
  if (!source || !destination) throw new Error('Source and destination must both be module addresses.');
  if (sourceAddress === destinationAddress) throw new Error('Source and destination addresses must be different.');
  if (relocateModuleAddress(destinationAddress, sourceAddress, destinationAddress, moveCall)) {
    throw new Error('A module cannot be moved into itself.');
  }

  const selected = new Map<string, string>();
  const existing = new Set<string>();
  for (const resource of state.resources) {
    if (!resource.module) continue;
    const next = relocateModuleAddress(resource.module, sourceAddress, destinationAddress, moveCall);
    if (!next) {
      existing.add(resource.module);
      continue;
    }
    selected.set(resource.module, next);
  }
  if (!selected.size) return undefined;
  const destinations = new Set<string>();
  for (const target of selected.values()) {
    if (existing.has(target) || destinations.has(target)) {
      throw new Error(`Destination module ${JSON.stringify(target)} already exists in state.`);
    }
    destinations.add(target);
  }

  const range = state.document.range;
  const moves = new Map<string, string>();
  const resources = state.resources.map((resource) => {
    const target = resource.module ? selected.get(resource.module) : undefined;
    if (!target) return resource.raw;
    const moved = { ...resource, module: target };
    for (const instance of resource.instances) {
      moves.set(stateResourceAddress(resource, instance), stateResourceAddress(moved, instance));
    }
    return replaceProperty(resource.raw, 'module', { kind: 'string', value: target, range });
  });
  let document = replaceProperty(state.document, 'resources', { kind: 'array', items: resources, range });
  document = replaceProperty(document, 'serial', { kind: 'number', raw: (state.serial + 1n).toString(), range });
  if (!state.lineage) document = replaceProperty(document, 'lineage', { kind: 'string', value: randomUUID(), range });
  return {
    source: renderJson(document),
    moves: [...moves].map(([from, to]) => ({ from, to })),
    modules: [...selected].sort(([left], [right]) => left.localeCompare(right)).map(([from, to]) => ({ from, to })),
  };
}

function sameKey(left: TerraformModuleStep, right: TerraformModuleStep): boolean {
  return left.key?.kind === right.key?.kind && left.key?.value === right.key?.value;
}

function replaceProperty(object: JsonObject, name: string, value: JsonValue): JsonObject {
  let found = false;
  const properties = object.properties.map((property) => {
    if (property.key !== name) return property;
    found = true;
    return { ...property, value };
  });
  if (!found) properties.push({ key: name, value, range: object.range });
  return { ...object, properties };
}
