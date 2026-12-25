import type { Diagnostic } from './diagnostic.js';
import type { SourcePosition, SourceRange } from './source.js';
import { rangeFrom } from './source.js';
import { findTemplateSequenceEnd } from './template-scanner.js';

export type TokenKind =
  | 'identifier'
  | 'number'
  | 'string'
  | 'heredoc'
  | 'comment'
  | 'newline'
  | 'punctuation'
  | 'eof';

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly value?: string;
  readonly range: SourceRange;
}

export interface LexResult {
  readonly tokens: readonly Token[];
  readonly diagnostics: readonly Diagnostic[];
}

const identifierStart = /^[_\p{ID_Start}]$/u;
const identifierContinue = /^[_\p{ID_Continue}-]$/u;
const identifier = /^[_\p{ID_Start}][_\p{ID_Continue}-]*$/u;

export function isHclIdentifier(value: string): boolean {
  return identifier.test(value);
}

const twoCharacterTokens = new Set([
  '==', '!=', '<=', '>=', '&&', '||', '=>', '::', '...', '<<', '>>',
]);

export interface TokenizeOptions {
  readonly includeComments?: boolean;
}

export function tokenize(source: string, filename = '<memory>', options: TokenizeOptions = {}): LexResult {
  const lexer = new Lexer(source, filename, options.includeComments ?? false);
  return lexer.scan();
}

class Lexer {
  private offset = 0;
  private line = 1;
  private column = 1;
  private readonly tokens: Token[] = [];
  private readonly diagnostics: Diagnostic[] = [];

  constructor(
    private readonly source: string,
    private readonly filename: string,
    private readonly includeComments: boolean,
  ) {}

  scan(): LexResult {
    if (this.source.startsWith('\uFEFF')) this.offset = 1;
    while (!this.atEnd()) {
      const char = this.peek();
      if (char === '\r' || char === '\n') {
        this.readNewline();
      } else if (char === ' ' || char === '\t' || char === '\f') {
        this.advance();
      } else if (char === '#' || (char === '/' && this.peek(1) === '/')) {
        this.readLineComment();
      } else if (char === '/' && this.peek(1) === '*') {
        this.readBlockComment();
      } else if (char === '"') {
        this.readQuotedString();
      } else if (char === '<' && this.peek(1) === '<') {
        this.readHeredoc();
      } else if (this.isIdentifierStart(char)) {
        this.readIdentifier();
      } else if (this.isNumberStart(char)) {
        this.readNumber();
      } else {
        this.readPunctuation();
      }
    }

    const position = this.position();
    this.tokens.push({
      kind: 'eof',
      text: '',
      range: rangeFrom(this.filename, position, position),
    });
    return { tokens: this.tokens, diagnostics: this.diagnostics };
  }

  private readIdentifier(): void {
    const start = this.position();
    const startOffset = this.offset;
    this.advance();
    while (this.isIdentifierContinue(this.peek())) this.advance();
    const text = this.source.slice(startOffset, this.offset);
    this.push('identifier', text, start);
  }

  private readNumber(): void {
    const start = this.position();
    const startOffset = this.offset;
    const rest = this.source.slice(this.offset);
    const match = rest.match(
      /^[0-9]+(?:\.[0-9]+|\.(?=[eE][+-]?[0-9]))?(?:[eE][+-]?[0-9]+)?/,
    )!;
    for (let index = 0; index < match[0].length; index += 1) this.advance();
    this.push('number', this.source.slice(startOffset, this.offset), start);
  }

