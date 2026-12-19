import type {
  Attribute,
  AccessExpression,
  BinaryExpression,
  Block,
  Body,
  BodyItem,
  CallArgument,
  ConditionalExpression,
  Expression,
  ForExpression,
  FunctionCallExpression,
  LiteralExpression,
  ObjectExpression,
  ObjectItem,
  TraversalExpression,
  TraversalStep,
  TupleExpression,
} from './ast.js';
import type { Diagnostic } from './diagnostic.js';
import type { SourcePosition, SourceRange } from './source.js';
import { rangeFrom } from './source.js';
import { tokenize, type Token } from './lexer.js';
import { readQuotedEscape } from './quoted-string.js';

export interface ParseResult {
  readonly body: Body;
  readonly diagnostics: readonly Diagnostic[];
}

export interface ExpressionParseResult {
  readonly expression?: Expression;
  readonly diagnostics: readonly Diagnostic[];
}

export function parseHcl(source: string, filename = '<memory>'): ParseResult {
  const lexed = tokenize(source, filename);
  const parser = new Parser(lexed.tokens, filename);
  const parsed = parser.parse();
  return {
    body: parsed.body,
    diagnostics: [...lexed.diagnostics, ...parsed.diagnostics],
  };
}

export function parseHclExpression(source: string, filename = '<expression>'): ExpressionParseResult {
  const lexed = tokenize(source, filename);
  const parser = new Parser(lexed.tokens, filename);
  const parsed = parser.parseExpressionDocument();
  return {
    ...(parsed.expression === undefined ? {} : { expression: parsed.expression }),
    diagnostics: [...lexed.diagnostics, ...parsed.diagnostics],
  };
}

class Parser {
  private cursor = 0;
  private ignoreExpressionNewlines = false;
  private readonly diagnostics: Diagnostic[] = [];

  constructor(
    private readonly tokens: readonly Token[],
    private readonly filename: string,
  ) {}

  parse(): { body: Body; diagnostics: readonly Diagnostic[] } {
    const start = this.current().range.start;
    const body = this.parseBody(false, start);
    return { body, diagnostics: this.diagnostics };
  }

  parseExpressionDocument(): { expression?: Expression; diagnostics: readonly Diagnostic[] } {
    this.skipNewlines();
    const expression = this.parseExpression();
    this.skipNewlines();
    if (!this.at('eof')) {
      this.report('Unexpected content after expression', 'An expression must end before the next token.', this.current().range);
    }
    return { expression, diagnostics: this.diagnostics };
  }

  private parseBody(expectClose: boolean, start: SourcePosition, singleLine = false): Body {
    const items: BodyItem[] = [];
    const attributes = new Set<string>();
    let recovering = false;
    if (singleLine && !this.is('}') && !this.at('eof')
      && (this.current().kind !== 'identifier' || this.tokens[this.cursor + 1]?.text !== '=')) {
      this.report('Argument definition required', 'A single-line block definition can contain only a single argument. '
        + 'To define a nested block, place it on a line of its own within its parent block.', this.current().range);
      singleLine = false;
      recovering = true;
    }
    this.skipNewlines();
    while (!this.at('eof') && !(expectClose && this.is('}'))) {
      const before = this.cursor;
      const item = this.parseBodyItem();
      if (item) {
        if (item.kind === 'attribute') {
          if (attributes.has(item.name)) {
            this.report('Duplicate argument', `The argument ${JSON.stringify(item.name)} was already set in this block.`, item.range);
          }
          attributes.add(item.name);
        }
        items.push(item);
      }
      if (this.cursor === before) this.advance();
      if (singleLine && !this.is('}')) {
        this.report('Invalid single-argument block definition',
          'A single-line block definition must end with a closing brace immediately after its single argument definition.',
          this.current().range);
        singleLine = false;
        recovering = true;
        this.synchronizeBody(expectClose);
      }
      if (expectClose && this.is('}') && !singleLine && !recovering && item) {
        this.report(item.kind === 'attribute' ? 'Missing newline after argument' : 'Missing newline after block definition',
          item.kind === 'attribute' ? 'An argument definition must end with a newline.' : 'A block definition must end with a newline.',
          item.range);
      }
      if (!this.at('eof') && !(expectClose && this.is('}')) && !this.isNewline()) {
        this.report('Missing newline', 'A newline is required between arguments and blocks.', this.current().range);
        this.synchronizeBody(expectClose);
      }
      this.skipNewlines();
    }
    let end = this.current().range.start;
    if (expectClose) end = this.expect('}', 'Expected closing brace to end the block.').range.end;
    return { items, range: rangeFrom(this.filename, start, end) };
  }

