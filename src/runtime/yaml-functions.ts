import { isAlias, isMap, isScalar, isSeq, parseAllDocuments, Scalar, type Document, type Node } from 'yaml';
import { numberToString, parseTerraformNumber } from './number.js';
import {
  booleanValue,
  nullValue,
  numberValue,
  objectValue,
  stringValue,
  tupleValue,
  type TerraformValue,
} from './value.js';
import { decodeTerraformBase64Bytes } from './text-encoding.js';

const yamlTags = {
  binary: 'tag:yaml.org,2002:binary',
  bool: 'tag:yaml.org,2002:bool',
  float: 'tag:yaml.org,2002:float',
  int: 'tag:yaml.org,2002:int',
  map: 'tag:yaml.org,2002:map',
  merge: 'tag:yaml.org,2002:merge',
  null: 'tag:yaml.org,2002:null',
  seq: 'tag:yaml.org,2002:seq',
  str: 'tag:yaml.org,2002:str',
  timestamp: 'tag:yaml.org,2002:timestamp',
} as const;

const trueScalars = new Set(['y', 'Y', 'yes', 'Yes', 'YES', 'true', 'True', 'TRUE', 'on', 'On', 'ON']);
const falseScalars = new Set(['n', 'N', 'no', 'No', 'NO', 'false', 'False', 'FALSE', 'off', 'Off', 'OFF']);
const nullScalars = new Set(['', '~', 'null', 'Null', 'NULL']);
const yamlInteger = /^[-+]?(?:[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)$/u;
const yamlFloat = /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/u;

export function decodeTerraformYaml(source: string): TerraformValue {
  const documents = parseAllDocuments(source, {
    intAsBigInt: true,
    merge: true,
    schema: 'core',
    strict: true,
    uniqueKeys: false,
    version: '1.2',
  });
  if (documents.length === 0) throw new Error('expecting value but found end of stream');
  if (documents.length !== 1) throw new Error('only a single document is allowed');

  const document = documents[0]!;
  if (document.directives?.docEnd && !document.directives.docStart
    && isScalar(document.contents) && document.contents.type === Scalar.PLAIN && document.contents.source === '') {
    throw new Error('expecting value but found end of stream');
  }
  const syntaxError = document.errors.find((error) => error.code !== 'TAG_RESOLVE_FAILED');
  if (syntaxError) throw new Error(syntaxError.message);
  if (document.contents === null) return nullValue();

  return convertYamlNode(document.contents, document, new Set(), new Map(), source);
}

export function encodeTerraformYaml(value: TerraformValue): string {
  const chunks: string[] = [];
  let column = 0;
  let atLineStart = true;
  const lineBreak = (character: string | undefined): boolean => character !== undefined && /[\n\u2028\u2029]/u.test(character);
  const emit = (text: string): void => {
    chunks.push(text);
    for (const character of text) {
      atLineStart = lineBreak(character);
      column = atLineStart ? 0 : column + 1;
    }
  };
  const newline = (): void => { if (!atLineStart) emit('\n'); };
  const indent = (width: number): void => { if (width) emit(' '.repeat(width)); };
  const writeString = (text: string, continuation: number): void => {
    emit(canUseYamlBlock(text) ? formatYamlBlockString(text, continuation)
      : quoteYamlString(text, column, continuation, true));
  };
  const collection = (item: TerraformValue): boolean => item.state === 'known'
    && ['tuple', 'list', 'set', 'object', 'map'].includes(item.type.kind);
  const empty = (item: TerraformValue): boolean => collection(item) && (item.type.kind === 'object' || item.type.kind === 'map'
    ? (item.value as ReadonlyMap<string, TerraformValue>).size === 0
    : (item.value as readonly TerraformValue[]).length === 0);
  const write = (item: TerraformValue, level: number): void => {
    if (item.state === 'null') { emit('null'); return; }
    if (item.state !== 'known') throw new Error('cannot serialize unknown value as YAML');
    switch (item.type.kind) {
      case 'string': writeString(item.value as string, Math.max(2, level)); return;
      case 'bool': emit(String(item.value)); return;
      case 'number': emit(numberToString(item.value as import('./number.js').TerraformNumber)); return;
      case 'tuple':
      case 'list':
      case 'set': {
        const items = item.value as readonly TerraformValue[];
        if (!items.length) { emit('[]'); return; }
        items.forEach((child, index) => {
          if (index) { newline(); indent(level); }
          emit('- ');
          write(child, level + 2);
        });
        return;
      }
      case 'object':
      case 'map': {
        const entries = [...(item.value as ReadonlyMap<string, TerraformValue>)]
          .sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
        if (!entries.length) { emit('{}'); return; }
        entries.forEach(([key, child], index) => {
          if (index) { newline(); indent(level); }
          const explicit = /[\r\n\u0085\u2028\u2029]/u.test(key) || Buffer.byteLength(key) > 128;
          if (explicit) {
            emit('? ');
            if (canUseYamlBlock(key)) emit(formatYamlBlockString(key, level + 2));
            else emit(quoteYamlString(key, column, level + 2, true));
            newline(); indent(level); emit(':');
          } else {
            emit(quoteYamlString(key, column, level + 2, false) + ':');
          }
          if (!collection(child) || empty(child)) { emit(' '); write(child, level + 2); }
          else if (explicit) { emit(' '); write(child, level + 2); }
          else {
            const sequence = child.type.kind === 'tuple' || child.type.kind === 'list' || child.type.kind === 'set';
            const childLevel = sequence ? level : level + 2;
            newline(); indent(childLevel); write(child, childLevel);
          }
        });
        return;
      }
      default: throw new Error(`can't marshal ${item.type.kind} as YAML`);
    }
  };
  write(value, value.type.kind === 'string' ? 2 : 0);
  newline();
  if (value.state === 'null' || value.type.kind === 'number' || value.type.kind === 'bool') emit('...\n');
  return chunks.join('');
}

function convertYamlNode(
  node: Node,
  document: Document,
  active: Set<Node>,
  converted: Map<Node, TerraformValue>,
  source: string,
): TerraformValue {
  if (isAlias(node)) {
    const target = node.resolve(document);
    if (!target) throw new Error(`reference to undefined anchor ${JSON.stringify(node.source)}`);
    if (active.has(target)) {
      throw new Error(`cannot refer to anchor ${JSON.stringify(node.source)} from inside its own definition`);
    }
    return convertYamlNode(target, document, active, converted, source);
  }
  const previous = converted.get(node);
  if (previous) return previous;
  if (active.has(node)) throw new Error('cannot decode a cyclic YAML structure');

  active.add(node);
  try {
    let result: TerraformValue;
    if (isScalar(node)) result = convertYamlScalar(node, source);
    else if (isSeq(node)) {
      if (node.tag && node.tag !== yamlTags.seq) throw new Error(`can't interpret sequence as ${node.tag}`);
      result = tupleValue(node.items.map((item) => convertYamlNode(item as Node, document, active, converted, source)));
    }
    else if (isMap(node)) result = convertYamlMap(node, document, active, converted, source);
    else throw new Error('unsupported YAML node');
    converted.set(node, result);
    return result;
  } finally {
    active.delete(node);
  }
}

function convertYamlMap(
  node: import('yaml').YAMLMap,
  document: Document,
  active: Set<Node>,
  converted: Map<Node, TerraformValue>,
  source: string,
): TerraformValue {
  if (node.tag && node.tag !== yamlTags.map) throw new Error(`can't interpret mapping as ${node.tag}`);
  const entries = new Map<string, TerraformValue>();
  for (const pair of node.items) {
    const keyNode = pair.key;
    const valueNode = pair.value;
    if (isYamlMergeKey(keyNode)) {
      mergeYamlMap(entries, valueNode ? convertYamlNode(valueNode as Node, document, active, converted, source) : nullValue());
      continue;
    }
    if (!isScalar(keyNode)) throw new Error('only strings are allowed as mapping keys');
    const keyValue = convertYamlScalar(keyNode, source);
    if (keyValue.state === 'null') throw new Error('mapping key cannot be null');
    const key = terraformYamlKey(keyValue);
    entries.set(key, valueNode ? convertYamlNode(valueNode as Node, document, active, converted, source) : nullValue());
  }
  return objectValue(entries);
}

function mergeYamlMap(target: Map<string, TerraformValue>, value: TerraformValue): void {
  if (value.state !== 'known') throw new Error('cannot merge unknown value into mapping');
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    for (const [key, item] of value.value as ReadonlyMap<string, TerraformValue>) target.set(key, item);
    return;
  }
  throw new Error(`cannot merge ${value.type.kind} into mapping`);
}

