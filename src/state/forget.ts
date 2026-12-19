import { randomUUID } from 'node:crypto';
import type { JsonObject, JsonValue } from '../hcl/json.js';
import { renderJson, stateInstances, type StateFileV4 } from './statefile.js';

export interface StateForgetResult {
  readonly source: string;
  readonly addresses: readonly string[];
}

export function forgetStateAddresses(state: StateFileV4, requestedAddresses: readonly string[]): StateForgetResult {
  const requested = new Set(requestedAddresses);
  const selected = stateInstances(state).filter((entry) => requested.has(entry.address));
  if (selected.length === 0) return { source: renderJson(state.document), addresses: [] };

  const selectedInstances = new Set(selected.map((entry) => entry.instance));
  const resources = state.resources.flatMap((resource) => {
    const remaining = resource.instances.filter((instance) => !selectedInstances.has(instance));
    if (remaining.length === 0) return [];
    const raw = replaceJsonProperty(resource.raw, 'instances', {
      kind: 'array',
      items: remaining.map((instance) => instance.raw),
      range: resource.raw.range,
    });
    return [raw];
  });

  const range = state.document.range;
  let document = replaceJsonProperty(state.document, 'resources', { kind: 'array', items: resources, range });
  document = replaceJsonProperty(document, 'serial', { kind: 'number', raw: (state.serial + 1n).toString(), range });
  if (!state.lineage) document = replaceJsonProperty(document, 'lineage', { kind: 'string', value: randomUUID(), range });

  return {
    source: renderJson(document),
    addresses: selected.map((entry) => entry.address),
  };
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
