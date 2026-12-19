import { parseHclJson, type JsonValue } from '../hcl/json.js';
import type { ProviderBlockSchema, ProviderNestedBlockSchema, ProviderProtocolSchema } from '../providers/schema-model.js';
import { TERRAFORM_DATA_SCHEMA } from '../state/builtin-schema.js';
import { REMOTE_STATE_SCHEMA } from './remote-state.js';

export interface HumanPlanDetails {
  readonly resources: ReadonlyMap<string, readonly string[]>;
  readonly headers: ReadonlyMap<string, string>;
  readonly outputs: readonly string[];
}

interface ChangeValue {
  readonly value?: JsonValue;
  readonly unknown?: JsonValue;
  readonly sensitive?: JsonValue;
}

export function formatHumanPlanDetails(
  resourcesJson: string, outputsJson: string, schemas: ReadonlyMap<string, ProviderProtocolSchema> = new Map(),
): HumanPlanDetails {
  const resources = new Map<string, readonly string[]>();
  const headers = new Map<string, string>();
  const resourceChanges = parseDocument(resourcesJson);
  if (resourceChanges.kind !== 'array') throw new Error('The plan resource changes are invalid.');
  for (const resource of resourceChanges.items) {
    const address = stringProperty(resource, 'address');
    const change = property(resource, 'change');
    if (!address || !change) continue;
    const actions = stringArray(property(change, 'actions'));
    if (!actions.length || actions.includes('no-op')) continue;
    const deposed = stringProperty(resource, 'deposed');
    const key = deposed ? `${address}#${deposed}` : address;
    const type = stringProperty(resource, 'type');
    const name = stringProperty(resource, 'name');
    const mode = stringProperty(resource, 'mode');
    const provider = stringProperty(resource, 'provider_name');
    const protocol = provider ? schemas.get(provider) : undefined;
    const schema = type === 'terraform_data' && mode !== 'data' ? TERRAFORM_DATA_SCHEMA
      : type === 'terraform_remote_state' && mode === 'data' ? REMOTE_STATE_SCHEMA
        : (mode === 'data' ? protocol?.dataSources : protocol?.resources)?.get(type ?? '');
    if (type && name) headers.set(key, `${mode === 'data' ? 'data' : 'resource'} ${hclString(type)} ${hclString(name)}`);
    resources.set(key, formatResourceChange(change, actions, schema));
  }

  const outputChanges = parseDocument(outputsJson);
  if (outputChanges.kind !== 'object') throw new Error('The plan output changes are invalid.');
  const outputs = [...outputChanges.properties].sort((left, right) => left.key.localeCompare(right.key)).flatMap(({ key: name, value: change }) => {
    const actions = stringArray(property(change, 'actions'));
    if (!actions.length || actions.includes('no-op')) return [];
    const symbol = actions[0] === 'create' ? '+' : actions[0] === 'delete' ? '-' : '~';
    const [before, after] = changeValues(change);
    const value = formatChangeValue(before, after, symbol, 2);
    return [`  ${symbol} ${hclKey(name)} = ${value}`];
  });
  return { resources, headers, outputs };
}

function formatResourceChange(change: JsonValue, actions: readonly string[], schema?: ProviderBlockSchema): readonly string[] {
  const [before, after] = changeValues(change);
  const symbol = actions[0] === 'create' && actions.length === 1 ? '+'
    : (actions[0] === 'delete' || actions[0] === 'forget') && actions.length === 1 ? '-'
      : actions[0] === 'read' ? '<=' : '~';
  if (schema) return formatBlockChange(before, after, symbol, schema, 6);
  const names = new Set<string>();
  for (const value of [before.value, after.value, after.unknown]) {
    if (value?.kind === 'object') for (const item of value.properties) names.add(item.key);
  }
  const attributes: Array<readonly [string, string, string]> = [];
  for (const name of [...names].sort()) {
    const previous = childValue(before, name);
    const next = childValue(after, name);
    if ((symbol === '+' || symbol === '<=') && isNullOrAbsent(next.value) && !containsTrue(next.unknown)) continue;
    if (symbol === '-' && isNullOrAbsent(previous.value) && !isTrue(previous.sensitive)) continue;
    if (symbol === '~' && equalValue(previous.value, next.value) && !containsTrue(next.unknown)
      && equalValue(previous.sensitive, next.sensitive)) continue;
    const display = formatChangeValue(previous, next, symbol, 6);
    attributes.push([symbol, hclKey(name), display]);
  }
  const width = Math.max(0, ...attributes.map(([, name]) => name.length));
  return attributes.map(([marker, name, value]) => `      ${marker} ${name}${' '.repeat(width - name.length)} = ${value}`);
}

