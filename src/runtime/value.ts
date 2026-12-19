import { crc32 } from 'node:zlib';
import {
  compareNumbers,
  isInfiniteNumber,
  numbersEqual,
  numberFromFraction,
  numberToSignificantString,
  numberToString,
  parseTerraformNumber,
  type TerraformNumber,
} from './number.js';

export type TerraformPrimitiveType = 'dynamic' | 'null' | 'string' | 'number' | 'bool';

export type TerraformType =
  | { readonly kind: TerraformPrimitiveType }
  | { readonly kind: 'tuple'; readonly elements: readonly TerraformType[] }
  | {
      readonly kind: 'object';
      readonly attributes: ReadonlyMap<string, TerraformType>;
      readonly optionalAttributes?: ReadonlySet<string>;
      readonly optionalDefaults?: ReadonlyMap<string, TerraformValue>;
    }
  | { readonly kind: 'list' | 'set'; readonly elementType: TerraformType }
  | { readonly kind: 'map'; readonly elementType: TerraformType };

export type TerraformPayload =
  | string
  | boolean
  | TerraformNumber
  | readonly TerraformValue[]
  | ReadonlyMap<string, TerraformValue>;

export interface TerraformValue {
  readonly type: TerraformType;
  readonly state: 'known' | 'unknown' | 'null';
  readonly value?: TerraformPayload;
  /** True when the value itself is sensitive, rather than only one of its descendants. */
  readonly sensitiveMark?: boolean;
  readonly sensitive: boolean;
  readonly ephemeral?: boolean;
}

export type TerraformValuePathStep =
  | { readonly kind: 'attribute'; readonly name: string }
  | { readonly kind: 'index'; readonly key: TerraformValue };

export type TerraformValuePath = readonly TerraformValuePathStep[];

export const dynamicType: TerraformType = { kind: 'dynamic' };
export const nullType: TerraformType = { kind: 'null' };
export const stringType: TerraformType = { kind: 'string' };
export const numberType: TerraformType = { kind: 'number' };
export const boolType: TerraformType = { kind: 'bool' };

export function stringValue(value: string, sensitive = false): TerraformValue {
  return { type: stringType, state: 'known', value: value.normalize('NFC'), sensitive, sensitiveMark: sensitive };
}

export function booleanValue(value: boolean, sensitive = false): TerraformValue {
  return { type: boolType, state: 'known', value, sensitive, sensitiveMark: sensitive };
}

export function numberValue(value: string | bigint | TerraformNumber, sensitive = false): TerraformValue {
  const number = typeof value === 'string'
    ? parseTerraformNumber(value)
    : typeof value === 'bigint'
      ? numberFromFraction(value, 1n)
      : value;
  return { type: numberType, state: 'known', value: number, sensitive, sensitiveMark: sensitive };
}

export function nullValue(sensitive = false): TerraformValue {
  return { type: nullType, state: 'null', sensitive, sensitiveMark: sensitive };
}

export function unknownValue(type: TerraformType = dynamicType, sensitive = false): TerraformValue {
  return { type, state: 'unknown', sensitive, sensitiveMark: sensitive };
}

export function tupleValue(items: readonly TerraformValue[], sensitive = false): TerraformValue {
  return {
    type: { kind: 'tuple', elements: items.map((item) => item.type) },
    state: 'known',
    value: items,
    sensitive: sensitive || items.some((item) => item.sensitive),
    sensitiveMark: sensitive,
  };
}

export function listValue(items: readonly TerraformValue[], sensitive = false): TerraformValue {
  return {
    type: { kind: 'list', elementType: items[0]?.type ?? dynamicType },
    state: 'known',
    value: items,
    sensitive: sensitive || items.some((item) => item.sensitive),
    sensitiveMark: sensitive,
  };
}

