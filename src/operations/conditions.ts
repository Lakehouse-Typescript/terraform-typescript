import type { Attribute, Block, Expression, TraversalExpression } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import { referencesInExpression } from '../hcl/references.js';
import { parseHclJson } from '../hcl/json.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { convertValueToType } from '../runtime/type-constraints.js';
import { boolType, containsEphemeralValue, objectValue, stringType, stripEphemeralValues, type TerraformValue } from '../runtime/value.js';
import { applySensitiveAttributePaths, serializedSensitiveAttributePaths } from '../state/sensitive-attributes.js';
import { CustomConditionFailure, PlanningError } from './planning-error.js';
import { parseIgnoreChanges } from './ignore-changes.js';
import { parseReplaceTriggers } from './replace-triggers.js';
import { parseActionTrigger } from './action-triggers.js';

export type ConditionKind = 'resource' | 'data' | 'ephemeral' | 'output';
export type ConditionPhase = 'precondition' | 'postcondition';
export type ConditionEvaluation = 'plan' | 'apply' | 'refresh' | 'skip';

export interface LifecycleConditions {
  readonly preventDestroy: boolean;
  readonly createBeforeDestroy: boolean;
  readonly preconditions: readonly Block[];
  readonly postconditions: readonly Block[];
}

const CONDITION_BARE_REFERENCES = new Set(['self']);

export function lifecycleConditions(block: Block): LifecycleConditions {
  const lifecycles = block.body.items.filter((item): item is Block => item.kind === 'block' && item.type === 'lifecycle');
  if (lifecycles.length > 1) throw new PlanningError('A resource can have only one lifecycle block.', lifecycles[1]);
  const lifecycle = lifecycles[0];
  const preconditions: Block[] = [];
  const postconditions: Block[] = [];
  let preventDestroy = false;
  let createBeforeDestroy = false;
  let hasCreateBeforeDestroy = false;
  let hasPreventDestroy = false;
  let hasIgnoreChanges = false;
  let hasReplaceTriggers = false;
  if (lifecycle) {
    if (lifecycle.labels.length) throw new PlanningError('A lifecycle block does not accept labels.', lifecycle);
    for (const item of lifecycle.body.items) {
      if (item.kind === 'attribute') {
        if (block.type === 'resource' && item.name === 'create_before_destroy') {
          if (hasCreateBeforeDestroy) throw new PlanningError('The create_before_destroy argument is specified more than once.', item);
          hasCreateBeforeDestroy = true;
          if (item.value.kind !== 'literal' || item.value.literalType !== 'boolean') {
            throw new PlanningError('The create_before_destroy argument must be a literal boolean.', item.value);
          }
          createBeforeDestroy = item.value.value as boolean;
          continue;
        }
        if (block.type === 'resource' && item.name === 'ignore_changes') {
          if (hasIgnoreChanges) throw new PlanningError('The ignore_changes argument is specified more than once.', item);
          hasIgnoreChanges = true;
          parseIgnoreChanges(item.value);
          continue;
        }
        if (block.type === 'resource' && item.name === 'replace_triggered_by') {
          if (hasReplaceTriggers) throw new PlanningError('The replace_triggered_by argument is specified more than once.', item);
          hasReplaceTriggers = true;
          parseReplaceTriggers(item.value);
          continue;
        }
        if (block.type !== 'resource' || item.name !== 'prevent_destroy') {
          throw new PlanningError(`Lifecycle argument ${JSON.stringify(item.name)} is not supported here.`, item);
        }
        if (hasPreventDestroy) throw new PlanningError('The prevent_destroy argument is specified more than once.', item);
        hasPreventDestroy = true;
        if (item.value.kind !== 'literal' || item.value.literalType !== 'boolean') {
          throw new PlanningError('The prevent_destroy argument must be a literal boolean.', item.value);
        }
        preventDestroy = item.value.value as boolean;
      } else {
        if (block.type === 'resource' && item.type === 'action_trigger') {
          parseActionTrigger(item);
          continue;
        }
        if (item.type !== 'precondition' && item.type !== 'postcondition') {
          throw new PlanningError(`Lifecycle block ${JSON.stringify(item.type)} is not supported.`, item);
        }
        validateCondition(item, block);
        (item.type === 'precondition' ? preconditions : postconditions).push(item);
      }
    }
  }
  return { preventDestroy, createBeforeDestroy, preconditions, postconditions };
}

export function outputPreconditions(block: Block): readonly Block[] {
  const conditions = block.body.items.filter((item): item is Block => item.kind === 'block' && item.type === 'precondition');
  for (const condition of conditions) validateCondition(condition);
  return conditions;
}

function validateCondition(condition: Block, owner?: Block): void {
  if (condition.labels.length) throw new PlanningError('A condition block does not accept labels.', condition);
  const attributes = new Map<string, Attribute>();
  for (const item of condition.body.items) {
    if (item.kind !== 'attribute' || !['condition', 'error_message'].includes(item.name)) {
      throw new PlanningError('A condition block accepts only condition and error_message arguments.', item);
    }
    if (attributes.has(item.name)) throw new PlanningError(`Argument ${JSON.stringify(item.name)} is specified more than once.`, item);
    attributes.set(item.name, item);
  }
  const expression = attributes.get('condition')?.value;
  const message = attributes.get('error_message')?.value;
  if (!expression || !message) {
    throw new PlanningError('A condition block requires condition and error_message arguments.', condition);
  }
  if (message.kind === 'tuple' || message.kind === 'object' || message.kind === 'literal' && message.literalType === 'null') {
    throw new PlanningError('The condition error_message must be a non-null string.', message);
  }
  if (!referencesInExpression(expression, CONDITION_BARE_REFERENCES).length) {
    throw new PlanningError(`Invalid ${condition.type} expression: the condition must refer to an object in the configuration.`, expression);
  }
  for (const attribute of attributes.values()) {
    for (const reference of referencesInExpression(attribute.value, CONDITION_BARE_REFERENCES)) {
      if (owner && referencesOwner(reference, owner)) {
        throw new PlanningError(`Configuration for ${owner.labels.join('.')} may not refer to itself.`, attribute.value);
      }
      if (reference.root === 'self' && (!owner || condition.type !== 'postcondition')) {
        throw new PlanningError('The self object is available only in postconditions.', attribute.value);
      }
    }
  }
}

