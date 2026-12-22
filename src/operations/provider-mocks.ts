import { randomBytes } from 'node:crypto';
import { convertValueToType } from '../runtime/type-constraints.js';
import {
  booleanValue,
  dynamicType,
  listValue,
  mapValue,
  nullValue,
  numberValue,
  objectValue,
  setValue,
  stringValue,
  tupleValue,
  unknownValue,
  type TerraformType,
  type TerraformValue,
} from '../runtime/value.js';
import {
  markProviderSensitiveValues,
  type ProviderAttributeSchema,
  type ProviderBlockSchema,
} from '../providers/schema-model.js';
import type { TestOverrides } from './test-overrides.js';

export type MockOverrideDuring = 'plan' | 'apply';

export interface ProviderMockDefaults {
  readonly defaults: ReadonlyMap<string, TerraformValue>;
  readonly overrideDuring?: MockOverrideDuring;
}

export interface ProviderMockConfiguration {
  readonly overrideDuring: MockOverrideDuring;
  readonly resources: ReadonlyMap<string, ProviderMockDefaults>;
  readonly dataSources: ReadonlyMap<string, ProviderMockDefaults>;
  readonly overrides?: TestOverrides;
}

export interface ProviderMockOperation {
  readonly schema: ProviderBlockSchema;
  readonly defaults: ReadonlyMap<string, TerraformValue>;
  readonly overrideDuring: MockOverrideDuring;
  readonly configureProvider?: boolean;
}

export function providerMockKey(localName: string, alias?: string): string {
  return `${localName}|${alias ?? ''}`;
}

export function providerMockOperation(
  provider: ProviderMockConfiguration,
  schema: ProviderBlockSchema,
  kind: 'resource' | 'data',
  typeName: string,
): ProviderMockOperation {
  const selection = (kind === 'resource' ? provider.resources : provider.dataSources).get(typeName);
  return {
    schema,
    defaults: selection?.defaults ?? new Map(),
    overrideDuring: selection?.overrideDuring ?? provider.overrideDuring,
  };
}

export function applyProviderMockValues(
  configured: TerraformValue,
  schema: ProviderBlockSchema,
  defaults: ReadonlyMap<string, TerraformValue>,
  generateComputed: boolean,
): TerraformValue {
  if (configured.state !== 'known' || configured.type.kind !== 'object' && configured.type.kind !== 'map') {
    return configured;
  }
  const configuredValues = configured.value as ReadonlyMap<string, TerraformValue>;
  const result = new Map<string, TerraformValue>();
  for (const [name, attribute] of schema.attributes) {
    const current = configuredValues.get(name) ?? { ...nullValue(), type: attribute.type };
    result.set(name, mockAttributeValue(current, attribute, defaults.get(name), generateComputed));
  }
  for (const [name, nested] of schema.nestedBlocks) {
    const current = configuredValues.get(name);
    if (!current) continue;
    result.set(name, mockNestedBlockValue(current, nested.schema, defaults.get(name), generateComputed));
  }
  for (const [name, value] of configuredValues) {
    if (!result.has(name)) result.set(name, value);
  }
  return markProviderSensitiveValues({
    ...objectValue(result, configured.sensitiveMark ?? configured.sensitive),
    type: schema.valueType,
  }, schema);
}

function mockAttributeValue(
  current: TerraformValue,
  schema: ProviderAttributeSchema,
  defaultValue: TerraformValue | undefined,
  generateComputed: boolean,
): TerraformValue {
  if (schema.computed && (current.state === 'null' || current.state === 'unknown')) {
    if (defaultValue !== undefined) {
      return generateComputed
        ? convertValueToType(defaultValue, schema.type)
        : unknownValue(schema.type, schema.sensitive);
    }
    return generateComputed ? generateMockAttributeValue(schema) : unknownValue(schema.type, schema.sensitive);
  }
  if (schema.nestedAttributes) {
    return mapNestedAttributeValue(current, schema, defaultValue, generateComputed);
  }
  return current;
}

function generateMockAttributeValue(schema: ProviderAttributeSchema): TerraformValue {
  if (!schema.nestedAttributes) return generateMockValue(schema.type);
  const mode = schema.nestedMode ?? 'single';
  if (mode === 'list' && schema.type.kind === 'list') return { ...listValue([]), type: schema.type };
  if (mode === 'set' && schema.type.kind === 'set') return { ...setValue([]), type: schema.type };
  if (mode === 'map' && schema.type.kind === 'map') return { ...mapValue(new Map()), type: schema.type };
  const values = new Map([...schema.nestedAttributes].map(([name, nested]) => [
    name,
    nested.required
      ? generateMockAttributeValue(nested)
      : { ...nullValue(nested.sensitive), type: nested.type },
  ]));
  return { ...objectValue(values), type: schema.type };
}

