import type { Attribute, Block, BodyItem, TraversalExpression, TraversalStep } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import { referencesInBody, referencesInExpression } from '../hcl/references.js';

const contextualRoots = new Set(['count', 'each', 'path', 'self', 'terraform', 'provider', 'run', 'check', 'action']);

function stepName(step: TraversalStep | undefined): string | undefined {
  if (step?.kind === 'attribute') return step.name;
  if (step?.kind === 'index' && step.expression.kind === 'literal' && step.expression.literalType === 'string') {
    return String(step.expression.value);
  }
  return undefined;
}

function referenceAddress(reference: TraversalExpression): string | undefined {
  if (contextualRoots.has(reference.root)) return undefined;
  const first = stepName(reference.steps[0]);
  const second = stepName(reference.steps[1]);
  if (['var', 'local', 'module', 'output'].includes(reference.root)) return first ? `${reference.root}.${first}` : undefined;
  if (reference.root === 'data' || reference.root === 'ephemeral') {
    return first && second ? `${reference.root}.${first}.${second}` : undefined;
  }
  if (reference.root === 'resource') return first && second ? `${first}.${second}` : undefined;
  return first ? `${reference.root}.${first}` : undefined;
}

export function validateConfigurationReferences(items: readonly BodyItem[]): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const declarations = new Map<string, Block | Attribute>();
  const bodies = new Map<string, readonly TraversalExpression[]>();
  const declare = (address: string, item: Block | Attribute, references: readonly TraversalExpression[]): void => {
    if (declarations.has(address)) {
      diagnostics.push({ severity: 'error', summary: 'Duplicate declaration',
        detail: `${JSON.stringify(address)} is already declared in this module.`, range: item.range });
      return;
    }
    declarations.set(address, item);
    bodies.set(address, references);
  };

  for (const item of items) {
    if (item.kind !== 'block') continue;
    const [type, name] = item.labels;
    if (item.type === 'locals') {
      for (const local of item.body.items) {
        if (local.kind === 'attribute') declare(`local.${local.name}`, local, referencesInExpression(local.value));
      }
      continue;
    }
    let address: string | undefined;
    if (item.type === 'variable' && type) address = `var.${type}`;
    else if (item.type === 'module' && type) address = `module.${type}`;
    else if (item.type === 'output' && type) address = `output.${type}`;
    else if (item.type === 'resource' && type && name) address = `${type}.${name}`;
    else if ((item.type === 'data' || item.type === 'ephemeral') && type && name) address = `${item.type}.${type}.${name}`;
    else if (item.type === 'provider' && type) {
      const alias = item.body.items.find((entry) => entry.kind === 'attribute' && entry.name === 'alias');
      const value = alias?.kind === 'attribute' && alias.value.kind === 'literal' ? alias.value.value : undefined;
      address = `provider.${type}${typeof value === 'string' ? `.${value}` : ''}`;
    }
    if (!address) continue;
    const body = { ...item, body: { ...item.body, items: item.body.items.filter((entry) =>
      entry.kind !== 'attribute' || !['provider', 'providers'].includes(entry.name)) } };
    declare(address, item, referencesOutsideIgnoreChanges(body));
  }

  const edges = new Map<string, string[]>();
  for (const [address, references] of bodies) {
    const dependencies: string[] = [];
    for (const reference of references) {
      const target = referenceAddress(reference);
      if (!target) continue;
      if (!declarations.has(target)) {
        diagnostics.push({ severity: 'error', summary: 'Reference to undeclared object',
          detail: `The object ${JSON.stringify(target)} has not been declared in this module.`, range: reference.range });
      } else if (target !== address || !address.startsWith('var.')) {
        dependencies.push(target);
      }
    }
    const item = declarations.get(address);
    if (item?.kind === 'block' && (item.type === 'resource' || item.type === 'data' || item.type === 'ephemeral')) {
      const provider = item.body.items.find((entry) => entry.kind === 'attribute' && entry.name === 'provider');
      const value = provider?.kind === 'attribute' && provider.value.kind === 'traversal' ? provider.value : undefined;
      const alias = value ? stepName(value.steps[0]) : undefined;
      const name = value?.root ?? item.labels[0]?.split('_')[0];
      const target = name ? `provider.${name}${alias ? `.${alias}` : ''}` : undefined;
      if (target && declarations.has(target)) dependencies.push(target);
    }
    edges.set(address, [...new Set(dependencies)]);
  }

  const state = new Map<string, 'visiting' | 'done'>();
  const positions = new Map<string, number>();
  for (const start of declarations.keys()) {
    if (state.has(start)) continue;
    const stack: Array<{ address: string; next: number }> = [{ address: start, next: 0 }];
    state.set(start, 'visiting');
    positions.set(start, 0);
    while (stack.length) {
      const frame = stack[stack.length - 1]!;
      const target = edges.get(frame.address)?.[frame.next++];
      if (target === undefined) {
        state.set(frame.address, 'done');
        positions.delete(frame.address);
        stack.pop();
      } else if (state.get(target) === 'visiting') {
        const cycle = [...stack.slice(positions.get(target)!).map((entry) => entry.address), target];
        diagnostics.push({ severity: 'error', summary: 'Dependency cycle',
          detail: cycle.join(' -> '), range: declarations.get(frame.address)!.range });
      } else if (!state.has(target)) {
        positions.set(target, stack.length);
        state.set(target, 'visiting');
        stack.push({ address: target, next: 0 });
      }
    }
  }
  return diagnostics;
}

function referencesOutsideIgnoreChanges(block: Block): TraversalExpression[] {
  const references = referencesInBody(block);
  if (block.type !== 'resource') return references;
  const lifecycle = block.body.items.find((item): item is Block => item.kind === 'block' && item.type === 'lifecycle');
  const ignoreChanges = lifecycle?.body.items.find((item) => item.kind === 'attribute' && item.name === 'ignore_changes');
  if (ignoreChanges?.kind !== 'attribute') return references;
  const ignored = new Set(referencesInExpression(ignoreChanges.value));
  return references.filter((reference) => !ignored.has(reference));
}