  private parseBodyItem(): BodyItem | undefined {
    const name = this.current();
    if (name.kind !== 'identifier') {
      this.report('Expected argument or block', 'A block body must begin with an argument name or block type.', name.range);
      this.synchronizeBody(true);
      return undefined;
    }
    this.advance();
    if (this.match('=')) {
      const value = this.parseExpression();
      return {
        kind: 'attribute',
        name: name.text,
        value,
        range: rangeFrom(this.filename, name.range.start, value.range.end),
      } satisfies Attribute;
    }

    const labels: string[] = [];
    while (this.current().kind === 'string' || this.current().kind === 'identifier') {
      const label = this.current();
      labels.push(label.kind === 'string' ? this.staticBlockLabel(label) : label.text);
      this.advance();
    }
    if (!this.match('{')) {
      this.report('Expected assignment or block body', `Expected '=' after ${JSON.stringify(name.text)} or a block body.`, name.range);
      this.synchronizeBody(true);
      return undefined;
    }
    const body = this.parseBody(true, this.previous().range.start, !this.isNewline());
    return {
      kind: 'block',
      type: name.text,
      labels,
      body,
      range: rangeFrom(this.filename, name.range.start, body.range.end),
    } satisfies Block;
  }

  private parseExpression(minPrecedence = 0): Expression {
    this.skipIgnoredNewlines();
    let left = this.parsePrefix();
    left = this.parsePostfix(left);
    while (true) {
      this.skipIgnoredNewlines();
      if (this.is('?') && minPrecedence <= 0) {
        this.advance();
        const whenTrue = this.parseExpression();
        this.expect(':', "Expected ':' in conditional expression.");
        const whenFalse = this.parseExpression();
        left = {
          kind: 'conditional',
          condition: left,
          whenTrue,
          whenFalse,
          range: rangeFrom(this.filename, left.range.start, whenFalse.range.end),
        } satisfies ConditionalExpression;
        continue;
      }
      const precedence = this.binaryPrecedence(this.current().text);
      if (precedence < minPrecedence) break;
      const operator = this.current();
      this.advance();
      const right = this.parseExpression(precedence + 1);
      left = {
        kind: 'binary',
        operator: operator.text,
        left,
        right,
        range: rangeFrom(this.filename, left.range.start, right.range.end),
      } satisfies BinaryExpression;
    }
    return left;
  }

  private parsePrefix(): Expression {
    const token = this.current();
    if (token.kind === 'number') {
      this.advance();
      return this.literal('number', token.text, token.range);
    }
    if (token.kind === 'string' || token.kind === 'heredoc') {
      this.advance();
      return this.stringToken(token);
    }
    if (token.kind === 'identifier') {
      if (token.text === 'true' || token.text === 'false') {
        this.advance();
        return this.literal('boolean', token.text === 'true', token.range);
      }
      if (token.text === 'null') {
        this.advance();
        return this.literal('null', null, token.range);
      }
      if (token.text === 'for') {
        this.report('Unexpected for expression', 'A for expression must appear inside a tuple or object constructor.', token.range);
        this.advance();
        return this.literal('null', null, token.range);
      }
      return this.parseIdentifierExpression();
    }
    if (this.match('!') || this.match('-')) {
      const operator = this.previous();
      const operand = this.parseExpression(7);
      return {
        kind: 'unary',
        operator: operator.text as '!' | '-',
        operand,
        range: rangeFrom(this.filename, operator.range.start, operand.range.end),
      };
    }
    if (this.match('(')) {
      const start = this.previous().range.start;
      return this.withIgnoredNewlines(true, () => {
        const expression = this.parseExpression();
        const close = this.expect(')', 'Expected closing parenthesis.');
        return { kind: 'group', expression, range: rangeFrom(this.filename, start, close.range.end) };
      });
    }
    if (this.match('[')) return this.parseTupleOrFor(this.previous());
    if (this.match('{')) return this.parseObjectOrFor(this.previous());

    this.report('Expected expression', 'Expected a literal, reference, collection, or function call.', token.range);
    if (!this.at('eof')) this.advance();
    return this.literal('null', null, token.range);
  }

