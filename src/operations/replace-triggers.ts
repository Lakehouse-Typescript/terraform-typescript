import type { Block, Expression, TraversalStep } from '../hcl/ast.js';
import { integerFromNumber } from '../runtime/number.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { terraformValuesEqual, type TerraformType, type TerraformValue, unknownValue } from '../runtime/value.js';
import { PlanningError } from './planning-error.js';

export interface TriggerChange {
  readonly action: 'create' | 'update' | 'replace' | 'delete' | 'no-op';
  readonly before: TerraformValue;
  readonly after: TerraformValue;
  readonly attributes?: ReadonlySet<string>;
}

interface TriggerReference {
  readonly resource: string;
  readonly index?: Expression;
  readonly path: readonly TraversalStep[];
  readonly expression: Expression;
}

const NON_RESOURCE_ROOTS = new Set(['var', 'local', 'module', 'data', 'ephemeral', 'count', 'each', 'self', 'path', 'terraform']);

export function parseReplaceTriggers(expression: Expression): readonly TriggerReference[] {
  if (expression.kind !== 'tuple') throw new PlanningError('replace_triggered_by requires a list of resource references.', expression);
  return expression.items.map((item) => {
    if (item.kind !== 'traversal' || NON_RESOURCE_ROOTS.has(item.root) || item.steps[0]?.kind !== 'attribute') {
      throw new PlanningError('replace_triggered_by accepts managed resource references.', item);
    }
    const steps = item.steps.slice(1);
    for (const step of steps) {
      if (step.kind === 'splat' || step.kind === 'index' && !validIndex(step.expression)) {
        throw new PlanningError('Replacement trigger indexes must be constant or use count.index or each.key.', item);
      }
    }
    const first = steps[0];
    return {
      resource: `${item.root}.${item.steps[0].name}`,
      ...(first?.kind === 'index' ? { index: first.expression } : {}),
      path: first?.kind === 'index' ? steps.slice(1) : steps,
      expression: item,
    };
  });
}

function validIndex(expression: Expression): boolean {
  if (expression.kind === 'literal') return (expression.literalType === 'number' && typeof expression.value === 'string' && /^\d+$/.test(expression.value))
    || (expression.literalType === 'string' && typeof expression.value === 'string' && !expression.value.includes('${') && !expression.value.includes('%{'));
  return expression.kind === 'traversal' && expression.steps.length === 1 && expression.steps[0]?.kind === 'attribute'
    && (expression.root === 'count' && expression.steps[0].name === 'index' || expression.root === 'each' && expression.steps[0].name === 'key');
}

export function replaceTriggeredBy(
  block: Block,
  resource: string,
  scope: Readonly<Record<string, TerraformValue>>,
  resources: ReadonlySet<string>,
  changes: ReadonlyMap<string, TriggerChange>,
  deferred: ReadonlySet<string> = new Set(),
): string | undefined {
  const lifecycle = block.body.items.find((item): item is Block => item.kind === 'block' && item.type === 'lifecycle');
  const argument = lifecycle?.body.items.find((item) => item.kind === 'attribute' && item.name === 'replace_triggered_by');
  if (argument?.kind !== 'attribute') return undefined;
  for (const reference of parseReplaceTriggers(argument.value)) {
    if (!resources.has(reference.resource)) throw new PlanningError(`Replacement trigger references undeclared resource ${reference.resource}.`, reference.expression);
    if (reference.resource === resource) throw new PlanningError('A resource cannot trigger its own replacement.', reference.expression);
    const key = reference.index ? triggerIndex(reference.index, scope) : undefined;
    const address = key ? `${reference.resource}${key.address}` : reference.resource;
    const matches = reference.index || reference.path.length
      ? [...changes].filter(([candidate]) => candidate === address)
      : [...changes].filter(([candidate]) => candidate === address || candidate.startsWith(`${address}[`));
    if (!matches.length) {
      if (deferred.has(reference.resource)) continue;
      throw new PlanningError(`No change found for replacement trigger ${address}.`, reference.expression);
    }
    for (const [, change] of matches) {
      if (change.action !== 'update' && change.action !== 'replace') continue;
      if (!reference.path.length) return address;
      const first = reference.path[0];
      if (first?.kind === 'attribute' && change.attributes && !change.attributes.has(first.name)) {
        throw new PlanningError(`The resource ${reference.resource} has no attribute ${JSON.stringify(first.name)}.`, reference.expression);
      }
      const before = traversalValue(change.before, reference.path, scope);
      const after = traversalValue(change.after, reference.path, scope);
      if (before && after ? !terraformValuesEqual(before, after) : before !== after) return address;
    }
  }
  return undefined;
}

function triggerIndex(expression: Expression, scope: Readonly<Record<string, TerraformValue>>): { address: string; value: string | number } {
  let value: TerraformValue;
  try {
    value = evaluateExpression(expression, { scope: { ...scope } });
  } catch {
    throw new PlanningError('The replacement trigger index is unavailable in this context.', expression);
  }
  if (value.state !== 'known') throw new PlanningError('The replacement trigger index must be known.', expression);
  if (value.type.kind === 'string') return { address: `[${JSON.stringify(value.value)}]`, value: value.value as string };
  if (value.type.kind === 'number') {
    const index = integerFromNumber(value.value as import('../runtime/number.js').TerraformNumber);
    if (index >= 0n && index <= BigInt(Number.MAX_SAFE_INTEGER)) return { address: `[${index}]`, value: Number(index) };
  }
  throw new PlanningError('The replacement trigger index must be a non-negative integer or string.', expression);
}

function traversalValue(value: TerraformValue, path: readonly TraversalStep[], scope: Readonly<Record<string, TerraformValue>>): TerraformValue | undefined {
  let current: TerraformValue | undefined = value;
  for (const step of path) {
    if (!current || current.state === 'null') return undefined;
    const key = step.kind === 'attribute' ? step.name : step.kind === 'index' ? triggerIndex(step.expression, scope).value : undefined;
    if (key === undefined) return undefined;
    if (current.state === 'unknown') {
      const type: TerraformType = current.type;
      const child: TerraformType | undefined = typeof key === 'string' && type.kind === 'object' ? type.attributes.get(key)
        : typeof key === 'string' && type.kind === 'map' ? type.elementType
          : typeof key === 'number' && type.kind === 'tuple' ? type.elements[key]
            : typeof key === 'number' && type.kind === 'list' ? type.elementType : undefined;
      current = child ? unknownValue(child) : undefined;
    } else if (typeof key === 'string' && (current.type.kind === 'object' || current.type.kind === 'map')) {
      current = (current.value as ReadonlyMap<string, TerraformValue>).get(key);
    } else if (typeof key === 'number' && (current.type.kind === 'list' || current.type.kind === 'tuple')) {
      current = (current.value as readonly TerraformValue[])[key];
    } else return undefined;
  }
  return current;
}
