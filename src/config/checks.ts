import type { Block, BodyItem, TraversalStep } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import { isHclIdentifier } from '../hcl/lexer.js';
import { referencesInBody, referencesInExpression } from '../hcl/references.js';

export function validateCheckDeclarations(items: readonly BodyItem[]): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const checks = items.filter((item): item is Block => item.kind === 'block' && item.type === 'check');
  const names = new Set<string>();
  const scopedData = new Map<string, Block>();
  const allData = new Set(items.flatMap((item) => item.kind === 'block' && item.type === 'data'
    ? [item.labels.join('.')] : []));
  const declarations = new Map<string, Set<string>>();
  const declare = (kind: string, name: string): void => {
    const names = declarations.get(kind) ?? new Set<string>();
    names.add(name);
    declarations.set(kind, names);
  };
  for (const item of items) {
    if (item.kind !== 'block') continue;
    const [name, instance] = item.labels;
    if (item.type === 'variable' && name) declare('var', name);
    if (item.type === 'module' && name) declare('module', name);
    if (item.type === 'resource' && name && instance) declare(name, instance);
    if (item.type === 'ephemeral' && name && instance) declare(`ephemeral.${name}`, instance);
    if (item.type === 'locals') {
      for (const local of item.body.items) if (local.kind === 'attribute') declare('local', local.name);
    }
  }
  const error = (summary: string, item: Pick<BodyItem, 'range'>, detail?: string): void => {
    diagnostics.push({ severity: 'error', summary, ...(detail ? { detail } : {}), range: item.range });
  };
  for (const check of checks) {
    const name = check.labels[0];
    if (check.labels.length !== 1 || !name || !isHclIdentifier(name)) {
      error('Invalid check name', check);
    } else if (names.has(name)) {
      error('Duplicate check block', check);
    } else {
      names.add(name);
    }
    let assertions = 0;
    let dataCount = 0;
    for (const item of check.body.items) {
      if (item.kind !== 'block' || !['assert', 'data'].includes(item.type)) {
        error('Unsupported check configuration', item);
        continue;
      }
      if (item.type === 'data') {
        dataCount += 1;
        if (dataCount > 1) error('Multiple data resource blocks', item);
        if (item.labels.length !== 2 || item.labels.some((label) => !isHclIdentifier(label))) {
          error('Invalid check data resource', item);
        } else {
          const address = item.labels.join('.');
          if (allData.has(address)) error('Duplicate data configuration', item);
          allData.add(address);
          scopedData.set(address, check);
        }
        for (const argument of item.body.items) {
          if (argument.kind === 'attribute' && ['count', 'for_each'].includes(argument.name)
            || argument.kind === 'block' && argument.type === 'lifecycle') {
            error('Invalid check data configuration', argument);
          }
        }
        continue;
      }
      assertions += 1;
      const argumentsByName = new Map(item.body.items.flatMap((entry) => entry.kind === 'attribute'
        ? [[entry.name, entry.value] as const] : []));
      const condition = argumentsByName.get('condition');
      const message = argumentsByName.get('error_message');
      if (item.labels.length || item.body.items.length !== 2 || argumentsByName.size !== 2
        || !condition || !message || [...argumentsByName.keys()].some((key) => !['condition', 'error_message'].includes(key))) {
        error('Invalid assert block', item);
      } else {
        if (!referencesInExpression(condition).length) error('Invalid assert expression', condition);
        if (message.kind === 'literal' && message.literalType === 'null' || message.kind === 'tuple' || message.kind === 'object') {
          error('Invalid error message', item);
        }
      }
    }
    if (!assertions) error('Zero assert blocks', check);
  }
  for (const item of items) {
    if (item.kind !== 'block') continue;
    for (const reference of referencesInBody(item)) {
      const [type, name] = reference.steps;
      if (reference.root !== 'data' || type?.kind !== 'attribute' || name?.kind !== 'attribute') continue;
      const owner = scopedData.get(`${type.name}.${name.name}`);
      if (owner && owner !== item) {
        diagnostics.push({ severity: 'error', summary: 'Invalid reference to check data',
          detail: 'A check data resource can be referenced only within its containing check block.', range: reference.range });
      }
    }
  }
  for (const check of checks) {
    for (const assertion of check.body.items) {
      if (assertion.kind !== 'block' || assertion.type !== 'assert') continue;
      for (const reference of referencesInBody(assertion)) {
        const nameOf = (step: TraversalStep | undefined): string | undefined => step?.kind === 'attribute' ? step.name
          : step?.kind === 'index' && step.expression.kind === 'literal' && step.expression.literalType === 'string'
            ? String(step.expression.value) : undefined;
        const first = nameOf(reference.steps[0]);
        const second = nameOf(reference.steps[1]);
        if (['path', 'terraform'].includes(reference.root)) continue;
        const valid = reference.root === 'resource' ? !!first && !!second && !!declarations.get(first)?.has(second)
          : reference.root === 'data' ? !!first && !!second && allData.has(`${first}.${second}`)
          : reference.root === 'ephemeral' ? !!first && !!second && declarations.get(`ephemeral.${first}`)?.has(second)
          : !!first && declarations.get(reference.root)?.has(first);
        if (!valid) {
          diagnostics.push({ severity: 'error', summary: 'Reference to undeclared object',
            detail: 'The check assertion refers to an object that is not declared in this module.', range: reference.range });
        }
      }
    }
  }
  return diagnostics;
}
