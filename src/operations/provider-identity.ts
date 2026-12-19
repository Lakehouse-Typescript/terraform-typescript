import { parseHclJson, type JsonValue } from '../hcl/json.js';
import { decodeDynamicValue, encodeDynamicValue, type ProtocolDynamicValue } from '../providers/dynamic-value.js';
import type { ProviderIdentitySchema } from '../providers/schema-model.js';
import { terraformValueFromJson } from '../runtime/json-value.js';
import { convertValueToType } from '../runtime/type-constraints.js';
import type { TerraformValue } from '../runtime/value.js';
import { renderJson, type StateInstanceV4 } from '../state/statefile.js';
import { containsUnknown } from './provider-data-plan.js';

export function stateIdentityJson(instance: StateInstanceV4): { readonly json: string; readonly version: bigint } | undefined {
  let value: JsonValue | undefined = instance.raw.properties.find((property) => property.key === 'identity')?.value;
  if (!value || value.kind === 'null') return undefined;
  if (value.kind === 'string') {
    const parsed = parseHclJson(value.value, '<resource identity>');
    if (parsed.diagnostics.length) throw new Error('The stored resource identity is invalid.');
    value = parsed.value;
  }
  if (value?.kind !== 'object') throw new Error('The stored resource identity must be an object.');
  const version = instance.raw.properties.find((property) => property.key === 'identity_schema_version')?.value;
  const rawVersion = version?.kind === 'number' ? version.raw : version?.kind === 'string' ? version.value : '0';
  if (!/^\d+$/.test(rawVersion)) throw new Error('The stored resource identity version is invalid.');
  return { json: renderJson(value), version: BigInt(rawVersion) };
}

export function stateIdentityValue(json: string, schema: ProviderIdentitySchema): TerraformValue {
  const parsed = parseHclJson(json, '<resource identity>');
  if (parsed.diagnostics.length || parsed.value?.kind !== 'object') throw new Error('The stored resource identity is invalid.');
  return convertValueToType(terraformValueFromJson(parsed.value), schema.valueType);
}

export function identityEnvelope(value: TerraformValue, schema: ProviderIdentitySchema): { readonly identity_data: ProtocolDynamicValue } {
  return { identity_data: encodeDynamicValue(value, schema.valueType) };
}

export function identityBytes(value: TerraformValue, schema: ProviderIdentitySchema): string {
  return Buffer.from(encodeDynamicValue(value, schema.valueType).msgpack!).toString('base64');
}

export function readIdentityEnvelope(
  envelope: unknown, schema: ProviderIdentitySchema | undefined, address: string, allowUnknown = false,
): TerraformValue | undefined {
  if (!envelope || typeof envelope !== 'object') return undefined;
  const data = (envelope as { identity_data?: ProtocolDynamicValue }).identity_data;
  if (!data?.msgpack?.length && !data?.json?.length) return undefined;
  if (!schema) throw new Error(`Provider returned an identity without a schema for ${address}.`);
  const value = decodeDynamicValue(data, schema.valueType);
  if (value.state === 'null') return undefined;
  if (!allowUnknown && containsUnknown(value)) throw new Error(`Provider returned an unknown identity for ${address}.`);
  return value;
}