function convertYamlScalar(node: import('yaml').Scalar, source: string): TerraformValue {
  const raw = normalizeYamlBlockBreakIndent(node.source ?? (typeof node.value === 'string' ? node.value : ''), node, source);
  const tag = node.tag;
  const scalarTags: readonly string[] = [
    yamlTags.str, yamlTags.binary, yamlTags.bool, yamlTags.int, yamlTags.float, yamlTags.null, yamlTags.timestamp,
  ];
  if (tag && !scalarTags.includes(tag)) {
    throw new Error(`unsupported tag ${JSON.stringify(tag)}`);
  }

  if (tag === yamlTags.str) return stringValue(raw);
  if (tag === yamlTags.binary) {
    try {
      decodeTerraformBase64Bytes(raw);
    } catch {
      throw new Error(`cannot parse ${JSON.stringify(raw)} as ${JSON.stringify(tag)}: not valid base64`);
    }
    return stringValue(raw);
  }

  if (!tag && node.type !== Scalar.PLAIN) return stringValue(raw);
  if (hasYamlScalarHint(raw)) {
    if (node.type === Scalar.QUOTE_SINGLE || node.type === Scalar.QUOTE_DOUBLE) return stringValue(raw);
    if (nullScalars.has(raw)) return nullValue();
    if (trueScalars.has(raw)) return booleanValue(true);
    if (falseScalars.has(raw)) return booleanValue(false);
    if (tag !== yamlTags.float && ['.inf', '.Inf', '.INF', '+.inf', '+.Inf', '+.INF', '-.inf', '-.Inf', '-.INF'].includes(raw)) {
      return numberValue(raw.startsWith('-') ? '-Inf' : '+Inf');
    }
    if (!tag && ['.nan', '.NaN', '.NAN'].includes(raw)) throw new Error('floating point NaN is not supported');
    if (/^[0-9+-]/u.test(raw)) {
      if (!tag) {
        const timestamp = terraformYamlTimestamp(raw);
        if (timestamp) return stringValue(timestamp);
      }
      if (yamlInteger.test(raw) || yamlFloat.test(raw)) return parseYamlNumber(raw, yamlTags.float);
    } else if (raw.startsWith('.')) {
      try { return numberValue(parseTerraformNumber(raw)); } catch { /* Resolve using the tag below. */ }
    }
  }

  if (tag === yamlTags.bool) {
    if (trueScalars.has(raw)) return booleanValue(true);
    if (falseScalars.has(raw)) return booleanValue(false);
    throw new Error(`cannot parse ${JSON.stringify(raw)} as ${JSON.stringify(tag)}`);
  }
  if (tag === yamlTags.int || tag === yamlTags.float) return parseYamlNumber(raw, tag);
  if (tag === yamlTags.null) return nullValue();
  if (tag === yamlTags.timestamp) {
    const timestamp = terraformYamlTimestamp(raw);
    if (!timestamp) throw new Error(`cannot parse ${JSON.stringify(raw)} as ${JSON.stringify(tag)}`);
    return stringValue(timestamp);
  }
  return stringValue(raw);
}

