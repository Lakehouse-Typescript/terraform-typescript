import type { Block, Expression } from '../hcl/ast.js';
import { overrideTarget } from '../operations/test-overrides.js';

export function expectedTestFailures(expression: Expression | undefined): readonly string[] {
  if (!expression) return [];
  if (expression.kind !== 'tuple') throw new Error('The expect_failures argument must be a list of checkable objects.');
  const addresses = new Set<string>();
  for (const item of expression.items) {
    if (item.kind !== 'traversal') throw new Error('Each expected failure must refer to a checkable object.');
    const first = item.steps[0];
    if (['var', 'output', 'check'].includes(item.root) && item.steps.length === 1 && first?.kind === 'attribute') {
      addresses.add(`${item.root}.${first.name}`);
      continue;
    }
    const { address, target } = overrideTarget(item);
    if (target.modules.length || target.mode !== 'resource' && target.mode !== 'data') {
      throw new Error('Expected failures must refer to checkable objects in the root module.');
    }
    addresses.add(address);
  }
  return [...addresses];
}

export function expectedFailureForRun(run: Block): readonly string[] {
  const expression = run.body.items.find((item) => item.kind === 'attribute' && item.name === 'expect_failures');
  return expectedTestFailures(expression?.kind === 'attribute' ? expression.value : undefined);
}

export function matchingExpectedFailure(address: string, expected: readonly string[]): string | undefined {
  if (address.startsWith('module.')) return undefined;
  const base = address.replace(/\[(?:\d+|"(?:[^"\\]|\\.)*")\]$/, '');
  return expected.find((candidate) => candidate === address || candidate === base);
}
