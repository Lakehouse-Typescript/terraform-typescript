import {
  nullValue,
  replaceValueChildren,
  withSensitive,
  type TerraformType,
  type TerraformValue,
} from '../runtime/value.js';
import { convertValueToType } from '../runtime/type-constraints.js';
import { terraformTypeFromConstraintJson } from './dynamic-value.js';

export interface ProviderAttributeSchema {
  readonly name: string;
  readonly type: TerraformType;
  readonly required: boolean;
  readonly optional: boolean;
  readonly computed: boolean;
  readonly sensitive: boolean;
  readonly writeOnly: boolean;
  readonly deprecated?: boolean;
  readonly nestedMode?: 'single' | 'list' | 'set' | 'map';
  readonly nestedAttributes?: ReadonlyMap<string, ProviderAttributeSchema>;
}

export interface ProviderNestedBlockSchema {
  readonly name: string;
  readonly mode: 'single' | 'group' | 'list' | 'set' | 'map';
  readonly schema: ProviderBlockSchema;
  readonly minItems: number;
  readonly maxItems: number;
}

export interface ProviderBlockSchema {
  readonly version: number;
  readonly attributes: ReadonlyMap<string, ProviderAttributeSchema>;
  readonly nestedBlocks: ReadonlyMap<string, ProviderNestedBlockSchema>;
  readonly valueType: TerraformType;
}

export interface ProviderProtocolSchema {
  readonly provider: ProviderBlockSchema;
  readonly resources: ReadonlyMap<string, ProviderBlockSchema>;
  readonly resourceIdentities: ReadonlyMap<string, ProviderIdentitySchema>;
  readonly dataSources: ReadonlyMap<string, ProviderBlockSchema>;
  readonly ephemeralResources: ReadonlyMap<string, ProviderBlockSchema>;
  readonly actions: ReadonlyMap<string, ProviderBlockSchema>;
  readonly listResources: ReadonlyMap<string, ProviderBlockSchema>;
}

export interface ProviderIdentitySchema {
  readonly version: number;
  readonly valueType: TerraformType;
  readonly importType: TerraformType;
}

export function normalizeProviderStateValue(value: TerraformValue, type: TerraformType): TerraformValue {
  if (value.state === 'null') return { ...value, type };
  if (value.state === 'unknown') return { ...value, type };
  switch (type.kind) {
    case 'dynamic': return value;
    case 'string':
    case 'number':
    case 'bool': return convertValueToType(value, type);
    case 'tuple':
    case 'list':
    case 'set': {
      if (value.type.kind !== 'tuple' && value.type.kind !== 'list' && value.type.kind !== 'set') {
        throw new Error('Provider state contains a non-collection value.');
      }
      const values = value.value as readonly TerraformValue[];
      if (type.kind === 'tuple' && values.length !== type.elements.length) {
        throw new Error('Provider state tuple length does not match its schema.');
      }
      const converted = values.map((item, index) => normalizeProviderStateValue(
        item,
        type.kind === 'tuple' ? type.elements[index]! : type.elementType,
      ));
      return { ...replaceValueChildren(value, converted), type };
    }
    case 'map':
    case 'object': {
      if (value.type.kind !== 'object' && value.type.kind !== 'map') {
        throw new Error('Provider state contains a non-object value.');
      }
      const source = value.value as ReadonlyMap<string, TerraformValue>;
      if (type.kind === 'map') {
        const converted = new Map([...source].map(([name, child]) => [name, normalizeProviderStateValue(child, type.elementType)]));
        return { ...replaceValueChildren(value, converted), type };
      }
      const converted = new Map<string, TerraformValue>();
      for (const [name, childType] of type.attributes) {
        converted.set(name, normalizeProviderStateValue(source.get(name) ?? nullValue(), childType));
      }
      return { ...replaceValueChildren(value, converted), type };
    }
    case 'null': return { ...nullValue(), type };
  }
}

export function parseProviderProtocolSchema(
  response: Record<string, unknown>,
  identityResponse: Record<string, unknown> = {},
): ProviderProtocolSchema {
  const provider = parseBlockSchema(asRecord(response.provider, 'Provider returned no provider configuration schema.'));
  return {
    provider,
    resources: parseSchemaMap(response.resource_schemas),
    resourceIdentities: parseIdentitySchemaMap(identityResponse.identity_schemas),
    dataSources: parseSchemaMap(response.data_source_schemas),
    ephemeralResources: parseSchemaMap(response.ephemeral_resource_schemas),
    actions: parseActionSchemaMap(response.action_schemas),
    listResources: parseSchemaMap(response.list_resource_schemas),
  };
}

function parseActionSchemaMap(value: unknown): ReadonlyMap<string, ProviderBlockSchema> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return new Map();
  return new Map(Object.entries(value).map(([name, entry]) => {
    const action = asRecord(entry, `Provider action schema for ${JSON.stringify(name)} is invalid.`);
    return [name, parseBlockSchema(asRecord(action.schema, 'Provider action has no configuration schema.'))];
  }));
}

export function providerTypeFromAttribute(attribute: Record<string, unknown>): TerraformType {
  return parseAttributeSchema(attribute).type;
}

