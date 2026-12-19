import type { Block, Expression } from '../hcl/ast.js';
import { parseHclExpression } from '../hcl/parser.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { integerFromNumber, type TerraformNumber } from '../runtime/number.js';
import type { ActionFailure, ActionTriggerEvent, InstanceKey, PlanChangeAction } from './planning.js';
import { PlanningError } from './planning-error.js';

const EVENTS = new Set<ActionTriggerEvent>([
  'before_create', 'after_create', 'before_update', 'after_update', 'before_destroy', 'after_destroy',
]);

export interface ActionReference {
  readonly type: string;
  readonly name: string;
  readonly index?: Expression;
  readonly expression: Expression;
}

export interface ActionTrigger {
  readonly events: readonly ActionTriggerEvent[];
  readonly actions: readonly ActionReference[];
  readonly condition?: Expression;
  readonly onFailure: ActionFailure;
}

export function parseActionTrigger(block: Block): ActionTrigger {
  if (block.labels.length) throw new PlanningError('An action_trigger block does not accept labels.', block);
  const attributes = new Map<string, Expression>();
  for (const item of block.body.items) {
    if (item.kind !== 'attribute' || !['events', 'actions', 'condition', 'on_failure'].includes(item.name)) {
      throw new PlanningError('An action_trigger accepts events, actions, condition, and on_failure.', item);
    }
    if (attributes.has(item.name)) throw new PlanningError(`Argument ${JSON.stringify(item.name)} is specified more than once.`, item);
    attributes.set(item.name, item.value);
  }
  const events = attributes.get('events');
  const actions = attributes.get('actions');
  if (events?.kind !== 'tuple' || !events.items.length) throw new PlanningError('An action_trigger requires a non-empty events list.', events ?? block);
  if (actions?.kind !== 'tuple' || !actions.items.length) throw new PlanningError('An action_trigger requires a non-empty actions list.', actions ?? block);
  const parsedEvents = events.items.map((event) => {
    const name = keyword(event) as ActionTriggerEvent | undefined;
    if (!name || !EVENTS.has(name)) throw new PlanningError('Invalid action trigger event.', event);
    return name;
  });
  if (new Set(parsedEvents).size !== parsedEvents.length) throw new PlanningError('An action trigger event cannot be repeated.', events);
  if (attributes.has('condition') && parsedEvents.some((event) => event.endsWith('_destroy'))) {
    throw new PlanningError('A condition cannot be used with a destroy action.', attributes.get('condition'));
  }
  const failure = attributes.get('on_failure');
  const onFailure = failure ? keyword(failure) : 'halt';
  if (onFailure !== 'halt' && onFailure !== 'continue' && onFailure !== 'taint') {
    throw new PlanningError('The on_failure argument must be halt, continue, or taint.', failure ?? block);
  }
  return {
    events: parsedEvents,
    actions: actions.items.map(parseActionReference),
    ...(attributes.has('condition') ? { condition: attributes.get('condition')! } : {}),
    onFailure,
  };
}

export function parseActionReference(expression: Expression): ActionReference {
  if (expression.kind !== 'traversal' || expression.root !== 'action'
    || expression.steps[0]?.kind !== 'attribute' || expression.steps[1]?.kind !== 'attribute'
    || expression.steps.length > 3 || expression.steps[2] && expression.steps[2].kind !== 'index') {
    throw new PlanningError('An action reference must identify one action instance.', expression);
  }
  const index = expression.steps[2];
  return {
    type: expression.steps[0].name,
    name: expression.steps[1].name,
    ...(index?.kind === 'index' ? { index: index.expression } : {}),
    expression,
  };
}

export function actionReferenceKey(reference: ActionReference, scope: Readonly<Record<string, import('../runtime/value.js').TerraformValue>>): InstanceKey | undefined {
  if (!reference.index) return undefined;
  const value = evaluateExpression(reference.index, { scope: { ...scope } });
  if (value.state === 'known' && value.type.kind === 'string') return { kind: 'string', value: value.value as string };
  if (value.state === 'known' && value.type.kind === 'number') {
    const index = integerFromNumber(value.value as TerraformNumber);
    if (index >= 0n && index <= BigInt(Number.MAX_SAFE_INTEGER)) return { kind: 'number', value: Number(index) };
  }
  throw new PlanningError('The action instance key must be a known non-negative integer or string.', reference.index);
}

export function actionInstanceAddress(type: string, name: string, key?: InstanceKey, moduleAddress?: string): string {
  const base = `${moduleAddress ? `${moduleAddress}.` : ''}action.${type}.${name}`;
  return !key ? base : `${base}[${key.kind === 'number' ? key.value : JSON.stringify(key.value)}]`;
}

