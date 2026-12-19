// Copyright (c) HashiCorp, Inc.
// SPDX-License-Identifier: MPL-2.0
import { parseHcl } from './parser.js';
import { tokenize, type Token } from './lexer.js';
import { findTemplateSequenceEnd } from './template-scanner.js';
import type { Body } from './ast.js';
import type { Diagnostic } from './diagnostic.js';

export interface FormatHclResult {
  readonly formatted: string;
  readonly diagnostics: readonly Diagnostic[];
}

interface FormatToken {
  readonly token: Token;
  readonly text: string;
  spaces: number;
}

interface FormatLine {
  readonly tokens: FormatToken[];
  readonly ending: string;
  indent: number;
  assign?: number;
  comment?: number;
}

type Rewrite = { readonly kind: 'text' | 'expression'; readonly value: string } | { readonly kind: 'omit' };

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
const opening = new Set(['{', '[', '(']);
const closing = new Set(['}', ']', ')']);

export function formatHcl(source: string, filename = '<memory>'): FormatHclResult {
  const parsed = parseHcl(source, filename);
  if (parsed.diagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
    return { formatted: source, diagnostics: parsed.diagnostics };
  }
  const lexed = tokenize(source, filename, { includeComments: true });
  const rewrites = new Map<number, Rewrite>();
  const offsets = new Map(lexed.tokens.map((token, index) => [token.range.start.offset, index]));
  collectRewrites(parsed.body, lexed.tokens, offsets, rewrites);
  return {
    formatted: formatSource(source, lexed.tokens, filename, 0, true, rewrites),
    diagnostics: lexed.diagnostics,
  };
}

function collectRewrites(
  body: Body,
  tokens: readonly Token[],
  offsets: ReadonlyMap<number, number>,
  result: Map<number, Rewrite>,
  parent?: string,
  level = 0,
): void {
  for (const item of body.items) {
    if (item.kind === 'block') {
      const start = offsets.get(item.range.start.offset);
      if (start !== undefined) {
        let label = 0;
        for (let index = start + 1; index < tokens.length; index += 1) {
          const token = tokens[index]!;
          if (token.text === '{') break;
          if (token.kind === 'comment') result.set(token.range.start.offset, { kind: 'omit' });
          else if ((token.kind === 'identifier' || token.kind === 'string') && item.labels[label] !== undefined) {
            result.set(token.range.start.offset, { kind: 'text', value: quoteLabel(item.labels[label++]!) });
          }
        }
      }
      collectRewrites(item.body, tokens, offsets, result, item.type, level + 1);
      continue;
    }
    const value = item.value;
    if (level === 1 && parent === 'variable' && item.name === 'type') {
      const quoted = value.kind === 'literal' ? value.quotedTemplate : undefined;
      const name = value.kind === 'variable' ? value.name : undefined;
      const replacement = quoted === 'string' ? 'string'
        : quoted === 'list' || quoted === 'map' ? quoted + '(string)'
          : name === 'list' || name === 'map' || name === 'set' ? name + '(any)' : undefined;
      if (replacement !== undefined) result.set(value.range.start.offset, { kind: 'text', value: replacement });
      continue;
    }
    if (value.kind !== 'literal' || value.quotedTemplate === undefined) continue;
    const source = value.quotedTemplate;
    if (!source.startsWith('${') || findTemplateSequenceEnd(source, 2) !== source.length - 1) continue;
    let expression = source.slice(2, -1);
    if (expression.startsWith('~')) expression = expression.slice(1);
    if (expression.endsWith('~')) expression = expression.slice(0, -1);
    expression = expression.trim();
    if (expression) result.set(value.range.start.offset, { kind: 'expression', value: expression });
  }
}

function quoteLabel(label: string): string {
  let quoted = '"';
  for (let index = 0; index < label.length; index += 1) {
    const character = label[index]!;
    if (character === '"' || character === '\\') quoted += '\\' + character;
    else if (character === '\n') quoted += '\\n';
    else if (character === '\r') quoted += '\\r';
    else if (character === '\t') quoted += '\\t';
    else if (character.charCodeAt(0) < 0x20) quoted += '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0');
    else {
      if ((character === '$' || character === '%') && label[index + 1] === '{') quoted += character;
      quoted += character;
    }
  }
  return quoted + '"';
}

