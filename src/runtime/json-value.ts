import type { JsonValue } from '../hcl/json.js';
import {
  booleanValue,
  nullValue,
  numberValue,
  objectValue,
  stringValue,
  tupleValue,
  type TerraformValue,
} from './value.js';

export function terraformValueFromJson(value: JsonValue): TerraformValue {
  switch (value.kind) {
    case 'string': return stringValue(value.value);
    case 'number': return numberValue(value.raw);
    case 'boolean': return booleanValue(value.value);
    case 'null': return nullValue();
    case 'array': return tupleValue(value.items.map(terraformValueFromJson));
    case 'object': return objectValue(new Map(value.properties.map((property) => [property.key, terraformValueFromJson(property.value)])));
  }
}