export function setValue(items: readonly TerraformValue[], sensitive = false): TerraformValue {
  const marked = sensitive || items.some((item) => item.sensitive);
  const ephemeral = items.some(containsEphemeralValue);
  const buckets = new Map<number, TerraformValue[]>();
  for (const item of items) {
    const hash = crc32(setElementKey(item));
    const bucket = buckets.get(hash) ?? [];
    if (isWhollyKnownSetElement(item) && bucket.some((existing) => terraformValuesEqual(existing, item))) continue;
    const unmarked = item.sensitive ? stripSensitiveMarks(item) : item;
    bucket.push(ephemeral ? stripEphemeralMarks(unmarked) : unmarked);
    buckets.set(hash, bucket);
  }
  // Hash order breaks ties between values that compare equal, including signed zero.
  const unique = [...buckets].sort(([a], [b]) => a - b).flatMap(([, bucket]) => bucket);
  unique.sort(compareSetElements);
  return {
    type: { kind: 'set', elementType: unique[0]?.type ?? dynamicType },
    state: 'known',
    value: unique,
    sensitive: marked,
    sensitiveMark: marked,
    ...(ephemeral ? { ephemeral: true } : {}),
  };
}

function compareSetElements(left: TerraformValue, right: TerraformValue): number {
  if (terraformValuesRawEqual(left, right)) return 0;
  if (left.state !== right.state) {
    const order = { known: 0, unknown: 1, null: 2 };
    return order[left.state] - order[right.state];
  }
  if (left.state !== 'known') return 0;
  if (left.type.kind === 'number' && right.type.kind === 'number') {
    const a = left.value as TerraformNumber;
    const b = right.value as TerraformNumber;
    return compareNumbers(a, b);
  }
  if (left.type.kind === 'bool' && right.type.kind === 'bool') return Number(left.value) - Number(right.value);
  if (left.type.kind === 'string' && right.type.kind === 'string') {
    return Buffer.compare(Buffer.from(left.value as string), Buffer.from(right.value as string));
  }
  return Buffer.compare(Buffer.from(setElementKey(left)), Buffer.from(setElementKey(right)));
}

function isWhollyKnownSetElement(value: TerraformValue): boolean {
  if (value.state === 'unknown') return false;
  if (value.state === 'null') return true;
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    return [...(value.value as ReadonlyMap<string, TerraformValue>).values()].every(isWhollyKnownSetElement);
  }
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    return (value.value as readonly TerraformValue[]).every(isWhollyKnownSetElement);
  }
  return true;
}

function setElementKey(value: TerraformValue): string {
  if (value.state === 'unknown') return '?';
  if (value.state === 'null') return '~';
  switch (value.type.kind) {
    case 'number': return numberToSignificantString(value.value as TerraformNumber, 10);
    case 'bool': return value.value ? 'T' : 'F';
    case 'string': return quoteSetString(value.value as string);
    case 'object':
    case 'map': {
      const entries = [...(value.value as ReadonlyMap<string, TerraformValue>)]
        .sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      return value.type.kind === 'object'
        ? '<' + entries.map(([, child]) => setElementKey(child) + ';').join('') + '>'
        : '{' + entries.map(([name, child]) => quoteSetString(name) + ':' + setElementKey(child) + ';').join('') + '}';
    }
    case 'tuple':
    case 'list':
    case 'set': {
      const contents = (value.value as readonly TerraformValue[]).map((item) => setElementKey(item) + ';').join('');
      return value.type.kind === 'tuple' ? '<' + contents + '>' : '[' + contents + ']';
    }
    default: return '?';
  }
}

function quoteSetString(value: string): string {
  const escapes: Readonly<Record<string, string>> = {
    '\x07': '\\a', '\b': '\\b', '\t': '\\t', '\n': '\\n', '\v': '\\v', '\f': '\\f', '\r': '\\r',
    '"': '\\"', '\\': '\\\\',
  };
  let result = '"';
  for (const character of value) {
    const escaped = escapes[character];
    const code = character.codePointAt(0)!;
    if (escaped !== undefined) result += escaped;
    else if (character === ' ' || /[\p{L}\p{M}\p{N}\p{P}\p{S}]/u.test(character)) result += character;
    else if (code < 0x20 || code === 0x7f) result += '\\x' + code.toString(16).padStart(2, '0');
    else if (code <= 0xffff) result += '\\u' + code.toString(16).padStart(4, '0');
    else result += '\\U' + code.toString(16).padStart(8, '0');
  }
  return result + '"';
}

export function objectValue(entries: ReadonlyMap<string, TerraformValue>, sensitive = false): TerraformValue {
  return {
    type: { kind: 'object', attributes: new Map([...entries].map(([key, value]) => [key, value.type])) },
    state: 'known',
    value: new Map(entries),
    sensitive: sensitive || [...entries.values()].some((item) => item.sensitive),
    sensitiveMark: sensitive,
  };
}