function normalizeYamlBlockBreakIndent(raw: string, node: import('yaml').Scalar, source: string): string {
  if ((node.type !== Scalar.BLOCK_LITERAL && node.type !== Scalar.BLOCK_FOLDED) || !node.range) return raw;
  const blockSource = source.slice(node.range[0], node.range[1]);
  const firstLineBreak = blockSource.match(/\r\n|\r|\n/u);
  if (!firstLineBreak || firstLineBreak.index === undefined) return raw;
  const content = blockSource.slice(firstLineBreak.index + firstLineBreak[0].length);
  const indentation = content.split(/\r\n|\r|\n/u)
    .filter((line) => line.length > 0 && line.trim().length > 0)
    .map((line) => /^ */u.exec(line)?.[0].length ?? 0);
  if (!indentation.length) return raw;
  const width = Math.min(...indentation);
  if (!width) return raw;
  return raw.replace(/([\u2028\u2029]) +/gu, (separatorAndSpaces) => {
    const separator = separatorAndSpaces[0]!;
    const spaces = separatorAndSpaces.slice(1);
    return separator + spaces.slice(Math.min(width, spaces.length));
  });
}

function parseYamlNumber(raw: string, tag: string | undefined): TerraformValue {
  try {
    if (tag === yamlTags.float && /^[+-]?\.(?:inf|Inf|INF)$/u.test(raw)) {
      return numberValue(raw.startsWith('-') ? '-Inf' : '+Inf');
    }
    const cleaned = raw.replaceAll('_', '');
    if (/^[+-]?0(?:x[0-9a-f]+|o[0-7]+|b[01]+)$/iu.test(cleaned)) {
      const negative = cleaned.startsWith('-');
      const magnitude = BigInt(cleaned.replace(/^[+-]/u, ''));
      if (magnitude > (negative ? 1n << 63n : (1n << 64n) - 1n)) throw new Error('Integer overflow.');
      return numberValue((negative ? -1n : 1n) * magnitude);
    }
    return numberValue(parseTerraformNumber(cleaned));
  } catch {
    throw new Error(`cannot parse ${JSON.stringify(raw)} as ${JSON.stringify(tag ?? yamlTags.float)}`);
  }
}

