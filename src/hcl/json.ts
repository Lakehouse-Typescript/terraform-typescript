import type { Diagnostic } from './diagnostic.js';
import type { SourceRange } from './source.js';
import { rangeFrom } from './source.js';

export type JsonValue =
  | JsonString
  | JsonNumber
  | JsonBoolean
  | JsonNull
  | JsonArray
  | JsonObject;

export interface JsonString {
  readonly kind: 'string';
  readonly value: string;
  readonly range: SourceRange;
}

export interface JsonNumber {
  readonly kind: 'number';
  readonly raw: string;
  readonly range: SourceRange;
}

export interface JsonBoolean {
  readonly kind: 'boolean';
  readonly value: boolean;
  readonly range: SourceRange;
}

export interface JsonNull {
  readonly kind: 'null';
  readonly range: SourceRange;
}

export interface JsonArray {
  readonly kind: 'array';
  readonly items: readonly JsonValue[];
  readonly range: SourceRange;
}

export interface JsonObjectProperty {
  readonly key: string;
  readonly value: JsonValue;
  readonly range: SourceRange;
}

export interface JsonObject {
  readonly kind: 'object';
  readonly properties: readonly JsonObjectProperty[];
  readonly range: SourceRange;
}

export interface JsonParseResult {
  readonly value?: JsonValue;
  readonly diagnostics: readonly Diagnostic[];
}

export function parseHclJson(source: string, filename = '<memory>'): JsonParseResult {
  const parser = new JsonParser(source, filename);
  return parser.parse();
}

class JsonParser {
  private offset = 0;
  private line = 1;
  private column = 1;
  private readonly diagnostics: Diagnostic[] = [];

  constructor(
    private readonly source: string,
    private readonly filename: string,
  ) {}

  parse(): JsonParseResult {
    this.skipWhitespace();
    const value = this.parseValue();
    this.skipWhitespace();
    if (!this.atEnd()) this.report('Unexpected content after JSON value.', this.positionRange());
    return { ...(value === undefined ? {} : { value }), diagnostics: this.diagnostics };
  }

  private parseValue(): JsonValue | undefined {
    this.skipWhitespace();
    const start = this.position();
    const char = this.peek();
    if (char === '"') return this.parseString();
    if (char === '{') return this.parseObject();
    if (char === '[') return this.parseArray();
    if (char === '-' || /[0-9]/.test(char)) return this.parseNumber();
    if (this.consumeLiteral('true')) return { kind: 'boolean', value: true, range: rangeFrom(this.filename, start, this.position()) };
    if (this.consumeLiteral('false')) return { kind: 'boolean', value: false, range: rangeFrom(this.filename, start, this.position()) };
    if (this.consumeLiteral('null')) return { kind: 'null', range: rangeFrom(this.filename, start, this.position()) };
    this.report('Expected a JSON value.', this.positionRange());
    if (!this.atEnd()) this.advance();
    return undefined;
  }

  private parseObject(): JsonObject {
    const start = this.position();
    this.advance();
    this.skipWhitespace();
    const properties: JsonObjectProperty[] = [];
    while (!this.atEnd() && this.peek() !== '}') {
      if (this.peek() !== '"') {
        this.report('Expected a quoted property name.', this.positionRange());
        this.recoverTo('}', ',');
        if (this.peek() === ',') {
          this.advance();
          this.skipWhitespace();
          continue;
        }
        break;
      }
      const key = this.parseString();
      this.skipWhitespace();
      if (this.peek() !== ':') {
        this.report("Expected ':' after property name.", this.positionRange());
        this.recoverTo('}', ',');
        if (this.peek() === ',') {
          this.advance();
          this.skipWhitespace();
          continue;
        }
        break;
      }
      this.advance();
      const value = this.parseValue();
      if (value !== undefined) {
        properties.push({ key: key.value, value, range: rangeFrom(this.filename, key.range.start, value.range.end) });
      }
      this.skipWhitespace();
      if (this.peek() === ',') {
        this.advance();
        this.skipWhitespace();
        continue;
      }
      if (this.peek() !== '}') {
        this.report("Expected ',' or '}' after property value.", this.positionRange());
        this.recoverTo('}', ',');
        if (this.peek() === ',') {
          this.advance();
          this.skipWhitespace();
          continue;
        }
      }
      break;
    }
    if (this.peek() !== '}') this.report("Expected '}' to close JSON object.", this.positionRange());
    else this.advance();
    return { kind: 'object', properties, range: rangeFrom(this.filename, start, this.position()) };
  }