export function mapValue(entries: ReadonlyMap<string, TerraformValue>, sensitive = false): TerraformValue {
  return {
    type: { kind: 'map', elementType: entries.values().next().value?.type ?? dynamicType },
    state: 'known',
    value: new Map(entries),
    sensitive: sensitive || [...entries.values()].some((item) => item.sensitive),
    sensitiveMark: sensitive,
  };
}

export function isSensitiveMark(value: TerraformValue): boolean {
  return value.sensitiveMark ?? value.sensitive;
}

export function withSensitive(value: TerraformValue, sensitive: boolean): TerraformValue {
  const descendantsSensitive = value.state === 'known' && (
    value.type.kind === 'object' || value.type.kind === 'map'
      ? [...(value.value as ReadonlyMap<string, TerraformValue>).values()].some((item) => item.sensitive)
      : value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set'
        ? (value.value as readonly TerraformValue[]).some((item) => item.sensitive)
        : false
  );
  const aggregateSensitive = sensitive || descendantsSensitive;
  if (value.sensitiveMark === sensitive && value.sensitive === aggregateSensitive) return value;
  return { ...value, sensitive: aggregateSensitive, sensitiveMark: sensitive };
}

export function replaceValueChildren(
  value: TerraformValue,
  children: readonly TerraformValue[] | ReadonlyMap<string, TerraformValue>,
): TerraformValue {
  const descendantsSensitive = Array.isArray(children)
    ? children.some((item) => item.sensitive)
    : [...(children as ReadonlyMap<string, TerraformValue>).values()].some((item) => item.sensitive);
  // Set elements are identified by their full value, so their marks belong to the set.
  const promoteSetMarks = value.type.kind === 'set' && Array.isArray(children) && descendantsSensitive;
  const promoteEphemeralMarks = value.type.kind === 'set' && Array.isArray(children) && children.some(containsEphemeralValue);
  const marked = isSensitiveMark(value) || promoteSetMarks;
  let updatedChildren = promoteSetMarks ? (children as readonly TerraformValue[]).map(stripSensitiveMarks) : children;
  if (promoteEphemeralMarks) updatedChildren = (updatedChildren as readonly TerraformValue[]).map(stripEphemeralMarks);
  return {
    ...value,
    value: updatedChildren,
    sensitive: marked || descendantsSensitive,
    sensitiveMark: marked,
    ...(promoteEphemeralMarks ? { ephemeral: true } : {}),
  };
}

export function withSensitivePath(value: TerraformValue, path: TerraformValuePath): TerraformValue {
  if (path.length === 0) return withSensitive(value, true);
  if (value.state !== 'known') return value;
  const [step, ...remaining] = path;
  if (!step) return value;
  if (step.kind === 'attribute') {
    if (value.type.kind !== 'object') return value;
    const values = value.value as ReadonlyMap<string, TerraformValue>;
    const child = values.get(step.name);
    if (!child) return value;
    const updated = new Map(values);
    updated.set(step.name, withSensitivePath(child, remaining));
    return replaceValueChildren(value, updated);
  }
  if (value.type.kind === 'map') {
    if (step.key.type.kind !== 'string' || step.key.state !== 'known') return value;
    const values = value.value as ReadonlyMap<string, TerraformValue>;
    const key = step.key.value as string;
    const child = values.get(key);
    if (!child) return value;
    const updated = new Map(values);
    updated.set(key, withSensitivePath(child, remaining));
    return replaceValueChildren(value, updated);
  }
  if (value.type.kind !== 'tuple' && value.type.kind !== 'list' && value.type.kind !== 'set') return value;
  const values = value.value as readonly TerraformValue[];
  let index = -1;
  if (value.type.kind === 'set') {
    index = values.findIndex((item) => terraformValuesEqual(item, step.key));
  } else if (step.key.type.kind === 'number' && step.key.state === 'known') {
    const number = step.key.value as TerraformNumber;
    if (number.denominator === 1n && number.numerator >= 0n && number.numerator <= BigInt(Number.MAX_SAFE_INTEGER)) {
      index = Number(number.numerator);
    }
  }
  if (index < 0 || index >= values.length) return value;
  const updated = [...values];
  updated[index] = withSensitivePath(updated[index]!, remaining);
  return replaceValueChildren(value, updated);
}