function terraformYamlTimestamp(raw: string): string | undefined {
  const match = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:(T|t)(\d{1,2}):(\d{1,2}):(\d{1,2})([.,]\d+)?(Z|[+-]\d{2}:\d{2})?| +(\d{1,2}):(\d{1,2}):(\d{1,2})([.,]\d+)?)?$/u);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[5] ?? match[10] ?? 0);
  const minute = Number(match[6] ?? match[11] ?? 0);
  const second = Number(match[7] ?? match[12] ?? 0);
  const zone = match[9];
  if ((match[4] && !zone) || (match[10] && zone) || month < 1 || month > 12 || day < 1 || day > 31
    || hour > 23 || minute > 59 || second > 59) return undefined;
  let timezone = 'Z';
  if (zone && zone !== 'Z') {
    const offset = zone.slice(1).split(':').map(Number);
    if (offset[0]! > 24 || offset[1]! > 60) return undefined;
    const minutes = offset[0]! * 60 + offset[1]!;
    if (minutes !== 0) timezone = `${zone[0]}${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  }
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  calendar.setUTCHours(hour, minute, second, 0);
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return undefined;

  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}${timezone}`;
}

function hasYamlScalarHint(value: string): boolean {
  return value.length === 0 || '+-0123456789yYnNtTfFoO~.'.includes(value[0]!);
}

function isYamlMergeKey(node: unknown): node is import('yaml').Scalar {
  return isScalar(node)
    && node.type === Scalar.PLAIN
    && node.source === '<<'
    && node.tag === undefined;
}

function terraformYamlKey(value: TerraformValue): string {
  if (value.type.kind === 'string' && value.state === 'known') return value.value as string;
  if (value.type.kind === 'number' && value.state === 'known') return numberToString(value.value as import('./number.js').TerraformNumber);
  if (value.type.kind === 'bool' && value.state === 'known') return String(value.value);
  throw new Error('only strings are allowed as mapping keys');
}

function canUseYamlBlock(value: string): boolean {
  return value.includes('\n')
    && !/[\u0000-\u0009\u000B-\u001F\u007F-\u009F\uFEFF\uFFFE\uFFFF\u{10000}-\u{10FFFF}]/u.test(value)
    && !/ (?:[\n\u2028\u2029]|$)/u.test(value);
}

function quoteYamlString(value: string, column: number, indent: number, wrap: boolean): string {
  const escapes: Readonly<Record<number, string>> = {
    0: '0', 7: 'a', 8: 'b', 9: 't', 10: 'n', 11: 'v', 12: 'f', 13: 'r', 27: 'e',
    34: '"', 92: '\\', 0x85: 'N', 0x2028: 'L', 0x2029: 'P',
  };
  const characters = [...value];
  const forceEscape = value.startsWith('\uFEFF');
  let result = '"';
  column += 1;
  let spaces = false;
  for (const [index, character] of characters.entries()) {
    const point = character.codePointAt(0)!;
    if (character === ' ' && !forceEscape) {
      if (wrap && !spaces && column > 80 && index > 0 && index < characters.length - 1) {
        result += '\n' + ' '.repeat(indent);
        column = indent;
        if (characters[index + 1] === ' ') { result += '\\'; column += 1; }
      } else { result += ' '; column += 1; }
      spaces = true;
      continue;
    }
    const escape = escapes[point];
    let encoded: string;
    if (escape !== undefined) encoded = '\\' + escape;
    else if (forceEscape || point < 0x20 || (point >= 0x7f && point < 0xa0) || point === 0xfeff || point >= 0xfffe) {
      const width = point <= 0xff ? 2 : point <= 0xffff ? 4 : 8;
      encoded = '\\' + (width === 2 ? 'x' : width === 4 ? 'u' : 'U') + point.toString(16).toUpperCase().padStart(width, '0');
    } else encoded = character;
    result += encoded;
    column += [...encoded].length;
    spaces = false;
  }
  return result + '"';
}

function formatYamlBlockString(value: string, indent: number): string {
  const isBreak = (character: string | undefined): boolean => character !== undefined && /[\n\u2028\u2029]/u.test(character);
  const hint = value.startsWith(' ') || isBreak(value[0]) ? '2' : '';
  const last = value.length - 1;
  const chomp = !isBreak(value[last]) ? '-' : last === 0 || isBreak(value[last - 1]) ? '+' : '';
  const padding = ' '.repeat(indent);
  let result = '|' + hint + chomp + '\n';
  let atLineStart = true;
  for (const character of value) {
    if (isBreak(character)) { result += character; atLineStart = true; }
    else {
      if (atLineStart) result += padding;
      result += character;
      atLineStart = false;
    }
  }
  return atLineStart ? result : result + '\n';
}
