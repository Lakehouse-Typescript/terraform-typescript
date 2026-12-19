import type { JsonObject, JsonValue } from '../hcl/json.js';
import { applySensitiveAttributePaths } from './sensitive-attributes.js';
import { readDynamicAttribute, writeFields } from './terraform-data.js';
import { objectValue, type TerraformValue } from '../runtime/value.js';
import { terraformValueFromJson } from '../runtime/json-value.js';

const DYNAMIC_ATTRIBUTES = new Set(['config', 'defaults', 'outputs']);

export function readTerraformRemoteStateAttributes(attributes: JsonObject, sensitivePaths?: JsonValue): TerraformValue {
  const values = new Map(attributes.properties.map(({ key, value }) => [
    key,
    DYNAMIC_ATTRIBUTES.has(key) ? readDynamicAttribute(value) : terraformValueFromJson(value),
  ]));
  return applySensitiveAttributePaths(objectValue(values), sensitivePaths);
}

export function writeTerraformRemoteStateAttributes(value: TerraformValue): string {
  if (value.state !== 'known' || value.type.kind !== 'object') throw new Error('Remote state data source has no object value.');
  return writeFields(value.value as ReadonlyMap<string, TerraformValue>, DYNAMIC_ATTRIBUTES, false);
}