  private parseIdentifierExpression(): Expression {
    const first = this.current();
    const nameParts = [first.text];
    this.advance();
    this.skipIgnoredNewlines();
    while (this.match('::')) {
      this.skipIgnoredNewlines();
      const part = this.current();
      if (part.kind !== 'identifier') {
        this.report('Expected function namespace', 'Expected a function name after ' + nameParts.join('::') + '::.', part.range);
        break;
      }
      nameParts.push(part.text);
      this.advance();
      this.skipIgnoredNewlines();
    }
    const fullName = nameParts.join('::');
    if (this.match('(')) {
      return this.withIgnoredNewlines(true, () => {
        const args: CallArgument[] = [];
        this.skipExpressionNewlines();
        while (!this.at('eof') && !this.is(')')) {
          const expression = this.parseExpression();
          const expand = this.match('...');
          args.push({ expression, expand });
          if (!this.match(',')) break;
          this.skipExpressionNewlines();
        }
        const close = this.expect(')', 'Expected closing parenthesis after function arguments.');
        const call: FunctionCallExpression = {
          kind: 'call',
          name: fullName,
          arguments: args,
          range: rangeFrom(this.filename, first.range.start, close.range.end),
        };
        return call;
      });
    }

    if (nameParts.length > 1) {
      this.report('Expected function call', 'A namespaced function name must be followed by arguments.', first.range);
    }
    const steps: TraversalStep[] = [];
    const traversal = this.parseTraversalSteps(steps, { kind: 'variable', name: first.text, range: first.range });
    if (traversal !== undefined) return traversal;
    return {
      kind: 'variable',
      name: first.text,
      range: first.range,
    };
  }

  private parsePostfix(expression: Expression): Expression {
    const steps: TraversalStep[] = [];
    return this.parseTraversalSteps(steps, expression) ?? expression;
  }

  private parseTraversalSteps(steps: TraversalStep[], expression: Expression): Expression | undefined {
    let end = expression.range.end;
    while (true) {
      this.skipIgnoredNewlines();
      if (this.match('.')) {
        if (this.match('*')) {
          steps.push({ kind: 'splat', legacy: true });
          end = this.previous().range.end;
          continue;
        }
        const property = this.current();
        if (property.kind === 'number') {
          this.advance();
          if (!/^[0-9]+$/u.test(property.text)) {
            this.report('Invalid legacy index syntax', 'A legacy index must be a whole number.', property.range);
            break;
          }
          steps.push({ kind: 'index', expression: this.literal('number', property.text, property.range) });
          end = property.range.end;
          continue;
        }
        if (property.kind !== 'identifier') {
          this.report('Expected attribute name', "Expected an attribute name after '.'.", property.range);
          break;
        }
        this.advance();
        steps.push({ kind: 'attribute', name: property.text });
        end = property.range.end;
        continue;
      }
      if (this.match('[')) {
        const step = this.withIgnoredNewlines(true, (): { step: TraversalStep; end: SourcePosition } => {
          this.skipExpressionNewlines();
          if (this.match('*')) {
            const close = this.expect(']', 'Expected closing bracket after splat operator.');
            return { step: { kind: 'splat' }, end: close.range.end };
          }
          const index = this.parseExpression();
          const close = this.expect(']', 'Expected closing bracket after index expression.');
          return { step: { kind: 'index', expression: index }, end: close.range.end };
        });
        steps.push(step.step);
        end = step.end;
        continue;
      }
      break;
    }
    if (steps.length === 0) return undefined;
    const range = rangeFrom(this.filename, expression.range.start, end);
    if (expression.kind === 'variable') {
      return { kind: 'traversal', root: expression.name, steps, range } satisfies TraversalExpression;
    }
    return { kind: 'access', expression, steps, range } satisfies AccessExpression;
  }