  private readQuotedString(): void {
    const start = this.position();
    const startOffset = this.offset;
    this.advance();
    let value = '';
    let closed = false;
    while (!this.atEnd()) {
      const char = this.peek();
      if (this.source.startsWith('$${', this.offset) || this.source.startsWith('%%{', this.offset)) {
        value += this.source.slice(this.offset, this.offset + 3);
        this.advance();
        this.advance();
        this.advance();
        continue;
      }
      if (this.source.startsWith('${', this.offset) || this.source.startsWith('%{', this.offset)) {
        const end = findTemplateSequenceEnd(this.source, this.offset + 2);
        if (end >= 0) {
          value += this.source.slice(this.offset, end + 1);
          while (this.offset <= end) {
            if (this.peek() === '\r' || this.peek() === '\n') this.readNewline(false);
            else this.advance();
          }
          continue;
        }
        this.diagnostics.push({
          severity: 'error',
          summary: 'Unterminated template sequence',
          range: rangeFrom(this.filename, this.position(), this.position()),
        });
      }
      if (char === '"') {
        this.advance();
        closed = true;
        break;
      }
      if (char === '\r' || char === '\n') {
        this.diagnostics.push({
          severity: 'error',
          summary: 'Quoted strings cannot contain a literal newline',
          range: rangeFrom(this.filename, start, this.position()),
        });
        break;
      }
      if (char !== '\\') {
        value += char;
        this.advance();
        continue;
      }
      this.advance();
      const escape = this.peek();
      if (escape === 'n' || escape === 'r' || escape === 't' || escape === '"' || escape === '\\') {
        const decoded: Record<string, string> = {
          n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\',
        };
        value += decoded[escape]!;
        this.advance();
        continue;
      }
      if (escape === 'u' || escape === 'U') {
        const digitCount = escape === 'u' ? 4 : 8;
        this.advance();
        const digits = this.source.slice(this.offset, this.offset + digitCount);
        if (digits.length !== digitCount || !/^[0-9a-fA-F]+$/.test(digits)) {
          this.diagnostics.push({
            severity: 'error',
            summary: 'Invalid Unicode escape sequence',
            range: rangeFrom(this.filename, start, this.position()),
          });
          continue;
        }
        for (let index = 0; index < digitCount; index += 1) this.advance();
        const codePoint = Number.parseInt(digits, 16);
        if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
          this.diagnostics.push({
            severity: 'error',
            summary: 'Unicode escape is outside the valid code point range',
            range: rangeFrom(this.filename, start, this.position()),
          });
        } else {
          value += String.fromCodePoint(codePoint);
        }
        continue;
      }
      this.diagnostics.push({
        severity: 'error',
        summary: `Invalid string escape \\${escape}`,
        range: rangeFrom(this.filename, start, this.position()),
      });
      if (!this.atEnd()) this.advance();
    }
    if (!closed) {
      this.diagnostics.push({
        severity: 'error',
        summary: 'Unterminated quoted string',
        range: rangeFrom(this.filename, start, this.position()),
      });
    }
    this.tokens.push({
      kind: 'string',
      text: this.source.slice(startOffset, this.offset),
      value,
      range: rangeFrom(this.filename, start, this.position()),
    });
  }

  private readHeredoc(): void {
    const start = this.position();
    const startOffset = this.offset;
    this.advance();
    this.advance();
    let indented = false;
    if (this.peek() === '-') {
      indented = true;
      this.advance();
    }
    while (this.peek() === ' ' || this.peek() === '\t') this.advance();
    const labelStart = this.offset;
    while (this.isIdentifierContinue(this.peek())) this.advance();
    const label = this.source.slice(labelStart, this.offset);
    if (label.length === 0) {
      this.diagnostics.push({
        severity: 'error',
        summary: 'Heredoc introducer requires a delimiter',
        range: rangeFrom(this.filename, start, this.position()),
      });
      this.push('punctuation', '<<', start);
      return;
    }
    while (this.peek() === ' ' || this.peek() === '\t') this.advance();
    if (this.peek() !== '\r' && this.peek() !== '\n') {
      this.diagnostics.push({
        severity: 'error',
        summary: 'Heredoc delimiter must be followed by a newline',
        range: rangeFrom(this.filename, start, this.position()),
      });
      this.push('heredoc', this.source.slice(startOffset, this.offset), start, '');
      return;
    }
    this.readNewline(false);
    const lines: string[] = [];
    let terminated = false;
    while (!this.atEnd()) {
      const lineStart = this.offset;
      while (!this.atEnd() && this.peek() !== '\r' && this.peek() !== '\n') this.advance();
      const line = this.source.slice(lineStart, this.offset);
      if (line.trim() === label) {
        terminated = true;
        break;
      }
      lines.push(line);
      if (this.peek() === '\r' || this.peek() === '\n') {
        const newlineStart = this.offset;
        this.readNewline(false);
        lines.push(this.source.slice(newlineStart, this.offset));
      }
    }
    if (!terminated) {
      this.diagnostics.push({
        severity: 'error',
        summary: `Heredoc delimiter ${label} was not found`,
        range: rangeFrom(this.filename, start, this.position()),
      });
    }
    let value = lines.join('');
    if (indented) value = this.dedent(value);
    this.tokens.push({
      kind: 'heredoc',
      text: this.source.slice(startOffset, this.offset),
      value,
      range: rangeFrom(this.filename, start, this.position()),
    });
  }

  private dedent(value: string): string {
    const prefixes: { start: number; end: number }[] = [];
    let width = Infinity;
    let lineStart = true;
    for (let index = 0; index < value.length;) {
      if (lineStart) {
        const start = index;
        while (index < value.length && value[index] !== '\n' && /\p{White_Space}/u.test(value[index]!)) index++;
        if (value[index] !== '\n' && index < value.length) {
          prefixes.push({ start, end: index });
          width = Math.min(width, index - start);
        }
        lineStart = false;
        if (index === value.length) break;
      }
      if (value.startsWith('$${', index) || value.startsWith('%%{', index)) {
        index += 3;
      } else if (value.startsWith('${', index) || value.startsWith('%{', index)) {
        const end = findTemplateSequenceEnd(value, index + 2);
        if (end < 0) break;
        index = end + 1;
        // A strip marker consumes the next literal token through its newline.
        // The following indentation is then mid-line for heredoc dedenting.
        if (value[end - 1] === '~') {
          const newline = /^[^\S\n]*\n/u.exec(value.slice(index));
          if (newline) index += newline[0].length;
        }
      } else {
        lineStart = value[index] === '\n';
        index++;
      }
    }
    if (!Number.isFinite(width) || width === 0) return value;
    let result = '';
    let previous = 0;
    for (const { start, end } of prefixes) {
      result += value.slice(previous, start);
      previous = start + Math.min(width, end - start);
    }
    return result + value.slice(previous);
  }

  private readPunctuation(): void {
    const start = this.position();
    const rest = this.source.slice(this.offset);
    const tokenText = ['...', '==', '!=', '<=', '>=', '&&', '||', '=>', '::', '<<', '>>']
      .find((candidate) => twoCharacterTokens.has(candidate) && rest.startsWith(candidate));
    if (tokenText) {
      for (let index = 0; index < tokenText.length; index += 1) this.advance();
      this.push('punctuation', tokenText, start);
      return;
    }
    const char = this.peek();
    if ('{}[]().,:?=+-*/%!<>'.includes(char)) {
      this.advance();
      this.push('punctuation', char, start);
      return;
    }
    this.advance();
    this.diagnostics.push({
      severity: 'error',
      summary: `Unexpected character ${JSON.stringify(char)}`,
      range: rangeFrom(this.filename, start, this.position()),
    });
  }

  private readLineComment(): void {
    const start = this.position();
    const startOffset = this.offset;
    while (!this.atEnd() && this.peek() !== '\r' && this.peek() !== '\n') this.advance();
    if (this.includeComments) {
      this.push('comment', this.source.slice(startOffset, this.offset), start);
    }
  }

  private readBlockComment(): void {
    const start = this.position();
    const startOffset = this.offset;
    this.advance();
    this.advance();
    while (!this.atEnd()) {
      if (this.peek() === '*' && this.peek(1) === '/') {
        this.advance();
        this.advance();
        if (this.includeComments) {
          this.push('comment', this.source.slice(startOffset, this.offset), start);
        }
        return;
      }
      if (this.peek() === '\r' || this.peek() === '\n') {
        this.readNewline(false);
      } else {
        this.advance();
      }
    }
    this.diagnostics.push({
      severity: 'error',
      summary: 'Unterminated block comment',
      range: rangeFrom(this.filename, start, this.position()),
    });
    if (this.includeComments) {
      this.push('comment', this.source.slice(startOffset, this.offset), start);
    }
  }

  private readNewline(emit = true): void {
    const start = this.position();
    if (this.peek() === '\r') {
      this.offset += 1;
      if (this.peek() === '\n') this.offset += 1;
    } else {
      this.offset += 1;
    }
    this.line += 1;
    this.column = 1;
    if (emit) this.tokens.push({
      kind: 'newline',
      text: '\n',
      range: rangeFrom(this.filename, start, this.position()),
    });
  }

  private push(kind: TokenKind, text: string, start: SourcePosition, value?: string): void {
    const token: Token = {
      kind,
      text,
      range: rangeFrom(this.filename, start, this.position()),
      ...(value === undefined ? {} : { value }),
    };
    this.tokens.push(token);
  }

  private position(): SourcePosition {
    return { offset: this.offset, line: this.line, column: this.column };
  }

  private isIdentifierStart(char: string): boolean {
    return char.length > 0 && identifierStart.test(char);
  }

  private isIdentifierContinue(char: string): boolean {
    return char.length > 0 && identifierContinue.test(char);
  }

  private isNumberStart(char: string): boolean {
    return /[0-9]/.test(char);
  }

  private atEnd(): boolean {
    return this.offset >= this.source.length;
  }

  private peek(ahead = 0): string {
    const codePoint = this.source.codePointAt(this.offset + ahead);
    return codePoint === undefined ? '' : String.fromCodePoint(codePoint);
  }

  private advance(): string {
    const char = this.peek();
    if (char) {
      this.offset += char.length;
      this.column += 1;
    }
    return char;
  }
}
