import type { Block, Expression, TraversalExpression } from '../hcl/ast.js';
import { referencesInBody, referencesInExpression } from '../hcl/references.js';
import { integerFromNumber, type TerraformNumber } from '../runtime/number.js';
import { isSensitiveMark, objectValue, withEphemeral, type TerraformValue } from '../runtime/value.js';

const resourceRoots = new Set(['terraform_data', 'resource', 'data', 'ephemeral']);

export function resourceScopeReferences(
  block: Block,
  locals: ReadonlyMap<string, Expression> = new Map(),
  additionalRoots: ReadonlySet<string> = new Set(),
): readonly TraversalExpression[] {
  const references = referencesInBody(block, true);
  const expanded = [...references, ...[...locals.values()].flatMap((expression) => referencesInExpression(expression, true))];
  return expanded.filter((reference) => resourceRoots.has(reference.root) || additionalRoots.has(reference.root));
}

function attributePath(reference: TraversalExpression): readonly string[] | undefined {
  const depth = reference.root === 'terraform_data' ? 1 : 2;
  const path: string[] = [];
  for (const step of reference.steps.slice(0, depth)) {
    if (step.kind !== 'attribute') return path.length ? path : undefined;
    path.push(step.name);
  }
  return path.length ? path : undefined;
}

function selectPaths(value: TerraformValue, paths: readonly (readonly string[])[]): TerraformValue {
  if (paths.some((path) => path.length === 0) || value.state !== 'known' || value.type.kind !== 'object') return value;
  const entries = value.value as ReadonlyMap<string, TerraformValue>;
  const selected = new Map<string, (readonly string[])[]>();
  for (const [name, ...rest] of paths) {
    if (name === undefined || !entries.has(name)) continue;
    const children = selected.get(name) ?? [];
    children.push(rest);
    selected.set(name, children);
  }
  return objectValue(new Map([...selected].map(([name, children]) => [
    name, selectPaths(entries.get(name)!, children),
  ])), isSensitiveMark(value));
}

export function selectResourceScope(
  scope: Readonly<Record<string, TerraformValue>>,
  references: readonly TraversalExpression[],
  additionalRoots: ReadonlySet<string> = new Set(),
): Record<string, TerraformValue> {
  const paths = new Map<string, (readonly string[])[]>();
  for (const reference of references) {
    const selected = paths.get(reference.root) ?? [];
    selected.push(attributePath(reference) ?? []);
    paths.set(reference.root, selected);
  }
  const result = { ...scope };
  for (const root of new Set([...resourceRoots, ...additionalRoots])) {
    const value = scope[root];
    if (value) {
      const selected = selectPaths(value, paths.get(root) ?? []);
      result[root] = root === 'terraform_data' ? selectCountIndexedInstances(selected, references, scope) : selected;
    }
  }
  return result;
}

function selectCountIndexedInstances(
  value: TerraformValue,
  references: readonly TraversalExpression[],
  scope: Readonly<Record<string, TerraformValue>>,
): TerraformValue {
  // Saved scopes only need the instance addressed by count.index.
  const count = scope.count;
  if (value.state !== 'known' || value.type.kind !== 'object' || count?.state !== 'known' || count.type.kind !== 'object') return value;
  if (references.some((reference) => reference.root === 'terraform_data' && reference.steps[0]?.kind !== 'attribute')) return value;
  const index = (count.value as ReadonlyMap<string, TerraformValue>).get('index');
  if (index?.state !== 'known' || index.type.kind !== 'number' || index.sensitive) return value;
  const position = integerFromNumber(index.value as TerraformNumber);
  if (position < 0n || position > BigInt(Number.MAX_SAFE_INTEGER)) return value;
  const selected = new Map(value.value as ReadonlyMap<string, TerraformValue>);
  for (const [name, instances] of selected) {
    if (instances.state !== 'known' || (instances.type.kind !== 'tuple' && instances.type.kind !== 'list')) continue;
    const uses = references.filter((reference) => reference.root === 'terraform_data'
      && reference.steps[0]?.kind === 'attribute' && reference.steps[0].name === name);
    if (!uses.length || !uses.every((reference) => {
      const step = reference.steps[1];
      return step?.kind === 'index' && step.expression.kind === 'traversal' && step.expression.root === 'count'
        && step.expression.steps.length === 1 && step.expression.steps[0]?.kind === 'attribute'
        && step.expression.steps[0].name === 'index';
    })) continue;
    const instance = (instances.value as readonly TerraformValue[])[Number(position)];
    if (instance) selected.set(name, withEphemeral(
      objectValue(new Map([[String(position), instance]]), isSensitiveMark(instances)), instances.ephemeral === true,
    ));
  }
  return withEphemeral(objectValue(selected, isSensitiveMark(value)), value.ephemeral === true);
}

export function selectTerraformDataValues(
  values: ReadonlyMap<string, TerraformValue>,
  references: readonly TraversalExpression[],
): ReadonlyMap<string, TerraformValue> {
  const names = new Set<string>();
  for (const reference of references) {
    const path = attributePath(reference);
    if (!path || (reference.root === 'resource' && path.length === 1 && path[0] === 'terraform_data')) return values;
    if (reference.root === 'terraform_data') names.add(path[0]!);
    if (reference.root === 'resource' && path[0] === 'terraform_data' && path[1]) names.add(path[1]);
  }
  const selected = new Map<string, TerraformValue>();
  for (const name of names) {
    const value = values.get(name);
    if (value) selected.set(name, value);
  }
  return selected;
}