export function parseInvokeActionAddress(address: string): string {
  const parsed = parseHclExpression(address, '<action address>');
  const expression = parsed.expression;
  if (parsed.diagnostics.length || expression?.kind !== 'traversal' || !['module', 'action'].includes(expression.root)) {
    throw new PlanningError('Option -invoke requires an action instance address.');
  }
  const parts = [{ kind: 'attribute' as const, name: expression.root }, ...expression.steps];
  let index = 0;
  const attribute = (): string | undefined => {
    const step = parts[index];
    if (step?.kind !== 'attribute') return undefined;
    index += 1;
    return step.name;
  };
  const key = (): boolean => {
    const step = parts[index];
    if (step?.kind !== 'index') return true;
    const value = step.expression;
    if (value.kind !== 'literal' || (value.literalType !== 'string' && value.literalType !== 'number')
      || value.literalType === 'number' && !/^\d+$/.test(String(value.value))
      || value.literalType === 'string' && String(value.value).includes('${')) return false;
    index += 1;
    return true;
  };
  while (attribute() === 'module') {
    if (!attribute() || !key()) throw new PlanningError('Option -invoke requires an action instance address.');
  }
  const action = parts[index - 1];
  if (action?.kind !== 'attribute' || action.name !== 'action'
    || !attribute() || !attribute() || !key() || index !== parts.length) {
    throw new PlanningError('Option -invoke requires an action instance address.');
  }
  return address;
}

export function actionEventsForChange(events: readonly ActionTriggerEvent[], change: PlanChangeAction): readonly ActionTriggerEvent[] {
  return events.filter((event) => event.endsWith('_create') ? change === 'create' || change === 'replace'
    : event.endsWith('_update') ? change === 'update'
      : change === 'delete' || change === 'replace');
}

export function actionConfiguration(block: Block): Block | undefined {
  if (block.type !== 'action' || block.labels.length !== 2) throw new PlanningError('An action requires type and name labels.', block);
  const configs: Block[] = [];
  const attributes = new Set<string>();
  for (const item of block.body.items) {
    if (item.kind === 'attribute') {
      if (!['count', 'for_each', 'provider'].includes(item.name) || attributes.has(item.name)) {
        throw new PlanningError(`Invalid or duplicate action argument ${JSON.stringify(item.name)}.`, item);
      }
      attributes.add(item.name);
    } else {
      if (item.type !== 'config' || item.labels.length) throw new PlanningError('An action accepts one unlabelled config block.', item);
      configs.push(item);
    }
  }
  if (attributes.has('count') && attributes.has('for_each')) throw new PlanningError('An action cannot set both count and for_each.', block);
  if (configs.length > 1) throw new PlanningError('An action can have only one config block.', configs[1]);
  return configs[0];
}

export function validateActionReferences(blocks: readonly Block[]): ReadonlySet<string> {
  const actions = new Map<string, Block>();
  for (const block of blocks.filter((item) => item.type === 'action')) {
    actionConfiguration(block);
    const name = block.labels.join('.');
    if (actions.has(name)) throw new PlanningError(`Action ${name} is declared more than once.`, block);
    actions.set(name, block);
  }
  const referenced = new Set<string>();
  for (const resource of blocks.filter((item) => item.type === 'resource')) {
    for (const lifecycle of resource.body.items.filter((item): item is Block => item.kind === 'block' && item.type === 'lifecycle')) {
      for (const trigger of lifecycle.body.items.filter((item): item is Block => item.kind === 'block' && item.type === 'action_trigger')) {
        for (const reference of parseActionTrigger(trigger).actions) {
          const name = `${reference.type}.${reference.name}`;
          const action = actions.get(name);
          if (!action) throw new PlanningError(`Action action.${name} is not declared in this module.`, reference.expression);
          const expanded = action.body.items.some((item) => item.kind === 'attribute' && (item.name === 'count' || item.name === 'for_each'));
          if (expanded !== !!reference.index) {
            throw new PlanningError(expanded ? 'An expanded action requires an instance key.' : 'An unexpanded action cannot have an instance key.', reference.expression);
          }
          referenced.add(name);
        }
      }
    }
  }
  return referenced;
}

function keyword(expression: Expression): string | undefined {
  if (expression.kind === 'variable') return expression.name;
  if (expression.kind === 'traversal' && expression.steps.length === 0) return expression.root;
  return undefined;
}