function formatBlockChange(
  before: ChangeValue, after: ChangeValue, symbol: string, schema: ProviderBlockSchema, indentation: number,
): string[] {
  const prefix = ' '.repeat(indentation);
  const attributes: Array<readonly [string, string, string]> = [];
  let unchangedAttributes = 0;
  for (const [name, attribute] of [...schema.attributes].sort(([a], [b]) => a.localeCompare(b))) {
    const previous = childValue(before, name);
    const next = childValue(after, name);
    if (attribute.writeOnly) {
      if (symbol !== '~') attributes.push([symbol, hclKey(name), attribute.sensitive ? '(sensitive, write-only attribute)' : '(write-only attribute)']);
      continue;
    }
    if (isNullOrAbsent(previous.value) && isNullOrAbsent(next.value) && !containsTrue(next.unknown)) continue;
    if (symbol === '+' && isNullOrAbsent(next.value) && !containsTrue(next.unknown) && !isTrue(next.sensitive)) continue;
    if (symbol === '-' && isNullOrAbsent(previous.value) && !isTrue(previous.sensitive)) continue;
    const unchanged = symbol === '~' && equalValue(previous.value, next.value) && !containsTrue(next.unknown)
      && equalValue(previous.sensitive, next.sensitive);
    if (unchanged) {
      if (['id', 'name', 'tags'].includes(name) && !isNullOrAbsent(next.value)) {
        attributes.push([' ', hclKey(name), formatValue(next, previous.sensitive, indentation)]);
      } else unchangedAttributes++;
      continue;
    }
    attributes.push([symbol, hclKey(name), formatChangeValue(previous, next, symbol, indentation)]);
  }
  const width = Math.max(0, ...attributes.map(([, name]) => name.length));
  const lines = attributes.map(([marker, name, value]) => `${prefix}${marker} ${name}${' '.repeat(width - name.length + 1)}= ${value}`);
  if (unchangedAttributes) lines.push(`${prefix}  # (${unchangedAttributes} unchanged attribute${unchangedAttributes === 1 ? '' : 's'} hidden)`);
  let unchangedBlocks = 0;
  for (const [name, block] of [...schema.nestedBlocks].sort(([a], [b]) => a.localeCompare(b))) {
    const previous = childValue(before, name);
    const next = childValue(after, name);
    if (symbol === '~' && equalValue(previous.value, next.value) && !containsTrue(next.unknown)
      && equalValue(previous.sensitive, next.sensitive)) {
      unchangedBlocks += blockEntries(next, block).size;
      continue;
    }
    const rendered: string[] = [];
    if (isTrue(next.unknown)) {
      rendered.push(`${prefix}${symbol} ${hclKey(name)} (known after apply)`);
    } else {
      const oldEntries = blockEntries(previous, block);
      const newEntries = blockEntries(next, block);
      for (const [key, oldEntry, newEntry] of blockChanges(oldEntries, newEntries, block.mode === 'set' && symbol === '~')) {
        const oldValue = oldEntry ?? {};
        const newValue = newEntry ?? {};
        if (oldEntry && newEntry && symbol === '~' && equalValue(oldValue.value, newValue.value)
          && !containsTrue(newValue.unknown) && equalValue(oldValue.sensitive, newValue.sensitive)) {
          unchangedBlocks++;
          continue;
        }
        const marker = !oldEntry ? '+' : !newEntry ? '-' : symbol;
        const label = block.mode === 'map' && !isTrue(previous.sensitive) && !isTrue(next.sensitive) ? ` ${hclString(key)}` : '';
        const hidden = isTrue(previous.sensitive) || isTrue(next.sensitive)
          || block.mode === 'set' && (containsTrue(previous.sensitive) || containsTrue(next.sensitive));
        if (hidden) {
          rendered.push(`${prefix}${marker} ${hclKey(name)}${label} {`,
            `${prefix}    # At least one attribute in this block is (or was) sensitive,`,
            `${prefix}    # so its contents will not be displayed.`, `${prefix}  }`);
        } else {
          const body = formatBlockChange(oldValue, newValue, marker, block.schema, indentation + 4);
          if (!body.length) rendered.push(`${prefix}${marker} ${hclKey(name)}${label} {}`);
          else rendered.push(`${prefix}${marker} ${hclKey(name)}${label} {`, ...body, `${prefix}  }`);
        }
      }
    }
    if (rendered.length) {
      if (lines.length) lines.push('');
      lines.push(...rendered);
    }
  }
  if (unchangedBlocks) {
    if (lines.length) lines.push('');
    lines.push(`${prefix}  # (${unchangedBlocks} unchanged block${unchangedBlocks === 1 ? '' : 's'} hidden)`);
  }
  return lines;
}