  private parseTupleOrFor(open: Token): TupleExpression | ForExpression {
    return this.withIgnoredNewlines(true, () => {
      this.skipExpressionNewlines();
      if (this.isIdentifier('for')) return this.parseFor(open, false);
      const items: Expression[] = [];
      while (!this.at('eof') && !this.is(']')) {
        items.push(this.parseExpression());
        if (this.match(',')) {
          this.skipExpressionNewlines();
          continue;
        }
        if (!this.is(']')) this.report('Missing item separator', 'Expected a comma to mark the beginning of the next item.', this.current().range);
        break;
      }
      const close = this.expect(']', 'Expected closing bracket after tuple expression.');
      return { kind: 'tuple', items, range: rangeFrom(this.filename, open.range.start, close.range.end) } satisfies TupleExpression;
    });
  }

  private parseObjectOrFor(open: Token): ObjectExpression | ForExpression {
    this.skipExpressionNewlines();
    if (this.isIdentifier('for')) return this.withIgnoredNewlines(true, () => this.parseFor(open, true));
    return this.withIgnoredNewlines(false, () => {
      const items: ObjectItem[] = [];
      while (!this.at('eof') && !this.is('}')) {
        const key = this.parseObjectKey();
        if (!this.match('=') && !this.match(':')) {
          this.report('Expected object key assignment', "Expected '=' after object key.", this.current().range);
          this.synchronizeExpression('}');
          break;
        }
        const value = this.parseExpression();
        items.push({ key, value, range: rangeFrom(this.filename, key.range.start, value.range.end) });
        if (this.match(',')) {
          this.skipExpressionNewlines();
          continue;
        }
        if (this.skipExpressionNewlines()) continue;
        break;
      }
      const close = this.expect('}', 'Expected closing brace after object expression.');
      return { kind: 'object', items, range: rangeFrom(this.filename, open.range.start, close.range.end) } satisfies ObjectExpression;
    });
  }

  private parseFor(open: Token, objectMode: boolean): ForExpression {
    this.expectIdentifier('for');
    this.skipIgnoredNewlines();
    const first = this.current();
    if (first.kind !== 'identifier') {
      this.report('Expected for variable', 'Expected an identifier after ' + 'for.', first.range);
      this.advance();
      const fallback = this.literal('null', null, first.range);
      return {
        kind: 'for', collection: fallback, valueVariable: '', valueExpression: fallback,
        grouping: false, range: rangeFrom(this.filename, open.range.start, first.range.end),
      };
    }
    this.advance();
    let keyVariable: string | undefined;
    let valueVariable = first.text;
    if (this.match(',')) {
      keyVariable = first.text;
      this.skipIgnoredNewlines();
      const second = this.current();
      if (second.kind === 'identifier') {
        valueVariable = second.text;
        this.advance();
      } else {
        this.report('Expected value variable', 'Expected an identifier after the comma.', second.range);
      }
    }
    this.expectIdentifier('in');
    const collection = this.parseExpression();
    this.expect(':', "Expected ':' after for expression collection.");
    const keyExpression = objectMode ? this.parseExpression() : undefined;
    if (objectMode) this.expect('=>', "Expected '=>' between object comprehension key and value.");
    const valueExpression = this.parseExpression();
    const grouping = objectMode && this.match('...');
    let condition: Expression | undefined;
    if (this.isIdentifier('if')) {
      this.advance();
      condition = this.parseExpression();
    }
    const close = this.expect(objectMode ? '}' : ']', 'Expected closing delimiter after for expression.');
    return {
      kind: 'for',
      collection,
      ...(keyVariable === undefined ? {} : { keyVariable }),
      valueVariable,
      ...(keyExpression === undefined ? {} : { keyExpression }),
      valueExpression,
      ...(condition === undefined ? {} : { condition }),
      grouping,
      range: rangeFrom(this.filename, open.range.start, close.range.end),
    };
  }

  private parseObjectKey(): Expression {
    const token = this.current();
    if (token.kind === 'identifier') {
      this.advance();
      if (this.is('.') || this.is('[')) {
        const variable: Expression = { kind: 'variable', name: token.text, range: token.range };
        return this.parsePostfix(variable);
      }
      return this.literal('string', token.text, token.range);
    }
    if (token.kind === 'string') {
      this.advance();
      return this.stringToken(token);
    }
    if (this.match('(')) {
      const start = this.previous().range.start;
      return this.withIgnoredNewlines(true, () => {
        const expression = this.parseExpression();
        this.expect(')', 'Expected closing parenthesis around object key.');
        return { kind: 'group', expression, range: rangeFrom(this.filename, start, this.previous().range.end) };
      });
    }
    return this.parseExpression();
  }

