import type { Block, Body, Expression } from '../hcl/ast.js';
import { decodeProviderJsonBlocks } from '../config/json-model.js';
import { evaluateExpression, EvaluationError } from '../runtime/evaluator.js';
import { convertValueToType } from '../runtime/type-constraints.js';
import {
  containsEphemeralValue,
  isSensitiveMark,
  listValue,
  mapValue,
  nullValue,
  objectValue,
  setValue,
  unknownValue,
  withEphemeral,
  withSensitive,
  type TerraformType,
  type TerraformValue,
} from '../runtime/value.js';
import type { ProviderAttributeSchema, ProviderBlockSchema, ProviderNestedBlockSchema } from './schema-model.js';
import { expandDynamicProviderBlock, type ScopedProviderBlock } from './dynamic-blocks.js';
import { lifecycleConditions } from '../operations/conditions.js';

interface BodyMarks {
  readonly sensitive?: boolean;
  readonly ephemeral?: boolean;
}

export interface ProviderValueOptions {
  readonly role: 'provider' | 'resource' | 'data' | 'ephemeral' | 'action' | 'list';
  readonly computedAsUnknown?: boolean;
}

export function evaluateProviderBlock(
  block: Block | undefined,
  schema: ProviderBlockSchema,
  scope: Readonly<Record<string, TerraformValue>>,
  options: ProviderValueOptions,
): TerraformValue {
  if (block) block = decodeProviderJsonBlocks(block, schema);
  if (!block || options.role === 'provider' || options.role === 'action' || options.role === 'list') return evaluateBody(block?.body, schema, scope, options);
  lifecycleConditions(block);
  return evaluateBody({
    ...block.body,
    items: block.body.items.filter((item) => item.kind !== 'block' || item.type !== 'lifecycle'),
  }, schema, scope, options);
}

function evaluateBody(
  body: Body | undefined,
  schema: ProviderBlockSchema,
  scope: Readonly<Record<string, TerraformValue>>,
  options: ProviderValueOptions,
  marks: BodyMarks = {},
): TerraformValue {
  const items = body?.items ?? [];
  const values = new Map<string, TerraformValue>();
  for (const [name, attribute] of schema.attributes) {
    const configured = items.filter((item) => item.kind === 'attribute' && item.name === name);
    if (configured.length > 1) throw new Error(`Argument ${JSON.stringify(name)} is specified more than once.`);
    const expression = configured[0]?.kind === 'attribute' ? configured[0].value : undefined;
    if (!expression && attribute.required) throw new Error(`Required argument ${JSON.stringify(name)} is missing.`);
    let value: TerraformValue;
    if (expression) {
      const evaluated = evaluate(expression, scope);
      const marked = withEphemeral(withSensitive(evaluated, isSensitiveMark(evaluated) || marks.sensitive === true),
        evaluated.ephemeral === true || marks.ephemeral === true);
      value = normalizeAttribute(marked, attribute, options);
    } else if (options.computedAsUnknown && attribute.computed) {
      value = unknownValue(attribute.type, attribute.sensitive);
    } else {
      value = { ...nullValue(attribute.sensitive), type: attribute.type };
    }
    if (attribute.required && value.state === 'null') throw new Error(`Required argument ${JSON.stringify(name)} cannot be null.`);
    values.set(name, withSensitive(value, attribute.sensitive || isSensitiveMark(value)));
  }

  const nestedBlocks = new Map<string, ScopedProviderBlock[]>();
  const addBlock = (name: string, block: ScopedProviderBlock): void => {
    const group = nestedBlocks.get(name) ?? [];
    group.push(block);
    nestedBlocks.set(name, group);
  };
  for (const item of items) {
    if (item.kind === 'attribute') {
      if (schema.attributes.has(item.name)) continue;
      if (options.role !== 'action' && options.role !== 'list' && (item.name === 'provider' || item.name === 'depends_on') || (options.role === 'provider' && (item.name === 'alias' || item.name === 'version'))) continue;
      if ((item.name === 'count' || item.name === 'for_each')
        && options.role !== 'provider' && options.role !== 'action' && options.role !== 'list') continue;
      throw new Error(`Argument ${JSON.stringify(item.name)} is not defined in the provider schema.`);
    }
    if (item.type === 'dynamic') {
      for (const expanded of expandDynamicProviderBlock(item, schema.nestedBlocks, scope, marks)) {
        addBlock(expanded.block.type, expanded);
      }
      continue;
    }
    if (schema.nestedBlocks.has(item.type)) {
      addBlock(item.type, {
        block: item, scope,
        ...(marks.sensitive ? { sensitive: true } : {}),
        ...(marks.ephemeral ? { ephemeral: true } : {}),
      });
      continue;
    }
    if (options.role === 'resource' && (item.type === 'provisioner' || item.type === 'connection')) continue;
    if (item.type === 'lifecycle' || item.type === 'provisioner' || item.type === 'connection') {
      throw new Error(`The ${JSON.stringify(item.type)} block requires lifecycle support before this provider value can be planned.`);
    }
    throw new Error(`Nested block ${JSON.stringify(item.type)} is not defined in the provider schema.`);
  }

  for (const [name, nestedSchema] of schema.nestedBlocks) {
    values.set(name, evaluateNestedBlocks(nestedBlocks.get(name) ?? [], nestedSchema, options));
  }

  return { ...objectValue(values), type: schema.valueType };
}