function blockChanges(
  before: ReadonlyMap<string, ChangeValue>, after: ReadonlyMap<string, ChangeValue>, matchSet: boolean,
): Array<readonly [string, ChangeValue | undefined, ChangeValue | undefined]> {
  if (!matchSet) {
    return [...new Set([...before.keys(), ...after.keys()])].map((key) => [key, before.get(key), after.get(key)]);
  }
  const remaining = new Map(after);
  const changes: Array<readonly [string, ChangeValue | undefined, ChangeValue | undefined]> = [];
  for (const [key, value] of before) {
    const match = [...remaining].find(([, candidate]) => equalValue(value.value, candidate.value));
    if (match) remaining.delete(match[0]);
    changes.push([key, value, match?.[1]]);
  }
  for (const [key, value] of remaining) changes.push([key, undefined, value]);
  return changes;
}

function blockEntries(value: ChangeValue, schema: ProviderNestedBlockSchema): Map<string, ChangeValue> {
  const result = new Map<string, ChangeValue>();
  if (schema.mode === 'single' || schema.mode === 'group') {
    if (value.value?.kind === 'object') result.set('', value);
  } else if (schema.mode === 'map' && value.value?.kind === 'object') {
    for (const { key } of [...value.value.properties].sort((a, b) => a.key.localeCompare(b.key))) result.set(key, childValue(value, key));
  } else if (value.value?.kind === 'array') {
    for (let index = 0; index < value.value.items.length; index++) result.set(String(index), childValue(value, index));
  }
  return result;
}

function changeValues(change: JsonValue): readonly [ChangeValue, ChangeValue] {
  const before = property(change, 'before');
  const after = property(change, 'after');
  const unknown = property(change, 'after_unknown');
  const beforeSensitive = property(change, 'before_sensitive');
  const afterSensitive = property(change, 'after_sensitive');
  return [
    { ...(before ? { value: before } : {}), ...(beforeSensitive ? { sensitive: beforeSensitive } : {}) },
    { ...(after ? { value: after } : {}), ...(unknown ? { unknown } : {}), ...(afterSensitive ? { sensitive: afterSensitive } : {}) },
  ];
}

function formatChangeValue(before: ChangeValue, after: ChangeValue, symbol: string, indentation: number): string {
  if (isTrue(before.sensitive) || isTrue(after.sensitive)) return '(sensitive value)';
  if (symbol === '+' || symbol === '<=') {
    return formatValue(after, before.sensitive, indentation);
  }
  if (symbol === '-') return `${formatValue(before, after.sensitive, indentation)}${indentation === 2 ? ' -> null' : ''}`;
  return `${formatValue(before, after.sensitive, indentation)} -> ${formatValue(after, before.sensitive, indentation)}`;
}

