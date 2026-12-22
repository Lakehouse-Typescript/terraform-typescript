import { randomBytes, randomUUID } from 'node:crypto';
import type { JsonObject, JsonValue } from '../hcl/json.js';
import { renderJson, stateInstances, type StateFileV4, type StateInstanceV4 } from './statefile.js';

export function deposeStateInstance(state: StateFileV4, address: string): { readonly source: string; readonly key: string } {
  const entries = stateInstances(state).filter((entry) => entry.address === address);
  const current = entries.find((entry) => !entry.instance.deposed)?.instance;
  if (!current) throw new Error(`Current state instance ${address} is unavailable.`);
  let key: string;
  do { key = randomBytes(4).toString('hex'); } while (entries.some((entry) => entry.instance.deposed === key));
  const range = state.document.range;
  const raw = replaceProperty(current.raw, 'deposed', { kind: 'string', value: key, range });
  return { source: rewriteInstances(state, new Map([[current, raw]]), false), key };
}

export function removeDeposedStateInstance(state: StateFileV4, address: string, key: string): string {
  const target = stateInstances(state).find((entry) => entry.address === address && entry.instance.deposed === key)?.instance;
  if (!target) throw new Error(`Deposed state instance ${address} (${key}) is unavailable.`);
  return rewriteInstances(state, new Map([[target, null]]), true);
}

export function updateStateInstanceLifecycles(
  state: StateFileV4,
  updates: readonly { readonly address: string; readonly create_before_destroy: boolean }[],
): string | undefined {
  const desired = new Map(updates.map((update) => [update.address, update.create_before_destroy]));
  const replacements = new Map<StateInstanceV4, JsonObject | null>();
  const range = state.document.range;
  for (const { address, instance } of stateInstances(state)) {
    if (instance.deposed || !desired.has(address)) continue;
    const enabled = desired.get(address)!;
    if ((instance.createBeforeDestroy ?? false) === enabled) continue;
    const raw = enabled ? replaceProperty(instance.raw, 'create_before_destroy', { kind: 'boolean', value: true, range })
      : { ...instance.raw, properties: instance.raw.properties.filter((property) => property.key !== 'create_before_destroy') };
    replacements.set(instance, raw);
  }
  return replacements.size ? rewriteInstances(state, replacements, true) : undefined;
}

export function updateStateInstanceDependencies(
  state: StateFileV4,
  updates: readonly { readonly address: string; readonly dependencies: readonly string[] }[],
): string | undefined {
  const desired = new Map(updates.map((update) => [update.address, update.dependencies]));
  const replacements = new Map<StateInstanceV4, JsonObject | null>();
  const range = state.document.range;
  for (const { address, instance } of stateInstances(state)) {
    const dependencies = desired.get(address);
    if (instance.deposed || !dependencies || JSON.stringify(instance.dependencies) === JSON.stringify(dependencies)) continue;
    const raw = dependencies.length ? replaceProperty(instance.raw, 'dependencies', {
      kind: 'array', items: dependencies.map((value) => ({ kind: 'string', value, range })), range,
    }) : { ...instance.raw, properties: instance.raw.properties.filter((property) => property.key !== 'dependencies') };
    replacements.set(instance, raw);
  }
  return replacements.size ? rewriteInstances(state, replacements, true) : undefined;
}

function rewriteInstances(state: StateFileV4, replacements: ReadonlyMap<StateInstanceV4, JsonObject | null>, increment: boolean): string {
  const range = state.document.range;
  const resources = state.resources.flatMap((resource) => {
    const instances = resource.instances.flatMap((instance) => {
      const replacement = replacements.get(instance);
      return replacement === null ? [] : [replacement ?? instance.raw];
    });
    if (!instances.length) return [];
    return [replaceProperty(resource.raw, 'instances', { kind: 'array', items: instances, range })];
  });
  let document = replaceProperty(state.document, 'resources', { kind: 'array', items: resources, range });
  if (increment) {
    document = replaceProperty(document, 'serial', { kind: 'number', raw: (state.serial + 1n).toString(), range });
    if (!state.lineage) document = replaceProperty(document, 'lineage', { kind: 'string', value: randomUUID(), range });
  }
  return renderJson(document);
}

function replaceProperty(object: JsonObject, name: string, value: JsonValue): JsonObject {
  return { ...object, properties: [...object.properties.filter((property) => property.key !== name), { key: name, value, range: object.range }] };
}