function evaluateNestedBlocks(
  blocks: readonly ScopedProviderBlock[],
  schema: ProviderNestedBlockSchema,
  options: ProviderValueOptions,
): TerraformValue {
  const evaluateBlock = (entry: ScopedProviderBlock): TerraformValue => evaluateBody(
    entry.block.body,
    schema.schema,
    entry.scope,
    options,
    entry,
  );
  const elementType = schema.schema.valueType;
  const unknown = blocks.some((block) => block.unknown);
  if (unknown) {
    for (const block of blocks) evaluateBlock(block);
    const type: TerraformType = schema.mode === 'single' || schema.mode === 'group' ? elementType
      : schema.mode === 'map' ? { kind: 'map', elementType } : { kind: schema.mode, elementType };
    return unknownValue(type, blocks.some((block) => block.sensitive));
  }
  switch (schema.mode) {
    case 'single': {
      if (blocks.length > 1) throw new Error(`Nested block ${JSON.stringify(schema.name)} accepts at most one block.`);
      if (blocks.length === 0) return { ...nullValue(), type: elementType };
      return evaluateBlock(blocks[0]!);
    }
    case 'group':
      if (blocks.length > 1) throw new Error(`Nested block ${JSON.stringify(schema.name)} accepts at most one block.`);
      return blocks.length === 0
        ? evaluateBody(undefined, schema.schema, {}, options)
        : evaluateBlock(blocks[0]!);
    case 'list':
    case 'set': {
      assertCollectionLength(schema, blocks.length);
      const elements = blocks.map(evaluateBlock);
      const collectionType = schema.mode === 'list' ? { kind: 'list', elementType } as const : { kind: 'set', elementType } as const;
      return schema.mode === 'list'
        ? { ...listValue(elements), type: collectionType }
        : { ...setValue(elements), type: collectionType };
    }
    case 'map': {
      const values = new Map<string, TerraformValue>();
      for (const block of blocks) {
        if (block.block.labels.length !== 1) throw new Error(`Nested map block ${JSON.stringify(schema.name)} requires one label.`);
        const key = block.block.labels[0]!;
        if (values.has(key)) throw new Error(`Nested map block ${JSON.stringify(schema.name)} repeats label ${JSON.stringify(key)}.`);
        values.set(key, evaluateBlock(block));
      }
      const collectionType: TerraformType = { kind: 'map', elementType };
      return { ...mapValue(values), type: collectionType };
    }
  }
}