function formatValue(value: ChangeValue, otherSensitive: JsonValue | undefined, indentation: number): string {
  if (isTrue(value.sensitive) || isTrue(otherSensitive)) return '(sensitive value)';
  if (isTrue(value.unknown)) return '(known after apply)';
  const node = value.value;
  if (!node && value.unknown?.kind !== 'object' && value.unknown?.kind !== 'array') return 'null';
  if (node?.kind === 'string') return hclString(node.value);
  if (node?.kind === 'number') return node.raw;
  if (node?.kind === 'boolean') return String(node.value);
  if (node?.kind === 'null' && !containsTrue(value.unknown)) return 'null';
  if (node?.kind === 'array' || (!node && value.unknown?.kind === 'array')) {
    const length = Math.max(node?.kind === 'array' ? node.items.length : 0,
      value.unknown?.kind === 'array' ? value.unknown.items.length : 0);
    const items: string[] = [];
    for (let index = 0; index < length; index++) {
      items.push(formatValue(childValue(value, index), childMask(otherSensitive, index), indentation + 4));
    }
    return `[${items.join(', ')}]`;
  }
  if (node?.kind === 'object' || (!node && value.unknown?.kind === 'object')) {
    const names = new Set<string>();
    for (const item of node?.kind === 'object' ? node.properties : []) names.add(item.key);
    for (const item of value.unknown?.kind === 'object' ? value.unknown.properties : []) names.add(item.key);
    if (!names.size) return '{}';
    const childIndentation = indentation + 4;
    const lines = [...names].sort().map((name) =>
      `${' '.repeat(childIndentation)}${hclKey(name)} = ${formatValue(childValue(value, name), childMask(otherSensitive, name), childIndentation)}`);
    return `{\n${lines.join('\n')}\n${' '.repeat(indentation)}}`;
  }
  return 'null';
}

function childValue(value: ChangeValue, key: string | number): ChangeValue {
  const child = childMask(value.value, key);
  const unknown = childMask(value.unknown, key);
  const sensitive = childMask(value.sensitive, key);
  return { ...(child ? { value: child } : {}), ...(unknown ? { unknown } : {}), ...(sensitive ? { sensitive } : {}) };
}

function childMask(value: JsonValue | undefined, key: string | number): JsonValue | undefined {
  if (isTrue(value)) return value;
  if (typeof key === 'string') return property(value, key);
  return value?.kind === 'array' ? value.items[key] : undefined;
}

function containsTrue(value: JsonValue | undefined): boolean {
  if (isTrue(value)) return true;
  if (value?.kind === 'object') return value.properties.some((item) => containsTrue(item.value));
  if (value?.kind === 'array') return value.items.some(containsTrue);
  return false;
}

function equalValue(left: JsonValue | undefined, right: JsonValue | undefined): boolean {
  if (!left || !right) return left === right;
  if (left.kind !== right.kind) return false;
  if (left.kind === 'object' && right.kind === 'object') {
    return left.properties.length === right.properties.length
      && left.properties.every(({ key, value }) => equalValue(value, property(right, key)));
  }
  if (left.kind === 'array' && right.kind === 'array') {
    return left.items.length === right.items.length && left.items.every((item, index) => equalValue(item, right.items[index]));
  }
  if (left.kind === 'number' && right.kind === 'number') return left.raw === right.raw;
  if (left.kind === 'string' && right.kind === 'string') return left.value === right.value;
  if (left.kind === 'boolean' && right.kind === 'boolean') return left.value === right.value;
  return left.kind === 'null' && right.kind === 'null';
}

function isTrue(value: JsonValue | undefined): boolean {
  return value?.kind === 'boolean' && value.value;
}

function isNullOrAbsent(value: JsonValue | undefined): boolean {
  return !value || value.kind === 'null';
}

function property(value: JsonValue | undefined, name: string): JsonValue | undefined {
  return value?.kind === 'object' ? value.properties.find((item) => item.key === name)?.value : undefined;
}

function stringProperty(value: JsonValue, name: string): string | undefined {
  const item = property(value, name);
  return item?.kind === 'string' ? item.value : undefined;
}

function stringArray(value: JsonValue | undefined): readonly string[] {
  return value?.kind === 'array' ? value.items.flatMap((item) => item.kind === 'string' ? [item.value] : []) : [];
}

function parseDocument(source: string): JsonValue {
  const parsed = parseHclJson(source, '<plan changes>');
  if (!parsed.value || parsed.diagnostics.length) throw new Error('The plan changes are invalid.');
  return parsed.value;
}

function hclKey(value: string): string {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(value) ? value : hclString(value);
}

function hclString(value: string): string {
  return JSON.stringify(value).replaceAll('${', () => '$${').replaceAll('%{', '%%{');
}