export function sensitiveValuePaths(value: TerraformValue): readonly TerraformValuePath[] {
  const result: TerraformValuePath[] = [];
  const visit = (current: TerraformValue, path: TerraformValuePath): void => {
    if (isSensitiveMark(current)) {
      result.push(path);
      return;
    }
    if (current.state !== 'known') return;
    if (current.type.kind === 'object') {
      for (const [name, child] of current.value as ReadonlyMap<string, TerraformValue>) {
        visit(child, [...path, { kind: 'attribute', name }]);
      }
      return;
    }
    if (current.type.kind === 'map') {
      for (const [name, child] of current.value as ReadonlyMap<string, TerraformValue>) {
        visit(child, [...path, { kind: 'index', key: stringValue(name) }]);
      }
      return;
    }
    if (current.type.kind === 'tuple' || current.type.kind === 'list') {
      for (const [index, child] of (current.value as readonly TerraformValue[]).entries()) {
        visit(child, [...path, { kind: 'index', key: numberValue(BigInt(index)) }]);
      }
      return;
    }
    if (current.type.kind === 'set') {
      for (const child of current.value as readonly TerraformValue[]) {
        visit(child, [...path, { kind: 'index', key: child }]);
      }
    }
  };
  visit(value, []);
  return result;
}

export function sensitivePathsJson(value: TerraformValue): string {
  const paths = sensitiveValuePaths(value).map((path) => `[${path.map((step) => step.kind === 'attribute'
    ? `{"type":"get_attr","value":${JSON.stringify(step.name)}}`
    : `{"type":"index","value":{"value":${toJsonText(step.key)},"type":${JSON.stringify(terraformTypeToConstraintJson(step.key.type))}}}`).join(',')}]`);
  return `[${paths.join(',')}]`;
}

export function terraformTypeToConstraintJson(type: TerraformType): unknown {
  switch (type.kind) {
    case 'dynamic': return 'dynamic';
    case 'string':
    case 'number':
    case 'bool': return type.kind;
    case 'list':
    case 'set':
    case 'map': return [type.kind, terraformTypeToConstraintJson(type.elementType)];
    case 'tuple': return ['tuple', type.elements.map(terraformTypeToConstraintJson)];
    case 'object': return ['object', Object.fromEntries([...type.attributes].map(([name, attributeType]) => [name, terraformTypeToConstraintJson(attributeType)]))];
    case 'null': return 'dynamic';
  }
}

export function sensitiveMarksEqual(left: TerraformValue, right: TerraformValue): boolean {
  return sensitivePathsJson(left) === sensitivePathsJson(right);
}

export function inheritSensitiveMarks(value: TerraformValue, source: TerraformValue): TerraformValue {
  if (value.state !== 'known') return source.sensitive ? withSensitive(value, true) : value;
  let result = withSensitive(value, isSensitiveMark(value) || isSensitiveMark(source));
  for (const path of sensitiveValuePaths(source)) result = withSensitivePath(result, path);
  return result;
}

export function mergeValueMarks(left: TerraformValue, right: TerraformValue): TerraformValue {
  let merged = left;
  if (left.state === 'known' && right.state === 'known'
    && (left.type.kind === 'object' || left.type.kind === 'map')
    && (right.type.kind === 'object' || right.type.kind === 'map')) {
    const leftValues = left.value as ReadonlyMap<string, TerraformValue>;
    const rightValues = right.value as ReadonlyMap<string, TerraformValue>;
    if (leftValues.size === rightValues.size && [...leftValues.keys()].every((key) => rightValues.has(key))) {
      merged = replaceValueChildren(left, new Map([...leftValues].map(([key, value]) => [
        key,
        mergeValueMarks(value, rightValues.get(key)!),
      ])));
    }
  } else if (left.state === 'known' && right.state === 'known'
    && (left.type.kind === 'tuple' || left.type.kind === 'list' || left.type.kind === 'set')
    && (right.type.kind === 'tuple' || right.type.kind === 'list' || right.type.kind === 'set')) {
    const leftValues = left.value as readonly TerraformValue[];
    const rightValues = right.value as readonly TerraformValue[];
    if (leftValues.length === rightValues.length) {
      merged = replaceValueChildren(left, leftValues.map((value, index) => mergeValueMarks(value, rightValues[index]!)));
    }
  }
  return withEphemeral(withSensitive(merged, isSensitiveMark(left) || isSensitiveMark(right)), left.ephemeral === true || right.ephemeral === true);
}

