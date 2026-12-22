import type { Block, Expression, TraversalStep } from '../hcl/ast.js';
import { parseHclExpression } from '../hcl/parser.js';
import type { ProviderAttributeSchema, ProviderBlockSchema } from '../providers/schema-model.js';
import { isSensitiveMark, nullValue, replaceValueChildren, terraformValuesEqual, type TerraformValue } from '../runtime/value.js';
import { PlanningError } from './planning-error.js';

type IgnoreRoot = { readonly kind: 'attribute'; readonly name: string };
type IgnoreStep = IgnoreRoot | { readonly kind: 'key'; readonly name: string }
  | { readonly kind: 'index'; readonly index: number };

export interface IgnoreChanges {
  readonly all: boolean;
  readonly paths: readonly (readonly [IgnoreRoot, ...IgnoreStep[]])[];
}

export function ignoreChangesFor(block: Block): IgnoreChanges | undefined {
  const lifecycle = block.body.items.find((item): item is Block => item.kind === 'block' && item.type === 'lifecycle');
  const argument = lifecycle?.body.items.find((item) => item.kind === 'attribute' && item.name === 'ignore_changes');
  return argument?.kind === 'attribute' ? parseIgnoreChanges(argument.value) : undefined;
}

export function parseIgnoreChanges(expression: Expression): IgnoreChanges {
  if (expression.kind === 'variable' && expression.name === 'all'
    || expression.kind === 'literal' && expression.literalType === 'string' && expression.value === 'all'
      && expression.range.filename.endsWith('.json')) {
    return { all: true, paths: [] };
  }
  if (expression.kind !== 'tuple') throw new PlanningError('The ignore_changes argument requires a list of attribute paths or the keyword all.', expression);
  const paths = expression.items.map((item) => {
    let traversal = item;
    if (item.kind === 'literal' && item.literalType === 'string') {
      const source = item.value as string;
      const parsed = parseHclExpression(source, item.range.filename);
      if (!parsed.expression || parsed.diagnostics.length || source.includes('${') || source.includes('%{')) {
        throw new PlanningError('Invalid ignore_changes attribute path.', item);
      }
      traversal = parsed.expression;
    }
    if (traversal.kind !== 'variable' && traversal.kind !== 'traversal') {
      throw new PlanningError('Invalid ignore_changes attribute path.', item);
    }
    const root = traversal.kind === 'variable' ? traversal.name : traversal.root;
    const steps: [IgnoreRoot, ...IgnoreStep[]] = [{ kind: 'attribute', name: root }];
    if (traversal.kind === 'traversal') {
      for (const step of traversal.steps) steps.push(ignoreStep(step, item));
    }
    return steps;
  });
  return { all: false, paths };
}

function ignoreStep(step: TraversalStep, expression: Expression): IgnoreStep {
  if (step.kind === 'attribute') return { kind: 'attribute', name: step.name };
  if (step.kind === 'index' && step.expression.kind === 'literal') {
    const index = step.expression;
    if (index.literalType === 'string' && typeof index.value === 'string'
      && !index.value.includes('${') && !index.value.includes('%{')) return { kind: 'key', name: index.value };
    if (index.literalType === 'number' && typeof index.value === 'string' && /^\d+$/.test(index.value)) {
      const number = Number(index.value);
      if (Number.isSafeInteger(number)) return { kind: 'index', index: number };
    }
  }
  throw new PlanningError('ignore_changes paths must use attribute names and constant indexes.', expression);
}

export function applyIgnoreChanges(
  block: Block,
  prior: TerraformValue,
  config: TerraformValue,
  schema: ProviderBlockSchema | ReadonlySet<string>,
  planned = false,
): TerraformValue {
  const rules = ignoreChangesFor(block);
  if (!rules) return config;
  for (const path of rules.paths) {
    const root = path[0]!;
    const name = root.name;
    const valid = schema instanceof Set ? schema.has(name)
      : (schema as ProviderBlockSchema).attributes.has(name) || (schema as ProviderBlockSchema).nestedBlocks.has(name);
    if (!valid) throw new PlanningError(`The attribute ${JSON.stringify(name)} is not defined for this resource.`, block);
  }
  if (prior.state === 'null' || config.state === 'null') return config;
  if (rules.all) return planned || schema instanceof Set ? prior : removeComputed(prior, schema as ProviderBlockSchema);
  let result = config;
  for (const path of rules.paths) result = retainPath(result, prior, path);
  return result;
}

export function requiredReplacements(paths: unknown, prior: TerraformValue, planned: TerraformValue, schema: ProviderBlockSchema): unknown[] {
  if (!Array.isArray(paths) || prior.state === 'null') return [];
  return paths.filter((path: unknown) => {
    if (!path || typeof path !== 'object' || !('steps' in path) || !Array.isArray(path.steps)) return true;
    const steps = path.steps as Array<Record<string, unknown>>;
    const first = steps[0]?.attribute_name;
    if (typeof first === 'string' && schema.attributes.get(first)?.writeOnly) return true;
    const previous = pathValue(prior, steps);
    const next = pathValue(planned, steps);
    return !previous || !next || !terraformValuesEqual(previous, next);
  });
}

