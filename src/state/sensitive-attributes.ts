import type { JsonValue } from '../hcl/json.js';
import { terraformValueFromJson } from '../runtime/json-value.js';
import { convertValueToType } from '../runtime/type-constraints.js';
import { terraformTypeFromConstraintJson } from '../providers/dynamic-value.js';
import { renderJson } from './statefile.js';
import {
  sensitivePathsJson,
  withSensitivePath,
  type TerraformValue,
  type TerraformValuePathStep,
} from '../runtime/value.js';

export function applySensitiveAttributePaths(value: TerraformValue, paths: JsonValue | undefined): TerraformValue {
  if (paths?.kind !== 'array') return value;
  let result = value;
  for (const item of paths.items) {
    if (item.kind !== 'array') continue;
    const path: TerraformValuePathStep[] = [];
    const legacyPath: TerraformValuePathStep[] = [];
    let valid = true;
    for (const step of item.items) {
      if (step.kind !== 'object') {
        valid = false;
        break;
      }
      const type = step.properties.find((property) => property.key === 'type')?.value;
      const pathValue = step.properties.find((property) => property.key === 'value')?.value;
      if (type?.kind !== 'string' || pathValue === undefined) {
        valid = false;
        break;
      }
      if (type.value === 'get_attr' && pathValue.kind === 'string') {
        const step = { kind: 'attribute', name: pathValue.value } as const;
        path.push(step);
        legacyPath.push(step);
      } else if (type.value === 'index') {
        const legacyKey = terraformValueFromJson(pathValue);
        let key = legacyKey;
        if (pathValue.kind === 'object') {
          const encodedType = pathValue.properties.find((entry) => entry.key === 'type')?.value;
          const encodedValue = pathValue.properties.find((entry) => entry.key === 'value')?.value;
          if (encodedType && encodedValue) {
            try {
              const type = terraformTypeFromConstraintJson(JSON.parse(renderJson(encodedType, 0)) as unknown);
              key = convertValueToType(terraformValueFromJson(encodedValue), type);
            } catch { /* Retain the legacy index value. */ }
          }
        }
        path.push({ kind: 'index', key });
        legacyPath.push({ kind: 'index', key: legacyKey });
      } else {
        valid = false;
        break;
      }
    }
    if (valid) {
      result = withSensitivePath(result, path);
      result = withSensitivePath(result, legacyPath);
    }
  }
  return result;
}

export function serializedSensitiveAttributePaths(value: TerraformValue): string {
  return sensitivePathsJson(value);
}
