import { decode, encode, ExtData } from '@msgpack/msgpack';
import {
  mapValue,
  nullValue,
  numberValue,
  objectValue,
  stringValue,
  booleanValue,
  listValue,
  setValue,
  tupleValue,
  terraformTypeToConstraintJson,
  type TerraformType,
  type TerraformValue,
  unknownValue,
} from '../runtime/value.js';
export { terraformTypeToConstraintJson } from '../runtime/value.js';
import { convertValueToType } from '../runtime/type-constraints.js';
import { numberToString } from '../runtime/number.js';

export interface ProtocolDynamicValue {
  readonly msgpack?: Uint8Array;
  readonly json?: Uint8Array;
}

export function terraformTypeFromConstraintJson(value: unknown): TerraformType {
  if (typeof value === 'string') {
    if (value === 'dynamic' || value === 'string' || value === 'number' || value === 'bool') return { kind: value };
    throw new Error(`Unsupported Terraform type constraint ${JSON.stringify(value)}.`);
  }
  if (!Array.isArray(value) || typeof value[0] !== 'string') throw new Error('Invalid Terraform type constraint.');
  const kind = value[0];
  if (kind === 'list' || kind === 'set' || kind === 'map') {
    if (value.length !== 2) throw new Error(`Invalid ${kind} type constraint.`);
    return { kind, elementType: terraformTypeFromConstraintJson(value[1]) };
  }
  if (kind === 'tuple') {
    if (!Array.isArray(value[1])) throw new Error('Invalid tuple type constraint.');
    return { kind: 'tuple', elements: value[1].map(terraformTypeFromConstraintJson) };
  }
  if (kind === 'object') {
    const attributes = value[1];
    if (typeof attributes !== 'object' || attributes === null || Array.isArray(attributes)) throw new Error('Invalid object type constraint.');
    return { kind: 'object', attributes: new Map(Object.entries(attributes).map(([name, type]) => [name, terraformTypeFromConstraintJson(type)])) };
  }
  throw new Error(`Unsupported Terraform type constraint kind ${JSON.stringify(kind)}.`);
}

export function encodeDynamicValue(value: TerraformValue, type: TerraformType): ProtocolDynamicValue & { readonly msgpack: Uint8Array } {
  const converted = convertValueToType(value, type);
  return { msgpack: Buffer.from(encode(toMessagePackValue(converted, type))) };
}

export function decodeDynamicValue(value: ProtocolDynamicValue, type: TerraformType): TerraformValue {
  if (value.msgpack && value.msgpack.length > 0) {
    return fromMessagePackValue(decode(value.msgpack, { useBigInt64: true }), type);
  }
  if (value.json && value.json.length > 0) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(Buffer.from(value.json).toString('utf8')) as unknown;
    } catch (error) {
      throw new Error('Provider returned an invalid JSON dynamic value.', { cause: error });
    }
    return fromMessagePackValue(decoded, type);
  }
  throw new Error('Provider returned an empty dynamic value.');
}

function toMessagePackValue(value: TerraformValue, type: TerraformType): unknown {
  if (value.state === 'unknown') {
    const unknown = new ExtData(0, Uint8Array.of(0));
    return type.kind === 'dynamic' && value.type.kind !== 'dynamic'
      ? [Buffer.from(JSON.stringify(terraformTypeToConstraintJson(value.type))), unknown]
      : unknown;
  }
  if (value.state === 'null') return null;
  if (type.kind === 'dynamic') {
    return [Buffer.from(JSON.stringify(terraformTypeToConstraintJson(value.type))), toMessagePackValue(value, value.type)];
  }
  const payload = value.value;
  switch (type.kind) {
    case 'string': return payload as string;
    case 'number': return numberToString(payload as import('../runtime/number.js').TerraformNumber);
    case 'bool': return payload as boolean;
    case 'list':
    case 'set':
    case 'tuple': {
      const values = payload as readonly TerraformValue[];
      return values.map((item, index) => toMessagePackValue(item, type.kind === 'tuple' ? type.elements[index]! : type.elementType));
    }
    case 'map':
    case 'object': {
      const values = payload as ReadonlyMap<string, TerraformValue>;
      const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      if (type.kind === 'object') {
        for (const [name, attributeType] of type.attributes) {
          const child = values.get(name) ?? nullValue();
          result[name] = toMessagePackValue(child, attributeType);
        }
      } else {
        for (const [name, child] of values) result[name] = toMessagePackValue(child, type.elementType);
      }
      return result;
    }
    case 'null': return null;
  }
}

function fromMessagePackValue(value: unknown, type: TerraformType): TerraformValue {
  if (value instanceof ExtData) return unknownValue(type);
  if (value === null || value === undefined) return { ...nullValue(), type };
  if (type.kind === 'dynamic') {
    if (!Array.isArray(value) || value.length !== 2) throw new Error('Provider returned an invalid dynamic value.');
    const encodedType = value[0];
    if (!(encodedType instanceof Uint8Array)) throw new Error('Provider dynamic value has no encoded type.');
    const actualType = terraformTypeFromConstraintJson(JSON.parse(Buffer.from(encodedType).toString('utf8')) as unknown);
    return fromMessagePackValue(value[1], actualType);
  }
  switch (type.kind) {
    case 'string':
      if (typeof value !== 'string') throw new Error('Provider returned a non-string value for a string attribute.');
      return { ...stringValue(value), type };
    case 'number':
      if (typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'string') throw new Error('Provider returned an invalid number attribute.');
      return { ...numberValue(String(value)), type };
    case 'bool':
      if (typeof value !== 'boolean') throw new Error('Provider returned a non-boolean value for a boolean attribute.');
      return { ...booleanValue(value), type };
    case 'list':
    case 'set':
    case 'tuple': {
      if (!Array.isArray(value)) throw new Error(`Provider returned a non-array value for a ${type.kind} attribute.`);
      const values = value.map((item, index) => fromMessagePackValue(item, type.kind === 'tuple' ? type.elements[index]! : type.elementType));
      if (type.kind === 'set') return { ...setValue(values), type };
      if (type.kind === 'list') return { ...listValue(values), type };
      return { ...tupleValue(values), type };
    }
    case 'map':
    case 'object': {
      const entries = mapEntries(value);
      const typedEntries = new Map<string, TerraformValue>();
      if (type.kind === 'object') {
        for (const [name, attributeType] of type.attributes) {
          const child = entries.get(name);
          typedEntries.set(name, child === undefined ? { ...nullValue(), type: attributeType } : fromMessagePackValue(child, attributeType));
        }
        return { ...objectValue(typedEntries), type };
      }
      for (const [name, child] of entries) typedEntries.set(name, fromMessagePackValue(child, type.elementType));
      return { ...mapValue(typedEntries), type };
    }
    case 'null': return { ...nullValue(), type };
  }
}

function mapEntries(value: unknown): Map<string, unknown> {
  if (value instanceof Map) return new Map([...value].map(([key, item]) => [String(key), item]));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Provider returned a non-object value for an object attribute.');
  return new Map(Object.entries(value));
}
