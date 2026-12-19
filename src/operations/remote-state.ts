import { type JsonObject, type JsonValue } from '../hcl/json.js';
import type { ProviderAttributeSchema, ProviderBlockSchema } from '../providers/schema-model.js';
import { dynamicType, objectValue, replaceValueChildren, sensitiveMarksEqual, stringType, terraformValuesEqual, toJsonText, withSensitive, type TerraformType, type TerraformValue } from '../runtime/value.js';
import { readStateLocation } from '../state/backend.js';
import { stateLocationForBackend } from '../state/local-backend.js';
import { readDynamicAttribute } from '../state/terraform-data.js';

const attributes = new Map<string, ProviderAttributeSchema>([
  ['backend', attribute('backend', stringType, 'required')],
  ['config', attribute('config', dynamicType, 'optional')],
  ['defaults', attribute('defaults', dynamicType, 'optional')],
  ['outputs', attribute('outputs', dynamicType, 'computed')],
  ['workspace', attribute('workspace', stringType, 'optional')],
]);

export const REMOTE_STATE_SCHEMA: ProviderBlockSchema = {
  version: 0,
  attributes,
  nestedBlocks: new Map(),
  valueType: { kind: 'object', attributes: new Map([...attributes].map(([name, item]) => [name, item.type])) },
};

export async function readRemoteState(config: TerraformValue, directory: string): Promise<TerraformValue> {
  if (config.state !== 'known' || config.type.kind !== 'object') throw new Error('Invalid remote state configuration.');
  const fields = new Map(config.value as ReadonlyMap<string, TerraformValue>);
  const backend = fields.get('backend');
  const settings = fields.get('config');
  const defaults = fields.get('defaults');
  const workspace = fields.get('workspace');
  if (!backend || backend.state !== 'known' || typeof backend.value !== 'string') throw new Error('Invalid backend configuration.');
  const backendSettings = settings && settings.state !== 'null' ? objectFields(settings, 'backend configuration') : new Map<string, TerraformValue>();
  const outputValues = defaults && defaults.state !== 'null'
    ? new Map([...objectFields(defaults, 'default values')].map(([key, value]) => [key, withoutSensitiveMarks(value)]))
    : new Map<string, TerraformValue>();
  const selectedWorkspace = workspace && workspace.state !== 'null' ? workspace.value : 'default';
  if (typeof selectedWorkspace !== 'string') throw new Error('Invalid workspace for remote state.');
  const options = Object.fromEntries([...backendSettings].map(([name, value]) => [name, JSON.parse(toJsonText(value)) as unknown]));
  let result: Awaited<ReturnType<typeof readStateLocation>>;
  try {
    result = await readStateLocation(stateLocationForBackend(directory, backend.value, options, selectedWorkspace));
  } catch (error) {
    throw new Error(`Provider terraform.io/builtin/terraform: Unable to read remote state: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (result.diagnostics.length || result.found && !result.state) {
    throw new Error(`Provider terraform.io/builtin/terraform: Unable to read remote state: ${result.diagnostics.map((item) => item.summary).join(', ')}`);
  }
  if (!result.found || !result.state) {
    throw new Error('Provider terraform.io/builtin/terraform: Unable to find remote state: No stored state was found for the given workspace in the given backend.');
  }
  for (const { key, value } of result.state.outputs.properties) {
    if (value.kind !== 'object') throw new Error(`Invalid remote state output ${JSON.stringify(key)}.`);
    const content = value.properties.filter((item) => item.key === 'value' || item.key === 'type');
    if (!content.some((item) => item.key === 'value')) throw new Error(`Invalid remote state output ${JSON.stringify(key)}.`);
    const typed: JsonObject = { ...value, properties: content };
    outputValues.set(key, readDynamicAttribute(typed));
  }
  fields.set('outputs', objectValue(outputValues));
  return objectValue(fields);
}

function withoutSensitiveMarks(value: TerraformValue): TerraformValue {
  if (value.state !== 'known') return withSensitive(value, false);
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    const children = new Map([...(value.value as ReadonlyMap<string, TerraformValue>)].map(([name, child]) => [name, withoutSensitiveMarks(child)]));
    return withSensitive(replaceValueChildren(value, children), false);
  }
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    return withSensitive(replaceValueChildren(value, (value.value as readonly TerraformValue[]).map(withoutSensitiveMarks)), false);
  }
  return withSensitive(value, false);
}

export function remoteStateValuesEqual(left: TerraformValue, right: TerraformValue): boolean {
  if (left.state !== 'known' || right.state !== 'known' || left.type.kind !== 'object' || right.type.kind !== 'object') return false;
  const before = left.value as ReadonlyMap<string, TerraformValue>;
  const after = right.value as ReadonlyMap<string, TerraformValue>;
  return before.size === after.size && [...before].every(([name, value]) => {
    const other = after.get(name);
    return !!other && (value.state === 'null' && other.state === 'null' || terraformValuesEqual(value, other));
  }) && sensitiveMarksEqual(left, right);
}

function attribute(name: string, type: TerraformType, mode: 'required' | 'optional' | 'computed'): ProviderAttributeSchema {
  return { name, type, required: mode === 'required', optional: mode === 'optional', computed: mode === 'computed', sensitive: false, writeOnly: false };
}

function objectFields(value: TerraformValue, description: string): ReadonlyMap<string, TerraformValue> {
  if (value.state !== 'known' || (value.type.kind !== 'object' && value.type.kind !== 'map')) {
    throw new Error(`Invalid ${description}.`);
  }
  return value.value as ReadonlyMap<string, TerraformValue>;
}