export function withEphemeral(value: TerraformValue, ephemeral: boolean): TerraformValue {
  if (value.ephemeral === ephemeral) return value;
  if (ephemeral) return { ...value, ephemeral: true };
  const { ephemeral: _ephemeral, ...result } = value;
  return result;
}

export function containsEphemeralValue(value: TerraformValue): boolean {
  if (value.ephemeral) return true;
  if (value.state === 'null') return false;
  if (value.state !== 'known') return false;
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    return [...(value.value as ReadonlyMap<string, TerraformValue>).values()].some(containsEphemeralValue);
  }
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    return (value.value as readonly TerraformValue[]).some(containsEphemeralValue);
  }
  return false;
}

export function stripEphemeralValues(value: TerraformValue): TerraformValue {
  if (value.state === 'null') return withEphemeral(value, false);
  if (value.ephemeral) {
    return value.state === 'unknown'
      ? unknownValue(value.type, value.sensitive)
      : { ...nullValue(value.sensitive), type: value.type };
  }
  if (value.state !== 'known') return value;
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    const values = value.value as ReadonlyMap<string, TerraformValue>;
    const stripped = new Map([...values].map(([name, child]) => [name, stripEphemeralValues(child)]));
    return replaceValueChildren(value, stripped);
  }
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    return replaceValueChildren(value, (value.value as readonly TerraformValue[]).map(stripEphemeralValues));
  }
  return value;
}

export function stripEphemeralMarks(value: TerraformValue): TerraformValue {
  let result = value;
  if (value.state === 'known' && (value.type.kind === 'object' || value.type.kind === 'map')) {
    result = replaceValueChildren(value, new Map([...(value.value as ReadonlyMap<string, TerraformValue>)]
      .map(([name, child]) => [name, stripEphemeralMarks(child)])));
  } else if (value.state === 'known' && (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set')) {
    result = replaceValueChildren(value, (value.value as readonly TerraformValue[]).map(stripEphemeralMarks));
  }
  return withEphemeral(result, false);
}

export function ephemeralValuesAsNull(value: TerraformValue): TerraformValue {
  if (value.ephemeral) {
    return { ...nullValue(value.sensitive), type: value.type };
  }
  if (value.state !== 'known') return value;
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    const values = value.value as ReadonlyMap<string, TerraformValue>;
    return replaceValueChildren(value, new Map([...values].map(([name, child]) => [name, ephemeralValuesAsNull(child)])));
  }
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    return replaceValueChildren(value, (value.value as readonly TerraformValue[]).map(ephemeralValuesAsNull));
  }
  return value;
}

export function stripSensitiveMarks(value: TerraformValue): TerraformValue {
  if (value.state !== 'known') return withSensitive(value, false);
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    const values = value.value as ReadonlyMap<string, TerraformValue>;
    return withSensitive(
      replaceValueChildren(value, new Map([...values].map(([name, child]) => [name, stripSensitiveMarks(child)]))),
      false,
    );
  }
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    return withSensitive(replaceValueChildren(value, (value.value as readonly TerraformValue[]).map(stripSensitiveMarks)), false);
  }
  return withSensitive(value, false);
}

export function typeName(type: TerraformType): string {
  switch (type.kind) {
    case 'tuple': return `tuple([${type.elements.map(typeName).join(', ')}])`;
    case 'object': {
      const attributes = [...type.attributes].map(([key, attributeType]) => `${key}=${typeName(attributeType)}`);
      return `object({${attributes.join(', ')}})`;
    }
    case 'list':
    case 'set':
    case 'map': return `${type.kind}(${typeName(type.elementType)})`;
    default: return type.kind;
  }
}

