import type { ProviderBlockSchema, ProviderProtocolSchema } from '../providers/schema-model.js';
import { renderStateValues } from './json-output.js';
import type { StateFileV4, StateInstanceV4 } from './statefile.js';
import type { TerraformValue } from '../runtime/value.js';
import { parseHclJson, type JsonValue } from '../hcl/json.js';
import { TERRAFORM_DATA_SCHEMA } from './builtin-schema.js';

class StateShowNumber {
  constructor(readonly raw: string) {}
}

export function parseStateShowJson(source: string): unknown {
  const parsed = parseHclJson(source, '<state display>');
  if (!parsed.value || parsed.diagnostics.length) throw new Error('The state display values are invalid.');
  const convert = (value: JsonValue): unknown => {
    switch (value.kind) {
      case 'number': return new StateShowNumber(value.raw);
      case 'string':
      case 'boolean': return value.value;
      case 'null': return null;
      case 'array': return value.items.map(convert);
      case 'object': return Object.fromEntries(value.properties.map(({ key, value: child }) => [key, convert(child)]));
    }
  };
  return convert(parsed.value);
}

export interface StateShowResourceJson {
  readonly address?: string;
  readonly mode?: string;
  readonly type?: string;
  readonly name?: string;
  readonly provider_name?: string;
  readonly values?: Record<string, unknown>;
  readonly sensitive_values?: unknown;
  readonly [key: string]: unknown;
}

interface StateShowModuleJson {
  readonly resources?: readonly StateShowResourceJson[];
  readonly child_modules?: readonly StateShowModuleJson[];
}