function mapNestedAttributeValue(
  current: TerraformValue,
  schema: ProviderAttributeSchema,
  defaults: TerraformValue | undefined,
  generateComputed: boolean,
): TerraformValue {
  if (current.state !== 'known' || !schema.nestedAttributes) return current;
  const mapObject = (value: TerraformValue, defaultObject: TerraformValue | undefined): TerraformValue => {
    if (value.state !== 'known' || value.type.kind !== 'object' && value.type.kind !== 'map') return value;
    const entries = value.value as ReadonlyMap<string, TerraformValue>;
    const defaultEntries = defaultObject?.state === 'known' && (defaultObject.type.kind === 'object' || defaultObject.type.kind === 'map')
      ? defaultObject.value as ReadonlyMap<string, TerraformValue>
      : new Map<string, TerraformValue>();
    const result = new Map<string, TerraformValue>();
    for (const [name, nestedSchema] of schema.nestedAttributes!) {
      const child = entries.get(name) ?? { ...nullValue(), type: nestedSchema.type };
      result.set(name, mockAttributeValue(child, nestedSchema, defaultEntries.get(name), generateComputed));
    }
    for (const [name, child] of entries) if (!result.has(name)) result.set(name, child);
    return { ...objectValue(result, value.sensitiveMark ?? value.sensitive), type: value.type };
  };
  if (current.type.kind === 'map') {
    const currentEntries = current.value as ReadonlyMap<string, TerraformValue>;
    const defaultEntries = defaults?.state === 'known' && (defaults.type.kind === 'map' || defaults.type.kind === 'object')
      ? defaults.value as ReadonlyMap<string, TerraformValue>
      : new Map<string, TerraformValue>();
    const mapped = new Map([...currentEntries].map(([key, child]) => [key, mapObject(child, defaultEntries.get(key))]));
    return { ...current, value: mapped };
  }
  if (current.type.kind === 'tuple' || current.type.kind === 'list' || current.type.kind === 'set') {
    const defaultsArray = defaults?.state === 'known'
      && (defaults.type.kind === 'tuple' || defaults.type.kind === 'list' || defaults.type.kind === 'set')
      ? defaults.value as readonly TerraformValue[]
      : [];
    const mapped = (current.value as readonly TerraformValue[]).map((child, index) => mapObject(child, defaultsArray[index]));
    return { ...current, value: mapped };
  }
  return mapObject(current, defaults);
}

function mockNestedBlockValue(
  current: TerraformValue,
  schema: ProviderBlockSchema,
  defaults: TerraformValue | undefined,
  generateComputed: boolean,
): TerraformValue {
  const defaultMap = defaults?.state === 'known' && (defaults.type.kind === 'object' || defaults.type.kind === 'map')
    ? defaults.value as ReadonlyMap<string, TerraformValue>
    : new Map<string, TerraformValue>();
  if (current.state !== 'known') return current;
  if (current.type.kind === 'tuple' || current.type.kind === 'list' || current.type.kind === 'set') {
    const currentItems = current.value as readonly TerraformValue[];
    const defaultItems = defaults?.state === 'known'
      && (defaults.type.kind === 'tuple' || defaults.type.kind === 'list' || defaults.type.kind === 'set')
      ? defaults.value as readonly TerraformValue[]
      : [];
    const items = currentItems.map((value, index) => applyProviderMockValues(
      value,
      schema,
      defaultItems[index]?.state === 'known'
        && (defaultItems[index]!.type.kind === 'object' || defaultItems[index]!.type.kind === 'map')
        ? defaultItems[index]!.value as ReadonlyMap<string, TerraformValue>
        : defaultMap,
      generateComputed,
    ));
    return { ...current, value: items };
  }
  if (current.type.kind === 'map') {
    const currentEntries = current.value as ReadonlyMap<string, TerraformValue>;
    const defaultEntries = defaults?.state === 'known' && (defaults.type.kind === 'map' || defaults.type.kind === 'object')
      ? defaults.value as ReadonlyMap<string, TerraformValue>
      : new Map<string, TerraformValue>();
    const entries = new Map([...currentEntries].map(([key, value]) => {
      const defaultValue = defaultEntries.get(key);
      const blockDefaults = defaultValue?.state === 'known' && (defaultValue.type.kind === 'object' || defaultValue.type.kind === 'map')
        ? defaultValue.value as ReadonlyMap<string, TerraformValue>
        : defaultMap;
      return [key, applyProviderMockValues(value, schema, blockDefaults, generateComputed)];
    }));
    return { ...current, value: entries };
  }
  if (current.type.kind === 'object') {
    return applyProviderMockValues(current, schema, defaultMap, generateComputed);
  }
  return current;
}

function generateMockValue(type: TerraformType): TerraformValue {
  switch (type.kind) {
    case 'string': {
      const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
      return stringValue([...randomBytes(8)].map((byte) => alphabet[byte % alphabet.length]!).join(''));
    }
    case 'number': return numberValue(0n);
    case 'bool': return booleanValue(false);
    case 'tuple': return tupleValue(type.elements.map(generateMockValue));
    case 'list': return { ...listValue([]), type };
    case 'set': return { ...setValue([]), type };
    case 'map': return { ...mapValue(new Map()), type };
    case 'object': return objectValue(new Map([...type.attributes].map(([name, child]) => [name, generateMockValue(child)])));
    case 'null': return nullValue();
    case 'dynamic': return unknownValue(dynamicType);
  }
}
