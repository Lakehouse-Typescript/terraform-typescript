import type { JsonObject, JsonValue } from '../hcl/json.js';
import { terraformTypeFromConstraintJson, terraformTypeToConstraintJson } from '../providers/dynamic-value.js';
import { terraformValueFromJson } from '../runtime/json-value.js';
import { convertValueToType } from '../runtime/type-constraints.js';
import { boolType, dynamicType, nullValue, objectValue, stringType, toJsonText, withSensitive, type TerraformType, type TerraformValue } from '../runtime/value.js';
import { applySensitiveAttributePaths } from './sensitive-attributes.js';
import { renderJson } from './statefile.js';

const DATA_DYNAMIC_ATTRIBUTES = new Set(['input', 'output', 'triggers_replace']);
const STORE_DYNAMIC_ATTRIBUTES = new Set(['input', 'output', 'sensitive_output', 'version']);

export const terraformDataStoreType: TerraformType = {
  kind: 'object',
  attributes: new Map([
    ['input', dynamicType], ['output', dynamicType], ['replace', boolType],
    ['sensitive', boolType], ['sensitive_output', dynamicType], ['version', dynamicType],
  ]),
};

export const terraformDataType: TerraformType = {
  kind: 'object', attributes: new Map([
    ['id', stringType], ['input', dynamicType], ['output', dynamicType],
    ['store', terraformDataStoreType], ['triggers_replace', dynamicType],
  ]),
};

export function nullTerraformDataStore(): TerraformValue {
  return { ...nullValue(), type: terraformDataStoreType };
}

export function readTerraformDataAttributes(attributes: JsonObject, sensitivePaths?: JsonValue): TerraformValue {
  const values = new Map<string, TerraformValue>();
  for (const { key, value } of attributes.properties) {
    if (DATA_DYNAMIC_ATTRIBUTES.has(key)) {
      values.set(key, readDynamicAttribute(value));
    } else if (key === 'store' && value.kind === 'null') {
      values.set(key, nullTerraformDataStore());
    } else if (key === 'store' && value.kind === 'object') {
      values.set(key, objectValue(new Map(value.properties.map(({ key: name, value: child }) => [
        name,
        name === 'sensitive_output' ? withSensitive(readDynamicAttribute(child), true)
          : STORE_DYNAMIC_ATTRIBUTES.has(name) ? readDynamicAttribute(child)
          : child.kind === 'null' ? { ...nullValue(), type: boolType } : terraformValueFromJson(child),
      ]))));
    } else {
      values.set(key, terraformValueFromJson(value));
    }
  }
  return applySensitiveAttributePaths(objectValue(values), sensitivePaths);
}

export function writeTerraformDataAttributes(attributes: ReadonlyMap<string, TerraformValue>): string {
  return writeFields(attributes, DATA_DYNAMIC_ATTRIBUTES, true);
}

export function readDynamicAttribute(value: JsonValue): TerraformValue {
  if (value.kind === 'object' && value.properties.length === 2) {
    const fields = new Map(value.properties.map(({ key, value: child }) => [key, child]));
    const type = fields.get('type');
    const content = fields.get('value');
    if (type && content) {
      try {
        const decodedType = terraformTypeFromConstraintJson(JSON.parse(renderJson(type)) as unknown);
        return convertValueToType(terraformValueFromJson(content), decodedType);
      } catch {
        // Older state written by this implementation stored dynamic values without a type wrapper.
      }
    }
  }
  return terraformValueFromJson(value);
}

export function writeFields(values: ReadonlyMap<string, TerraformValue>, dynamic: ReadonlySet<string>, resource: boolean): string {
  return `{${[...values].map(([name, value]) => {
    let encoded: string;
    if (resource && name === 'store' && value.state === 'known' && value.type.kind === 'object') {
      encoded = writeFields(value.value as ReadonlyMap<string, TerraformValue>, STORE_DYNAMIC_ATTRIBUTES, false);
    } else if (dynamic.has(name) && (value.state === 'known'
      || value.state === 'null' && value.type.kind !== 'null' && value.type.kind !== 'dynamic')) {
      encoded = `{"value":${toJsonText(value)},"type":${JSON.stringify(terraformTypeToConstraintJson(value.type))}}`;
    } else {
      encoded = value.state === 'unknown' ? 'null' : toJsonText(value);
    }
    return `${JSON.stringify(name)}:${encoded}`;
  }).join(',')}}`;
}
