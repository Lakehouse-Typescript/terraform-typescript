import { parseHcl } from '../hcl/parser.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import { evaluateExpression } from './evaluator.js';
import { isInfiniteNumber, numberToString, type TerraformNumber } from './number.js';
import { convertValueToType } from './type-constraints.js';
import {
  objectValue, stringValue, unknownValue, stringType, withEphemeral, withSensitive,
  containsEphemeralValue, type TerraformValue,
} from './value.js';

export const terraformBuiltinFunctions = new Set(['encode_expr', 'encode_tfvars', 'decode_tfvars']);

export function callTerraformBuiltinFunction(name: string, args: readonly TerraformValue[]): TerraformValue {
  if (args.length !== 1) throw new Error('Exactly one argument is required.');
  const value = args[0]!;
  if (value.state === 'null') throw new Error('Argument must not be null.');
  const sensitive = value.sensitive;
  const ephemeral = containsEphemeralValue(value);
  const finish = (result: TerraformValue): TerraformValue => withEphemeral(withSensitive(result, sensitive), ephemeral);

  if (name === 'decode_tfvars') {
    const source = convertValueToType(value, stringType);
    if (source.state === 'unknown') return finish(unknownValue());
    const parsed = parseHcl(source.value as string, '<decode_tfvars argument>');
    if (parsed.diagnostics.length) {
      throw new Error('Invalid tfvars syntax: ' + parsed.diagnostics.map(formatDiagnostic).join('\n'));
    }
    const attributes = new Map<string, TerraformValue>();
    for (const item of parsed.body.items) {
      if (item.kind !== 'attribute') throw new Error('Invalid tfvars content: blocks are not allowed.');
      try {
        attributes.set(item.name, evaluateExpression(item.value, { functionsDisabled: true }));
      } catch (error) {
        throw new Error('Invalid expression for variable ' + JSON.stringify(item.name) + ': '
          + (error instanceof Error ? error.message : String(error)), { cause: error });
      }
    }
    return finish(objectValue(attributes));
  }

  if (name !== 'encode_expr' && name !== 'encode_tfvars') throw new Error('Unknown provider function.');
  if (!isWhollyKnown(value)) return finish(unknownValue(stringType));
  if (name === 'encode_expr') return finish(stringValue(formatHcl(renderExpression(value))));
  if (value.type.kind !== 'object' && value.type.kind !== 'map') {
    throw new Error('Invalid value to encode: must be an object whose attribute names will become the encoded variable names.');
  }
  const entries = sortedEntries(value);
  for (const [key] of entries) {
    if (!isIdentifier(key)) {
      throw new Error('Invalid variable name ' + JSON.stringify(key)
        + ': must be a valid identifier, per Terraform\'s rules for input variable declarations.');
    }
  }
  return finish(stringValue(formatHcl(entries.map(([key, item]) => key + ' = ' + renderExpression(item) + '\n').join(''))));
}

export function isWhollyKnown(value: TerraformValue): boolean {
  if (value.state === 'unknown') return false;
  if (value.state === 'null') return true;
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    return [...(value.value as ReadonlyMap<string, TerraformValue>).values()].every(isWhollyKnown);
  }
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    return (value.value as readonly TerraformValue[]).every(isWhollyKnown);
  }
  return true;
}

export function renderExpression(value: TerraformValue): string {
  if (value.state === 'null') return 'null';
  switch (value.type.kind) {
    case 'string': return quoteString(value.value as string);
    case 'number':
      if (isInfiniteNumber(value.value as TerraformNumber)) throw new Error('Cannot encode infinity as an HCL expression.');
      return numberToString(value.value as TerraformNumber);
    case 'bool': return String(value.value);
    case 'tuple':
    case 'list':
    case 'set':
      return '[' + (value.value as readonly TerraformValue[]).map(renderExpression).join(', ') + ']';
    case 'object':
    case 'map': {
      const entries = sortedEntries(value);
      if (!entries.length) return '{}';
      const lines = entries.map(([key, item]) =>
        (isIdentifier(key) ? key : quoteString(key)) + ' = ' + renderExpression(item));
      return '{\n' + lines.join('\n') + '\n}';
    }
    default: throw new Error('Cannot encode an unknown value.');
  }
}

function formatHcl(source: string): string {
  const lines = source.split('\n');
  let depth = 0;
  const formatted = lines.map((line) => {
    const balance = delimiterBalance(line);
    if (balance < 0) depth = Math.max(0, depth - 1);
    const result = '  '.repeat(depth) + line;
    if (balance > 0) depth++;
    return { text: result, balance, depth: balance < 0 ? depth : depth - (balance > 0 ? 1 : 0) };
  });
  const attribute = /^(\s*)("(?:\\.|[^"\\])*"|[\p{ID_Start}_][\p{ID_Continue}-]*) = (.*)$/u;
  for (let start = 0; start < formatted.length;) {
    const first = formatted[start]!;
    const match = attribute.exec(first.text);
    if (!match || first.balance !== 0) { start++; continue; }
    const group: Array<{ index: number; key: string; value: string; indent: string }> = [];
    let end = start;
    while (end < formatted.length) {
      const line = formatted[end]!;
      const entry = attribute.exec(line.text);
      if (!entry || line.balance !== 0 || line.depth !== first.depth || entry[1] !== match[1]) break;
      group.push({ index: end, indent: entry[1]!, key: entry[2]!, value: entry[3]! });
      end++;
    }
    const width = Math.max(...group.map((entry) => [...entry.key].length));
    for (const entry of group) {
      formatted[entry.index]!.text = entry.indent + entry.key
        + ' '.repeat(width - [...entry.key].length) + ' = ' + entry.value;
    }
    start = end;
  }
  return formatted.map((line) => line.text).join('\n');
}

function delimiterBalance(line: string): number {
  let balance = 0;
  let quoted = false;
  let escaped = false;
  for (const char of line) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') balance++;
    else if (char === '}' || char === ']') balance--;
  }
  return balance;
}

function sortedEntries(value: TerraformValue): [string, TerraformValue][] {
  return [...(value.value as ReadonlyMap<string, TerraformValue>)].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

function isIdentifier(value: string): boolean {
  return /^[\p{ID_Start}_][\p{ID_Continue}-]*$/u.test(value);
}

function quoteString(value: string): string {
  const escaped = value.replaceAll('${', () => '$${').replaceAll('%{', '%%{');
  let result = '"';
  for (const char of escaped) {
    switch (char) {
      case '"': result += '\\"'; break;
      case '\\': result += '\\\\'; break;
      case '\n': result += '\\n'; break;
      case '\r': result += '\\r'; break;
      case '\t': result += '\\t'; break;
      default: {
        const code = char.codePointAt(0)!;
        result += code < 0x20 || code === 0x7f ? '\\u' + code.toString(16).padStart(4, '0') : char;
      }
    }
  }
  return result + '"';
}