export function renderStateHuman(
  state: StateFileV4,
  stateValues: ReadonlyMap<StateInstanceV4, TerraformValue>,
  schemas: ReadonlyMap<string, ProviderProtocolSchema>,
): string {
  const values = parseStateShowJson(renderStateValues(state, undefined, undefined, false, stateValues)) as {
    root_module: StateShowModuleJson;
    outputs?: Record<string, { value: unknown; sensitive: boolean }>;
  };
  const sections: string[] = [];
  const visit = (module: StateShowModuleJson): void => {
    for (const resource of module.resources ?? []) {
      if (!resource.address) continue;
      const protocol = resource.provider_name ? schemas.get(resource.provider_name) : undefined;
      const schema = (resource.mode === 'data' ? protocol?.dataSources : protocol?.resources)?.get(resource.type ?? '');
      sections.push(renderStateShowHuman(resource.address, resource, schema).trimEnd());
    }
    for (const child of module.child_modules ?? []) visit(child);
  };
  visit(values.root_module);
  const outputs = Object.entries(values.outputs ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const resources = sections.length ? sections.join('\n\n') + '\n' : '';
  if (outputs.length) {
    return resources + '\n\nOutputs:\n\n' + outputs.map(([name, output]) =>
      `${name} = ${formatStateShowValue(output.value, output.sensitive, 0)}`).join('\n') + '\n';
  }
  return resources || 'No state.\n';
}

export function renderStateShowHuman(address: string, resource: StateShowResourceJson, schema?: ProviderBlockSchema): string {
  if (typeof resource.type !== 'string' || typeof resource.name !== 'string') {
    throw new Error('The selected state resource is missing its type or name.');
  }
  const displaySchema = schema ?? (resource.type === 'terraform_data' && resource.mode !== 'data' ? TERRAFORM_DATA_SCHEMA : undefined);
  const lines = [
    `# ${address}:`,
    `${resource.mode === 'data' ? 'data' : 'resource'} ${JSON.stringify(resource.type)} ${JSON.stringify(resource.name)} {`,
    ...stateBody(resource.values ?? {}, resource.sensitive_values, displaySchema, 4),
    '}',
  ];
  return `${lines.join('\n')}\n`;
}

function stateBody(values: Record<string, unknown>, sensitive: unknown, schema: ProviderBlockSchema | undefined, indentation: number): string[] {
  const prefix = ' '.repeat(indentation);
  const attributes = Object.entries(values)
    .filter(([name, value]) => !schema?.nestedBlocks.has(name) && (value !== null || schema?.attributes.get(name)?.writeOnly))
    .sort(([left], [right]) => left.localeCompare(right));
  const width = Math.max(0, ...attributes.map(([name]) => hclObjectKey(name).length));
  const lines = attributes.map(([name, value]) => {
    const key = hclObjectKey(name);
    const attribute = schema?.attributes.get(name);
    const mask = childSensitive(sensitive, name);
    const display = attribute?.writeOnly ? attribute.sensitive ? '(sensitive, write-only attribute)' : '(write-only attribute)'
      : formatStateShowValue(value, attribute?.type.kind === 'set' && containsSensitive(mask) ? true : mask, indentation);
    return `${prefix}${key}${' '.repeat(width - key.length + 1)}= ${display}`;
  });
  for (const [name, block] of [...(schema?.nestedBlocks ?? [])].sort(([left], [right]) => left.localeCompare(right))) {
    const value = values[name];
    const mask = childSensitive(sensitive, name);
    const entries: Array<readonly [string | number | undefined, unknown]> = block.mode === 'map' && isRecord(value)
      ? Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
      : (block.mode === 'list' || block.mode === 'set') && Array.isArray(value)
        ? value.map((child, index) => [index, child] as const)
        : (block.mode === 'single' || block.mode === 'group') && isRecord(value) ? [[undefined, value]] : [];
    if (!entries.length) continue;
    if (lines.length) lines.push('');
    for (const [key, child] of entries) {
      const label = block.mode === 'map' && typeof key === 'string' ? ` ${JSON.stringify(key)}` : '';
      const hidden = mask === true || (block.mode === 'set' && containsSensitive(mask));
      const childMask = key === undefined ? mask : childSensitive(mask, key);
      const body = hidden ? [
        `${prefix}  # At least one attribute in this block is (or was) sensitive,`,
        `${prefix}  # so its contents will not be displayed.`,
      ] : isRecord(child) ? stateBody(child, childMask, block.schema, indentation + 4) : [];
      if (!body.length) lines.push(`${prefix}${name}${label} {}`);
      else lines.push(`${prefix}${name}${label} {`, ...body, `${prefix}}`);
    }
  }
  return lines;
}

function formatStateShowValue(value: unknown, sensitive: unknown, indentation: number): string {
  if (sensitive === true) return '(sensitive value)';
  if (value instanceof StateShowNumber) return value.raw;
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    const masks = Array.isArray(sensitive) ? sensitive : [];
    const childIndentation = indentation + 4;
    const items = value.map((item, index) => `${' '.repeat(childIndentation)}${formatStateShowValue(item, masks[index], childIndentation)},`);
    return `[\n${items.join('\n')}\n${' '.repeat(indentation)}]`;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
    if (!entries.length) return '{}';
    const childIndentation = indentation + 4;
    const masks = isRecord(sensitive) ? sensitive : {};
    const width = Math.max(0, ...entries.map(([key]) => hclObjectKey(key).length));
    const lines = entries.map(([key, child]) => {
      const name = hclObjectKey(key);
      return `${' '.repeat(childIndentation)}${name}${' '.repeat(width - name.length + 1)}= ${formatStateShowValue(child, masks[key], childIndentation)}`;
    });
    return `{\n${lines.join('\n')}\n${' '.repeat(indentation)}}`;
  }
  return JSON.stringify(value);
}

function hclObjectKey(value: string): string {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(value) ? value : JSON.stringify(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function childSensitive(value: unknown, key: string | number): unknown {
  if (value === true) return true;
  return Array.isArray(value) ? value[Number(key)] : isRecord(value) ? value[String(key)] : undefined;
}

function containsSensitive(value: unknown): boolean {
  if (value === true) return true;
  if (Array.isArray(value)) return value.some(containsSensitive);
  return isRecord(value) && Object.values(value).some(containsSensitive);
}