export function formatValue(value: TerraformValue, redactSensitive = false): string {
  if (redactSensitive && isSensitiveMark(value)) return '(sensitive value)';
  if (value.ephemeral) return '(ephemeral value)';
  if (value.state === 'unknown') return '(known after apply)';
  if (value.state === 'null') return 'null';
  const payload = value.value;
  switch (value.type.kind) {
    case 'string': return JSON.stringify(payload as string);
    case 'number': return numberToString(payload as TerraformNumber);
    case 'bool': return String(payload);
    case 'tuple':
    case 'list':
    case 'set': return `[${(payload as readonly TerraformValue[]).map((item) => formatValue(item, redactSensitive)).join(', ')}]`;
    case 'object':
    case 'map': return `{${[...(payload as ReadonlyMap<string, TerraformValue>)]
      .map(([key, item]) => `${JSON.stringify(key)} = ${formatValue(item, redactSensitive)}`)
      .join(', ')}}`;
    case 'dynamic':
    case 'null': return 'null';
  }
}

export function terraformValuesEqual(left: TerraformValue, right: TerraformValue): boolean {
  if (left.state !== right.state) return false;
  if (left.state === 'null') return true;
  if (left.type.kind !== right.type.kind) return false;
  if (left.state === 'unknown') return true;
  if (left.type.kind === 'number' && right.type.kind === 'number') {
    const a = left.value as TerraformNumber;
    const b = right.value as TerraformNumber;
    return numbersEqual(a, b);
  }
  if (left.type.kind === 'tuple' || left.type.kind === 'list' || left.type.kind === 'set') {
    if (right.type.kind !== 'tuple' && right.type.kind !== 'list' && right.type.kind !== 'set') return false;
    const a = left.value as readonly TerraformValue[];
    const b = right.value as readonly TerraformValue[];
    return a.length === b.length && a.every((item, index) => terraformValuesEqual(item, b[index]!));
  }
  if (left.type.kind === 'object' || left.type.kind === 'map') {
    if (right.type.kind !== 'object' && right.type.kind !== 'map') return false;
    const a = left.value as ReadonlyMap<string, TerraformValue>;
    const b = right.value as ReadonlyMap<string, TerraformValue>;
    return a.size === b.size && [...a].every(([key, item]) => {
      const other = b.get(key);
      return other !== undefined && terraformValuesEqual(item, other);
    });
  }
  return left.value === right.value;
}

export function terraformValuesRawEqual(left: TerraformValue, right: TerraformValue): boolean {
  return terraformTypesEqual(left.type, right.type) && terraformValuesEqual(left, right);
}

export function terraformTypesEqual(left: TerraformType, right: TerraformType): boolean {
  if ((left.kind === 'null' || left.kind === 'dynamic') && (right.kind === 'null' || right.kind === 'dynamic')) return true;
  if (left.kind !== right.kind) return false;
  if (left.kind === 'list' || left.kind === 'set' || left.kind === 'map') {
    return (right.kind === 'list' || right.kind === 'set' || right.kind === 'map')
      && terraformTypesEqual(left.elementType, right.elementType);
  }
  if (left.kind === 'tuple') {
    return right.kind === 'tuple' && left.elements.length === right.elements.length
      && left.elements.every((element, index) => terraformTypesEqual(element, right.elements[index]!));
  }
  if (left.kind === 'object') {
    return right.kind === 'object' && left.attributes.size === right.attributes.size
      && [...left.attributes].every(([name, type]) => {
        const other = right.attributes.get(name);
        return !!other && terraformTypesEqual(type, other);
      });
  }
  return true;
}

export function toJsonText(value: TerraformValue): string {
  if (value.state === 'unknown') throw new Error('Cannot encode an unknown value as JSON.');
  if (value.state === 'null') return 'null';
  const payload = value.value;
  switch (value.type.kind) {
    case 'string': return JSON.stringify(payload as string);
    case 'number':
      if (isInfiniteNumber(payload as TerraformNumber)) throw new Error('Cannot encode infinity as JSON.');
      return numberToString(payload as TerraformNumber);
    case 'bool': return String(payload);
    case 'tuple':
    case 'list':
    case 'set': return `[${(payload as readonly TerraformValue[]).map(toJsonText).join(',')}]`;
    case 'object':
    case 'map': return `{${[...(payload as ReadonlyMap<string, TerraformValue>)]
      .map(([key, item]) => `${JSON.stringify(key)}:${toJsonText(item)}`)
      .join(',')}}`;
    case 'dynamic':
    case 'null': return 'null';
  }
}