function formatSource(source: string, tokens: readonly Token[], filename: string, depth: number, preserveTrailing: boolean,
  rewrites?: ReadonlyMap<number, Rewrite>): string {
  const lines: FormatLine[] = [];
  let current: FormatToken[] = [];
  let lastEnd = 0;
  const finish = (ending: string): void => {
    lines.push({ tokens: current, ending, indent: 0 });
    current = [];
  };

  for (const token of tokens) {
    if (token.kind === 'eof') break;
    lastEnd = token.range.end.offset;
    const rewrite = rewrites?.get(token.range.start.offset);
    if (rewrite?.kind === 'omit') continue;
    if (token.kind === 'newline') {
      finish(source.slice(token.range.start.offset, token.range.end.offset));
      continue;
    }
    if (token.kind === 'heredoc') {
      const ending = token.text.endsWith('\r\n') ? '\r\n' : token.text.endsWith('\n') ? '\n' : '';
      const text = ending ? token.text.slice(0, -ending.length) : token.text;
      current.push({ token, text, spaces: 0 });
      if (ending) finish(ending);
    } else current.push({ token, text: rewrite?.kind === 'text' ? rewrite.value : token.text, spaces: 0 });
  }
  if (current.length || lastEnd < source.length) finish('');
  if (lines.length === 0) return '';

  const indents: number[] = [];
  for (const line of lines) {
    if (!line.tokens.length) continue;
    const change = line.tokens.reduce((total, item) => total + bracketChange(item.token), 0);
    let closed = -change;
    while (closed > 0 && indents.length) {
      const previous = indents.pop()!;
      if (closed < previous) {
        indents.push(previous - closed);
        closed = 0;
      } else closed -= previous;
    }
    line.indent = indents.length * 2;
    if (change > 0) indents.push(change);

    for (let index = 0; index < line.tokens.length; index += 1) {
      const item = line.tokens[index]!;
      if (index > 0) {
        item.spaces = spaceBetween(line.tokens[index - 2]?.token, line.tokens[index - 1]!.token, item.token) ? 1 : 0;
      }
      const rewrite = rewrites?.get(item.token.range.start.offset);
      if (rewrite?.kind === 'text') continue;
      if (depth < 64 && (item.token.kind === 'string' || item.token.kind === 'heredoc')) {
        const text = rewrite?.kind === 'expression' ? unwrapExpression(rewrite.value, filename, depth + 1, line.indent)
          : item.token.kind === 'string'
            ? '"' + formatTemplate(item.text.slice(1, -1), true, line.indent, filename, depth + 1) + '"'
            : formatTemplate(item.text, false, line.indent, filename, depth + 1);
        line.tokens[index] = { ...item, text };
      }
    }

    const last = line.tokens.at(-1);
    if (last?.token.kind === 'comment' && /^(#|\/\/)/u.test(last.text) && line.tokens.length > 1) {
      line.comment = line.tokens.length - 1;
    }
    const end = line.comment ?? line.tokens.length;
    const equal = line.tokens.findIndex((item, index) => index > 0 && item.token.text === '=');
    const right = line.tokens.slice(equal, end);
    const multiline = right.some((item) => item.token.kind === 'string' && /[\r\n]/u.test(item.text));
    if (equal > 0 && !multiline && right.reduce((total, item) => total + bracketChange(item.token), 0) === 0) {
      line.assign = equal;
    }
  }

  align(lines, 'assign');
  align(lines, 'comment');
  let result = lines.map((line) => {
    const text = line.tokens.length
      ? ' '.repeat(line.indent) + line.tokens.map((item) => ' '.repeat(item.spaces) + item.text).join('')
      : '';
    return text + line.ending;
  }).join('');
  const trailing = source.slice(lastEnd);
  if (preserveTrailing && /^[ \t\f]+$/u.test(trailing)) result += ' '.repeat(trailing.length);
  return result;
}

function bracketChange(token: Token): number {
  if (token.kind !== 'punctuation') return 0;
  return opening.has(token.text) ? 1 : closing.has(token.text) ? -1 : 0;
}

function spaceBetween(before: Token | undefined, left: Token, right: Token): boolean {
  const a = left.text;
  const b = right.text;
  if (a === '.' || b === '.' || a === '::' || b === '::' || b === ',' || b === '...') return false;
  if (a === ',') return true;
  if (left.kind === 'identifier' && b === '(') return false;
  if (a === 'in' && before?.kind === 'identifier') return true;
  if (b === '[' && (left.kind === 'identifier' || left.kind === 'number' || closing.has(a))) return false;
  if (a === '!') return false;
  if (a === '-' && (!before || opening.has(before.text)
    || ['=', ':', ',', '?', '=>', '+', '-', '*', '/', '%', '==', '!=', '<', '>', '<=', '>=', '&&', '||', '!'].includes(before.text))) {
    return false;
  }
  if (a === '{' && b === '}') return false;
  if (a === '{' || b === '}') return true;
  if (opening.has(a) || closing.has(b)) return false;
  return true;
}

function columns(text: string): number {
  let count = 0;
  for (const _ of segmenter.segment(text)) count += 1;
  return count;
}

function columnBefore(line: FormatLine, index: number): number {
  let column = line.indent;
  for (let position = 0; position < index; position += 1) {
    const item = line.tokens[position]!;
    const newline = Math.max(item.text.lastIndexOf('\n'), item.text.lastIndexOf('\r'));
    if (newline >= 0) column = columns(item.text.slice(newline + 1));
    else column += item.spaces + columns(item.text);
  }
  return column;
}

function align(lines: readonly FormatLine[], cell: 'assign' | 'comment'): void {
  for (let start = 0; start < lines.length;) {
    if (lines[start]![cell] === undefined) { start += 1; continue; }
    let end = start;
    let width = 0;
    while (end < lines.length && lines[end]![cell] !== undefined) {
      const line = lines[end]!;
      if (end > start && cell === 'comment'
        && line.tokens.slice(0, line.comment).some((item) => /[\r\n]/u.test(item.text))) break;
      width = Math.max(width, columnBefore(line, line[cell]!));
      end += 1;
    }
    for (let index = start; index < end; index += 1) {
      const line = lines[index]!;
      const position = line[cell]!;
      line.tokens[position]!.spaces = width - columnBefore(line, position) + 1;
    }
    start = end;
  }
}

function formatFragment(source: string, filename: string, depth: number): string {
  const lexed = tokenize(source, filename, { includeComments: true });
  return formatSource(source, lexed.tokens, filename, depth, false);
}

function unwrapExpression(source: string, filename: string, depth: number, indent: number): string {
  const lexed = tokenize(source, filename, { includeComments: true });
  let result = formatSource(source, lexed.tokens, filename, depth, false);
  const significant = lexed.tokens.filter((token) => token.kind !== 'eof' && token.kind !== 'newline');
  const first = significant[0];
  const last = significant.at(-1);
  if (/[\r\n]/u.test(source) && !(first?.text === '(' && last?.text === ')')) result = '(' + result + ')';
  if (last?.kind === 'comment' && /^(#|\/\/)/u.test(last.text)) result += '\n';
  return result.replace(/(\r?\n)(?=[^\r\n])/gu, '$1' + ' '.repeat(indent));
}

function formatTemplate(source: string, quoted: boolean, indent: number, filename: string, depth: number): string {
  let result = '';
  for (let index = 0; index < source.length;) {
    if (quoted && source[index] === '\\') {
      result += source.slice(index, index + 2);
      index += 2;
    } else if (source.startsWith('$${', index) || source.startsWith('%%{', index)) {
      result += source.slice(index, index + 3);
      index += 3;
    } else if (source.startsWith('${', index) || source.startsWith('%{', index)) {
      const end = findTemplateSequenceEnd(source, index + 2);
      if (end < 0 || source.startsWith('%{#', index) || source.startsWith('%{~#', index)) {
        if (end < 0) return result + source.slice(index);
        result += source.slice(index, end + 1);
        index = end + 1;
        continue;
      }
      let body = source.slice(index + 2, end);
      const before = body.startsWith('~');
      if (before) body = body.slice(1);
      const after = body.endsWith('~');
      if (after) body = body.slice(0, -1);
      body = body.replace(/^[ \t]+|[ \t]+$/gu, '');
      let formatted = formatFragment(body, filename, depth);
      if (formatted.includes('\n')) {
        const parts = formatted.split('\n');
        formatted = parts.map((part, partIndex) => partIndex > 0 && part
          ? ' '.repeat(indent + 2) + part : part).join('\n');
        if (formatted.endsWith('\n')) formatted += ' '.repeat(indent);
      }
      if (formatted.startsWith('{')) formatted = ' ' + formatted;
      if (formatted.endsWith('}')) formatted += ' ';
      result += source.slice(index, index + 2) + (before ? '~' : '') + formatted + (after ? '~' : '') + '}';
      index = end + 1;
    } else {
      result += source[index] ?? '';
      index += 1;
    }
  }
  return result;
}