  private literal(
    literalType: LiteralExpression['literalType'],
    value: LiteralExpression['value'],
    range: SourceRange,
  ): LiteralExpression {
    return { kind: 'literal', literalType, value, range };
  }

  private stringToken(token: Token): LiteralExpression {
    return {
      kind: 'literal',
      literalType: 'string',
      value: token.value ?? '',
      range: token.range,
      ...(token.kind === 'string' ? { quotedTemplate: token.text.slice(1, -1) } : {}),
    };
  }

  private binaryPrecedence(operator: string): number {
    switch (operator) {
      case '||': return 1;
      case '&&': return 2;
      case '==':
      case '!=': return 3;
      case '<':
      case '<=':
      case '>':
      case '>=': return 4;
      case '+':
      case '-': return 5;
      case '*':
      case '/':
      case '%': return 6;
      default: return -1;
    }
  }

  private synchronizeBody(expectClose: boolean): void {
    while (!this.at('eof') && !this.isNewline() && !(expectClose && this.is('}'))) this.advance();
  }

  private synchronizeExpression(end: string): void {
    while (!this.at('eof') && !this.is(end) && !this.isNewline()) this.advance();
  }

  private skipNewlines(): void {
    while (this.isNewline()) this.advance();
  }

  private skipExpressionNewlines(): boolean {
    const hadNewline = this.isNewline();
    while (this.isNewline()) this.advance();
    return hadNewline;
  }

  private skipIgnoredNewlines(): void {
    if (this.ignoreExpressionNewlines) this.skipNewlines();
  }

  private withIgnoredNewlines<T>(ignore: boolean, parse: () => T): T {
    const previous = this.ignoreExpressionNewlines;
    this.ignoreExpressionNewlines = ignore;
    try { return parse(); } finally { this.ignoreExpressionNewlines = previous; }
  }

  private staticBlockLabel(token: Token): string {
    const value = token.text.slice(1, -1);
    let result = '';
    for (let index = 0; index < value.length;) {
      if (value[index] === '\\') {
        const escape = readQuotedEscape(value, index);
        if (escape) {
          result += escape.value;
          index = escape.next;
          continue;
        }
      }
      if (value.startsWith('$${', index) || value.startsWith('%%{', index)) {
        result += value.slice(index + 1, index + 3);
        index += 3;
      } else if (value.startsWith('${', index) || value.startsWith('%{', index)) {
        this.report('Invalid string literal', 'Template sequences are not allowed in block labels.', token.range);
        return value;
      } else {
        result += value[index];
        index += 1;
      }
    }
    return result;
  }

  private expectIdentifier(text: string): Token {
    const token = this.current();
    if (token.kind === 'identifier' && token.text === text) {
      this.advance();
      return token;
    }
    this.report('Expected keyword', `Expected ${JSON.stringify(text)}.`, token.range);
    return token;
  }

  private expect(text: string, summary: string): Token {
    if (this.is(text)) {
      const token = this.current();
      this.advance();
      return token;
    }
    this.report(summary, undefined, this.current().range);
    return this.current();
  }

  private match(text: string): boolean {
    if (!this.is(text)) return false;
    this.advance();
    return true;
  }

  private is(text: string): boolean {
    this.skipIgnoredNewlines();
    return this.current().text === text;
  }

  private isIdentifier(text: string): boolean {
    return this.current().kind === 'identifier' && this.current().text === text;
  }

  private isNewline(): boolean {
    return this.current().kind === 'newline';
  }

  private at(kind: Token['kind']): boolean {
    return this.current().kind === kind;
  }

  private current(): Token {
    return this.tokens[this.cursor] ?? this.tokens[this.tokens.length - 1]!;
  }

  private previous(): Token {
    return this.tokens[Math.max(0, this.cursor - 1)] ?? this.current();
  }

  private advance(): Token {
    const token = this.current();
    if (!this.at('eof')) this.cursor += 1;
    return token;
  }

  private report(summary: string, detail: string | undefined, range: SourceRange): void {
    this.diagnostics.push({
      severity: 'error',
      summary,
      ...(detail === undefined ? {} : { detail }),
      range,
    });
  }
}