export function markProviderSensitiveValues(value: TerraformValue, schema: ProviderBlockSchema): TerraformValue {
  if (value.state !== 'known' || value.type.kind !== 'object') return value;
  const source = value.value as ReadonlyMap<string, TerraformValue>;
  const values = new Map<string, TerraformValue>();
  for (const [name, child] of source) {
    const attribute = schema.attributes.get(name);
    const nestedBlock = schema.nestedBlocks.get(name);
    values.set(name, attribute
      ? markAttributeSensitive(child, attribute)
      : nestedBlock
        ? markNestedBlockSensitive(child, nestedBlock)
        : child);
  }
  return replaceValueChildren(value, values);
}

function markAttributeSensitive(value: TerraformValue, schema: ProviderAttributeSchema): TerraformValue {
  let result = value;
  if (result.state !== 'known') return schema.sensitive ? withSensitive(result, true) : result;
  if (schema.nestedAttributes) {
    const mode = schema.nestedMode ?? 'single';
    if (mode === 'single') {
      result = markNestedObjectSensitive(result, schema.nestedAttributes);
    } else if (result.state === 'known' && (result.type.kind === 'list' || result.type.kind === 'set' || result.type.kind === 'map')) {
      if (result.type.kind === 'map') {
        const values = result.value as ReadonlyMap<string, TerraformValue>;
        result = replaceValueChildren(result, new Map([...values].map(([key, child]) => [
          key,
          markNestedObjectSensitive(child, schema.nestedAttributes!),
        ])));
      } else {
        const values = result.value as readonly TerraformValue[];
        result = replaceValueChildren(result, values.map((child) => markNestedObjectSensitive(child, schema.nestedAttributes!)));
      }
    }
  }
  return schema.sensitive ? withSensitive(result, true) : result;
}

function markNestedBlockSensitive(value: TerraformValue, schema: ProviderNestedBlockSchema): TerraformValue {
  if (schema.mode === 'single' || schema.mode === 'group') return markProviderSensitiveValues(value, schema.schema);
  if (value.state !== 'known') return value;
  if (schema.mode === 'map' && value.type.kind === 'map') {
    const values = value.value as ReadonlyMap<string, TerraformValue>;
    return replaceValueChildren(value, new Map([...values].map(([key, child]) => [key, markProviderSensitiveValues(child, schema.schema)])));
  }
  if ((schema.mode === 'list' || schema.mode === 'set') && (value.type.kind === 'list' || value.type.kind === 'set' || value.type.kind === 'tuple')) {
    const values = value.value as readonly TerraformValue[];
    return replaceValueChildren(value, values.map((child) => markProviderSensitiveValues(child, schema.schema)));
  }
  return value;
}

function markNestedObjectSensitive(
  value: TerraformValue,
  schema: ReadonlyMap<string, ProviderAttributeSchema>,
): TerraformValue {
  if (value.state !== 'known' || (value.type.kind !== 'object' && value.type.kind !== 'map')) {
    return value;
  }
  const source = value.value as ReadonlyMap<string, TerraformValue>;
  const values = new Map<string, TerraformValue>();
  for (const [name, child] of source) {
    const attribute = schema.get(name);
    values.set(name, attribute ? markAttributeSensitive(child, attribute) : child);
  }
  return replaceValueChildren(value, values);
}

function parseAttributeSchema(attribute: Record<string, unknown>): ProviderAttributeSchema {
  const nested = attribute.nested_type;
  let type: TerraformType;
  let nestedMode: ProviderAttributeSchema['nestedMode'];
  let nestedAttributes: ReadonlyMap<string, ProviderAttributeSchema> | undefined;
  if (nested && typeof nested === 'object') {
    const nestedSchema = asRecord(nested, 'Provider returned an invalid nested attribute schema.');
    const nestedAttributeValues = Array.isArray(nestedSchema.attributes) ? nestedSchema.attributes : [];
    const parsedAttributes = new Map<string, ProviderAttributeSchema>();
    for (const item of nestedAttributeValues) {
      const child = asRecord(item, 'Provider returned an invalid nested attribute.');
      const name = requiredString(child.name, 'Provider nested attribute has no name.');
      parsedAttributes.set(name, parseAttributeSchema(child));
    }
    const elementType: TerraformType = { kind: 'object', attributes: new Map([...parsedAttributes].map(([name, child]) => [name, child.type])) };
    nestedAttributes = parsedAttributes;
    switch (enumValue(nestedSchema.nesting)) {
      case 'LIST': nestedMode = 'list'; type = { kind: 'list', elementType }; break;
      case 'SET': nestedMode = 'set'; type = { kind: 'set', elementType }; break;
      case 'MAP': nestedMode = 'map'; type = { kind: 'map', elementType }; break;
      default: nestedMode = 'single'; type = elementType;
    }
  } else {
    const encoded = bytes(attribute.type);
    try {
      type = terraformTypeFromConstraintJson(JSON.parse(encoded.toString('utf8')) as unknown);
    } catch (error) {
      throw new Error('Provider returned an invalid attribute type constraint.', { cause: error });
    }
  }
  const result: ProviderAttributeSchema = {
    name: requiredString(attribute.name, 'Provider attribute schema has no name.'),
    type,
    required: attribute.required === true,
    optional: attribute.optional === true,
    computed: attribute.computed === true,
    sensitive: attribute.sensitive === true,
    writeOnly: attribute.write_only === true,
    ...(attribute.deprecated === true || typeof attribute.deprecation_message === 'string' && attribute.deprecation_message.length > 0
      ? { deprecated: true } : {}),
    ...(nestedMode ? { nestedMode } : {}),
    ...(nestedAttributes ? { nestedAttributes } : {}),
  };
  return result;
}

