import {
  nullValue,
  objectValue,
  isSensitiveMark,
  replaceValueChildren,
  type TerraformValue,
} from '../runtime/value.js';
import type {
  ProviderAttributeSchema,
  ProviderBlockSchema,
  ProviderNestedBlockSchema,
} from './schema-model.js';

export function stripWriteOnlyValues(value: TerraformValue, schema: ProviderBlockSchema): TerraformValue {
  if (value.state !== 'known' || value.type.kind !== 'object') return value;
  const values = new Map(value.value as ReadonlyMap<string, TerraformValue>);
  for (const [name, attribute] of schema.attributes) {
    const child = values.get(name);
    if (child) values.set(name, stripWriteOnlyAttribute(child, attribute));
  }
  for (const [name, block] of schema.nestedBlocks) {
    const child = values.get(name);
    if (child) values.set(name, stripWriteOnlyNestedBlock(child, block));
  }
  return { ...objectValue(values, isSensitiveMark(value)), type: schema.valueType };
}

export function assertNoWriteOnlyValues(value: TerraformValue, schema: ProviderBlockSchema, address: string): void {
  if (value.state !== 'known' || value.type.kind !== 'object') return;
  const values = value.value as ReadonlyMap<string, TerraformValue>;
  for (const [name, attribute] of schema.attributes) {
    const child = values.get(name);
    if (child) assertNoWriteOnlyAttribute(child, attribute, `${address}.${name}`);
  }
  for (const [name, block] of schema.nestedBlocks) {
    const child = values.get(name);
    if (child) assertNoWriteOnlyNestedBlock(child, block, `${address}.${name}`);
  }
}

function stripWriteOnlyAttribute(value: TerraformValue, attribute: ProviderAttributeSchema): TerraformValue {
  if (attribute.writeOnly) return { ...nullValue(isSensitiveMark(value)), type: attribute.type };
  if (!attribute.nestedAttributes) return value;
  const schemas = attribute.nestedAttributes;
  const mode = attribute.nestedMode ?? 'single';
  if (mode === 'list' || mode === 'set') {
    if (value.state !== 'known' || !isSequence(value)) return value;
    return replaceValueChildren(value, (value.value as readonly TerraformValue[]).map((item) => stripNestedObject(item, schemas)));
  }
  if (mode === 'map') {
    if (value.state !== 'known' || !isMap(value)) return value;
    return replaceValueChildren(value, new Map([...(value.value as ReadonlyMap<string, TerraformValue>)]
      .map(([key, item]) => [key, stripNestedObject(item, schemas)])));
  }
  return stripNestedObject(value, schemas);
}

function stripNestedObject(value: TerraformValue, schemas: ReadonlyMap<string, ProviderAttributeSchema>): TerraformValue {
  if (value.state !== 'known' || !isMap(value)) return value;
  const values = new Map(value.value as ReadonlyMap<string, TerraformValue>);
  for (const [name, attribute] of schemas) {
    const child = values.get(name);
    if (child) values.set(name, stripWriteOnlyAttribute(child, attribute));
  }
  return { ...objectValue(values, isSensitiveMark(value)), type: value.type };
}

function stripWriteOnlyNestedBlock(value: TerraformValue, block: ProviderNestedBlockSchema): TerraformValue {
  if (value.state !== 'known') return value;
  if (block.mode === 'list' || block.mode === 'set') {
    if (!isSequence(value)) return value;
    return replaceValueChildren(value, (value.value as readonly TerraformValue[]).map((item) => stripWriteOnlyValues(item, block.schema)));
  }
  if (block.mode === 'map') {
    if (!isMap(value)) return value;
    return replaceValueChildren(value, new Map([...(value.value as ReadonlyMap<string, TerraformValue>)]
      .map(([key, item]) => [key, stripWriteOnlyValues(item, block.schema)])));
  }
  return stripWriteOnlyValues(value, block.schema);
}

function assertNoWriteOnlyAttribute(value: TerraformValue, attribute: ProviderAttributeSchema, path: string): void {
  if (value.state === 'null') return;
  if (attribute.writeOnly) throw new Error(`Provider returned a value for write-only attribute ${path} in resource state.`);
  if (!attribute.nestedAttributes || value.state !== 'known') return;
  const schemas = attribute.nestedAttributes;
  const mode = attribute.nestedMode ?? 'single';
  if (mode === 'list' || mode === 'set') {
    if (!isSequence(value)) return;
    for (const [index, item] of (value.value as readonly TerraformValue[]).entries()) {
      assertNoWriteOnlyNestedObject(item, schemas, `${path}[${index}]`);
    }
    return;
  }
  if (mode === 'map') {
    if (!isMap(value)) return;
    for (const [key, item] of value.value as ReadonlyMap<string, TerraformValue>) {
      assertNoWriteOnlyNestedObject(item, schemas, `${path}.${key}`);
    }
    return;
  }
  assertNoWriteOnlyNestedObject(value, schemas, path);
}

function assertNoWriteOnlyNestedObject(
  value: TerraformValue,
  schemas: ReadonlyMap<string, ProviderAttributeSchema>,
  path: string,
): void {
  if (value.state !== 'known' || !isMap(value)) return;
  const values = value.value as ReadonlyMap<string, TerraformValue>;
  for (const [name, attribute] of schemas) {
    const child = values.get(name);
    if (child) assertNoWriteOnlyAttribute(child, attribute, `${path}.${name}`);
  }
}

function assertNoWriteOnlyNestedBlock(value: TerraformValue, block: ProviderNestedBlockSchema, path: string): void {
  if (value.state !== 'known') return;
  if (block.mode === 'list' || block.mode === 'set') {
    if (!isSequence(value)) return;
    for (const [index, item] of (value.value as readonly TerraformValue[]).entries()) {
      assertNoWriteOnlyValues(item, block.schema, `${path}[${index}]`);
    }
  } else if (block.mode === 'map') {
    if (!isMap(value)) return;
    for (const [name, item] of value.value as ReadonlyMap<string, TerraformValue>) {
      assertNoWriteOnlyValues(item, block.schema, `${path}.${name}`);
    }
  } else {
    assertNoWriteOnlyValues(value, block.schema, path);
  }
}

function isSequence(value: TerraformValue): boolean {
  return value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set';
}

function isMap(value: TerraformValue): boolean {
  return value.type.kind === 'object' || value.type.kind === 'map';
}