function normalizeAttribute(value: TerraformValue, schema: ProviderAttributeSchema, options: ProviderValueOptions): TerraformValue {
  if (options.role === 'data' && schema.writeOnly) {
    throw new Error(`Write-only argument ${JSON.stringify(schema.name)} is only valid for managed resources.`);
  }
  if (containsEphemeralValue(value)) {
    if (options.role === 'data') {
      throw new Error(`Ephemeral values cannot be used in data source argument ${JSON.stringify(schema.name)}.`);
    }
    if ((options.role === 'resource' || options.role === 'action') && !schema.writeOnly && !schema.nestedAttributes) {
      throw new Error(`Ephemeral values are not valid for ${JSON.stringify(schema.name)} because it is not a write-only attribute.`);
    }
  }
  if (value.state === 'null') return markAttributeValue({ ...value, type: schema.type }, schema);
  if (value.state === 'unknown') return markAttributeValue({ ...value, type: schema.type }, schema);
  if (!schema.nestedAttributes) {
    return markAttributeValue(convertValueToType(value, schema.type), schema);
  }
  const attributes = schema.nestedAttributes;
  const mode = schema.nestedMode ?? 'single';
  if (mode === 'list' || mode === 'set') {
    const values = sequence(value);
    const elements = values.map((item) => normalizeNestedObject(
      value.ephemeral ? withEphemeral(item, true) : item,
      attributes,
      options,
    ));
    const elementType = (schema.type.kind === 'list' || schema.type.kind === 'set') ? schema.type.elementType : { kind: 'dynamic' } as const;
    return markAttributeValue(mode === 'list'
      ? { ...listValue(elements, isSensitiveMark(value)), type: { kind: 'list', elementType: elementType as TerraformType } }
      : { ...setValue(elements, isSensitiveMark(value)), type: { kind: 'set', elementType: elementType as TerraformType } }, schema);
  }
  if (mode === 'map') {
    const entries = objectEntries(value);
    const elements = new Map([...entries].map(([key, item]) => [
      key,
      normalizeNestedObject(value.ephemeral ? withEphemeral(item, true) : item, attributes, options),
    ]));
    const elementType = schema.type.kind === 'map' ? schema.type.elementType : { kind: 'dynamic' } as const;
    return markAttributeValue({ ...mapValue(elements, isSensitiveMark(value)), type: { kind: 'map', elementType } }, schema);
  }
  return markAttributeValue(withSensitive(normalizeNestedObject(value, attributes, options), schema.sensitive || isSensitiveMark(value)), schema);
}

function markAttributeValue(value: TerraformValue, schema: ProviderAttributeSchema): TerraformValue {
  return withEphemeral(withSensitive(value, schema.sensitive || isSensitiveMark(value)), schema.writeOnly || value.ephemeral === true);
}

function normalizeNestedObject(
  value: TerraformValue,
  schema: ReadonlyMap<string, ProviderAttributeSchema>,
  options: ProviderValueOptions,
): TerraformValue {
  if (value.state === 'unknown') {
    return unknownValue(objectType(schema), value.sensitive);
  }
  const source = objectEntries(value);
  for (const name of source.keys()) {
    if (!schema.has(name)) throw new Error(`Nested object attribute ${JSON.stringify(name)} is not defined in the provider schema.`);
  }
  const values = new Map<string, TerraformValue>();
  for (const [name, attribute] of schema) {
    const configured = source.get(name);
    if (!configured && attribute.required) throw new Error(`Required nested attribute ${JSON.stringify(name)} is missing.`);
    const normalized = configured
      ? normalizeAttribute(value.ephemeral ? withEphemeral(configured, true) : configured, attribute, options)
      : options.computedAsUnknown && attribute.computed
        ? unknownValue(attribute.type, attribute.sensitive)
        : { ...nullValue(attribute.sensitive), type: attribute.type };
    if (attribute.required && normalized.state === 'null') throw new Error(`Required nested attribute ${JSON.stringify(name)} cannot be null.`);
    values.set(name, withSensitive(normalized, attribute.sensitive || isSensitiveMark(normalized)));
  }
  return { ...objectValue(values, isSensitiveMark(value)), type: objectType(schema) };
}

function objectType(schema: ReadonlyMap<string, ProviderAttributeSchema>): TerraformType {
  return { kind: 'object', attributes: new Map([...schema].map(([name, attribute]) => [name, attribute.type])) };
}

function evaluate(expression: Expression, scope: Readonly<Record<string, TerraformValue>>): TerraformValue {
  try {
    return evaluateExpression(expression, { scope });
  } catch (error) {
    if (error instanceof EvaluationError) throw new Error(error.message, { cause: error });
    throw error;
  }
}

function sequence(value: TerraformValue): readonly TerraformValue[] {
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') return value.value as readonly TerraformValue[];
  throw new Error(`Expected a collection value, received ${value.type.kind}.`);
}

function objectEntries(value: TerraformValue): ReadonlyMap<string, TerraformValue> {
  if (value.type.kind === 'object' || value.type.kind === 'map') return value.value as ReadonlyMap<string, TerraformValue>;
  throw new Error(`Expected an object value, received ${value.type.kind}.`);
}

function assertCollectionLength(schema: ProviderNestedBlockSchema, length: number): void {
  if (schema.minItems > 0 && length < schema.minItems) {
    throw new Error(`Nested block ${JSON.stringify(schema.name)} requires at least ${schema.minItems} items.`);
  }
  if (schema.maxItems > 0 && length > schema.maxItems) {
    throw new Error(`Nested block ${JSON.stringify(schema.name)} allows at most ${schema.maxItems} items.`);
  }
}