export function replacementPaths(paths: unknown): readonly (readonly (string | number)[])[] {
  if (!Array.isArray(paths)) return [];
  const result = new Map<string, readonly (string | number)[]>();
  for (const path of paths as unknown[]) {
    if (!path || typeof path !== 'object' || !('steps' in path) || !Array.isArray(path.steps)) {
      throw new Error('Provider returned an invalid replacement path.');
    }
    const steps = (path.steps as unknown[]).map((step): string | number => {
      if (!step || typeof step !== 'object') throw new Error('Provider returned an invalid replacement path step.');
      if ('attribute_name' in step && typeof step.attribute_name === 'string') return step.attribute_name;
      if ('element_key_string' in step && typeof step.element_key_string === 'string') return step.element_key_string;
      if ('element_key_int' in step) {
        const index = Number(step.element_key_int);
        if (Number.isSafeInteger(index)) return index;
      }
      throw new Error('Provider returned an invalid replacement path step.');
    });
    result.set(JSON.stringify(steps), steps);
  }
  return [...result.values()];
}

function pathValue(value: TerraformValue, steps: readonly Record<string, unknown>[]): TerraformValue | undefined {
  let current: TerraformValue | undefined = value;
  for (const step of steps) {
    if (current?.state !== 'known') return undefined;
    const name = typeof step.attribute_name === 'string' ? step.attribute_name
      : typeof step.element_key_string === 'string' ? step.element_key_string : undefined;
    if (name !== undefined && (current.type.kind === 'object' || current.type.kind === 'map')) {
      current = (current.value as ReadonlyMap<string, TerraformValue>).get(name);
    } else if (step.element_key_int !== undefined && (current.type.kind === 'list' || current.type.kind === 'tuple')) {
      current = (current.value as readonly TerraformValue[])[Number(step.element_key_int)];
    } else return undefined;
  }
  return current;
}

function retainPath(config: TerraformValue, prior: TerraformValue, path: readonly IgnoreStep[]): TerraformValue {
  if (!path.length) return prior;
  if (config.state === 'unknown' || prior.state !== 'known') return config;
  const step = path[0]!;
  const remaining = path.slice(1);
  if (step.kind === 'index') {
    if (config.state !== 'known' || !['list', 'tuple'].includes(config.type.kind)
      || !['list', 'tuple'].includes(prior.type.kind)) return config;
    const values = config.value as readonly TerraformValue[];
    const previous = prior.value as readonly TerraformValue[];
    if (!values[step.index] || !previous[step.index]) return config;
    const result = [...values];
    result[step.index] = retainPath(values[step.index]!, previous[step.index]!, remaining);
    return replaceValueChildren(config, result);
  }
  if (!['object', 'map'].includes(prior.type.kind) || !['object', 'map'].includes(config.type.kind)) return config;
  const previous = prior.value as ReadonlyMap<string, TerraformValue>;
  const values = new Map(config.state === 'known' ? config.value as ReadonlyMap<string, TerraformValue> : []);
  const old = previous.get(step.name);
  const current = values.get(step.name);
  if (step.kind === 'key' && remaining.length === 0 && config.type.kind === 'map') {
    if (old) values.set(step.name, old);
    else values.delete(step.name);
    if (!values.size && config.state === 'null') return config;
  } else {
    if (!old || !current) return config;
    // Terraform treats a trailing string index on an object as the whole object.
    if (step.kind === 'key' && remaining.length === 0 && config.type.kind === 'object') return prior;
    values.set(step.name, retainPath(current, old, remaining));
  }
  return replaceValueChildren({ ...config, state: 'known' }, values);
}

function removeComputed(value: TerraformValue, schema: ProviderBlockSchema): TerraformValue {
  if (value.state !== 'known' || value.type.kind !== 'object') return value;
  const values = new Map(value.value as ReadonlyMap<string, TerraformValue>);
  for (const [name, attribute] of schema.attributes) {
    const child = values.get(name);
    if (child) values.set(name, removeComputedAttribute(child, attribute));
  }
  for (const [name, nested] of schema.nestedBlocks) {
    const child = values.get(name);
    if (child) values.set(name, mapNested(child, (item) => removeComputed(item, nested.schema)));
  }
  return replaceValueChildren(value, values);
}

function removeComputedAttribute(value: TerraformValue, schema: ProviderAttributeSchema): TerraformValue {
  if (schema.computed && !schema.optional) return { ...nullValue(isSensitiveMark(value)), type: value.type };
  if (!schema.nestedAttributes) return value;
  return mapNested(value, (item) => {
    if (item.state !== 'known' || item.type.kind !== 'object') return item;
    const children = new Map(item.value as ReadonlyMap<string, TerraformValue>);
    for (const [name, childSchema] of schema.nestedAttributes!) {
      const child = children.get(name);
      if (child) children.set(name, removeComputedAttribute(child, childSchema));
    }
    return replaceValueChildren(item, children);
  });
}

function mapNested(value: TerraformValue, transform: (value: TerraformValue) => TerraformValue): TerraformValue {
  if (value.state !== 'known') return value;
  if (value.type.kind === 'object') return transform(value);
  if (value.type.kind === 'map') {
    return replaceValueChildren(value, new Map([...(value.value as ReadonlyMap<string, TerraformValue>)].map(([key, child]) => [key, transform(child)])));
  }
  if (value.type.kind === 'list' || value.type.kind === 'set' || value.type.kind === 'tuple') {
    return replaceValueChildren(value, (value.value as readonly TerraformValue[]).map(transform));
  }
  return value;
}
