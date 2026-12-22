import type { Block, BodyItem, Expression, TraversalExpression } from './ast.js';
import { parseHclExpression } from './parser.js';
import { findTemplateSequenceEnd, parseTemplateFor } from './template-scanner.js';
import { readQuotedEscape } from './quoted-string.js';

export function referencesInExpression(
  expression: Expression,
  bareReferences?: ReadonlySet<string> | true,
  functionCalls?: Set<string>,
): TraversalExpression[] {
  const result: TraversalExpression[] = [];
  let bound = new Set<string>();
  const visit = (item: Expression): void => {
    switch (item.kind) {
      case 'traversal':
        if (!bound.has(item.root)) result.push(item);
        for (const step of item.steps) if (step.kind === 'index') visit(step.expression);
        break;
      case 'access':
        visit(item.expression);
        for (const step of item.steps) if (step.kind === 'index') visit(step.expression);
        break;
      case 'tuple': item.items.forEach(visit); break;
      case 'object': item.items.forEach((entry) => { visit(entry.key); visit(entry.value); }); break;
      case 'call':
        functionCalls?.add(item.name);
        item.arguments.forEach((argument) => visit(argument.expression));
        break;
      case 'unary': visit(item.operand); break;
      case 'binary': visit(item.left); visit(item.right); break;
      case 'conditional': visit(item.condition); visit(item.whenTrue); visit(item.whenFalse); break;
      case 'for': {
        visit(item.collection);
        const outer = bound;
        bound = new Set([...outer, item.valueVariable, ...(item.keyVariable ? [item.keyVariable] : [])]);
        if (item.keyExpression) visit(item.keyExpression);
        visit(item.valueExpression);
        if (item.condition) visit(item.condition);
        bound = outer;
        break;
      }
      case 'group': visit(item.expression); break;
      case 'literal':
        if (item.literalType === 'string') visitTemplate(item.quotedTemplate ?? item.value as string, item.range.filename, (expression, locals) => {
          const outer = bound;
          bound = new Set([...outer, ...locals]);
          visit(expression);
          bound = outer;
        }, item.quotedTemplate !== undefined);
        break;
      case 'variable':
        if (!bound.has(item.name) && (bareReferences === true || bareReferences?.has(item.name))) {
          result.push({ kind: 'traversal', root: item.name, steps: [], range: item.range });
        }
        break;
    }
  };
  visit(expression);
  return result;
}

export function referencesInBody(block: Block, bareReferences?: ReadonlySet<string> | true): TraversalExpression[] {
  const result: TraversalExpression[] = [];
  const visitExpression = (expression: Expression, bound: ReadonlySet<string>): void => {
    result.push(...referencesInExpression(expression, bareReferences).filter((reference) => !bound.has(reference.root)));
  };
  const visit = (items: readonly BodyItem[], bound: ReadonlySet<string>): void => {
    for (const item of items) {
      if (item.kind === 'attribute') {
        visitExpression(item.value, bound);
      } else if (item.type === 'dynamic') {
        const iterator = dynamicBlockIterator(item);
        const childBound = new Set([...bound, ...(iterator ? [iterator] : [])]);
        for (const entry of item.body.items) {
          if (entry.kind === 'attribute') {
            if (entry.name !== 'iterator') visitExpression(entry.value, entry.name === 'for_each' ? bound : childBound);
          } else visit(entry.body.items, childBound);
        }
      } else visit(item.body.items, bound);
    }
  };
  visit(block.body.items, new Set());
  return result;
}

export function dynamicBlockIterator(block: Block): string | undefined {
  const iterator = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'iterator');
  if (!iterator) return block.labels[0];
  if (iterator.kind !== 'attribute') return undefined;
  return iterator.value.kind === 'variable' ? iterator.value.name
    : iterator.value.kind === 'traversal' && iterator.value.steps.length === 0 ? iterator.value.root : undefined;
}

function visitTemplate(source: string, filename: string, visit: (expression: Expression, locals: ReadonlySet<string>) => void, quoted: boolean): void {
  let locals = new Set<string>();
  const scopes: Set<string>[] = [];
  const visitSource = (source: string): void => {
    const parsed = parseHclExpression(source, filename);
    if (parsed.expression && parsed.diagnostics.length === 0) visit(parsed.expression, locals);
  };
  for (let index = 0; index < source.length;) {
    if (quoted && source[index] === '\\') {
      const escape = readQuotedEscape(source, index);
      if (escape) { index = escape.next; continue; }
    }
    if (source.startsWith('$${', index) || source.startsWith('%%{', index)) {
      index += 3;
      continue;
    }
    const interpolation = source.startsWith('${', index);
    const directive = source.startsWith('%{', index);
    if (!interpolation && !directive) {
      index += 1;
      continue;
    }
    const end = findTemplateSequenceEnd(source, index + 2);
    if (end < 0) return;
    const body = source.slice(index + 2, end);
    if (interpolation) visitSource(body.replace(/^~/, '').replace(/~$/, ''));
    else {
      const directive = body.trim().replace(/^~/, '').replace(/~$/, '').trim();
      const forDirective = /^for\s+([\s\S]+)$/.exec(directive);
      const loop = forDirective?.[1] ? parseTemplateFor(forDirective[1]) : undefined;
      const condition = /^(?:if|elseif)\s+([\s\S]+)$/.exec(directive);
      if (loop) {
        visitSource(loop.collection);
        scopes.push(locals);
        locals = new Set([...locals, ...(loop.keyVariable ? [loop.keyVariable] : []), loop.valueVariable]);
      } else if (directive === 'endfor') locals = scopes.pop() ?? locals;
      else if (condition?.[1]) visitSource(condition[1]);
    }
    index = end + 1;
  }
}