function referencesOwner(reference: TraversalExpression, owner: Block): boolean {
  const [type, name] = owner.labels;
  const first = reference.steps[0];
  const second = reference.steps[1];
  if (owner.type === 'resource') return reference.root === type && first?.kind === 'attribute' && first.name === name;
  return reference.root === owner.type && first?.kind === 'attribute' && first.name === type
    && second?.kind === 'attribute' && second.name === name;
}

export function checkConditions(
  conditions: readonly Block[],
  kind: ConditionKind,
  phase: ConditionPhase,
  scope: Readonly<Record<string, TerraformValue>>,
  evaluation: ConditionEvaluation,
  self?: TerraformValue,
  diagnostics?: Diagnostic[],
  address?: string,
): boolean {
  if (evaluation === 'skip') return false;
  const context = self ? { ...scope, self } : scope;
  let deferred = false;
  for (const block of conditions) {
    const condition = conditionArgument(block, 'condition');
    const message = conditionArgument(block, 'error_message');
    const result = evaluateCondition(condition, context);
    const messageValue = evaluateCondition(message, context);
    const privateMessage = messageValue.sensitive || containsEphemeralValue(messageValue);
    if (privateMessage && diagnostics) {
      const sensitivity = messageValue.sensitive ? 'sensitive' : 'ephemeral';
      diagnostics.push({
        severity: 'warning',
        summary: `Error message refers to ${sensitivity} values`,
        detail: `The error expression refers to ${sensitivity} values, so the resulting message cannot be displayed.`,
        range: message.range,
      });
    }
    if (messageValue.state === 'null') throw new PlanningError('The condition error_message cannot be null.', message, diagnostics?.slice());
    let messageText: TerraformValue | undefined;
    if (messageValue.state === 'known') {
      try {
        messageText = convertValueToType(messageValue, stringType);
      } catch {
        throw new PlanningError('The condition error_message must be a string.', message, diagnostics?.slice());
      }
    }
    if (result.state === 'unknown') {
      if (evaluation === 'apply') throw new PlanningError(`The ${kind} ${phase} is still unknown during apply.`, condition);
      deferred = true;
      continue;
    }
    if (result.state === 'null') throw new PlanningError(`The ${phase} condition must be a boolean, not null.`, condition);
    let boolean: TerraformValue;
    try {
      boolean = convertValueToType(result, boolType);
    } catch {
      throw new PlanningError(`The ${phase} condition must be a boolean.`, condition);
    }
    if (boolean.value === true) continue;
    const detail = !privateMessage && messageText?.type.kind === 'string' && typeof messageText.value === 'string' && messageText.value.trim()
      ? messageText.value.trim()
      : 'This check failed, but its error message is unavailable.';
    const subject = kind === 'output' ? 'Module output value' : 'Resource';
    const summary = `${subject} ${phase} failed`;
    if (evaluation === 'refresh' && diagnostics) {
      diagnostics.push({ severity: 'warning', summary, detail, range: condition.range });
    } else {
      if (address) throw new CustomConditionFailure(`${summary}: ${detail}`, condition, address, context, diagnostics?.slice());
      throw new PlanningError(`${summary}: ${detail}`, condition, diagnostics?.slice());
    }
  }
  return deferred;
}

function conditionArgument(block: Block, name: string): Expression {
  const argument = block.body.items.find((item): item is Attribute => item.kind === 'attribute' && item.name === name);
  if (!argument) throw new PlanningError(`A condition block requires the ${name} argument.`, block);
  return argument.value;
}

function evaluateCondition(expression: Expression, scope: Readonly<Record<string, TerraformValue>>): TerraformValue {
  try {
    return evaluateExpression(expression, { scope: { ...scope } });
  } catch (error) {
    throw new PlanningError(error instanceof Error ? error.message : String(error), expression);
  }
}

export function assertDestroyAllowed(block: Block | undefined, address: string): void {
  if (block && lifecycleConditions(block).preventDestroy) {
    throw new PlanningError(`Instance ${address} cannot be destroyed because lifecycle.prevent_destroy is set.`, block);
  }
}

export function conditionScope(scope: Readonly<Record<string, TerraformValue>>, self?: TerraformValue): TerraformValue {
  return stripEphemeralValues(objectValue(new Map([...Object.entries(scope), ...(self ? [['self', self] as const] : [])])));
}

export function conditionSensitivePaths(scope: Readonly<Record<string, TerraformValue>>, self?: TerraformValue): string | undefined {
  const paths = serializedSensitiveAttributePaths(conditionScope(scope, self));
  return paths === '[]' ? undefined : paths;
}

export function restoreConditionScope(scope: Map<string, TerraformValue>, paths?: string): Map<string, TerraformValue> {
  if (!paths) return scope;
  const parsed = parseHclJson(paths, '<saved condition paths>');
  if (!parsed.value || parsed.diagnostics.length) throw new PlanningError('Saved condition sensitivity metadata is invalid.');
  const marked = applySensitiveAttributePaths(objectValue(scope), parsed.value);
  return new Map(marked.value as ReadonlyMap<string, TerraformValue>);
}