  private parseArray(): JsonArray {
    const start = this.position();
    this.advance();
    this.skipWhitespace();
    const items: JsonValue[] = [];
    while (!this.atEnd() && this.peek() !== ']') {
      const value = this.parseValue();
      if (value !== undefined) items.push(value);
      this.skipWhitespace();
      if (this.peek() === ',') {
        this.advance();
        this.skipWhitespace();
        continue;
      }
      if (this.peek() !== ']') {
        this.report("Expected ',' or ']' after array item.", this.positionRange());
        this.recoverTo(']', ',');
        if (this.peek() === ',') {
          this.advance();
          this.skipWhitespace();
          continue;
        }
      }
      break;
    }
    if (this.peek() !== ']') this.report("Expected ']' to close JSON array.", this.positionRange());
    else this.advance();
    return { kind: 'array', items, range: rangeFrom(this.filename, start, this.position()) };
  }

  private parseString(): JsonString {
    const start = this.position();
    const startOffset = this.offset;
    this.advance();
    let closed = false;
    while (!this.atEnd()) {
      const char = this.peek();
      if (char === '"') {
        this.advance();
        closed = true;
        break;
      }
      if (char === '\\') {
        this.advance();
        if (!this.atEnd()) this.advance();
        continue;
      }
      if (char === '\r' || char === '\n') break;
      this.advance();
    }
    if (!closed) this.report('Unterminated JSON string.', rangeFrom(this.filename, start, this.position()));
    const raw = this.source.slice(startOffset, this.offset);
    let value = '';
    try {
      value = JSON.parse(raw) as string;
    } catch {
      this.report('Invalid escape in JSON string.', rangeFrom(this.filename, start, this.position()));
    }
    return { kind: 'string', value, range: rangeFrom(this.filename, start, this.position()) };
  }

  private parseNumber(): JsonNumber {
    const start = this.position();
    const startOffset = this.offset;
    const match = this.source.slice(this.offset).match(/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/);
    if (!match) {
      this.report('Invalid JSON number.', this.positionRange());
      this.advance();
      return { kind: 'number', raw: '', range: rangeFrom(this.filename, start, this.position()) };
    }
    for (let index = 0; index < match[0].length; index += 1) this.advance();
    return { kind: 'number', raw: this.source.slice(startOffset, this.offset), range: rangeFrom(this.filename, start, this.position()) };
  }

  private consumeLiteral(text: string): boolean {
    if (!this.source.startsWith(text, this.offset)) return false;
    for (let index = 0; index < text.length; index += 1) this.advance();
    return true;
  }

  private skipWhitespace(): void {
    while (this.peek() === ' ' || this.peek() === '\t' || this.peek() === '\r' || this.peek() === '\n') this.advance();
  }

  private recoverTo(first: string, second: string): void {
    while (!this.atEnd() && this.peek() !== first && this.peek() !== second) this.advance();
  }

  private position(): { offset: number; line: number; column: number } {
    return { offset: this.offset, line: this.line, column: this.column };
  }

  private positionRange(): SourceRange {
    const position = this.position();
    return rangeFrom(this.filename, position, position);
  }

  private report(summary: string, range: SourceRange): void {
    this.diagnostics.push({ severity: 'error', summary, range });
  }

  private peek(): string {
    return this.source[this.offset] ?? '';
  }

  private atEnd(): boolean {
    return this.offset >= this.source.length;
  }

  private advance(): void {
    const char = this.peek();
    if (char === '\r') {
      this.offset += 1;
      if (this.peek() === '\n') this.offset += 1;
      this.line += 1;
      this.column = 1;
    } else if (char === '\n') {
      this.offset += 1;
      this.line += 1;
      this.column = 1;
    } else if (char) {
      this.offset += 1;
      this.column += 1;
    }
  }
}