function parseSchemaMap(value: unknown): ReadonlyMap<string, ProviderBlockSchema> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return new Map();
  return new Map(Object.entries(value).map(([name, schema]) => [
    name,
    parseBlockSchema(asRecord(schema, `Provider schema for ${JSON.stringify(name)} is invalid.`)),
  ]));
}

function parseIdentitySchemaMap(value: unknown): ReadonlyMap<string, ProviderIdentitySchema> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return new Map();
  const result = new Map<string, ProviderIdentitySchema>();
  for (const [name, schemaValue] of Object.entries(value)) {
    const schema = asRecord(schemaValue, `Provider identity schema for ${JSON.stringify(name)} is invalid.`);
    const attributes = new Map<string, TerraformType>();
    const optional = new Set<string>();
    for (const item of Array.isArray(schema.identity_attributes) ? schema.identity_attributes : []) {
      const attribute = asRecord(item, `Provider identity attribute for ${JSON.stringify(name)} is invalid.`);
      const attributeName = requiredString(attribute.name, 'Provider identity attribute has no name.');
      if (attribute.optional_for_import === true) optional.add(attributeName);
      const encodedType = bytes(attribute.type);
      try {
        attributes.set(attributeName, terraformTypeFromConstraintJson(JSON.parse(encodedType.toString('utf8')) as unknown));
      } catch (error) {
        throw new Error(`Provider identity attribute ${JSON.stringify(attributeName)} has an invalid type.`, { cause: error });
      }
    }
    result.set(name, {
      version: integer(schema.version),
      valueType: { kind: 'object', attributes },
      importType: { kind: 'object', attributes, ...(optional.size ? { optionalAttributes: optional } : {}) },
    });
  }
  return result;
}

function parseBlockSchema(value: Record<string, unknown>): ProviderBlockSchema {
  const schemaBlock = asRecord(value.block, 'Provider resource schema has no block.');
  const attributes = new Map<string, ProviderAttributeSchema>();
  const nestedBlocks = new Map<string, ProviderNestedBlockSchema>();
  for (const item of Array.isArray(schemaBlock.attributes) ? schemaBlock.attributes : []) {
    const attribute = asRecord(item, 'Provider returned an invalid attribute schema.');
    const parsed = parseAttributeSchema(attribute);
    attributes.set(parsed.name, parsed);
  }
  for (const item of Array.isArray(schemaBlock.block_types) ? schemaBlock.block_types : []) {
    const nested = asRecord(item, 'Provider returned an invalid nested block schema.');
    const name = requiredString(nested.type_name, 'Provider nested block schema has no name.');
    const mode = blockMode(nested.nesting);
    nestedBlocks.set(name, {
      name,
      mode,
      schema: parseBlockSchema({ version: '0', block: nested.block }),
      minItems: integer(nested.min_items),
      maxItems: integer(nested.max_items),
    });
  }
  const valueAttributes = new Map<string, TerraformType>();
  for (const [name, attribute] of attributes) valueAttributes.set(name, attribute.type);
  for (const [name, nested] of nestedBlocks) {
    const blockType: TerraformType = { kind: 'object', attributes: nested.schema.valueType.kind === 'object' ? nested.schema.valueType.attributes : new Map() };
    valueAttributes.set(name, nested.mode === 'list' || nested.mode === 'set' || nested.mode === 'map'
      ? { kind: nested.mode, elementType: blockType }
      : blockType);
  }
  return {
    version: integer(value.version),
    attributes,
    nestedBlocks,
    valueType: { kind: 'object', attributes: valueAttributes },
  };
}

function blockMode(value: unknown): ProviderNestedBlockSchema['mode'] {
  switch (enumValue(value)) {
    case 'SINGLE': return 'single';
    case 'GROUP': return 'group';
    case 'LIST': return 'list';
    case 'SET': return 'set';
    case 'MAP': return 'map';
    default: throw new Error(`Provider returned unsupported block nesting mode ${JSON.stringify(value)}.`);
  }
}

function bytes(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new Error('Provider attribute schema has no type constraint.');
}

function enumValue(value: unknown): string {
  return typeof value === 'string' ? value.toUpperCase() : String(value);
}

function integer(value: unknown): number {
  const result = typeof value === 'number' ? value : Number(value ?? 0);
  if (!Number.isSafeInteger(result)) throw new Error('Provider schema contains an invalid integer.');
  return result;
}

function requiredString(value: unknown, message: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(message);
  return value;
}

function asRecord(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}
