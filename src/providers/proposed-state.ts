import {
  nullValue, replaceValueChildren, setValue, terraformValuesEqual, unknownValue,
  type TerraformType, type TerraformValue,
} from '../runtime/value.js';
import type { ProviderAttributeSchema, ProviderBlockSchema } from './schema-model.js';

type ObjectSchema = Pick<ProviderBlockSchema, 'attributes' | 'nestedBlocks'>;
type Nesting = 'single' | 'group' | 'list' | 'map' | 'set';

function entries(value: TerraformValue): ReadonlyMap<string, TerraformValue> | undefined {
  return value.state === 'known' && (value.type.kind === 'object' || value.type.kind === 'map')
    ? value.value as ReadonlyMap<string, TerraformValue> : undefined;
}

function elements(value: TerraformValue): readonly TerraformValue[] | undefined {
  return value.state === 'known' && (value.type.kind === 'list' || value.type.kind === 'set' || value.type.kind === 'tuple')
    ? value.value as readonly TerraformValue[] : undefined;
}

function absent(type: TerraformType, prior: TerraformValue): TerraformValue {
  return prior.state === 'unknown' ? unknownValue(type, prior.sensitive) : { ...nullValue(), type };
}

function attributeObject(attributes: ReadonlyMap<string, ProviderAttributeSchema>): ObjectSchema {
  return { attributes, nestedBlocks: new Map() };
}

export function proposeProviderState(schema: ObjectSchema, prior: TerraformValue, config: TerraformValue): TerraformValue {
  const configured = entries(config);
  if (!configured) return config;
  const previous = entries(prior);
  const result = new Map<string, TerraformValue>();
  for (const [name, attribute] of schema.attributes) {
    const value = configured.get(name) ?? { ...nullValue(), type: attribute.type };
    const old = previous?.get(name) ?? absent(attribute.type, prior);
    if (attribute.computed && value.state === 'null') {
      result.set(name, attribute.optional && attribute.nestedAttributes && hasConfiguredNestedValue(attribute.nestedAttributes, old)
        ? value : old);
    } else if (attribute.nestedAttributes) {
      const nested = attributeObject(attribute.nestedAttributes);
      result.set(name, proposeNested(nested, attribute.nestedMode ?? 'single', old, value));
    } else {
      result.set(name, value);
    }
  }
  for (const [name, nested] of schema.nestedBlocks) {
    const value = configured.get(name);
    if (!value) continue;
    const old = previous?.get(name) ?? absent(value.type, prior);
    result.set(name, proposeNested(nested.schema, nested.mode, old, value));
  }
  return replaceValueChildren(config, result);
}

function hasConfiguredNestedValue(attributes: ReadonlyMap<string, ProviderAttributeSchema>, value: TerraformValue): boolean {
  if (value.state === 'known' && value.type.kind === 'map') {
    return [...(value.value as ReadonlyMap<string, TerraformValue>).values()]
      .some((child) => hasConfiguredNestedValue(attributes, child));
  }
  const object = entries(value);
  if (object) {
    for (const [name, attribute] of attributes) {
      const child = object.get(name);
      if (!child || child.state === 'null') continue;
      if (attribute.nestedAttributes) {
        if (hasConfiguredNestedValue(attribute.nestedAttributes, child)) return true;
      } else if (!attribute.computed) return true;
    }
  }
  const list = elements(value);
  return !!list?.some((child) => hasConfiguredNestedValue(attributes, child));
}

function proposeNested(schema: ObjectSchema, mode: Nesting, prior: TerraformValue, config: TerraformValue): TerraformValue {
  if (config.state !== 'known') return config;
  if (mode === 'single' || mode === 'group') return proposeProviderState(schema, prior, config);
  if (mode === 'map') {
    const values = entries(config);
    if (!values) return config;
    const old = entries(prior);
    const result = new Map<string, TerraformValue>();
    for (const [key, value] of values) {
      result.set(key, proposeProviderState(schema, old?.get(key) ?? absent(value.type, prior), value));
    }
    return replaceValueChildren(config, result);
  }
  const values = elements(config);
  if (!values) return config;
  const old = elements(prior) ?? [];
  const used = new Set<number>();
  const result = values.map((value, index) => {
    let previous: TerraformValue | undefined;
    if (mode === 'set') {
      const match = old.findIndex((candidate, candidateIndex) =>
        !used.has(candidateIndex) && matchesConfiguration(schema, candidate, value));
      if (match >= 0) {
        used.add(match);
        previous = old[match];
      }
    } else {
      previous = old[index];
    }
    return proposeProviderState(schema, previous ?? absent(value.type, prior), value);
  });
  const children = mode === 'set' ? setValue(result).value as readonly TerraformValue[] : result;
  return replaceValueChildren(config, children);
}

function matchesConfiguration(schema: ObjectSchema, prior: TerraformValue, config: TerraformValue): boolean {
  if (terraformValuesEqual(prior, config)) return true;
  const previous = entries(prior);
  const configured = entries(config);
  if (!previous || !configured) return false;
  for (const [name, attribute] of schema.attributes) {
    const old = previous.get(name);
    const value = configured.get(name);
    if (!old || !value) return false;
    if (terraformValuesEqual(old, value)) continue;
    if (attribute.computed && value.state === 'null') continue;
    if (!attribute.nestedAttributes || !matchesNested(
      attributeObject(attribute.nestedAttributes), attribute.nestedMode ?? 'single', old, value,
    )) return false;
  }
  for (const [name, nested] of schema.nestedBlocks) {
    const old = previous.get(name);
    const value = configured.get(name);
    if (!old || !value || !matchesNested(nested.schema, nested.mode, old, value)) return false;
  }
  return true;
}

function matchesNested(schema: ObjectSchema, mode: Nesting, prior: TerraformValue, config: TerraformValue): boolean {
  if (terraformValuesEqual(prior, config)) return true;
  if (mode === 'single' || mode === 'group') return matchesConfiguration(schema, prior, config);
  if (mode === 'set') return false;
  if (mode === 'map') {
    const old = entries(prior);
    const values = entries(config);
    return !!old && !!values && old.size === values.size && [...values].every(([key, value]) => {
      const previous = old.get(key);
      return !!previous && matchesConfiguration(schema, previous, value);
    });
  }
  const old = elements(prior);
  const values = elements(config);
  return !!old && !!values && old.length === values.length
    && values.every((value, index) => matchesConfiguration(schema, old[index]!, value));
}
