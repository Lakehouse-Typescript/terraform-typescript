import type { ProviderAttributeSchema, ProviderBlockSchema } from '../providers/schema-model.js';
import { boolType, dynamicType, stringType, type TerraformType } from '../runtime/value.js';

function attribute(name: string, type: TerraformType, options: Partial<ProviderAttributeSchema> = {}): ProviderAttributeSchema {
  return { name, type, required: false, optional: false, computed: false, sensitive: false, writeOnly: false, ...options };
}

function block(attributes: readonly ProviderAttributeSchema[], nestedBlocks: ProviderBlockSchema['nestedBlocks'] = new Map()): ProviderBlockSchema {
  const fields = new Map(attributes.map((item) => [item.name, item]));
  return {
    version: 0, attributes: fields, nestedBlocks,
    valueType: { kind: 'object', attributes: new Map([
      ...attributes.map(({ name, type }) => [name, type] as const),
      ...[...nestedBlocks].map(([name, nested]) => [name, nested.schema.valueType] as const),
    ]) },
  };
}

export const TERRAFORM_DATA_SCHEMA = block([
  attribute('id', stringType), attribute('input', dynamicType),
  attribute('output', dynamicType), attribute('triggers_replace', dynamicType),
], new Map([['store', {
  name: 'store', mode: 'single', minItems: 0, maxItems: 1,
  schema: block([
    attribute('input', dynamicType, { writeOnly: true }), attribute('output', dynamicType),
    attribute('replace', boolType), attribute('sensitive', boolType),
    attribute('sensitive_output', dynamicType, { sensitive: true }), attribute('version', dynamicType),
  ]),
}]]));
