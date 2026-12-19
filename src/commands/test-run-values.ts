import { relative, sep } from 'node:path';
import type { Block, Expression } from '../hcl/ast.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { convertValueToType } from '../runtime/type-constraints.js';
import { boolType, stringType } from '../runtime/value.js';

export function testStateKey(expression: Expression | undefined): string {
  if (!expression) return '';
  const value = convertValueToType(evaluateExpression(expression, { functionsDisabled: true }), stringType);
  if (value.state !== 'known' || value.type.kind !== 'string') {
    throw new Error('The state_key argument must be a known, non-null string.');
  }
  return value.value as string;
}

export function testParallel(expression: Expression | undefined, fallback = false): boolean {
  if (!expression) return fallback;
  const value = convertValueToType(evaluateExpression(expression, { functionsDisabled: true }), boolType);
  if (value.state !== 'known' || value.type.kind !== 'bool') {
    throw new Error('The parallel argument must be a known, non-null boolean.');
  }
  return value.value as boolean;
}

export function testOverrideDuring(expression: Expression | undefined): 'plan' | 'apply' {
  if (!expression) return 'apply';
  if (expression.kind === 'variable' && (expression.name === 'plan' || expression.name === 'apply')) return expression.name;
  throw new Error('The override_during argument must be the unquoted keyword plan or apply.');
}

export function testModuleBlock(run: Block): Block | undefined {
  return run.body.items.find((item): item is Block => item.kind === 'block' && item.type === 'module');
}

export function testModuleSource(block: Block): string {
  const source = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'source');
  if (source?.kind !== 'attribute') throw new Error('A test module requires a source argument.');
  const value = evaluateExpression(source.value, { functionsDisabled: true });
  if (value.state !== 'known' || value.type.kind !== 'string' || !value.value) {
    throw new Error('A test module source must be a non-empty constant string.');
  }
  return value.value as string;
}

export function testModuleKey(directory: string, filename: string, run: Block): string {
  const path = relative(directory, filename).split(sep).join('/').replace(/\.tftest\.hcl$/, '').replaceAll('/', '.');
  const name = run.labels[0];
  if (!name || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) throw new Error('A test run requires a valid name.');
  return `test.${path}.${name}`;
}
