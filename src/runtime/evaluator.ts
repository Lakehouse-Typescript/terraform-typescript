import type {
  AccessExpression,
  Expression,
  ForExpression,
  FunctionCallExpression,
  TraversalExpression,
  TraversalStep,
} from '../hcl/ast.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import bcrypt from 'bcryptjs';
import {
  terraformAbsolutePath,
  terraformBasename,
  terraformDirname,
  terraformPathExpand,
} from './path-functions.js';
import { parseHclExpression } from '../hcl/parser.js';
import { findTemplateSequenceEnd, parseTemplateFor } from '../hcl/template-scanner.js';
import { readQuotedEscape } from '../hcl/quoted-string.js';
import { convertValueToType, parseTypeConstraint, unifyTypes, unifyTypesWithDynamic } from './type-constraints.js';
import { cidrHost, cidrNetmask, cidrSubnet, cidrSubnets } from './cidr.js';
import { terraformFileExists, terraformFileHash, terraformFileset, terraformReadFile } from './filesystem.js';
import {
  addTerraformTime,
  compareTerraformTimes,
  currentTerraformTimestamp,
  formatTerraformDate,
  parseTerraformTimestamp,
} from './date-time.js';
import {
  absoluteNumber,
  addNumbers,
  ceilNumber,
  compareNumbers,
  divideNumbers,
  floorNumber,
  integerFromNumber,
  isInfiniteNumber,
  moduloNumbers,
  multiplyNumbers,
  negateNumber,
  numberFromFloat64,
  numberFromFraction,
  numberToJs,
  numberToString,
  subtractNumbers,
  type TerraformNumber,
} from './number.js';
import {
  booleanValue,
  containsEphemeralValue,
  dynamicType,
  ephemeralValuesAsNull,
  formatValue,
  isSensitiveMark,
  listValue,
  mapValue,
  mergeValueMarks,
  nullValue,
  numberValue,
  objectValue,
  setValue,
  stripEphemeralMarks,
  stripSensitiveMarks,
  stringValue,
  terraformValuesEqual,
  typeName,
  tupleValue,
  type TerraformType,
  type TerraformValue,
  unknownValue,
  withEphemeral,
  withSensitive,
} from './value.js';
import { parseHclJson, type JsonValue } from '../hcl/json.js';
import { decodeTerraformBase64Bytes, decodeTerraformTextBase64, encodeTerraformTextBase64 } from './text-encoding.js';
import { decodeTerraformYaml, encodeTerraformYaml } from './yaml-functions.js';
import { decryptTerraformRsa } from './crypto-functions.js';
import { terraformFloatPow } from './float-functions.js';
import { terraformFloatLog } from './float-math.js';
import { invokeProviderFunction } from './provider-functions.js';

export interface EvaluationContext {
  readonly scope?: Readonly<Record<string, TerraformValue>>;
  readonly functions?: Readonly<Record<string, TerraformFunction>>;
  readonly planTimestamp?: string;
  readonly isTerraformConsole?: boolean;
  readonly isTemplateFile?: boolean;
  readonly isTemplateString?: boolean;
  readonly moduleDirectory?: string;
  readonly functionsDisabled?: boolean;
}

export type TerraformFunction = (
  args: readonly TerraformValue[],
  call: FunctionCallExpression,
  context: EvaluationContext,
) => TerraformValue;

export class EvaluationError extends Error {
  constructor(
    message: string,
    readonly range?: Expression['range'],
  ) {
    super(message);
    this.name = 'EvaluationError';
  }
}

const defaultPlanTimestamps = new WeakMap<EvaluationContext, string>();
const terraformPlanTimestamp = new AsyncLocalStorage<string>();

export function withTerraformPlanEvaluation<T>(operation: () => Promise<T>): Promise<T> {
  return terraformPlanTimestamp.run(currentTerraformTimestamp(), operation);
}

export function evaluateExpression(expression: Expression, context: EvaluationContext = {}): TerraformValue {
  if (context.planTimestamp === undefined) {
    let planTimestamp = terraformPlanTimestamp.getStore() ?? defaultPlanTimestamps.get(context);
    if (!planTimestamp) {
      planTimestamp = currentTerraformTimestamp();
      defaultPlanTimestamps.set(context, planTimestamp);
    }
    context = { ...context, planTimestamp };
  }
  switch (expression.kind) {
    case 'literal':
      if (expression.literalType === 'number') return numberValue(expression.value as string);
      if (expression.literalType === 'string') return evaluateTemplate(expression.quotedTemplate ?? expression.value as string, expression, context, expression.quotedTemplate !== undefined);
      if (expression.literalType === 'boolean') return booleanValue(expression.value as boolean);
      return nullValue();
    case 'variable': {
      const value = context.scope?.[expression.name];
      if (!value) throw new EvaluationError(`Reference to undeclared value ${JSON.stringify(expression.name)}.`, expression.range);
      return value;
    }
    case 'traversal': return evaluateTraversal(expression, context);
    case 'access': return evaluateAccess(expression, context);
    case 'tuple': return tupleValue(expression.items.map((item) => evaluateExpression(item, context)));
    case 'object': {
      const entries = new Map<string, TerraformValue>();
      let ephemeral = false;
      let sensitive = false;
      for (const item of expression.items) {
        const keyValue = evaluateExpression(item.key, context);
        ephemeral ||= keyValue.ephemeral === true;
        sensitive ||= keyValue.sensitive;
        const key = toStringValue(keyValue, item.key);
        if (entries.has(key)) throw new EvaluationError(`Duplicate object key ${JSON.stringify(key)}.`, item.range);
        entries.set(key, evaluateExpression(item.value, context));
      }
      return withEphemeral(objectValue(entries, sensitive), ephemeral);
    }
    case 'call': return evaluateCall(expression, context);
    case 'unary': {
      const operand = evaluateExpression(expression.operand, context);
      return withEphemeral(evaluateUnary(expression.operator, operand, expression), operand.ephemeral === true);
    }
    case 'binary': return evaluateBinary(
      expression.operator,
      expression.left,
      expression.right,
      context,
      expression,
    );
    case 'conditional': return evaluateConditional(expression, context);
    case 'for': return evaluateFor(expression, context);
    case 'group': return evaluateExpression(expression.expression, context);
  }
}

function evaluateConditional(
  expression: Extract<Expression, { readonly kind: 'conditional' }>,
  context: EvaluationContext,
): TerraformValue {
  const condition = evaluateExpression(expression.condition, context);
  if (condition.type.kind !== 'bool' && condition.type.kind !== 'string' && condition.type.kind !== 'dynamic') {
    throw new EvaluationError(`Conditional expression requires a bool condition, got ${condition.type.kind}.`, expression.condition.range);
  }

  if (condition.state === 'unknown') {
    const whenTrue = evaluateExpression(expression.whenTrue, context);
    const whenFalse = evaluateExpression(expression.whenFalse, context);
    const resultType = conditionalResultType(whenTrue, whenFalse, expression);
    const convertedTrue = convertConditionalBranch(whenTrue, resultType, expression);
    const convertedFalse = convertConditionalBranch(whenFalse, resultType, expression);
    if (convertedTrue.state !== 'unknown' && convertedFalse.state !== 'unknown'
      && terraformValuesEqual(convertedTrue, convertedFalse)) {
      return withEphemeral(
        mergeValueMarks(convertedTrue, convertedFalse),
        condition.ephemeral === true || containsEphemeralValue(whenTrue) || containsEphemeralValue(whenFalse),
      );
    }
    return withEphemeral(
      unknownValue(resultType, condition.sensitive || convertedTrue.sensitive || convertedFalse.sensitive),
      condition.ephemeral === true || containsEphemeralValue(whenTrue) || containsEphemeralValue(whenFalse),
    );
  }

  const conditionValue = asBoolean(condition, expression.condition);
  const selectedExpression = conditionValue ? expression.whenTrue : expression.whenFalse;
  const otherExpression = conditionValue ? expression.whenFalse : expression.whenTrue;
  const selected = evaluateExpression(selectedExpression, context);
  let other: TerraformValue;
  try {
    other = evaluateExpression(otherExpression, context);
  } catch {
    return withEphemeral(
      withSensitive(selected, isSensitiveMark(condition)),
      condition.ephemeral === true || containsEphemeralValue(selected),
    );
  }
  const resultType = conditionalResultType(
    conditionValue ? selected : other,
    conditionValue ? other : selected,
    expression,
  );
  const converted = convertConditionalBranch(selected, resultType, expression);
  return withEphemeral(
    withSensitive(converted, isSensitiveMark(converted) || isSensitiveMark(condition) || isSensitiveMark(other)),
    converted.ephemeral === true || condition.ephemeral === true || other.ephemeral === true,
  );
}

function conditionalResultType(
  whenTrue: TerraformValue,
  whenFalse: TerraformValue,
  expression: Extract<Expression, { readonly kind: 'conditional' }>,
): TerraformType {
  try {
    return unifyTypes([whenTrue.type, whenFalse.type]);
  } catch {
    throw new EvaluationError(
      `Conditional result types ${typeName(whenTrue.type)} and ${typeName(whenFalse.type)} do not have a common type.`,
      expression.range,
    );
  }
}

function convertConditionalBranch(
  value: TerraformValue,
  type: TerraformType,
  expression: Extract<Expression, { readonly kind: 'conditional' }>,
): TerraformValue {
  try {
    return convertValueToType(value, type);
  } catch (error) {
    throw new EvaluationError(
      error instanceof Error ? error.message : `Cannot convert conditional result to ${typeName(type)}.`,
      expression.range,
    );
  }
}

function evaluateTraversal(expression: TraversalExpression, context: EvaluationContext): TerraformValue {
  const root = context.scope?.[expression.root];
  if (!root) throw new EvaluationError(`Reference to undeclared value ${JSON.stringify(expression.root)}.`, expression.range);
  return applySteps(root, expression.steps, context, expression);
}

function evaluateAccess(expression: AccessExpression, context: EvaluationContext): TerraformValue {
  return applySteps(evaluateExpression(expression.expression, context), expression.steps, context, expression);
}

function applySteps(
  initial: TerraformValue,
  steps: readonly TraversalStep[],
  context: EvaluationContext,
  expression: Expression,
): TerraformValue {
  let current = initial;
  for (let stepIndex = 0; stepIndex < steps.length; stepIndex += 1) {
    const step = steps[stepIndex]!;
    if (step.kind === 'splat') {
      let end = stepIndex + 1;
      if (step.legacy) {
        while (steps[end]?.kind === 'attribute') end += 1;
      } else {
        end = steps.length;
      }
      current = evaluateSplat(current, steps.slice(stepIndex + 1, end), context, expression);
      stepIndex = end - 1;
      continue;
    }
    if (current.state === 'unknown') {
      if (step.kind === 'attribute') {
        if (current.type.kind === 'object') {
          const attributeType = current.type.attributes.get(step.name);
          if (!attributeType) throw new EvaluationError(`Object does not have an attribute named ${JSON.stringify(step.name)}.`, expression.range);
          current = withEphemeral(unknownValue(attributeType, current.sensitive), current.ephemeral === true);
        } else if (current.type.kind === 'map') {
          current = withEphemeral(unknownValue(current.type.elementType, current.sensitive), current.ephemeral === true);
        } else if (current.type.kind === 'dynamic') {
          current = withEphemeral(unknownValue(dynamicType, current.sensitive), current.ephemeral === true);
        } else {
          throw new EvaluationError(`Cannot access attribute ${JSON.stringify(step.name)} on a ${current.type.kind} value.`, expression.range);
        }
      } else {
        const index = evaluateExpression(step.expression, context);
        current = unknownIndex(current, index, step.expression);
      }
      continue;
    }
    if (step.kind === 'attribute') {
      if (current.state === 'null') throw new EvaluationError(`Cannot access attribute ${JSON.stringify(step.name)} on a null value.`, expression.range);
      const map = asMap(current, expression);
      const next = map.get(step.name);
      if (!next) throw new EvaluationError(`Object does not have an attribute named ${JSON.stringify(step.name)}.`, expression.range);
      current = withEphemeral(
        withSensitive(next, isSensitiveMark(current) || isSensitiveMark(next)),
        current.ephemeral === true || next.ephemeral === true,
      );
      continue;
    }
    const index = evaluateExpression(step.expression, context);
    if (index.state === 'unknown') {
      current = unknownIndex(current, index, step.expression);
      continue;
    }
    const key = indexToKey(index, step.expression);
    if (current.state === 'null') throw new EvaluationError('Cannot index a null value.', expression.range);
    if (current.type.kind === 'set') {
      throw new EvaluationError('Elements of a set cannot be indexed.', expression.range);
    }
    if (current.type.kind === 'tuple' || current.type.kind === 'list') {
      const items = asSequence(current, expression);
      const numericIndex = Number(key);
      if (!Number.isSafeInteger(numericIndex) || numericIndex < 0 || numericIndex >= items.length) {
        throw new EvaluationError(`Invalid index ${JSON.stringify(key)} for collection of length ${items.length}.`, expression.range);
      }
      current = withEphemeral(
        withSensitive(items[numericIndex]!, isSensitiveMark(current) || index.sensitive || isSensitiveMark(items[numericIndex]!)),
        current.ephemeral === true || index.ephemeral === true || items[numericIndex]!.ephemeral === true,
      );
    } else {
      const next = asMap(current, expression).get(key);
      if (!next) throw new EvaluationError(`Key ${JSON.stringify(key)} does not exist.`, expression.range);
      current = withEphemeral(
        withSensitive(next, isSensitiveMark(current) || (current.type.kind !== 'object' && index.sensitive) || isSensitiveMark(next)),
        current.ephemeral === true || (current.type.kind !== 'object' && index.ephemeral === true) || next.ephemeral === true,
      );
    }
  }
  return current;
}

function evaluateSplat(
  value: TerraformValue,
  steps: readonly TraversalStep[],
  context: EvaluationContext,
  expression: Expression,
): TerraformValue {
  const type = value.type;
  const sequence = type.kind === 'list' || type.kind === 'set' || type.kind === 'tuple';
  if (value.state === 'null') {
    if (sequence) throw new EvaluationError('Cannot splat a null collection.', expression.range);
    return withEphemeral(tupleValue([], isSensitiveMark(value)), value.ephemeral === true);
  }
  const apply = (item: TerraformValue): TerraformValue => applySteps(
    withEphemeral(withSensitive(item, isSensitiveMark(value) || isSensitiveMark(item)), value.ephemeral === true || item.ephemeral === true),
    steps, context, expression,
  );
  if (value.state === 'unknown') {
    if (type.kind === 'dynamic') return withEphemeral(unknownValue(dynamicType, value.sensitive), value.ephemeral === true);
    if (type.kind === 'tuple') {
      return withEphemeral(tupleValue(type.elements.map((element) => apply(unknownValue(element))), isSensitiveMark(value)), value.ephemeral === true);
    }
    if (type.kind === 'list' || type.kind === 'set') {
      const elementType = apply(unknownValue(type.elementType)).type;
      return withEphemeral(unknownValue({ kind: 'list', elementType }, value.sensitive), value.ephemeral === true);
    }
    return withEphemeral(tupleValue([apply(value)], isSensitiveMark(value)), value.ephemeral === true);
  }
  const items = sequence ? asSequence(value, expression) : [value];
  const mapped = items.map(apply);
  if (type.kind === 'list' || type.kind === 'set') {
    const elementType = mapped[0]?.type ?? apply(unknownValue(type.elementType)).type;
    return withEphemeral({ ...listValue(mapped, isSensitiveMark(value)), type: { kind: 'list', elementType } }, value.ephemeral === true);
  }
  return withEphemeral(tupleValue(mapped, isSensitiveMark(value)), value.ephemeral === true);
}

function unknownIndex(collection: TerraformValue, index: TerraformValue, expression: Expression): TerraformValue {
  let type: TerraformType = dynamicType;
  const key = index.state === 'known' ? indexToKey(index, expression) : undefined;
  if (collection.type.kind === 'set') {
    throw new EvaluationError('Elements of a set cannot be indexed.', expression.range);
  } else if (collection.type.kind === 'list') {
    type = collection.type.elementType;
  } else if (collection.type.kind === 'map') {
    type = collection.type.elementType;
  } else if (collection.type.kind === 'tuple') {
    if (key !== undefined) {
      const numericIndex = Number(key);
      if (Number.isSafeInteger(numericIndex) && numericIndex >= 0 && numericIndex < collection.type.elements.length) {
        type = collection.type.elements[numericIndex]!;
      } else {
        throw new EvaluationError(`Invalid index ${JSON.stringify(key)} for tuple of length ${collection.type.elements.length}.`, expression.range);
      }
    } else if (collection.type.elements.length > 0) {
      type = commonTypeOf(collection.type.elements);
    }
  } else if (collection.type.kind === 'object') {
    if (key !== undefined) {
      const attributeType = collection.type.attributes.get(key);
      if (!attributeType) throw new EvaluationError(`Object does not have an attribute named ${JSON.stringify(key)}.`, expression.range);
      type = attributeType;
    } else if (collection.type.attributes.size > 0) {
      type = commonTypeOf([...collection.type.attributes.values()]);
    }
  }
  return withEphemeral(
    unknownValue(type, collection.sensitive || index.sensitive),
    collection.ephemeral === true || index.ephemeral === true || containsEphemeralValue(collection) || containsEphemeralValue(index),
  );
}

function evaluateCall(call: FunctionCallExpression, context: EvaluationContext): TerraformValue {
  if (context.functionsDisabled) throw new EvaluationError('Function calls are not allowed in this context.', call.range);
  const functionName = call.name.replace(/^core::/u, '');
  if ((context.isTemplateFile || context.isTemplateString)
    && (functionName === 'templatefile' || functionName === 'templatestring')) {
    throw new EvaluationError(`The ${functionName} function cannot be called from within a template function.`, call.range);
  }
  if (context.isTemplateString && [
    'file', 'filebase64', 'filebase64sha256', 'filebase64sha512', 'fileexists', 'filemd5',
    'fileset', 'filesha1', 'filesha256', 'filesha512',
  ].includes(functionName)) {
    throw new EvaluationError(
      `Cannot use filesystem access function ${functionName} in a templatestring template; pass its result as a template variable instead.`,
      call.range,
    );
  }
  if (functionName === 'templatestring'
    && call.arguments.length === 2
    && call.arguments[0]
    && (call.arguments[0].expand || !isTemplateStringReference(call.arguments[0].expression))) {
    throw new EvaluationError(
      'templatestring requires a direct reference to a string value containing Terraform template syntax.',
      call.arguments[0].expression.range,
    );
  }
  if (functionName === 'list') {
    throw new EvaluationError(
      'the "list" function was deprecated in Terraform v0.12 and is no longer available; use tolist([ ... ]) syntax to write a literal list',
      call.range,
    );
  }
  if (functionName === 'map') {
    throw new EvaluationError(
      'the "map" function was deprecated in Terraform v0.12 and is no longer available; use tomap({ ... }) syntax to write a literal map',
      call.range,
    );
  }
  if (functionName === 'convert') return evaluateConvert(call, context);
  if (functionName === 'try') return evaluateTry(call, context);
  if (functionName === 'can') return evaluateCan(call, context);
  const customFunction = context.functions?.[call.name]
    ?? (functionName === call.name ? undefined : context.functions?.[functionName]);
  const fn = customFunction ?? builtins[functionName];
  const providerFunction = !customFunction && call.name.startsWith('provider::');
  if (!fn && !providerFunction) throw new EvaluationError(`Call to unknown function ${JSON.stringify(call.name)}.`, call.range);
  const args: TerraformValue[] = [];
  for (const argument of call.arguments) {
    const value = evaluateExpression(argument.expression, context);
    if (argument.expand) {
      args.push(...asSequence(value, argument.expression).map((item) => withEphemeral(
        withSensitive(item, isSensitiveMark(value) || isSensitiveMark(item)),
        value.ephemeral === true || item.ephemeral === true,
      )));
    }
    else args.push(value);
  }
  if (providerFunction) {
    try {
      return invokeProviderFunction(call.name, args);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new EvaluationError('Call to function ' + JSON.stringify(call.name) + ' failed: ' + detail, call.range);
    }
  }
  const impurePlanFunction = customFunction === undefined
    && terraformPlanTimestamp.getStore() !== undefined
    && ['bcrypt', 'timestamp', 'uuid'].includes(functionName);
  if (impurePlanFunction) {
    return withEphemeral(
      deferredImpureFunctionResult(functionName, args, call),
      args.some(containsEphemeralValue),
    );
  }
  if (args.some((argument) => argument.state === 'unknown') && functionName !== 'coalesce') {
    const refined = customFunction
      ? undefined
      : ['bcrypt', 'timestamp', 'uuid'].includes(functionName)
        ? deferredImpureFunctionResult(functionName, args, call)
        : unknownFunctionResult(functionName, args, call);
    if (refined) {
      const preservesMarks = ['ephemeralasnull', 'issensitive', 'nonsensitive', 'sensitive'].includes(functionName);
      return withEphemeral(
        refined,
        refined.ephemeral === true || (!preservesMarks && args.some(containsEphemeralValue)),
      );
    }
    return withEphemeral(
      unknownValue(unknownFunctionType(functionName), args.some((argument) => argument.sensitive)),
      args.some(containsEphemeralValue),
    );
  }
  try {
    // These functions collect marks from every argument before evaluating it.
    const promotesArgumentMarks = !customFunction
      && ['coalesce', 'coalescelist', 'compact', 'distinct', 'formatlist', 'matchkeys', 'one',
        'setintersection', 'setsubtract', 'setunion', 'sort', 'transpose'].includes(functionName);
    if (promotesArgumentMarks) {
      const unmarked = args.map((argument) => stripEphemeralMarks(stripSensitiveMarks(argument)));
      const result = fn!(unmarked, call, context);
      return withEphemeral(
        withSensitive(result, isSensitiveMark(result) || args.some((argument) => argument.sensitive)),
        result.ephemeral === true || args.some(containsEphemeralValue),
      );
    }
    const result = fn!(args, call, context);
    const preservesEphemeralPaths = !customFunction
      && ['chunklist', 'concat', 'element', 'ephemeralasnull', 'flatten', 'issensitive', 'keys', 'length',
        'lookup', 'merge', 'nonsensitive', 'reverse', 'sensitive', 'setproduct', 'slice', 'tobool', 'tolist',
        'tomap', 'tonumber', 'toset', 'tostring', 'values', 'zipmap'].includes(functionName);
    const inputEphemeral = preservesEphemeralPaths
      ? ['ephemeralasnull', 'flatten', 'issensitive', 'lookup', 'nonsensitive', 'sensitive', 'zipmap'].includes(functionName)
        ? false
        : args.some((argument) => argument.ephemeral === true && (functionName !== 'merge' || argument.state !== 'null'))
      : args.some(containsEphemeralValue);
    return withEphemeral(result, result.ephemeral === true || inputEphemeral);
  } catch (error) {
    if (error instanceof EvaluationError) throw error;
    throw new EvaluationError(error instanceof Error ? error.message : String(error), call.range);
  }
}

function evaluateConvert(call: FunctionCallExpression, context: EvaluationContext): TerraformValue {
  if (call.arguments.length !== 2 || call.arguments.some((argument) => argument.expand)) {
    throw new EvaluationError('convert() requires exactly two arguments.', call.range);
  }
  const valueArgument = call.arguments[0]!;
  const typeArgument = call.arguments[1]!;
  let targetType: TerraformType;
  try {
    targetType = parseTypeConstraint(typeArgument.expression);
  } catch (error) {
    throw new EvaluationError(error instanceof Error ? error.message : String(error), typeArgument.expression.range);
  }
  const value = evaluateExpression(valueArgument.expression, context);
  try {
    return convertValueToType(value, targetType);
  } catch (error) {
    throw new EvaluationError(error instanceof Error ? error.message : String(error), call.range);
  }
}

function evaluateUnary(operator: '!' | '-', value: TerraformValue, expression: Expression): TerraformValue {
  if (value.state === 'unknown') {
    return withEphemeral(unknownValue(operator === '!' ? { kind: 'bool' } : { kind: 'number' }, value.sensitive), value.ephemeral === true);
  }
  if (operator === '!') return withEphemeral(booleanValue(!asBoolean(value, expression), value.sensitive), value.ephemeral === true);
  const number = asNumber(value, expression);
  return withEphemeral(numberValue(negateNumber(number), value.sensitive), value.ephemeral === true);
}

function evaluateBinary(
  operator: string,
  leftExpression: Expression,
  rightExpression: Expression,
  context: EvaluationContext,
  expression: Expression,
): TerraformValue {
  if (operator === '&&' || operator === '||') {
    let left: TerraformValue | undefined;
    let right: TerraformValue | undefined;
    let leftError: unknown;
    let rightError: unknown;
    try { left = evaluateExpression(leftExpression, context); } catch (error) { leftError = error; }
    try { right = evaluateExpression(rightExpression, context); } catch (error) { rightError = error; }
    const leftBool = left?.state === 'known' ? asBoolean(left, leftExpression)
      : left?.state === 'null' && operator === '&&' ? false : undefined;
    const rightBool = right?.state === 'known' ? asBoolean(right, rightExpression)
      : right?.state === 'null' && operator === '&&' ? false : undefined;
    const sensitive = left?.sensitive === true || right?.sensitive === true;
    const ephemeral = left?.ephemeral === true || right?.ephemeral === true;
    const controllingValue = operator === '||';
    if (leftBool === controllingValue || rightBool === controllingValue) {
      return withEphemeral(booleanValue(controllingValue, sensitive), ephemeral);
    }
    if (leftError !== undefined) throw leftError;
    if (rightError !== undefined) throw rightError;
    if ((left?.state === 'null' || right?.state === 'null')
      && left?.state !== 'unknown' && right?.state !== 'unknown') {
      throw new EvaluationError('Logical operands must be non-null bool values.', expression.range);
    }
    if (leftBool === undefined || rightBool === undefined) {
      return withEphemeral(unknownValue({ kind: 'bool' }, sensitive), ephemeral);
    }
    return withEphemeral(booleanValue(operator === '&&' ? leftBool && rightBool : leftBool || rightBool, sensitive), ephemeral);
  }
  const left = evaluateExpression(leftExpression, context);
  const right = evaluateExpression(rightExpression, context);
  const sensitive = left.sensitive || right.sensitive;
  const ephemeral = containsEphemeralValue(left) || containsEphemeralValue(right);
  if (left.state === 'unknown' || right.state === 'unknown') {
    const type = operator === '&&' || operator === '||' || ['==', '!=', '<', '<=', '>', '>='].includes(operator)
      ? { kind: 'bool' } as TerraformType
      : { kind: 'number' } as TerraformType;
    return withEphemeral(unknownValue(type, sensitive), ephemeral);
  }
  if (operator === '==' || operator === '!=') {
    const equal = terraformValuesEqual(left, right);
    return withEphemeral(booleanValue(operator === '==' ? equal : !equal, sensitive), ephemeral);
  }
  if (['<', '<=', '>', '>='].includes(operator)) {
    const compared = compareNumbers(asNumber(left, leftExpression), asNumber(right, rightExpression));
    return withEphemeral(booleanValue(
      operator === '<' ? compared < 0
        : operator === '<=' ? compared <= 0
          : operator === '>' ? compared > 0
            : compared >= 0,
      sensitive,
    ), ephemeral);
  }
  const a = asNumber(left, leftExpression);
  const b = asNumber(right, rightExpression);
  switch (operator) {
    case '+': return withEphemeral(numberValue(addNumbers(a, b), sensitive), ephemeral);
    case '-': return withEphemeral(numberValue(subtractNumbers(a, b), sensitive), ephemeral);
    case '*': return withEphemeral(numberValue(multiplyNumbers(a, b), sensitive), ephemeral);
    case '/': return withEphemeral(numberValue(divideNumbers(a, b), sensitive), ephemeral);
    case '%': return withEphemeral(numberValue(moduloNumbers(a, b), sensitive), ephemeral);
    default: throw new EvaluationError(`Unsupported operator ${operator}.`, expression.range);
  }
}

function evaluateFor(expression: ForExpression, context: EvaluationContext): TerraformValue {
  const collection = evaluateExpression(expression.collection, context);
  if (collection.state === 'unknown') {
    return withEphemeral(unknownValue(dynamicType, collection.sensitive), collection.ephemeral === true);
  }
  const entries = iterate(collection, expression.collection);
  const tuple: TerraformValue[] = [];
  const object = new Map<string, TerraformValue>();
  const grouped = new Map<string, TerraformValue[]>();
  let ephemeralStructure = collection.ephemeral === true;
  let sensitiveStructure = isSensitiveMark(collection);
  for (const [key, value] of entries) {
    const scope: Record<string, TerraformValue> = { ...context.scope };
    const scopedKey = collection.ephemeral ? withEphemeral(key, true) : key;
    const scopedValue = collection.ephemeral ? withEphemeral(value, true) : value;
    if (expression.keyVariable) scope[expression.keyVariable] = scopedKey;
    scope[expression.valueVariable] = scopedValue;
    const nestedContext = { ...context, scope };
    if (expression.condition) {
      const condition = evaluateExpression(expression.condition, nestedContext);
      ephemeralStructure ||= containsEphemeralValue(condition);
      sensitiveStructure ||= condition.sensitive;
      if (condition.state === 'unknown') {
        return withEphemeral(unknownValue(dynamicType, collection.sensitive || condition.sensitive), ephemeralStructure);
      }
      if (!asBoolean(condition, expression.condition)) continue;
    }
    const result = evaluateExpression(expression.valueExpression, nestedContext);
    if (!expression.keyExpression) {
      tuple.push(result);
      continue;
    }
    const resultKeyValue = evaluateExpression(expression.keyExpression, nestedContext);
    ephemeralStructure ||= containsEphemeralValue(resultKeyValue);
    sensitiveStructure ||= resultKeyValue.sensitive;
    const resultKey = toStringValue(resultKeyValue, expression.keyExpression);
    if (expression.grouping) {
      const values = grouped.get(resultKey) ?? [];
      values.push(result);
      grouped.set(resultKey, values);
      continue;
    }
    if (object.has(resultKey)) throw new EvaluationError(`Duplicate object key ${JSON.stringify(resultKey)} in for expression.`, expression.range);
    object.set(resultKey, result);
  }
  if (!expression.keyExpression) return withEphemeral(tupleValue(tuple, sensitiveStructure), ephemeralStructure);
  if (expression.grouping) {
    for (const [key, values] of grouped) object.set(key, tupleValue(values));
  }
  return withEphemeral(objectValue(object, sensitiveStructure), ephemeralStructure);
}

type TemplateNode =
  | { readonly kind: 'literal'; readonly text: string }
  | { readonly kind: 'interpolation'; readonly expression: Expression; readonly trimBefore: boolean; readonly trimAfter: boolean }
  | { readonly kind: 'comment'; readonly trimBefore: boolean; readonly trimAfter: boolean }
  | {
      readonly kind: 'if';
      readonly branches: readonly TemplateBranch[];
      readonly trimBefore: boolean;
      readonly trimAfter: boolean;
    }
  | {
      readonly kind: 'for';
      readonly keyVariable?: string;
      readonly valueVariable: string;
      readonly collection: Expression;
      readonly body: readonly TemplateNode[];
      readonly trimBefore: boolean;
      readonly trimBodyStart: boolean;
      readonly trimBodyEnd: boolean;
      readonly trimAfter: boolean;
    };

interface TemplateBranch {
  readonly condition?: Expression;
  readonly body: readonly TemplateNode[];
  readonly trimStart: boolean;
  readonly trimEnd: boolean;
}

interface TemplateDirective {
  readonly name: string;
  readonly argument: string;
  readonly trimBefore: boolean;
  readonly trimAfter: boolean;
}

type TemplateChunk =
  | { readonly kind: 'literal'; readonly text: string }
  | { readonly kind: 'value'; readonly value: TerraformValue };

interface TemplateRenderState {
  readonly chunks: TemplateChunk[];
  sensitive: boolean;
  ephemeral: boolean;
  unknown: boolean;
  trimLeading: boolean;
}

function evaluateTemplate(source: string, expression: Expression, context: EvaluationContext, quoted = false): TerraformValue {
  const nodes = parseTemplate(source, expression, quoted);
  const state: TemplateRenderState = { chunks: [], sensitive: false, ephemeral: false, unknown: false, trimLeading: false };
  renderTemplateNodes(nodes, state, expression, context);

  if (state.unknown) {
    const directValue = state.chunks.length === 1 && state.chunks[0]?.kind === 'value'
      ? state.chunks[0].value
      : undefined;
    return withEphemeral(
      unknownValue(directValue?.type ?? { kind: 'string' }, state.sensitive || directValue?.sensitive === true),
      state.ephemeral,
    );
  }
  if (state.chunks.length === 1 && state.chunks[0]?.kind === 'value') {
    return withEphemeral(withSensitive(state.chunks[0].value, state.sensitive), state.ephemeral);
  }
  return withEphemeral(stringValue(renderTemplateChunks(state.chunks, expression), state.sensitive), state.ephemeral);
}

function parseTemplate(source: string, expression: Expression, quoted: boolean): readonly TemplateNode[] {
  let index = 0;
  const parseSequence = (stops: readonly string[]): { readonly nodes: readonly TemplateNode[]; readonly stop?: TemplateDirective } => {
    const nodes: TemplateNode[] = [];
    let literal = '';
    const flushLiteral = (): void => {
      if (!literal) return;
      nodes.push({ kind: 'literal', text: literal });
      literal = '';
    };

    while (index < source.length) {
      if (quoted && source[index] === '\\') {
        const escape = readQuotedEscape(source, index);
        if (escape) {
          literal += escape.value;
          index = escape.next;
          continue;
        }
      }
      if (source.startsWith('$${', index)) {
        literal += '${';
        index += 3;
        continue;
      }
      if (source.startsWith('%%{', index)) {
        literal += '%{';
        index += 3;
        continue;
      }
      if (source.startsWith('${', index)) {
        flushLiteral();
        const end = findTemplateSequenceEnd(source, index + 2);
        if (end === -1) throw new EvaluationError('Unterminated template interpolation.', expression.range);
        const parsedBody = parseTemplateBody(source.slice(index + 2, end));
        nodes.push({
          kind: 'interpolation',
          expression: parseTemplateExpression(parsedBody.body, expression),
          trimBefore: parsedBody.trimBefore,
          trimAfter: parsedBody.trimAfter,
        });
        index = end + 1;
        continue;
      }
      if (source.startsWith('%{', index)) {
        flushLiteral();
        if (source.startsWith('%{#', index) || source.startsWith('%{~#', index)) {
          const comment = parseTemplateComment(source, index, expression);
          nodes.push(comment.node);
          index = comment.nextIndex;
          continue;
        }
        const end = findTemplateSequenceEnd(source, index + 2);
        if (end === -1) throw new EvaluationError('Unterminated template directive.', expression.range);
        const directive = parseTemplateDirective(source.slice(index + 2, end));
        const stopIndex = stops.indexOf(directive.name);
        index = end + 1;
        if (stopIndex >= 0) return { nodes, stop: directive };

        if (directive.name === 'if') {
          const branches: TemplateBranch[] = [];
          let condition: Expression | undefined = parseTemplateExpression(directive.argument, expression);
          let trimStart = directive.trimAfter;
          let closing: TemplateDirective | undefined;
          while (true) {
            const parsedBranch = parseSequence(['elseif', 'else', 'endif']);
            const stop = parsedBranch.stop;
            if (!stop) throw new EvaluationError('Unterminated template if directive.', expression.range);
            branches.push({
              ...(condition ? { condition } : {}),
              body: parsedBranch.nodes,
              trimStart,
              trimEnd: stop.trimBefore,
            });
            if (stop.name === 'endif') {
              closing = stop;
              break;
            }
            if (stop.name === 'else') {
              const elseBranch = parseSequence(['elseif', 'else', 'endif']);
              if (elseBranch.stop?.name !== 'endif') {
                throw new EvaluationError('A template else directive must be followed by endif.', expression.range);
              }
              branches.push({ body: elseBranch.nodes, trimStart: stop.trimAfter, trimEnd: elseBranch.stop.trimBefore });
              closing = elseBranch.stop;
              break;
            }
            condition = parseTemplateExpression(stop.argument, expression);
            trimStart = stop.trimAfter;
          }
          nodes.push({ kind: 'if', branches, trimBefore: directive.trimBefore, trimAfter: closing?.trimAfter ?? false });
          continue;
        }

        if (directive.name === 'for') {
          const loop = parseTemplateFor(directive.argument);
          if (!loop) throw new EvaluationError('Invalid template for directive.', expression.range);
          const parsedBody = parseSequence(['endfor']);
          if (parsedBody.stop?.name !== 'endfor') throw new EvaluationError('Unterminated template for directive.', expression.range);
          nodes.push({
            kind: 'for',
            ...(loop.keyVariable ? { keyVariable: loop.keyVariable } : {}),
            valueVariable: loop.valueVariable,
            collection: parseTemplateExpression(loop.collection, expression),
            body: parsedBody.nodes,
            trimBefore: directive.trimBefore,
            trimBodyStart: directive.trimAfter,
            trimBodyEnd: parsedBody.stop.trimBefore,
            trimAfter: parsedBody.stop.trimAfter,
          });
          continue;
        }

        throw new EvaluationError(`Invalid template directive ${JSON.stringify(directive.name)}.`, expression.range);
      }
      literal += source[index] ?? '';
      index += 1;
    }
    flushLiteral();
    if (stops.length > 0) throw new EvaluationError(`Unterminated template ${stops.join('/')} directive.`, expression.range);
    return { nodes };
  };

  const result = parseSequence([]);
  if (result.stop) throw new EvaluationError(`Unexpected template ${result.stop.name} directive.`, expression.range);
  return result.nodes;
}

function parseTemplateBody(body: string): { readonly body: string; readonly trimBefore: boolean; readonly trimAfter: boolean } {
  let value = body;
  const trimBefore = value.startsWith('~');
  if (trimBefore) value = value.slice(1);
  const trimAfter = value.endsWith('~');
  if (trimAfter) value = value.slice(0, -1);
  return { body: value.trim(), trimBefore, trimAfter };
}

function parseTemplateDirective(body: string): TemplateDirective {
  const parsed = parseTemplateBody(body);
  const match = /^([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(parsed.body);
  return {
    name: match?.[1] ?? '',
    argument: match?.[2]?.trim() ?? '',
    trimBefore: parsed.trimBefore,
    trimAfter: parsed.trimAfter,
  };
}

function parseTemplateExpression(source: string, expression: Expression): Expression {
  const parsed = parseHclExpression(source, expression.range.filename);
  if (parsed.diagnostics.length > 0 || !parsed.expression) {
    throw new EvaluationError(parsed.diagnostics[0]?.summary ?? 'Invalid template expression.', expression.range);
  }
  return parsed.expression;
}

function parseTemplateComment(
  source: string,
  start: number,
  expression: Expression,
): { readonly node: Extract<TemplateNode, { readonly kind: 'comment' }>; readonly nextIndex: number } {
  const closing = source.indexOf('#}', start + 2);
  const closingWithTrim = source.indexOf('#~}', start + 2);
  const trimsAfter = closingWithTrim >= 0 && (closing < 0 || closingWithTrim < closing);
  const end = trimsAfter ? closingWithTrim : closing;
  if (end < 0) throw new EvaluationError('Unterminated template comment.', expression.range);
  const body = source.slice(start + 2, end);
  const trimBefore = body.startsWith('~');
  const trimAfter = trimsAfter || body.endsWith('~');
  return {
    node: { kind: 'comment', trimBefore, trimAfter },
    nextIndex: end + (trimsAfter ? 3 : 2),
  };
}

function renderTemplateNodes(
  nodes: readonly TemplateNode[],
  state: TemplateRenderState,
  expression: Expression,
  context: EvaluationContext,
): void {
  for (const node of nodes) {
    if (state.trimLeading && node.kind !== 'literal') state.trimLeading = false;
    if (node.kind !== 'literal' && node.trimBefore) trimLastTemplateChunk(state.chunks);

    if (node.kind === 'literal') {
      let text = node.text;
      if (state.trimLeading) {
        text = trimTemplateWhitespaceStart(text);
        state.trimLeading = false;
      }
      if (text) state.chunks.push({ kind: 'literal', text });
      continue;
    }
    if (node.kind === 'comment') {
      state.trimLeading = node.trimAfter;
      continue;
    }
    if (node.kind === 'interpolation') {
      const value = evaluateExpression(node.expression, context);
      state.sensitive ||= value.sensitive;
      state.ephemeral ||= containsEphemeralValue(value);
      state.unknown ||= value.state === 'unknown';
      state.chunks.push({ kind: 'value', value });
      state.trimLeading = node.trimAfter;
      continue;
    }
    if (node.kind === 'if') {
      let selected: TemplateBranch | undefined;
      for (const branch of node.branches) {
        if (!branch.condition) {
          selected = branch;
          break;
        }
        const condition = evaluateExpression(branch.condition, context);
        state.sensitive ||= condition.sensitive;
        state.ephemeral ||= containsEphemeralValue(condition);
        if (condition.state === 'unknown') {
          state.unknown = true;
          break;
        }
        if (asBoolean(condition, branch.condition)) {
          selected = branch;
          break;
        }
      }
      if (selected) {
        const nested: TemplateRenderState = {
          chunks: [],
          sensitive: false,
          ephemeral: false,
          unknown: false,
          trimLeading: selected.trimStart,
        };
        renderTemplateNodes(selected.body, nested, expression, context);
        if (selected.trimEnd) trimLastTemplateChunk(nested.chunks);
        state.sensitive ||= nested.sensitive;
        state.ephemeral ||= nested.ephemeral;
        state.unknown ||= nested.unknown;
        if (!nested.unknown) {
          const text = renderTemplateChunks(nested.chunks, expression);
          if (text) state.chunks.push({ kind: 'literal', text });
        }
      }
      state.trimLeading = node.trimAfter;
      continue;
    }

    const collection = evaluateExpression(node.collection, context);
    state.sensitive ||= collection.sensitive;
    state.ephemeral ||= containsEphemeralValue(collection);
    if (collection.state === 'unknown') {
      state.unknown = true;
      state.trimLeading = node.trimAfter;
      continue;
    }
    for (const [key, value] of iterate(collection, node.collection)) {
      const scope: Record<string, TerraformValue> = { ...context.scope };
      if (node.keyVariable) scope[node.keyVariable] = key;
      scope[node.valueVariable] = value;
      const nested: TemplateRenderState = {
        chunks: [],
        sensitive: false,
        ephemeral: false,
        unknown: false,
        trimLeading: node.trimBodyStart,
      };
      renderTemplateNodes(node.body, nested, expression, { ...context, scope });
      if (node.trimBodyEnd) trimLastTemplateChunk(nested.chunks);
      state.sensitive ||= nested.sensitive;
      state.ephemeral ||= nested.ephemeral;
      state.unknown ||= nested.unknown;
      if (!nested.unknown) {
        const text = renderTemplateChunks(nested.chunks, expression);
        if (text) state.chunks.push({ kind: 'literal', text });
      }
    }
    state.trimLeading = node.trimAfter;
  }
}

function renderTemplateChunks(chunks: readonly TemplateChunk[], expression: Expression): string {
  return chunks.map((chunk) => {
    if (chunk.kind === 'literal') return chunk.text;
    if (chunk.value.state === 'unknown') throw new EvaluationError('Cannot render an unknown value in a string template.', expression.range);
    if (chunk.value.state === 'null') throw new EvaluationError('Cannot include a null value in a string template.', expression.range);
    return toStringValue(chunk.value, expression);
  }).join('');
}

function trimLastTemplateChunk(chunks: TemplateChunk[]): void {
  const last = chunks.at(-1);
  if (!last || last.kind !== 'literal') return;
  const text = trimTemplateWhitespaceEnd(last.text);
  if (text) chunks[chunks.length - 1] = { kind: 'literal', text };
  else chunks.pop();
}

function trimTemplateWhitespaceStart(value: string): string {
  return value.replace(/^[ \t\r\n]+/u, '');
}

function trimTemplateWhitespaceEnd(value: string): string {
  return value.replace(/[ \t\r\n]+$/u, '');
}

function iterate(value: TerraformValue, expression: Expression): Array<[TerraformValue, TerraformValue]> {
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    return asSequence(value, expression).map((item, index) => [numberValue(BigInt(index)), item]);
  }
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    return [...asMap(value, expression)]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [stringValue(key), item]);
  }
  throw new EvaluationError(`Cannot iterate over a ${value.type.kind} value.`, expression.range);
}

function asSequence(value: TerraformValue, expression: Expression): readonly TerraformValue[] {
  if (value.state !== 'known') throw new EvaluationError('Expected a known collection value.', expression.range);
  if (value.type.kind !== 'tuple' && value.type.kind !== 'list' && value.type.kind !== 'set') {
    throw new EvaluationError(`Expected a sequence, got ${value.type.kind}.`, expression.range);
  }
  return value.value as readonly TerraformValue[];
}

function asMap(value: TerraformValue, expression: Expression): ReadonlyMap<string, TerraformValue> {
  if (value.state !== 'known') throw new EvaluationError('Expected a known object value.', expression.range);
  if (value.type.kind !== 'object' && value.type.kind !== 'map') {
    throw new EvaluationError(`Expected an object, got ${value.type.kind}.`, expression.range);
  }
  return value.value as ReadonlyMap<string, TerraformValue>;
}

function asNumber(value: TerraformValue, expression: Expression): TerraformNumber {
  let converted: TerraformValue;
  try {
    converted = convertValueToType(value, { kind: 'number' });
  } catch {
    throw new EvaluationError(`Expected a number, got ${value.state === 'null' ? 'null' : value.type.kind}.`, expression.range);
  }
  if (converted.state !== 'known' || converted.type.kind !== 'number') {
    throw new EvaluationError(`Expected a number, got ${value.state === 'null' ? 'null' : value.type.kind}.`, expression.range);
  }
  return converted.value as TerraformNumber;
}

function asBoolean(value: TerraformValue, expression: Expression): boolean {
  let converted: TerraformValue;
  try {
    converted = convertValueToType(value, { kind: 'bool' });
  } catch {
    throw new EvaluationError(`Expected a bool, got ${value.state === 'null' ? 'null' : value.type.kind}.`, expression.range);
  }
  if (converted.state !== 'known' || converted.type.kind !== 'bool') {
    throw new EvaluationError(`Expected a bool, got ${value.state === 'null' ? 'null' : value.type.kind}.`, expression.range);
  }
  return converted.value as boolean;
}

function toStringValue(value: TerraformValue, expression: Expression): string {
  if (value.state !== 'known') throw new EvaluationError('Expected a known value that can be converted to string.', expression.range);
  switch (value.type.kind) {
    case 'string': return value.value as string;
    case 'number': return numberToString(value.value as TerraformNumber);
    case 'bool': return String(value.value);
    default: throw new EvaluationError(`Cannot convert ${value.type.kind} to string.`, expression.range);
  }
}

function indexToKey(value: TerraformValue, expression: Expression): string {
  if (value.type.kind === 'number') return numberToString(asNumber(value, expression));
  return toStringValue(value, expression);
}

function commonType(left: TerraformType, right: TerraformType): TerraformType {
  if (left.kind === 'dynamic' || left.kind === 'null') return right;
  if (right.kind === 'dynamic' || right.kind === 'null') return left;
  if (left.kind !== right.kind) {
    const primitiveKinds = new Set(['string', 'number', 'bool']);
    if (primitiveKinds.has(left.kind) && primitiveKinds.has(right.kind)) return { kind: 'string' };
    if ((left.kind === 'list' || left.kind === 'set' || left.kind === 'tuple')
      && (right.kind === 'list' || right.kind === 'set' || right.kind === 'tuple')) {
      const elementTypes = [
        ...(left.kind === 'tuple' ? left.elements : [left.elementType]),
        ...(right.kind === 'tuple' ? right.elements : [right.elementType]),
      ];
      const elementType = commonTypeOf(elementTypes);
      return left.kind === 'set' && right.kind === 'set'
        ? { kind: 'set', elementType }
        : left.kind === 'set' && right.kind === 'tuple' || left.kind === 'tuple' && right.kind === 'set'
          ? { kind: 'set', elementType }
          : { kind: 'list', elementType };
    }
    if ((left.kind === 'map' || left.kind === 'object') && (right.kind === 'map' || right.kind === 'object')) {
      const attributeTypes = [
        ...(left.kind === 'map' ? [left.elementType] : [...left.attributes.values()]),
        ...(right.kind === 'map' ? [right.elementType] : [...right.attributes.values()]),
      ];
      return { kind: 'map', elementType: commonTypeOf(attributeTypes) };
    }
    return dynamicType;
  }
  if (left.kind === 'tuple' && right.kind === 'tuple') {
    if (left.elements.length !== right.elements.length) {
      return { kind: 'list', elementType: commonTypeOf([...left.elements, ...right.elements]) };
    }
    return { kind: 'tuple', elements: left.elements.map((type, index) => commonType(type, right.elements[index]!)) };
  }
  if ((left.kind === 'list' || left.kind === 'set' || left.kind === 'map')
    && (right.kind === 'list' || right.kind === 'set' || right.kind === 'map')) {
    if (left.kind === 'map' || right.kind === 'map') {
      if (left.kind !== 'map' || right.kind !== 'map') return dynamicType;
      return { kind: 'map', elementType: commonType(left.elementType, right.elementType) };
    }
    return {
      kind: left.kind === 'list' || right.kind === 'list' ? 'list' : 'set',
      elementType: commonType(left.elementType, right.elementType),
    };
  }
  if (left.kind === 'object' && right.kind === 'object') {
    if (left.attributes.size !== right.attributes.size
      || [...left.attributes.keys()].some((name) => !right.attributes.has(name))) {
      return { kind: 'map', elementType: commonTypeOf([...left.attributes.values(), ...right.attributes.values()]) };
    }
    return {
      kind: 'object',
      attributes: new Map([...left.attributes].map(([name, type]) => [name, commonType(type, right.attributes.get(name)!)])),
    };
  }
  return left;
}

function commonTypeOf(types: readonly TerraformType[]): TerraformType {
  const [first, ...remaining] = types;
  return first ? remaining.reduce(commonType, first) : dynamicType;
}

function setProductReturnType(types: readonly TerraformType[]): { readonly kind: 'list' | 'set'; readonly elementType: TerraformType } {
  if (types.length < 2) throw new Error('Function setproduct requires at least two arguments.');
  const elementTypes = types.map((type) => {
    if (type.kind === 'list' || type.kind === 'set') return type.elementType;
    if (type.kind === 'tuple') return commonTypeOf(type.elements);
    throw new Error('Function setproduct requires a set, list, or tuple for each argument.');
  });
  const tupleType: TerraformType = { kind: 'tuple', elements: elementTypes };
  return {
    kind: types.some((type) => type.kind === 'set') ? 'set' : 'list',
    elementType: tupleType,
  };
}

function matchKeysFunction(args: readonly TerraformValue[], call: FunctionCallExpression): TerraformValue {
  requireArity(args, 3);
  const valueTypes = sequenceElementTypes(args[0]!.type);
  const keyTypes = sequenceElementTypes(args[1]!.type);
  const searchTypes = sequenceElementTypes(args[2]!.type);
  if (!valueTypes || !keyTypes || !searchTypes) throw new Error('Function matchkeys requires lists for all arguments.');

  const valuesType = commonTypeOf(valueTypes);
  const keyElementType = commonTypeOf(keyTypes);
  const searchElementType = commonTypeOf(searchTypes);
  const matchType = commonType(keyElementType, searchElementType);
  if (matchType.kind === 'dynamic' && keyElementType.kind !== 'dynamic' && searchElementType.kind !== 'dynamic') {
    throw new Error('The keys and searchset must have elements of the same type.');
  }
  const returnType: TerraformType = { kind: 'list', elementType: valuesType };
  const values = argSequence(args, 0, call);
  const keys = argSequence(args, 1, call);
  const searchSet = argSequence(args, 2, call);
  const sensitive = args.some((argument) => argument.sensitive);
  if (values.length !== keys.length) throw new Error('The length of keys and values should be equal.');
  if (searchSet.length === 0) return { ...listValue([], sensitive), type: returnType };
  if (!isTerraformValueWhollyKnown(args[0]!) || !isTerraformValueWhollyKnown(args[1]!)) {
    return unknownValue(returnType, sensitive);
  }

  const convertedKeys = keys.map((value) => convertValueToType(value, matchType));
  const convertedSearch = searchSet.map((value) => convertValueToType(value, matchType));
  const selected: TerraformValue[] = [];
  for (const [index, key] of convertedKeys.entries()) {
    let matched = false;
    for (const searchValue of convertedSearch) {
      if (key.state === 'unknown' || searchValue.state === 'unknown') {
        return { ...listValue([], sensitive), type: returnType };
      }
      if (terraformValuesEqual(key, searchValue)) {
        matched = true;
        break;
      }
    }
    if (matched) selected.push(convertValueToType(values[index]!, valuesType));
  }
  return { ...listValue(selected, sensitive), type: returnType };
}

function transposeFunction(value: TerraformValue, call: FunctionCallExpression): TerraformValue {
  if (value.type.kind !== 'object' && value.type.kind !== 'map') throw new Error('Function transpose requires a map of lists of strings.');
  const returnType: TerraformType = { kind: 'map', elementType: { kind: 'list', elementType: { kind: 'string' } } };
  if (!isTerraformValueWhollyKnown(value)) return unknownValue(returnType, value.sensitive);

  const output = new Map<string, string[]>();
  for (const [inputKey, inputValue] of [...argMap([value], 0, call)].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) {
    if (inputValue.state === 'null') throw new Error('Input must not contain a null list.');
    if (inputValue.type.kind !== 'list' && inputValue.type.kind !== 'tuple') {
      throw new Error('Input must be a map of lists of strings.');
    }
    for (const item of inputValue.value as readonly TerraformValue[]) {
      if (item.state === 'null') throw new Error('Input lists must not contain null strings.');
      const transposedKey = toStringValue(convertValueToType(item, { kind: 'string' }), call);
      const keys = output.get(transposedKey) ?? [];
      keys.push(inputKey);
      output.set(transposedKey, keys);
    }
  }

  const entries = new Map([...output]
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, keys]) => [key, listValue(keys.map((item) => stringValue(item)))]));
  const result = mapValue(entries, value.sensitive);
  return { ...result, type: returnType };
}

interface TerraformCsvRecord {
  readonly fields: readonly string[];
  readonly line: number;
}

function parseTerraformCsv(value: string): readonly TerraformCsvRecord[] {
  type CsvFieldState = 'start' | 'unquoted' | 'quoted' | 'after-quote';
  const records: TerraformCsvRecord[] = [];
  let record: string[] = [];
  let field = '';
  let state: CsvFieldState = 'start';
  let recordStarted = false;
  let line = 1;
  let column = 1;
  let recordLine = 1;

  const finishField = (): void => {
    record.push(field);
    field = '';
    state = 'start';
  };
  const finishRecord = (): void => {
    if (recordStarted) {
      finishField();
      records.push({ fields: record, line: recordLine });
      record = [];
      recordStarted = false;
    }
    recordLine = line + 1;
  };
  const fail = (message: string): never => {
    throw new Error(`CSV parse error on line ${line}, column ${column}: ${message}`);
  };

  for (let index = 0; index < value.length;) {
    const character = value[index]!;
    const isCrLf = character === '\r' && value[index + 1] === '\n';
    const isLineBreak = character === '\n' || isCrLf;

    if (state === 'quoted') {
      if (character === '"') {
        if (value[index + 1] === '"') {
          field += '"';
          index += 2;
          column += 2;
          continue;
        }
        state = 'after-quote';
        index += 1;
        column += 1;
        continue;
      }
      if (isLineBreak) {
        field += '\n';
        index += isCrLf ? 2 : 1;
        line += 1;
        column = 1;
        continue;
      }
      field += character;
      index += 1;
      column += 1;
      continue;
    }

    if (isLineBreak) {
      finishRecord();
      index += isCrLf ? 2 : 1;
      line += 1;
      column = 1;
      recordLine = line;
      continue;
    }

    if (state === 'after-quote') {
      if (character === ',') {
        finishField();
        recordStarted = true;
        index += 1;
        column += 1;
        continue;
      }
      fail('unexpected character after a quoted field');
    }

    if (character === ',') {
      finishField();
      recordStarted = true;
      index += 1;
      column += 1;
      continue;
    }
    if (state === 'start' && character === '"') {
      state = 'quoted';
      recordStarted = true;
      index += 1;
      column += 1;
      continue;
    }
    if (character === '"') fail('bare quote in an unquoted field');
    field += character;
    state = 'unquoted';
    recordStarted = true;
    index += 1;
    column += 1;
  }

  if (state === 'quoted') fail(`record on line ${recordLine} has an unterminated quoted field`);
  if (recordStarted) {
    finishField();
    records.push({ fields: record, line: recordLine });
  }
  return records;
}

function requireArity(args: readonly TerraformValue[], min: number, max = min): void {
  if (args.length < min || args.length > max) {
    throw new Error(`Expected ${min === max ? min : `${min} to ${max}`} arguments, got ${args.length}.`);
  }
}

function deferredImpureFunctionResult(
  name: string,
  args: readonly TerraformValue[],
  call: FunctionCallExpression,
): TerraformValue {
  if (name === 'timestamp' || name === 'uuid') {
    if (args.length !== 0) {
      throw new EvaluationError(`Function ${name} requires exactly zero arguments.`, call.range);
    }
  } else if (name === 'bcrypt') {
    if (args.length < 1 || args.length > 2) {
      throw new EvaluationError('bcrypt() takes one or two arguments.', call.range);
    }
    try {
      const password = convertValueToType(args[0]!, { kind: 'string' });
      if (password.state === 'null') throw new Error('bcrypt() does not accept a null password.');
      if (args[1]) {
        const cost = convertValueToType(args[1], { kind: 'number' });
        if (cost.state === 'null') throw new Error('bcrypt() cost must not be null.');
      }
    } catch (error) {
      throw new EvaluationError(error instanceof Error ? error.message : String(error), call.range);
    }
  }
  return unknownValue({ kind: 'string' }, args.some(isSensitiveMark));
}

function unknownFunctionType(name: string): TerraformType {
  if (name === 'templatefile') return dynamicType;
  if (['index', 'length', 'abs', 'ceil', 'floor', 'log', 'max', 'min', 'parseint', 'pow', 'signum', 'sum', 'tonumber'].includes(name)) return { kind: 'number' };
  if (['alltrue', 'anytrue', 'contains', 'endswith', 'issensitive', 'startswith', 'strcontains', 'tobool'].includes(name)) return { kind: 'bool' };
  if (name === 'cidrsubnets') return { kind: 'list', elementType: { kind: 'string' } };
  if (name === 'formatlist') return { kind: 'list', elementType: { kind: 'string' } };
  if (name === 'matchkeys') return { kind: 'list', elementType: dynamicType };
  if (name === 'transpose') return { kind: 'map', elementType: { kind: 'list', elementType: { kind: 'string' } } };
  if (name === 'chunklist' || name === 'coalescelist' || name === 'regexall' || name === 'slice') return { kind: 'list', elementType: dynamicType };
  if (name === 'tolist') return { kind: 'list', elementType: dynamicType };
  if (name === 'toset') return { kind: 'set', elementType: dynamicType };
  if (name === 'tomap') return { kind: 'map', elementType: dynamicType };
  if (['setintersection', 'setsubtract', 'setunion'].includes(name)) return { kind: 'set', elementType: dynamicType };
  if (['abspath', 'basename', 'base64decode', 'base64encode', 'base64gzip', 'base64sha256', 'base64sha512', 'bcrypt', 'cidrhost', 'cidrnetmask', 'cidrsubnet', 'chomp', 'dirname', 'file', 'filebase64', 'filebase64sha256', 'filebase64sha512', 'filemd5', 'filesha1', 'filesha256', 'filesha512', 'format', 'formatdate', 'indent', 'join', 'jsonencode', 'lower', 'md5', 'pathexpand', 'plantimestamp', 'replace', 'rsadecrypt', 'sha1', 'sha256', 'sha512', 'strrev', 'substr', 'templatestring', 'textdecodebase64', 'textencodebase64', 'timeadd', 'timestamp', 'title', 'tostring', 'trim', 'trimprefix', 'trimsuffix', 'trimspace', 'upper', 'urlencode', 'uuid', 'uuidv5'].includes(name)) return { kind: 'string' };
  if (name === 'yamlencode') return { kind: 'string' };
  if (name === 'fileexists') return { kind: 'bool' };
  if (name === 'fileset') return { kind: 'set', elementType: { kind: 'string' } };
  if (name === 'timecmp') return { kind: 'number' };
  if (name === 'keys') return { kind: 'list', elementType: { kind: 'string' } };
  if (name === 'values') return { kind: 'list', elementType: dynamicType };
  return dynamicType;
}

function unknownFunctionResult(
  name: string,
  args: readonly TerraformValue[],
  call: FunctionCallExpression,
): TerraformValue | undefined {
  const first = args[0];
  if (!first) return undefined;
  if (name === 'format' || name === 'formatlist') {
    if (args.length < 1) throw new EvaluationError(`Function ${name} requires at least one argument.`, call.range);
    if (first.state === 'unknown') {
      if (!['dynamic', 'string', 'number', 'bool'].includes(first.type.kind)) {
        throw new EvaluationError(`Function ${name} requires a string format argument.`, call.range);
      }
    } else {
      argString(args, 0, call);
    }
    return unknownValue(unknownFunctionType(name), args.some((argument) => argument.sensitive));
  }
  if (name === 'abspath' || name === 'basename' || name === 'dirname' || name === 'pathexpand') {
    if (args.length !== 1) throw new EvaluationError(`Function ${name} requires exactly one argument.`, call.range);
    if (!['dynamic', 'string', 'number', 'bool'].includes(first.type.kind)) {
      throw new EvaluationError(`Function ${name} requires a string argument.`, call.range);
    }
    return unknownValue({ kind: 'string' }, args.some((argument) => argument.sensitive));
  }
  if (['file', 'filebase64', 'fileexists', 'filebase64sha256', 'filebase64sha512', 'filemd5', 'filesha1', 'filesha256', 'filesha512'].includes(name)) {
    if (args.length !== 1) throw new EvaluationError(`Function ${name} requires exactly one argument.`, call.range);
    if (!['dynamic', 'string', 'number', 'bool'].includes(first.type.kind)) {
      throw new EvaluationError(`Function ${name} requires a string path argument.`, call.range);
    }
    return unknownValue(unknownFunctionType(name), args.some((argument) => argument.sensitive));
  }
  if (name === 'fileset') {
    if (args.length !== 2) throw new EvaluationError('Function fileset requires exactly two arguments.', call.range);
    for (const argument of args) {
      if (!['dynamic', 'string', 'number', 'bool'].includes(argument.type.kind)) {
        throw new EvaluationError('Function fileset requires string path and pattern arguments.', call.range);
      }
    }
    return unknownValue(unknownFunctionType(name), args.some((argument) => argument.sensitive));
  }
  if (name === 'log' || name === 'pow') {
    if (args.length !== 2) throw new EvaluationError(`Function ${name} requires exactly two numeric arguments.`, call.range);
    for (const [index, argument] of args.entries()) {
      let converted: TerraformValue;
      try {
        converted = convertValueToType(argument, { kind: 'number' });
      } catch (error) {
        throw new EvaluationError(error instanceof Error ? error.message : `Invalid numeric argument ${index + 1}.`, call.range);
      }
      if (converted.state === 'null') throw new EvaluationError(`Function ${name} does not accept null numeric arguments.`, call.range);
    }
    return unknownValue({ kind: 'number' }, args.some((argument) => argument.sensitive));
  }
  if (name === 'urlencode') {
    if (args.length !== 1) throw new EvaluationError('Function urlencode requires exactly one argument.', call.range);
    if (!['dynamic', 'string', 'number', 'bool'].includes(first.type.kind)) {
      throw new EvaluationError('Function urlencode requires a string argument.', call.range);
    }
    return unknownValue({ kind: 'string' }, args.some((argument) => argument.sensitive));
  }
  if (name === 'uuidv5') {
    if (args.length !== 2) throw new EvaluationError('Function uuidv5 requires exactly two arguments.', call.range);
    for (const argument of args) {
      if (!['dynamic', 'string', 'number', 'bool'].includes(argument.type.kind)) {
        throw new EvaluationError('Function uuidv5 requires string namespace and name arguments.', call.range);
      }
    }
    return unknownValue({ kind: 'string' }, args.some((argument) => argument.sensitive));
  }
  if (name === 'templatestring') {
    if (args.length !== 2) throw new EvaluationError('Function templatestring requires exactly two arguments.', call.range);
    const variables = args[1]!;
    if (!['dynamic', 'object', 'map'].includes(variables.type.kind)) {
      throw new EvaluationError('Function templatestring requires an object for its vars argument.', call.range);
    }
    return unknownValue({ kind: 'string' }, args.some((argument) => argument.sensitive));
  }
  if (name === 'templatefile') {
    if (args.length !== 2) throw new EvaluationError('Function templatefile requires exactly two arguments.', call.range);
    if (!['dynamic', 'string', 'number', 'bool'].includes(first.type.kind)) {
      throw new EvaluationError('Function templatefile requires a string path argument.', call.range);
    }
    const variables = args[1]!;
    if (!['dynamic', 'object', 'map'].includes(variables.type.kind)) {
      throw new EvaluationError('Function templatefile requires an object for its vars argument.', call.range);
    }
    return unknownValue(dynamicType, args.some((argument) => argument.sensitive));
  }
  if (['formatdate', 'timeadd', 'timecmp', 'timestamp', 'plantimestamp'].includes(name)) {
    const expected = name === 'timestamp' || name === 'plantimestamp' ? 0 : 2;
    if (args.length !== expected) {
      throw new EvaluationError(`Function ${name} requires exactly ${expected} arguments.`, call.range);
    }
    for (const argument of args) {
      if (!['dynamic', 'string', 'number', 'bool'].includes(argument.type.kind)) {
        throw new EvaluationError(`Function ${name} requires string arguments.`, call.range);
      }
    }
    return unknownValue(unknownFunctionType(name), args.some((argument) => argument.sensitive));
  }
  if (name === 'csvdecode') {
    if (args.length !== 1) throw new EvaluationError('Function csvdecode requires exactly one argument.', call.range);
    return unknownValue(dynamicType, args.some((argument) => argument.sensitive));
  }
  if (name === 'cidrhost' || name === 'cidrsubnet' || name === 'cidrnetmask' || name === 'cidrsubnets') {
    const expected = name === 'cidrhost' ? 2 : name === 'cidrsubnet' ? 3 : name === 'cidrnetmask' ? 1 : undefined;
    if (expected !== undefined && args.length !== expected) {
      throw new EvaluationError(`Function ${name} requires exactly ${expected} arguments.`, call.range);
    }
    if (expected === undefined && args.length < 1) {
      throw new EvaluationError('Function cidrsubnets requires at least one argument.', call.range);
    }
    return unknownValue(unknownFunctionType(name), args.some((argument) => argument.sensitive));
  }
  if (name === 'setproduct') {
    try {
      return unknownValue(setProductReturnType(args.map((argument) => argument.type)), args.some((argument) => argument.sensitive));
    } catch (error) {
      throw new EvaluationError(error instanceof Error ? error.message : String(error), call.range);
    }
  }
  if (name === 'matchkeys') {
    if (args.length !== 3) throw new EvaluationError('Function matchkeys requires exactly 3 arguments.', call.range);
    const valueTypes = sequenceElementTypes(first.type);
    if (!valueTypes) throw new EvaluationError('Function matchkeys requires lists for all arguments.', call.range);
    return unknownValue({ kind: 'list', elementType: commonTypeOf(valueTypes) }, args.some((argument) => argument.sensitive));
  }
  if (name === 'transpose') {
    if (args.length !== 1) throw new EvaluationError('Function transpose requires exactly one argument.', call.range);
    if (first.type.kind !== 'object' && first.type.kind !== 'map' && first.type.kind !== 'dynamic') {
      throw new EvaluationError('Function transpose requires a map of lists of strings.', call.range);
    }
    return unknownValue(unknownFunctionType(name), args.some((argument) => argument.sensitive));
  }
  if (name === 'sensitive') {
    if (args.length !== 1) throw new EvaluationError('Function sensitive requires exactly one argument.', call.range);
    return withSensitive(first, true);
  }
  if (name === 'nonsensitive') {
    if (args.length !== 1) throw new EvaluationError('Function nonsensitive requires exactly one argument.', call.range);
    return withSensitive(first, false);
  }
  if (name === 'issensitive') {
    if (args.length !== 1) throw new EvaluationError('Function issensitive requires exactly one argument.', call.range);
    return booleanValue(isSensitiveMark(first));
  }
  if (name === 'ephemeralasnull') {
    if (args.length !== 1) throw new EvaluationError('Function ephemeralasnull requires exactly one argument.', call.range);
    return ephemeralValuesAsNull(first);
  }
  if (name === 'regex' || name === 'regexall') {
    if (args.length !== 2) throw new EvaluationError(`Function ${name} requires exactly two arguments.`, call.range);
    if (args[0]!.state === 'unknown') return undefined;
    const regex = compileTerraformRegex(argString(args, 0, call), call);
    const elementType = terraformRegexResultType(regex);
    const resultType = name === 'regexall' ? { kind: 'list' as const, elementType } : elementType;
    return unknownValue(resultType, args.some((argument) => argument.sensitive));
  }
  if (['base64decode', 'base64encode', 'base64gzip', 'base64sha256', 'base64sha512', 'md5', 'sha1', 'sha256', 'sha512', 'title'].includes(name)) {
    if (args.length !== 1) throw new EvaluationError(`Function ${name} requires exactly one argument.`, call.range);
    return unknownValue({ kind: 'string' }, args.some((argument) => argument.sensitive));
  }
  if (name === 'textdecodebase64' || name === 'textencodebase64') {
    if (args.length !== 2) throw new EvaluationError(`Function ${name} requires exactly two arguments.`, call.range);
    for (const argument of args) {
      if (!['dynamic', 'string', 'number', 'bool'].includes(argument.type.kind)) {
        throw new EvaluationError(`Function ${name} requires string arguments.`, call.range);
      }
    }
    return unknownValue({ kind: 'string' }, args.some((argument) => argument.sensitive));
  }
  if (name === 'yamlencode') {
    if (args.length !== 1) throw new EvaluationError('Function yamlencode requires exactly one argument.', call.range);
    return unknownValue({ kind: 'string' }, args[0]!.sensitive);
  }
  if (name === 'rsadecrypt') {
    if (args.length !== 2) throw new EvaluationError('Function rsadecrypt requires exactly two arguments.', call.range);
    for (const argument of args) {
      if (!['dynamic', 'string', 'number', 'bool'].includes(argument.type.kind)) {
        throw new EvaluationError('Function rsadecrypt requires string ciphertext and private key arguments.', call.range);
      }
    }
    return unknownValue({ kind: 'string' }, args.some((argument) => argument.sensitive));
  }
  if (name === 'yamldecode') {
    if (args.length !== 1) throw new EvaluationError('Function yamldecode requires exactly one argument.', call.range);
    if (!['dynamic', 'string', 'number', 'bool'].includes(args[0]!.type.kind)) {
      throw new EvaluationError('Function yamldecode requires a string argument.', call.range);
    }
    return unknownValue(dynamicType, args[0]!.sensitive);
  }
  switch (name) {
    case 'alltrue':
    case 'anytrue':
      if (args.length !== 1) throw new EvaluationError(`Function ${name} requires exactly one argument.`, call.range);
      if (first.type.kind === 'tuple' && first.type.elements.length === 0) return booleanValue(name === 'alltrue', first.sensitive);
      if (first.type.kind === 'dynamic') return unknownValue({ kind: 'bool' }, args.some((argument) => argument.sensitive));
      {
        const elementTypes = sequenceElementTypes(first.type);
        if (!elementTypes) throw new EvaluationError(`Function ${name} requires a list, tuple, or set.`, call.range);
        if (elementTypes.some((type) => !isBooleanConvertibleType(type))) {
          throw new EvaluationError(`Function ${name} requires a collection of bools or strings.`, call.range);
        }
        return unknownValue({ kind: 'bool' }, args.some((argument) => argument.sensitive));
      }
    case 'length': {
      if (first.state !== 'unknown') return undefined;
      if (first.type.kind === 'tuple') return numberValue(BigInt(first.type.elements.length), isSensitiveMark(first));
      if (first.type.kind === 'object') return numberValue(BigInt(first.type.attributes.size), isSensitiveMark(first));
      return unknownValue({ kind: 'number' }, first.sensitive);
    }
    case 'keys': {
      if (first.state !== 'unknown') return undefined;
      if (first.type.kind === 'object') {
        const keys = [...first.type.attributes.keys()].sort().map((key) => stringValue(key));
        return tupleValue(keys, isSensitiveMark(first));
      }
      if (first.type.kind === 'map') return unknownValue({ kind: 'list', elementType: { kind: 'string' } }, first.sensitive);
      return undefined;
    }
    case 'values': {
      if (first.state !== 'unknown') return undefined;
      if (first.type.kind === 'object') {
        const values = [...first.type.attributes.values()].map((type) => unknownValue(type, isSensitiveMark(first)));
        return tupleValue(values, isSensitiveMark(first));
      }
      if (first.type.kind === 'map') return unknownValue({ kind: 'list', elementType: first.type.elementType }, first.sensitive);
      return undefined;
    }
    case 'lookup': {
      if (args.length < 2 || args.length > 3) throw new EvaluationError('Function lookup requires two or three arguments.', call.range);
      const key = args[1]!;
      const defaultValue = args[2] && first.type.kind === 'map'
        ? convertValueToType(args[2], first.type.elementType) : args[2];
      const knownKey = key.state === 'known' ? toStringValue(key, call) : undefined;
      let candidates: TerraformType[];
      if (first.state === 'known' && knownKey !== undefined
        && (first.type.kind === 'object' || first.type.kind === 'map')) {
        const selected = (first.value as ReadonlyMap<string, TerraformValue>).get(knownKey);
        if (selected) {
          return withSensitive(selected, isSensitiveMark(first) || key.sensitive || isSensitiveMark(selected));
        }
        if (defaultValue) return withSensitive(defaultValue, key.sensitive || isSensitiveMark(defaultValue));
        throw new EvaluationError(`Key ${JSON.stringify(knownKey)} does not exist.`, call.range);
      }
      if (first.type.kind === 'map') {
        candidates = [first.type.elementType];
      } else if (first.type.kind === 'object') {
        if (knownKey !== undefined) {
          const attributeType = first.type.attributes.get(knownKey);
          if (attributeType) candidates = [attributeType];
          else if (defaultValue) {
            return withSensitive(defaultValue, key.sensitive || isSensitiveMark(defaultValue));
          } else {
            throw new EvaluationError(`Object does not have an attribute named ${JSON.stringify(knownKey)}.`, call.range);
          }
        } else {
          candidates = [...first.type.attributes.values()];
        }
      } else if (first.type.kind === 'dynamic') {
        candidates = [dynamicType];
      } else {
        return undefined;
      }
      if (defaultValue) candidates.push(defaultValue.type);
      return unknownValue(commonTypeOf(candidates), first.sensitive || key.sensitive || (defaultValue?.sensitive ?? false));
    }
    case 'index':
      if (args.length !== 2) throw new EvaluationError('Function index requires exactly two arguments.', call.range);
      if (first.type.kind === 'dynamic') return unknownValue({ kind: 'number' }, args.some((argument) => argument.sensitive));
      if (first.type.kind !== 'list' && first.type.kind !== 'tuple') {
        throw new EvaluationError('Function index requires a list or tuple.', call.range);
      }
      return unknownValue({ kind: 'number' }, args.some((argument) => argument.sensitive));
    case 'parseint': {
      if (args.length !== 2) throw new EvaluationError('Function parseint requires exactly two arguments.', call.range);
      const base = args[1]!;
      if (base.state === 'known') parseIntegerBase(base, call);
      return unknownValue({ kind: 'number' }, args.some((argument) => argument.sensitive));
    }
    case 'signum':
      if (args.length !== 1) throw new EvaluationError('Function signum requires exactly one argument.', call.range);
      if (!isNumberConvertibleType(first.type)) throw new EvaluationError('Function signum requires a number.', call.range);
      return unknownValue({ kind: 'number' }, first.sensitive);
    case 'sum':
      if (args.length !== 1) throw new EvaluationError('Function sum requires exactly one argument.', call.range);
      {
        const elementTypes = sequenceElementTypes(first.type);
        if (!elementTypes) {
          if (first.type.kind === 'dynamic') return unknownValue({ kind: 'number' }, first.sensitive);
          throw new EvaluationError('Function sum requires a list or set of numbers.', call.range);
        }
        if (elementTypes.some((type) => !isNumberConvertibleType(type))) {
          throw new EvaluationError('The given list or set must contain only numbers.', call.range);
        }
        if (first.type.kind === 'tuple' && first.type.elements.length === 0) {
          throw new EvaluationError('The given list or set must not be empty.', call.range);
        }
        return unknownValue({ kind: 'number' }, first.sensitive);
      }
    case 'chunklist': {
      if (args.length !== 2) throw new EvaluationError('Function chunklist requires exactly two arguments.', call.range);
      const elementType = sequenceElementType(first.type);
      if (!elementType && first.type.kind !== 'dynamic') throw new EvaluationError('Function chunklist requires a list.', call.range);
      return elementType
        ? unknownValue({ kind: 'list', elementType: { kind: 'list', elementType } }, args.some((argument) => argument.sensitive))
        : undefined;
    }
    case 'slice': {
      if (args.length !== 3) throw new EvaluationError('Function slice requires exactly three arguments.', call.range);
      const elementType = sequenceElementType(first.type);
      if (!elementType && first.type.kind !== 'dynamic') throw new EvaluationError('Function slice requires a list.', call.range);
      return elementType
        ? unknownValue({ kind: 'list', elementType }, args.some((argument) => argument.sensitive))
        : undefined;
    }
    case 'coalescelist': {
      if (args.length === 0) throw new EvaluationError('Function coalescelist requires at least one argument.', call.range);
      let selectionSensitive = false;
      let selectionEphemeral = false;
      for (const argument of args) {
        if (argument.state === 'unknown') {
          return withEphemeral(
            unknownValue(dynamicType, args.some(isSensitiveMark)),
            args.some(containsEphemeralValue),
          );
        }
        if (argument.state === 'null') {
          selectionSensitive ||= isSensitiveMark(argument);
          selectionEphemeral ||= containsEphemeralValue(argument);
          continue;
        }
        if (argument.type.kind !== 'list' && argument.type.kind !== 'tuple') {
          throw new EvaluationError('Function coalescelist arguments must be lists or tuples.', call.range);
        }
        if (asSequence(argument, call).length > 0) {
          return withEphemeral(
            withSensitive(argument, isSensitiveMark(argument) || selectionSensitive),
            argument.ephemeral === true || selectionEphemeral,
          );
        }
        selectionSensitive ||= isSensitiveMark(argument);
        selectionEphemeral ||= containsEphemeralValue(argument);
      }
      throw new EvaluationError('Function coalescelist has no non-null arguments.', call.range);
    }
    case 'tolist':
    case 'toset': {
      if (args.length !== 1) throw new EvaluationError(`Function ${name} requires exactly one argument.`, call.range);
      const elementType = sequenceElementType(first.type);
      if (first.type.kind === 'dynamic') {
        return unknownValue({ kind: name === 'tolist' ? 'list' : 'set', elementType: dynamicType }, first.sensitive);
      }
      if (!elementType) throw new EvaluationError(`Function ${name} requires a tuple, list, or set.`, call.range);
      return unknownValue({ kind: name === 'tolist' ? 'list' : 'set', elementType }, first.sensitive);
    }
    case 'tomap': {
      if (args.length !== 1) throw new EvaluationError('Function tomap requires exactly one argument.', call.range);
      if (first.type.kind === 'dynamic') return unknownValue({ kind: 'map', elementType: dynamicType }, first.sensitive);
      const elementType = first.type.kind === 'map'
        ? first.type.elementType
        : first.type.kind === 'object'
          ? commonTypeOf([...first.type.attributes.values()])
          : undefined;
      if (!elementType) throw new EvaluationError('Function tomap requires a map or object.', call.range);
      return unknownValue({ kind: 'map', elementType }, first.sensitive);
    }
    case 'setintersection':
    case 'setsubtract':
    case 'setunion': {
      if (args.length === 0 || (name === 'setsubtract' && args.length !== 2)) {
        throw new EvaluationError(name === 'setsubtract'
          ? 'Function setsubtract requires exactly two arguments.'
          : `Function ${name} requires at least one argument.`, call.range);
      }
      if (args.some((argument) => !sequenceElementTypes(argument.type))) return undefined;
      return unknownValue(
        { kind: 'set', elementType: setArgumentElementType(args, call) },
        args.some((argument) => argument.sensitive),
      );
    }
    case 'one': {
      if (first.type.kind === 'list' || first.type.kind === 'set') return unknownValue(first.type.elementType, first.sensitive);
      if (first.type.kind === 'tuple') {
        if (first.type.elements.length === 0) return nullValue(isSensitiveMark(first));
        if (first.type.elements.length === 1) return unknownValue(first.type.elements[0]!, first.sensitive);
        throw new EvaluationError(`Expected zero or one element, got ${first.type.elements.length}.`, call.range);
      }
      return undefined;
    }
    case 'element': {
      if (args.length !== 2) throw new EvaluationError('Function element requires exactly two arguments.', call.range);
      if (args[1]!.state === 'known') asNumber(args[1]!, call);
      if (first.type.kind === 'set') throw new EvaluationError('Function element requires a list or tuple.', call.range);
      if (first.type.kind === 'list') return unknownValue(first.type.elementType, first.sensitive || args[1]!.sensitive);
      if (first.type.kind === 'tuple') {
        if (first.type.elements.length === 0) throw new EvaluationError('The collection must not be empty.', call.range);
        const index = args[1]!;
        if (index.state === 'known') {
          const integerIndex = integerFromNumber(asNumber(index, call));
          const tupleLength = BigInt(first.type.elements.length);
          const wrapped = Number(((integerIndex % tupleLength) + tupleLength) % tupleLength);
          return unknownValue(first.type.elements[wrapped]!, first.sensitive || index.sensitive);
        }
        return unknownValue(commonTypeOf(first.type.elements), first.sensitive || index.sensitive);
      }
      return undefined;
    }
    default: return undefined;
  }
}

function sequenceElementType(type: TerraformType): TerraformType | undefined {
  if (type.kind === 'tuple') return commonTypeOf(type.elements);
  if (type.kind === 'list' || type.kind === 'set') return type.elementType;
  return undefined;
}

function sequenceElementTypes(type: TerraformType): readonly TerraformType[] | undefined {
  if (type.kind === 'tuple') return type.elements;
  if (type.kind === 'list' || type.kind === 'set') return [type.elementType];
  return undefined;
}

function isBooleanConvertibleType(type: TerraformType): boolean {
  return type.kind === 'bool' || type.kind === 'string' || type.kind === 'dynamic';
}

function isNumberConvertibleType(type: TerraformType): boolean {
  return type.kind === 'number' || type.kind === 'string' || type.kind === 'dynamic';
}

function evaluateTry(call: FunctionCallExpression, context: EvaluationContext): TerraformValue {
  if (call.arguments.length === 0) throw new EvaluationError('Function try requires at least one argument.', call.range);
  let lastError: unknown;
  for (const argument of call.arguments) {
    try {
      const value = evaluateExpression(argument.expression, context);
      return isTerraformValueWhollyKnown(value) ? value : unknownValue(dynamicType);
    } catch (error) {
      lastError = error;
    }
  }
  throw new EvaluationError(
    lastError instanceof Error ? lastError.message : 'All try expressions failed.',
    call.range,
  );
}

function evaluateCan(call: FunctionCallExpression, context: EvaluationContext): TerraformValue {
  if (call.arguments.length !== 1) throw new EvaluationError('Function can requires exactly one argument.', call.range);
  try {
    const value = evaluateExpression(call.arguments[0]!.expression, context);
    return isTerraformValueWhollyKnown(value) ? booleanValue(true) : unknownValue({ kind: 'bool' });
  } catch {
    return booleanValue(false);
  }
}

function argString(args: readonly TerraformValue[], index: number, call: FunctionCallExpression): string {
  const value = args[index];
  if (!value) throw new Error(`Missing argument ${index + 1}.`);
  return toStringValue(value, call);
}

function moduleBaseDirectory(context: EvaluationContext): string {
  return context.moduleDirectory ?? process.cwd();
}

function templateVariableScope(value: TerraformValue, call: FunctionCallExpression): Readonly<Record<string, TerraformValue>> {
  const variables = argMap([value], 0, call);
  for (const name of variables.keys()) {
    if (!/^\p{L}[\p{L}\p{N}_]*$/u.test(name)) {
      throw new EvaluationError(`Invalid template variable name ${JSON.stringify(name)}.`, call.range);
    }
  }
  return Object.fromEntries(variables);
}

function pathArgumentLabel(value: TerraformValue, path: string): string {
  return isSensitiveMark(value) ? '(sensitive value)' : JSON.stringify(path);
}

function isTemplateStringReference(expression: Expression): boolean {
  if (expression.kind === 'traversal') return true;
  return expression.kind === 'access' && isTemplateStringReference(expression.expression);
}

function argNumber(args: readonly TerraformValue[], index: number, call: FunctionCallExpression): TerraformNumber {
  const value = args[index];
  if (!value) throw new Error(`Missing argument ${index + 1}.`);
  return asNumber(value, call);
}

function argSequence(args: readonly TerraformValue[], index: number, call: FunctionCallExpression): readonly TerraformValue[] {
  const value = args[index];
  if (!value) throw new Error(`Missing argument ${index + 1}.`);
  return asSequence(value, call);
}

function argMap(args: readonly TerraformValue[], index: number, call: FunctionCallExpression): ReadonlyMap<string, TerraformValue> {
  const value = args[index];
  if (!value) throw new Error(`Missing argument ${index + 1}.`);
  return asMap(value, call);
}

interface TerraformFormatVerb {
  readonly raw: string;
  readonly offset: number;
  readonly argumentIndex: number;
  readonly mode: string;
  readonly width?: number;
  readonly precision?: number;
  readonly zero: boolean;
  readonly sharp: boolean;
  readonly plus: boolean;
  readonly minus: boolean;
  readonly space: boolean;
}

function terraformFormat(format: string, args: readonly TerraformValue[]): string {
  const output: string[] = [];
  let nextArgument = 0;
  let highestArgument = -1;
  let offset = 0;
  while (offset < format.length) {
    if (format[offset] !== '%') {
      output.push(format[offset]!);
      offset += 1;
      continue;
    }
    if (format[offset + 1] === '%') {
      output.push('%');
      offset += 2;
      continue;
    }

    const start = offset;
    offset += 1;
    let zero = false;
    let sharp = false;
    let plus = false;
    let minus = false;
    let space = false;
    while (offset < format.length && '#0-+ '.includes(format[offset]!)) {
      switch (format[offset]) {
        case '#': sharp = true; break;
        case '0': zero = true; break;
        case '-': minus = true; break;
        case '+': plus = true; break;
        case ' ': space = true; break;
      }
      offset += 1;
    }

    const widthStart = offset;
    while (/[0-9]/u.test(format[offset] ?? '')) offset += 1;
    const width = widthStart === offset ? undefined : parseFormatSize(format.slice(widthStart, offset), 'width');
    let precision: number | undefined;
    if (format[offset] === '.') {
      offset += 1;
      const precisionStart = offset;
      while (/[0-9]/u.test(format[offset] ?? '')) offset += 1;
      precision = precisionStart === offset ? 0 : parseFormatSize(format.slice(precisionStart, offset), 'precision');
    }

    let argumentIndex = nextArgument;
    if (format[offset] === '[') {
      const indexStart = offset + 1;
      const indexEnd = format.indexOf(']', indexStart);
      if (indexEnd < 0 || !/^[1-9][0-9]*$/u.test(format.slice(indexStart, indexEnd))) {
        throw new Error(`invalid format string starting at offset ${start}`);
      }
      argumentIndex = parseFormatSize(format.slice(indexStart, indexEnd), 'argument index') - 1;
      offset = indexEnd + 1;
    }
    const mode = format[offset];
    if (!mode || !/[A-Za-z]/u.test(mode)) throw new Error(`invalid format string starting at offset ${start}`);
    offset += 1;

    const verb: TerraformFormatVerb = {
      raw: format.slice(start, offset),
      offset: start,
      argumentIndex,
      mode,
      ...(width === undefined ? {} : { width }),
      ...(precision === undefined ? {} : { precision }),
      zero,
      sharp,
      plus,
      minus,
      space,
    };
    const argument = args[argumentIndex];
    if (!argument) {
      throw new Error(`not enough arguments for ${JSON.stringify(verb.raw)} at ${start}: need index ${argumentIndex + 1} but have ${args.length} total`);
    }
    output.push(formatTerraformValue(verb, argument));
    nextArgument = argumentIndex + 1;
    highestArgument = Math.max(highestArgument, argumentIndex);
  }

  if (highestArgument < args.length - 1) {
    if (highestArgument < 0) throw new Error('too many arguments; no verbs in format string');
    throw new Error(`too many arguments; only ${highestArgument + 1} used by format string`);
  }
  return output.join('');
}

function parseFormatSize(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > 100_000) {
    throw new Error(`format ${label} must be no greater than 100000.`);
  }
  return parsed;
}

function formatTerraformValue(verb: TerraformFormatVerb, value: TerraformValue): string {
  if (value.state === 'unknown' || !isTerraformValueWhollyKnown(value)) {
    throw new Error('Cannot format an unknown value.');
  }
  if (verb.mode !== 'v' && value.state === 'null') {
    throw new Error(`unsupported value for ${JSON.stringify(verb.raw)} at ${verb.offset}: null value cannot be formatted`);
  }

  switch (verb.mode) {
    case 'v': {
      const formatted = verb.sharp
        ? terraformFormatJson(value)
        : value.state === 'null'
          ? 'null'
          : value.type.kind === 'string'
            ? value.value as string
            : value.type.kind === 'number'
              ? formatShortestTerraformNumber(value.value as TerraformNumber)
              : value.type.kind === 'bool'
                ? String(value.value)
                : terraformFormatJson(value);
      return padTerraformFormatString(verb, formatted);
    }
    case 's':
    case 'q': {
      const text = convertFormatArgument(value, { kind: 'string' }, verb).value as string;
      const clusters = graphemeClusters(text);
      const shortened = verb.precision !== undefined && verb.precision > 0
        ? clusters.slice(0, verb.precision).join('')
        : text;
      return padTerraformFormatString(verb, verb.mode === 'q' ? terraformJsonQuote(shortened) : shortened);
    }
    case 't': {
      return String(convertFormatArgument(value, { kind: 'bool' }, verb).value);
    }
    case 'b':
    case 'd':
    case 'o':
    case 'x':
    case 'X':
    case 'e':
    case 'E':
    case 'f':
    case 'g':
    case 'G':
      return formatTerraformNumber(verb, convertFormatArgument(value, { kind: 'number' }, verb).value as TerraformNumber);
    default:
      throw new Error(`unsupported format verb ${JSON.stringify(verb.mode)} in ${JSON.stringify(verb.raw)} at offset ${verb.offset}`);
  }
}

function convertFormatArgument(value: TerraformValue, type: TerraformType, verb: TerraformFormatVerb): TerraformValue {
  try {
    const converted = convertValueToType(value, type);
    if (converted.state === 'null') throw new Error('null value cannot be converted');
    return converted;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`unsupported value for ${JSON.stringify(verb.raw)} at ${verb.offset}: ${detail}`);
  }
}

function formatTerraformNumber(verb: TerraformFormatVerb, value: TerraformNumber): string {
  const mode = verb.mode;
  if (isInfiniteNumber(value) && 'eEfgG'.includes(mode)) {
    const text = value.numerator < 0n ? '-Inf' : verb.space ? ' Inf' : '+Inf';
    return padTerraformNumber({ ...verb, zero: false }, text, 0, false);
  }
  if ('bdoxX'.includes(mode)) {
    let integer: bigint;
    try {
      integer = integerFromNumber(value);
    } catch {
      throw new Error(`unsupported value for ${JSON.stringify(verb.raw)} at ${verb.offset}: an integer is required`);
    }
    const negative = integer < 0n;
    const absolute = negative ? -integer : integer;
    const radix = mode === 'b' ? 2 : mode === 'o' ? 8 : mode === 'd' ? 10 : 16;
    let digits = absolute.toString(radix);
    if (mode === 'X') digits = digits.toUpperCase();
    if (verb.precision === 0 && absolute === 0n) return padTerraformNumber(verb, '', 0, false);
    if (verb.precision !== undefined) digits = digits.padStart(verb.precision, '0');
    let prefix = '';
    if (verb.sharp) {
      if (mode === 'b') prefix = '0b';
      else if (mode === 'o') prefix = '0';
      else if (mode === 'x') prefix = '0x';
      else if (mode === 'X') prefix = '0X';
    }
    const sign = negative ? '-' : verb.plus ? '+' : verb.space ? ' ' : '';
    const zeroPadding = verb.zero && !verb.minus && verb.precision === undefined;
    if (zeroPadding) {
      const missing = Math.max(0, (verb.width ?? 0) - sign.length - prefix.length - digits.length);
      digits = `${'0'.repeat(missing)}${digits}`;
    }
    return padTerraformNumber(verb, `${sign}${prefix}${digits}`, sign.length + prefix.length, zeroPadding);
  }

  const negative = value.numerator < 0n || value.negativeZero === true;
  const absolute = terraformFloatPrecision({
    numerator: negative ? -value.numerator : value.numerator,
    denominator: value.denominator,
    ...(value.precision === undefined ? {} : { precision: value.precision }),
  });
  const precision = verb.precision ?? 6;
  let formatted: string;
  switch (mode) {
    case 'f': formatted = formatFixedTerraformNumber(absolute, precision); break;
    case 'e':
    case 'E': formatted = formatScientificTerraformNumber(absolute, precision, mode === 'E'); break;
    case 'g':
    case 'G': {
      if (verb.precision === undefined) {
        formatted = formatShortestTerraformNumber(absolute);
        break;
      }
      const significantDigits = Math.max(1, verb.precision);
      const exponent = roundedTerraformDecimalExponent(absolute, significantDigits);
      const useScientific = exponent < -4 || exponent >= significantDigits;
      if (useScientific) {
        formatted = formatScientificTerraformNumber(absolute, significantDigits - 1, mode === 'G');
      } else {
        const places = Math.max(0, significantDigits - exponent - 1);
        formatted = formatFixedTerraformNumber(absolute, places);
      }
      formatted = trimTerraformFloatZeros(formatted);
      break;
    }
    default: throw new Error(`unsupported format verb ${JSON.stringify(mode)} in ${JSON.stringify(verb.raw)} at offset ${verb.offset}`);
  }
  if (mode === 'E' || mode === 'G') formatted = formatted.toUpperCase();
  const sign = negative ? '-' : verb.plus ? '+' : verb.space ? ' ' : '';
  const zeroPadding = verb.zero;
  return padTerraformNumber(zeroPadding ? { ...verb, minus: false } : verb, `${sign}${formatted}`, sign.length, zeroPadding);
}

function formatShortestTerraformNumber(value: TerraformNumber): string {
  const text = numberToString(value);
  if (text === '0' || text === '-0' || isInfiniteNumber(value)) return text;
  const negative = text.startsWith('-');
  const unsigned = negative ? text.slice(1) : text;
  const [whole = '', fraction = ''] = unsigned.split('.');
  const combined = whole + fraction;
  const first = combined.search(/[1-9]/u);
  if (first < 0) return text;
  const exponent = whole.length - first - 1;
  if (exponent >= -4 && exponent < 6) return text;
  const digits = combined.slice(first).replace(/0+$/u, '');
  const mantissa = digits.length === 1 ? digits : `${digits[0]}.${digits.slice(1)}`;
  const exponentText = Math.abs(exponent).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${mantissa}e${exponent < 0 ? '-' : '+'}${exponentText}`;
}

function roundedTerraformDecimalExponent(value: TerraformNumber, precision: number): number {
  if (value.numerator === 0n) return 0;
  const exponent = terraformDecimalExponent(value);
  const shift = precision - exponent - 1;
  const rounded = roundTerraformRatio(
    value.numerator * (shift >= 0 ? 10n ** BigInt(shift) : 1n),
    value.denominator * (shift < 0 ? 10n ** BigInt(-shift) : 1n),
  );
  return rounded >= 10n ** BigInt(precision) ? exponent + 1 : exponent;
}

function padTerraformNumber(verb: TerraformFormatVerb, formatted: string, prefixLength: number, zeroPadding: boolean): string {
  if (verb.width === undefined) return formatted;
  const length = graphemeClusters(formatted).length;
  const padding = Math.max(0, verb.width - length);
  if (padding === 0) return formatted;
  if (verb.minus) return `${formatted}${' '.repeat(padding)}`;
  if (zeroPadding) return `${formatted.slice(0, prefixLength)}${'0'.repeat(padding)}${formatted.slice(prefixLength)}`;
  return `${' '.repeat(padding)}${formatted}`;
}

function formatFixedTerraformNumber(value: TerraformNumber, precision: number): string {
  const scale = 10n ** BigInt(precision);
  const rounded = roundTerraformRatio(value.numerator * scale, value.denominator);
  const whole = rounded / scale;
  const fraction = (rounded % scale).toString().padStart(precision, '0');
  if (precision === 0) return whole.toString();
  return `${whole}.${fraction}`;
}

function formatScientificTerraformNumber(value: TerraformNumber, precision: number, uppercase: boolean): string {
  let exponent = terraformDecimalExponent(value);
  let rounded = roundTerraformRatio(
    value.numerator * (precision - exponent >= 0 ? 10n ** BigInt(precision - exponent) : 1n),
    value.denominator * (precision - exponent < 0 ? 10n ** BigInt(exponent - precision) : 1n),
  );
  const limit = 10n ** BigInt(precision + 1);
  if (rounded >= limit) {
    rounded /= 10n;
    exponent += 1;
  }
  const digits = rounded.toString().padStart(precision + 1, '0');
  const mantissa = precision === 0
    ? digits
    : `${digits.slice(0, 1)}.${digits.slice(1).padStart(precision, '0')}`;
  const exponentSign = exponent < 0 ? '-' : '+';
  const exponentDigits = Math.abs(exponent).toString().padStart(2, '0');
  return `${mantissa}${uppercase ? 'E' : 'e'}${exponentSign}${exponentDigits}`;
}

function terraformDecimalExponent(value: TerraformNumber): number {
  if (value.numerator === 0n) return 0;
  const numeratorDigits = (value.numerator < 0n ? -value.numerator : value.numerator).toString().length;
  const denominatorDigits = value.denominator.toString().length;
  let exponent = numeratorDigits - denominatorDigits;
  if (exponent >= 0) {
    if ((value.numerator < 0n ? -value.numerator : value.numerator) < value.denominator * (10n ** BigInt(exponent))) exponent -= 1;
  } else if ((value.numerator < 0n ? -value.numerator : value.numerator) * (10n ** BigInt(-exponent)) < value.denominator) {
    exponent -= 1;
  }
  return exponent;
}

function roundTerraformRatio(numerator: bigint, denominator: bigint): bigint {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  const comparison = remainder * 2n - denominator;
  if (comparison > 0n || (comparison === 0n && quotient % 2n !== 0n)) return quotient + 1n;
  return quotient;
}

function terraformFloatPrecision(value: TerraformNumber): TerraformNumber {
  if (value.numerator === 0n) return value;
  const { numerator, denominator } = value;
  let exponent = numerator.toString(2).length - denominator.toString(2).length;
  if (exponent >= 0 ? numerator < (denominator << BigInt(exponent)) : (numerator << BigInt(-exponent)) < denominator) {
    exponent -= 1;
  }
  const precision = value.precision ?? 512;
  const shift = precision - 1 - exponent;
  const mantissa = shift >= 0
    ? roundTerraformRatio(numerator << BigInt(shift), denominator)
    : roundTerraformRatio(numerator, denominator << BigInt(-shift));
  return shift >= 0
    ? { numerator: mantissa, denominator: 1n << BigInt(shift), precision }
    : { numerator: mantissa << BigInt(-shift), denominator: 1n, precision };
}

function trimTerraformFloatZeros(value: string): string {
  const [mantissa, exponent] = value.split(/[eE]/u);
  const trimmed = mantissa?.includes('.') ? mantissa.replace(/0+$/u, '').replace(/\.$/u, '') : mantissa;
  return exponent === undefined ? trimmed ?? value : `${trimmed ?? ''}e${exponent}`;
}

function padTerraformFormatString(verb: TerraformFormatVerb, value: string): string {
  if (verb.width === undefined) return value;
  const padding = Math.max(0, verb.width - graphemeClusters(value).length);
  if (padding === 0) return value;
  const text = (verb.zero ? '0' : ' ').repeat(padding);
  return verb.minus ? `${value}${text}` : `${text}${value}`;
}

function terraformFormatJson(value: TerraformValue): string {
  if (value.state === 'null') return 'null';
  if (value.state !== 'known') throw new Error('Cannot format an unknown value as JSON.');
  switch (value.type.kind) {
    case 'string': return terraformJsonQuote(value.value as string);
    case 'number':
      if (isInfiniteNumber(value.value as TerraformNumber)) throw new Error('Cannot encode infinity as JSON.');
      return numberToString(value.value as TerraformNumber);
    case 'bool': return String(value.value);
    case 'tuple':
    case 'list':
    case 'set': return `[${(value.value as readonly TerraformValue[]).map(terraformFormatJson).join(',')}]`;
    case 'object':
    case 'map': return `{${[...(value.value as ReadonlyMap<string, TerraformValue>)]
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, item]) => `${terraformJsonQuote(key)}:${terraformFormatJson(item)}`)
      .join(',')}}`;
    case 'dynamic':
    case 'null': return 'null';
  }
}

function terraformJsonQuote(value: string): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/gu, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function isTerraformValueWhollyKnown(value: TerraformValue): boolean {
  if (value.state === 'unknown') return false;
  if (value.state !== 'known') return true;
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    return [...(value.value as ReadonlyMap<string, TerraformValue>).values()].every(isTerraformValueWhollyKnown);
  }
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    return (value.value as readonly TerraformValue[]).every(isTerraformValueWhollyKnown);
  }
  return true;
}

function graphemeClusters(value: string): string[] {
  type SegmenterConstructor = new (
    locales?: string | readonly string[],
    options?: { readonly granularity: 'grapheme' },
  ) => { segment(input: string): Iterable<{ readonly segment: string }> };
  const Segmenter = (Intl as unknown as { readonly Segmenter?: SegmenterConstructor }).Segmenter;
  if (!Segmenter) return Array.from(value);
  return [...new Segmenter(undefined, { granularity: 'grapheme' }).segment(value)].map((item) => item.segment);
}

function formatTerraformList(format: string, args: readonly TerraformValue[], call: FunctionCallExpression): TerraformValue {
  const iterables: (readonly TerraformValue[] | undefined)[] = [];
  let resultLength: number | undefined;
  let lengthSource = -1;
  for (const [index, argument] of args.entries()) {
    if (argument.state !== 'null' && ['tuple', 'list', 'set'].includes(argument.type.kind)) {
      const values = argSequence(args, index, call);
      if (resultLength === undefined) {
        resultLength = values.length;
        lengthSource = index;
      } else if (values.length !== resultLength) {
        throw new Error(`argument ${index + 1} has length ${values.length}, which is inconsistent with argument ${lengthSource + 1} of length ${resultLength}`);
      }
      iterables.push(values);
    } else {
      iterables.push(undefined);
    }
  }
  const count = resultLength ?? 1;
  const formatted: TerraformValue[] = [];
  for (let index = 0; index < count; index += 1) {
    const values = args.map((argument, argumentIndex) => iterables[argumentIndex]?.[index] ?? argument);
    const rendered = values.some((value) => !isTerraformValueWhollyKnown(value))
      ? unknownValue({ kind: 'string' }, args.some((argument) => argument.sensitive))
      : stringValue(terraformFormat(format, values), args.some((argument) => argument.sensitive));
    formatted.push(rendered);
  }
  const result = listValue(formatted, args.some((argument) => argument.sensitive));
  return { ...result, type: { kind: 'list', elementType: { kind: 'string' } } };
}

const builtins: Readonly<Record<string, TerraformFunction>> = {
  abspath(args, call) {
    requireArity(args, 1);
    return stringValue(terraformAbsolutePath(argString(args, 0, call)), args[0]!.sensitive);
  },
  bcrypt(args, call) {
    requireArity(args, 1, 2);
    const password = argString(args, 0, call);
    if (Buffer.byteLength(password, 'utf8') > 72) {
      throw new Error('error occured generating password bcrypt: password length exceeds 72 bytes');
    }
    let cost = 10;
    if (args[1]) {
      const convertedCost = convertValueToType(args[1], { kind: 'number' });
      if (convertedCost.state === 'null') throw new Error('bcrypt() cost must not be null.');
      const integerCost = integerFromNumber(asNumber(convertedCost, call));
      if (integerCost < 4n) cost = 10;
      else if (integerCost > 31n) {
        throw new Error(`error occured generating password crypto/bcrypt: cost ${integerCost} is outside allowed inclusive range 4..31`);
      } else cost = Number(integerCost);
    }
    return stringValue(bcrypt.hashSync(password, cost), args.some(isSensitiveMark));
  },
  alltrue(args, call) {
    requireArity(args, 1);
    let foundUnknown = false;
    let foundFalse = false;
    for (const item of argSequence(args, 0, call)) {
      const value = collectionBoolean(item, call);
      foundFalse ||= value === false;
      foundUnknown ||= value === undefined;
    }
    if (foundFalse) return booleanValue(false, args[0]!.sensitive);
    return foundUnknown
      ? unknownValue({ kind: 'bool' }, args[0]!.sensitive)
      : booleanValue(true, args[0]!.sensitive);
  },
  anytrue(args, call) {
    requireArity(args, 1);
    let foundUnknown = false;
    let foundTrue = false;
    for (const item of argSequence(args, 0, call)) {
      const value = collectionBoolean(item, call);
      foundTrue ||= value === true;
      foundUnknown ||= value === undefined;
    }
    if (foundTrue) return booleanValue(true, args[0]!.sensitive);
    return foundUnknown
      ? unknownValue({ kind: 'bool' }, args[0]!.sensitive)
      : booleanValue(false, args[0]!.sensitive);
  },
  abs(args, call) {
    requireArity(args, 1);
    const value = argNumber(args, 0, call);
    return numberValue(absoluteNumber(value), args[0]!.sensitive);
  },
  base64decode(args, call) {
    requireArity(args, 1);
    return stringValue(decodeTerraformBase64(argString(args, 0, call)), args[0]!.sensitive);
  },
  base64encode(args, call) {
    requireArity(args, 1);
    return stringValue(Buffer.from(argString(args, 0, call).normalize('NFC'), 'utf8').toString('base64'), args[0]!.sensitive);
  },
  textdecodebase64(args, call) {
    requireArity(args, 2);
    return stringValue(decodeTerraformTextBase64(argString(args, 0, call), argString(args, 1, call)), args.some((argument) => argument.sensitive));
  },
  rsadecrypt(args, call) {
    requireArity(args, 2);
    return stringValue(decryptTerraformRsa(argString(args, 0, call), argString(args, 1, call)), args.some((argument) => argument.sensitive));
  },
  textencodebase64(args, call) {
    requireArity(args, 2);
    return stringValue(encodeTerraformTextBase64(argString(args, 0, call), argString(args, 1, call)), args.some((argument) => argument.sensitive));
  },
  yamldecode(args, call) {
    requireArity(args, 1);
    if (args[0]!.state === 'null') throw new Error('YAML source code cannot be null.');
    return decodeTerraformYaml(argString(args, 0, call));
  },
  yamlencode(args, call) {
    requireArity(args, 1);
    if (!isTerraformValueWhollyKnown(args[0]!)) return unknownValue({ kind: 'string' }, args[0]!.sensitive);
    return stringValue(encodeTerraformYaml(args[0]!), args[0]!.sensitive);
  },
  basename(args, call) {
    requireArity(args, 1);
    return stringValue(terraformBasename(argString(args, 0, call)), args[0]!.sensitive);
  },
  base64gzip(args, call) {
    requireArity(args, 1);
    const input = Buffer.from(argString(args, 0, call).normalize('NFC'), 'utf8');
    const compressed = gzipSync(input);
    if (compressed.length > 9) compressed[9] = 255;
    return stringValue(compressed.toString('base64'), args[0]!.sensitive);
  },
  base64sha256(args, call) {
    requireArity(args, 1);
    return stringValue(digestTerraformString('sha256', argString(args, 0, call), 'base64'), args[0]!.sensitive);
  },
  base64sha512(args, call) {
    requireArity(args, 1);
    return stringValue(digestTerraformString('sha512', argString(args, 0, call), 'base64'), args[0]!.sensitive);
  },
  ceil(args, call) {
    requireArity(args, 1);
    return numberValue(ceilNumber(argNumber(args, 0, call)), args[0]!.sensitive);
  },
  chomp(args, call) {
    requireArity(args, 1);
    return stringValue(argString(args, 0, call).replace(/[\r\n]+$/u, ''), args[0]!.sensitive);
  },
  cidrhost(args, call) {
    requireArity(args, 2);
    return stringValue(cidrHost(argString(args, 0, call), integerFromNumber(argNumber(args, 1, call))), args.some((argument) => argument.sensitive));
  },
  cidrnetmask(args, call) {
    requireArity(args, 1);
    return stringValue(cidrNetmask(argString(args, 0, call)), args[0]!.sensitive);
  },
  cidrsubnet(args, call) {
    requireArity(args, 3);
    const newBits = integerFromNumber(argNumber(args, 1, call));
    const networkNumber = integerFromNumber(argNumber(args, 2, call));
    return stringValue(cidrSubnet(argString(args, 0, call), newBits, networkNumber), args.some((argument) => argument.sensitive));
  },
  cidrsubnets(args, call) {
    requireArity(args, 1, Number.MAX_SAFE_INTEGER);
    const extensions = args.slice(1).map((_, index) => integerFromNumber(argNumber(args, index + 1, call)));
    const values = cidrSubnets(argString(args, 0, call), extensions).map((address) => stringValue(address));
    const result = listValue(values, args.some((argument) => argument.sensitive));
    return { ...result, type: { kind: 'list', elementType: { kind: 'string' } } };
  },
  chunklist(args, call) {
    requireArity(args, 2);
    const input = args[0]!;
    const values = argSequence(args, 0, call);
    const elementType = sequenceElementType(input.type) ?? dynamicType;
    const chunkSizeBigInt = integerFromNumber(argNumber(args, 1, call));
    if (chunkSizeBigInt < 0n || chunkSizeBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('The chunk size must be a non-negative safe integer.');
    }
    const chunkSize = Number(chunkSizeBigInt);
    const chunks: TerraformValue[] = [];
    if (chunkSize === 0) {
      if (values.length > 0) {
        const items = values.map((item) => convertValueToType(item, elementType));
        chunks.push({ ...listValue(items), type: { kind: 'list', elementType } });
      }
    } else {
      for (let start = 0; start < values.length; start += chunkSize) {
        const items = values.slice(start, start + chunkSize).map((item) => convertValueToType(item, elementType));
        chunks.push({ ...listValue(items), type: { kind: 'list', elementType } });
      }
    }
    return {
      ...listValue(chunks, isSensitiveMark(input) || args[1]!.sensitive),
      type: { kind: 'list', elementType: { kind: 'list', elementType } },
    };
  },
  coalesce(args, call) {
    requireArity(args, 1, Number.MAX_SAFE_INTEGER);
    const type = unifyTypesWithDynamic(args.map((item) => item.type));
    let selectionSensitive = false;
    let selectionEphemeral = false;
    for (const argument of args) {
      let item: TerraformValue;
      try { item = convertValueToType(argument, type); } catch { continue; }
      if (item.state === 'null' || (type.kind === 'string' && item.value === '')) {
        selectionSensitive ||= item.sensitive;
        selectionEphemeral ||= containsEphemeralValue(item);
        continue;
      }
      return withEphemeral(
        withSensitive(item, isSensitiveMark(item) || selectionSensitive),
        item.ephemeral === true || selectionEphemeral,
      );
    }
    throw new Error('All arguments are null or empty strings.');
  },
  coalescelist(args, call) {
    requireArity(args, 1, Number.MAX_SAFE_INTEGER);
    if (args.some((item) => item.state === 'null' || (item.type.kind !== 'list' && item.type.kind !== 'tuple'))) {
      throw new Error('coalescelist arguments must be lists.');
    }
    let selectionSensitive = false;
    let selectionEphemeral = false;
    for (const [index, item] of args.entries()) {
      if (item.state === 'null') {
        selectionSensitive ||= isSensitiveMark(item);
        selectionEphemeral ||= containsEphemeralValue(item);
        continue;
      }
      if (item.type.kind !== 'list' && item.type.kind !== 'tuple') {
        throw new Error('Function coalescelist arguments must be lists or tuples.');
      }
      const values = argSequence(args, index, call);
      if (values.length === 0) {
        selectionSensitive ||= isSensitiveMark(item);
        selectionEphemeral ||= containsEphemeralValue(item);
        continue;
      }
      return withEphemeral(
        withSensitive(item, isSensitiveMark(item) || selectionSensitive),
        item.ephemeral === true || selectionEphemeral,
      );
    }
    throw new Error('Function coalescelist has no non-null arguments.');
  },
  compact(args, call) {
    requireArity(args, 1);
    const input = convertValueToType(args[0]!, { kind: 'list', elementType: { kind: 'string' } });
    const values = argSequence([input], 0, call).filter((item) => item.state !== 'null' && item.value !== '');
    return { ...listValue(values, isSensitiveMark(input)), type: { kind: 'list', elementType: { kind: 'string' } } };
  },
  concat(args, call) {
    requireArity(args, 1, Number.MAX_SAFE_INTEGER);
    if (args.some((item) => item.type.kind !== 'list' && item.type.kind !== 'tuple')) {
      throw new Error('concat arguments must be lists or tuples.');
    }
    if (args.every((item) => item.type.kind === 'list')) {
      const unified = convertValueToType(tupleValue(args), {
        kind: 'list', elementType: { kind: 'list', elementType: dynamicType },
      });
      const lists = unified.value as readonly TerraformValue[];
      if (unified.type.kind !== 'list' || unified.type.elementType.kind !== 'list') throw new Error('Expected lists.');
      const elementType = unified.type.elementType;
      return {
        ...listValue(lists.flatMap((list) => asSequence(list, call)), args.some(isSensitiveMark)),
        type: elementType,
      };
    }
    return tupleValue(args.flatMap((item) => [...asSequence(item, call)]), args.some(isSensitiveMark));
  },
  contains(args, call) {
    requireArity(args, 2);
    const sought = args[1]!;
    if (sought.state === 'null' && sought.type.kind === 'null') {
      return unknownValue({ kind: 'bool' }, args.some((item) => item.sensitive));
    }
    return booleanValue(argSequence(args, 0, call).some((item) =>
      (item.state === 'null' && sought.state === 'null') || terraformValuesEqual(item, sought)), args.some((item) => item.sensitive));
  },
  distinct(args, call) {
    requireArity(args, 1);
    const input = convertValueToType(args[0]!, { kind: 'list', elementType: dynamicType });
    const values: TerraformValue[] = [];
    for (const item of asSequence(input, call)) {
      if (!values.some((existing) => terraformValuesEqual(existing, item))) values.push(item);
    }
    return { ...listValue(values, isSensitiveMark(input)), type: input.type };
  },
  element(args, call) {
    requireArity(args, 2);
    if (args[0]!.type.kind === 'set') throw new Error('Function element requires a list or tuple.');
    const items = argSequence(args, 0, call);
    if (items.length === 0) throw new Error('The collection must not be empty.');
    const index = integerFromNumber(argNumber(args, 1, call));
    const wrapped = ((index % BigInt(items.length)) + BigInt(items.length)) % BigInt(items.length);
    const selected = items[Number(wrapped)]!;
    return withSensitive(selected, isSensitiveMark(args[0]!) || args[1]!.sensitive || isSensitiveMark(selected));
  },
  endswith(args, call) {
    requireArity(args, 2);
    return booleanValue(argString(args, 0, call).endsWith(argString(args, 1, call)), args.some((item) => item.sensitive));
  },
  ephemeralasnull(args, call) {
    requireArity(args, 1);
    return ephemeralValuesAsNull(args[0]!);
  },
  floor(args, call) {
    requireArity(args, 1);
    return numberValue(floorNumber(argNumber(args, 0, call)), args[0]!.sensitive);
  },
  format(args, call) {
    requireArity(args, 1, Number.MAX_SAFE_INTEGER);
    if (args.slice(1).some((argument) => !isTerraformValueWhollyKnown(argument))) {
      return unknownValue({ kind: 'string' }, args.some((argument) => argument.sensitive));
    }
    return stringValue(terraformFormat(argString(args, 0, call), args.slice(1)), args.some((argument) => argument.sensitive));
  },
  formatlist(args, call) {
    requireArity(args, 1, Number.MAX_SAFE_INTEGER);
    return formatTerraformList(argString(args, 0, call), args.slice(1), call);
  },
  flatten(args, call) {
    requireArity(args, 1);
    const output: TerraformValue[] = [];
    let sensitive = false;
    let ephemeral = false;
    const visit = (value: TerraformValue): void => {
      if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
        sensitive ||= isSensitiveMark(value);
        ephemeral ||= value.ephemeral === true;
        for (const child of asSequence(value, call)) visit(child);
      } else {
        output.push(value);
      }
    };
    argSequence(args, 0, call);
    visit(args[0]!);
    return withEphemeral(tupleValue(output, sensitive), ephemeral);
  },
  join(args, call) {
    requireArity(args, 2);
    const separator = argString(args, 0, call);
    const values = argSequence(args, 1, call).map((item) => {
      if (item.state === 'null') throw new Error('Function join does not accept null elements.');
      return convertValueToType(item, { kind: 'string' });
    });
    const sensitive = args.some((item) => item.sensitive);
    if (values.some((item) => item.state === 'unknown')) return unknownValue({ kind: 'string' }, sensitive);
    return stringValue(values.map((item) => toStringValue(item, call)).join(separator), sensitive);
  },
  index(args, call) {
    requireArity(args, 2);
    const input = args[0]!;
    if (input.type.kind !== 'list' && input.type.kind !== 'tuple') {
      throw new Error('Function index requires a list or tuple.');
    }
    const values = argSequence(args, 0, call);
    const sought = args[1]!;
    if (sought.state === 'null') throw new Error('The value to find must not be null.');
    let uncertainMatch = false;
    for (const [index, item] of values.entries()) {
      if (item.state === 'unknown') {
        uncertainMatch ||= couldUnifyTypes(item.type, sought.type);
        continue;
      }
      if (!terraformValuesEqual(item, sought)) continue;
      if (uncertainMatch) return withEphemeral(
        unknownValue({ kind: 'number' }, args.some((argument) => argument.sensitive)),
        args.some(containsEphemeralValue),
      );
      return withEphemeral(
        numberValue(BigInt(index), args.some((argument) => argument.sensitive)),
        args.some(containsEphemeralValue),
      );
    }
    if (uncertainMatch) return withEphemeral(
      unknownValue({ kind: 'number' }, args.some((argument) => argument.sensitive)),
      args.some(containsEphemeralValue),
    );
    throw new Error(`The given value ${formatValue(sought)} is not present in the list.`);
  },
  csvdecode(args, call) {
    requireArity(args, 1);
    const records = parseTerraformCsv(argString(args, 0, call));
    const headers = records[0]?.fields;
    if (!headers) throw new Error('missing header line');
    const attributes = new Map<string, TerraformType>();
    for (const header of headers) {
      if (attributes.has(header)) throw new Error(`duplicate column name ${JSON.stringify(header)}`);
      attributes.set(header, { kind: 'string' });
    }
    const rows: TerraformValue[] = [];
    for (const record of records.slice(1)) {
      if (record.fields.length !== headers.length) {
        throw new Error(`record on line ${record.line} has ${record.fields.length} fields; expected ${headers.length}`);
      }
      rows.push(objectValue(new Map(headers.map((header, index) => [header, stringValue(record.fields[index]!)]))));
    }
    const result = listValue(rows, args[0]!.sensitive);
    return { ...result, type: { kind: 'list', elementType: { kind: 'object', attributes } } };
  },
  dirname(args, call) {
    requireArity(args, 1);
    return stringValue(terraformDirname(argString(args, 0, call)), args[0]!.sensitive);
  },
  file(args, call, context) {
    requireArity(args, 1);
    const path = argString(args, 0, call);
    return stringValue(terraformReadFile(moduleBaseDirectory(context), path, pathArgumentLabel(args[0]!, path)), args[0]!.sensitive);
  },
  filebase64(args, call, context) {
    requireArity(args, 1);
    const path = argString(args, 0, call);
    return stringValue(terraformReadFile(moduleBaseDirectory(context), path, pathArgumentLabel(args[0]!, path), true), args[0]!.sensitive);
  },
  fileexists(args, call, context) {
    requireArity(args, 1);
    const path = argString(args, 0, call);
    return booleanValue(terraformFileExists(moduleBaseDirectory(context), path, pathArgumentLabel(args[0]!, path)), args[0]!.sensitive);
  },
  filebase64sha256(args, call, context) {
    requireArity(args, 1);
    const path = argString(args, 0, call);
    return stringValue(terraformFileHash(moduleBaseDirectory(context), path, pathArgumentLabel(args[0]!, path), 'sha256', 'base64'), args[0]!.sensitive);
  },
  filebase64sha512(args, call, context) {
    requireArity(args, 1);
    const path = argString(args, 0, call);
    return stringValue(terraformFileHash(moduleBaseDirectory(context), path, pathArgumentLabel(args[0]!, path), 'sha512', 'base64'), args[0]!.sensitive);
  },
  filemd5(args, call, context) {
    requireArity(args, 1);
    const path = argString(args, 0, call);
    return stringValue(terraformFileHash(moduleBaseDirectory(context), path, pathArgumentLabel(args[0]!, path), 'md5'), args[0]!.sensitive);
  },
  filesha1(args, call, context) {
    requireArity(args, 1);
    const path = argString(args, 0, call);
    return stringValue(terraformFileHash(moduleBaseDirectory(context), path, pathArgumentLabel(args[0]!, path), 'sha1'), args[0]!.sensitive);
  },
  filesha256(args, call, context) {
    requireArity(args, 1);
    const path = argString(args, 0, call);
    return stringValue(terraformFileHash(moduleBaseDirectory(context), path, pathArgumentLabel(args[0]!, path), 'sha256'), args[0]!.sensitive);
  },
  filesha512(args, call, context) {
    requireArity(args, 1);
    const path = argString(args, 0, call);
    return stringValue(terraformFileHash(moduleBaseDirectory(context), path, pathArgumentLabel(args[0]!, path), 'sha512'), args[0]!.sensitive);
  },
  fileset(args, call, context) {
    requireArity(args, 2);
    const directory = argString(args, 0, call);
    const pattern = argString(args, 1, call);
    const displayPath = isSensitiveMark(args[0]!) || isSensitiveMark(args[1]!)
      ? '(sensitive value)'
      : `${JSON.stringify(directory)} and ${JSON.stringify(pattern)}`;
    const items = terraformFileset(moduleBaseDirectory(context), directory, pattern, displayPath).map((name) => stringValue(name));
    return {
      ...setValue(items, args.some(isSensitiveMark)),
      type: { kind: 'set', elementType: { kind: 'string' } },
    };
  },
  templatefile(args, call, context) {
    requireArity(args, 2);
    if (!['object', 'map'].includes(args[1]!.type.kind)) {
      throw new Error('Function templatefile requires an object for its vars argument.');
    }
    const path = argString(args, 0, call);
    const variables = templateVariableScope(args[1]!, call);
    const baseDirectory = moduleBaseDirectory(context);
    const source = terraformReadFile(baseDirectory, path, pathArgumentLabel(args[0]!, path));
    const templateExpression: FunctionCallExpression = {
      ...call,
      range: { ...call.range, filename: path },
    };
    const rendered = evaluateTemplate(source, templateExpression, {
      ...context,
      isTemplateFile: true,
      moduleDirectory: baseDirectory,
      scope: variables,
    });
    return withSensitive(rendered, args[0]!.sensitive || args[1]!.sensitive);
  },
  templatestring(args, call, context) {
    requireArity(args, 2);
    const template = args[0]!;
    if (template.state !== 'known' || template.type.kind !== 'string') {
      throw new Error('templatestring requires a known string template argument.');
    }
    if (!['object', 'map'].includes(args[1]!.type.kind)) {
      throw new Error('Function templatestring requires an object for its vars argument.');
    }
    const rendered = evaluateTemplate(template.value as string, call, {
      ...context,
      isTemplateString: true,
      scope: templateVariableScope(args[1]!, call),
    });
    if (rendered.state === 'null') {
      throw new Error('The result of the templatestring template is null.');
    }
    if (rendered.state === 'unknown') {
      return withEphemeral(
        withSensitive(unknownValue({ kind: 'string' }, isSensitiveMark(rendered)), isSensitiveMark(template) || isSensitiveMark(args[1]!) || isSensitiveMark(rendered)),
        containsEphemeralValue(rendered),
      );
    }
    return withEphemeral(
      stringValue(toStringValue(rendered, call), isSensitiveMark(template) || isSensitiveMark(args[1]!) || isSensitiveMark(rendered)),
      containsEphemeralValue(rendered),
    );
  },
  formatdate(args, call) {
    requireArity(args, 2);
    return stringValue(formatTerraformDate(argString(args, 0, call), argString(args, 1, call)), args.some((argument) => argument.sensitive));
  },
  jsondecode(args, call) {
    requireArity(args, 1);
    const parsed = parseHclJson(argString(args, 0, call), '<jsondecode>');
    if (parsed.diagnostics.length > 0 || !parsed.value) throw new Error(parsed.diagnostics[0]?.summary ?? 'Invalid JSON value.');
    return withSensitive(jsonToTerraformValue(parsed.value), isSensitiveMark(args[0]!));
  },
  jsonencode(args, call) {
    requireArity(args, 1);
    if (!isTerraformValueWhollyKnown(args[0]!)) return unknownValue({ kind: 'string' }, args[0]!.sensitive);
    return stringValue(terraformFormatJson(args[0]!), args[0]!.sensitive);
  },
  plantimestamp(args, _call, context) {
    requireArity(args, 0);
    if (context.isTerraformConsole) throw new Error('The plantimestamp function is not available in the Terraform console.');
    const value = context.planTimestamp ?? currentTerraformTimestamp();
    parseTerraformTimestamp(value);
    return stringValue(value);
  },
  indent(args, call) {
    requireArity(args, 2);
    const spacesBigInt = integerFromNumber(argNumber(args, 0, call));
    if (spacesBigInt < 0n || spacesBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('The number of spaces must be a non-negative safe integer.');
    }
    const spaces = ' '.repeat(Number(spacesBigInt));
    return stringValue(argString(args, 1, call).replace(/\n/gu, `\n${spaces}`), args.some((item) => item.sensitive));
  },
  keys(args, call) {
    requireArity(args, 1);
    const input = args[0]!;
    const keys = [...argMap(args, 0, call).keys()].sort().map((key) => stringValue(key));
    return input.type.kind === 'map'
      ? { ...listValue(keys, isSensitiveMark(input)), type: { kind: 'list', elementType: { kind: 'string' } } }
      : tupleValue(keys, isSensitiveMark(input));
  },
  length(args, call) {
    requireArity(args, 1);
    const value = args[0]!;
    const length = value.type.kind === 'string'
      ? BigInt(graphemeClusters(value.value as string).length)
      : value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set'
        ? BigInt(argSequence(args, 0, call).length)
        : BigInt(argMap(args, 0, call).size);
    return numberValue(length, isSensitiveMark(value));
  },
  log(args, call) {
    requireArity(args, 2);
    const number = numberToJs(asNumber(convertValueToType(args[0]!, { kind: 'number' }), call));
    const base = numberToJs(asNumber(convertValueToType(args[1]!, { kind: 'number' }), call));
    const result = terraformFloatLog(number) / terraformFloatLog(base);
    if (!Number.isFinite(result)) throw new Error('result is not a number');
    return numberValue(numberFromFloat64(result), args.some((argument) => argument.sensitive));
  },
  lower(args, call) {
    requireArity(args, 1);
    return stringValue(terraformChangeCase(argString(args, 0, call), 'lower'), args[0]!.sensitive);
  },
  lookup(args, call) {
    requireArity(args, 2, 3);
    const map = argMap(args, 0, call);
    const key = argString(args, 1, call);
    const fallback = args[2] && args[0]!.type.kind === 'map'
      ? convertValueToType(args[2], args[0]!.type.elementType) : args[2];
    const value = map.get(key);
    if (value) return withEphemeral(
      withSensitive(value, isSensitiveMark(args[0]!) || args[1]!.sensitive || isSensitiveMark(value)),
      args[0]!.ephemeral === true || args[1]!.ephemeral === true || value.ephemeral === true,
    );
    if (fallback) return withEphemeral(
      withSensitive(fallback, isSensitiveMark(args[0]!) || args[1]!.sensitive || isSensitiveMark(fallback)),
      args[0]!.ephemeral === true || args[1]!.ephemeral === true || fallback.ephemeral === true,
    );
    throw new Error(`Key ${JSON.stringify(key)} does not exist.`);
  },
  max(args, call) {
    requireArity(args, 1, Number.MAX_SAFE_INTEGER);
    return numberValue(args.map((_, index) => argNumber(args, index, call)).reduce((best, value) => compareNumbers(value, best) > 0 ? value : best), args.some((item) => item.sensitive));
  },
  matchkeys(args, call) {
    return matchKeysFunction(args, call);
  },
  md5(args, call) {
    requireArity(args, 1);
    return stringValue(digestTerraformString('md5', argString(args, 0, call), 'hex'), args[0]!.sensitive);
  },
  merge(args, call) {
    requireArity(args, 0, Number.MAX_SAFE_INTEGER);
    const result = new Map<string, TerraformValue>();
    for (const value of args) {
      if (value.state === 'null') continue;
      for (const [key, item] of asMap(value, call)) result.set(key, item);
    }
    const first = args[0];
    if (first?.type.kind === 'map') {
      const elementType = first.type.elementType;
      if (args.every((value) => value.state !== 'null' && value.type.kind === 'map'
        && typeName(value.type.elementType) === typeName(elementType))) {
        return { ...mapValue(result, args.some((value) => value.state !== 'null' && isSensitiveMark(value))), type: first.type };
      }
    }
    return objectValue(result, args.some((value) => value.state !== 'null' && isSensitiveMark(value)));
  },
  min(args, call) {
    requireArity(args, 1, Number.MAX_SAFE_INTEGER);
    return numberValue(args.map((_, index) => argNumber(args, index, call)).reduce((best, value) => compareNumbers(value, best) < 0 ? value : best), args.some((item) => item.sensitive));
  },
  parseint(args, call) {
    requireArity(args, 2);
    const base = parseIntegerBase(args[1]!, call);
    const text = argString(args, 0, call);
    return numberValue(parseIntegerDigits(text, base), args.some((item) => item.sensitive));
  },
  pathexpand(args, call) {
    requireArity(args, 1);
    return stringValue(terraformPathExpand(argString(args, 0, call)), args[0]!.sensitive);
  },
  pow(args, call) {
    requireArity(args, 2);
    const number = numberToJs(asNumber(convertValueToType(args[0]!, { kind: 'number' }), call));
    const power = numberToJs(asNumber(convertValueToType(args[1]!, { kind: 'number' }), call));
    const result = terraformFloatPow(number, power);
    if (!Number.isFinite(result)) throw new Error('result is not a number');
    return numberValue(numberFromFloat64(result), args.some((argument) => argument.sensitive));
  },
  one(args, call) {
    requireArity(args, 1);
    const values = argSequence(args, 0, call);
    if (values.length > 1) throw new Error(`Expected zero or one element, got ${values.length}.`);
    return values[0]
      ? withSensitive(values[0], isSensitiveMark(args[0]!))
      : nullValue(isSensitiveMark(args[0]!));
  },
  range(args, call) {
    requireArity(args, 1, 3);
    const start = args.length === 1 ? numberFromFraction(0n, 1n) : argNumber(args, 0, call);
    const limit = argNumber(args, args.length === 1 ? 0 : 1, call);
    const direction = compareNumbers(limit, start);
    if (direction === 0) return { ...listValue([], args.some((item) => item.sensitive)), type: { kind: 'list', elementType: { kind: 'number' } } };
    const step = args.length === 3 ? argNumber(args, 2, call) : numberFromFraction(BigInt(direction), 1n);
    if (step.numerator !== 0n && (step.numerator > 0n ? 1 : -1) !== direction) {
      throw new Error('The step must move from the start toward the limit.');
    }
    const values: TerraformValue[] = [];
    for (let current = start; compareNumbers(current, limit) === -direction; current = addNumbers(current, step)) {
      if (values.length >= 1024) throw new Error('The range result exceeds 1024 elements.');
      values.push(numberValue(current));
    }
    return { ...listValue(values, args.some((item) => item.sensitive)), type: { kind: 'list', elementType: { kind: 'number' } } };
  },
  replace(args, call) {
    requireArity(args, 3);
    const source = argString(args, 0, call);
    const pattern = argString(args, 1, call);
    const replacement = argString(args, 2, call);
    const regex = pattern.startsWith('/') && pattern.endsWith('/') && pattern.length >= 2;
    const result = regex
      ? replaceTerraformRegex(source, compileTerraformRegex(pattern.slice(1, -1), call, true), replacement)
      : pattern === ''
        ? replacement + Array.from(source).map((character) => character + replacement).join('')
        : source.split(pattern).join(replacement);
    return stringValue(result, args.some((item) => item.sensitive));
  },
  regex(args, call) {
    requireArity(args, 2);
    const regex = compileTerraformRegex(argString(args, 0, call), call);
    const match = regex.expression.exec(argString(args, 1, call));
    if (!match) throw new Error('The given pattern did not match any part of the given string.');
    return withSensitive(regexValueForMatch(regex, match), args.some((item) => item.sensitive));
  },
  regexall(args, call) {
    requireArity(args, 2);
    const regex = compileTerraformRegex(argString(args, 0, call), call);
    const input = argString(args, 1, call);
    const values: TerraformValue[] = [];
    let previousEnd = -1;
    for (;;) {
      const match = regex.expression.exec(input);
      if (!match) break;
      if (match[0] !== '' || match.index !== previousEnd) values.push(regexValueForMatch(regex, match));
      previousEnd = match.index + match[0].length;
      if (match[0] === '') regex.expression.lastIndex = advanceStringIndex(input, regex.expression.lastIndex);
    }
    const elementType = terraformRegexResultType(regex);
    const result = listValue(values, args.some((item) => item.sensitive));
    return { ...result, type: { kind: 'list', elementType } };
  },
  reverse(args, call) {
    requireArity(args, 1);
    const input = args[0]!;
    const values = [...argSequence(args, 0, call)].reverse();
    if (input.type.kind === 'list' || input.type.kind === 'set') {
      return { ...listValue(values, isSensitiveMark(input)), type: { kind: 'list', elementType: input.type.elementType } };
    }
    return tupleValue(values, isSensitiveMark(input));
  },
  signum(args, call) {
    requireArity(args, 1);
    const value = asNumber(convertValueToType(args[0]!, { kind: 'number' }), call);
    const integer = integerFromNumber(value);
    if (integer < -(1n << 63n) || integer >= (1n << 63n)) throw new Error('The number must fit in a signed 64-bit integer.');
    return numberValue(integer < 0n ? -1n : integer > 0n ? 1n : 0n, args[0]!.sensitive);
  },
  sort(args, call) {
    requireArity(args, 1);
    const input = convertValueToType(args[0]!, { kind: 'list', elementType: { kind: 'string' } });
    const values = [...asSequence(input, call)];
    if (values.some((item) => item.state === 'null')) throw new Error('The given list must not contain null strings.');
    values.sort((left, right) =>
      Buffer.compare(Buffer.from(left.value as string), Buffer.from(right.value as string)));
    return { ...listValue(values, isSensitiveMark(input)), type: input.type };
  },
  setproduct(args, call) {
    requireArity(args, 2, Number.MAX_SAFE_INTEGER);
    const resultType = setProductReturnType(args.map((argument) => argument.type));
    const elementTypes = resultType.elementType.kind === 'tuple' ? resultType.elementType.elements : [];
    const sequences = args.map((_, index) => argSequence(args, index, call));
    let combinationCount = 1;
    for (const sequence of sequences) {
      combinationCount *= sequence.length;
      if (!Number.isSafeInteger(combinationCount) || combinationCount > 100_000) {
        throw new Error('The setproduct result exceeds 100000 elements.');
      }
    }
    const combinations: TerraformValue[] = [];
    if (combinationCount > 0) {
      const indexes = new Array<number>(args.length).fill(0);
      for (let index = 0; index < combinationCount; index += 1) {
        combinations.push(tupleValue(sequences.map((sequence, argumentIndex) =>
          convertValueToType(sequence[indexes[argumentIndex]!]!, elementTypes[argumentIndex]!),
        )));
        for (let argumentIndex = indexes.length - 1; argumentIndex >= 0; argumentIndex -= 1) {
          indexes[argumentIndex] = indexes[argumentIndex]! + 1;
          if (indexes[argumentIndex]! < sequences[argumentIndex]!.length) break;
          indexes[argumentIndex] = 0;
        }
      }
    }
    const rootSensitive = args.some(isSensitiveMark);
    if (resultType.kind === 'list') {
      return { ...listValue(combinations, rootSensitive), type: resultType };
    }
    return { ...setValue(combinations, rootSensitive), type: resultType };
  },
  setintersection(args, call) {
    requireArity(args, 1, Number.MAX_SAFE_INTEGER);
    const { elementType, sets } = normalizeSetArguments(args, call);
    if (sets.some((set) => set.some((item) => item.state === 'unknown'))) {
      return unknownValue({ kind: 'set', elementType }, args.some((argument) => argument.sensitive));
    }
    const first = sets[0] ?? [];
    const intersection = first.filter((item) => sets.slice(1).every((set) => set.some((other) => terraformValuesEqual(item, other))));
    return typedSet(intersection, elementType, args.some((argument) => argument.sensitive));
  },
  setsubtract(args, call) {
    requireArity(args, 2);
    const { elementType, sets } = normalizeSetArguments(args, call);
    if (sets.some((set) => set.some((item) => item.state === 'unknown'))) {
      return unknownValue({ kind: 'set', elementType }, args.some((argument) => argument.sensitive));
    }
    const left = sets[0] ?? [];
    const right = sets[1] ?? [];
    return typedSet(left.filter((item) => !right.some((other) => terraformValuesEqual(item, other))), elementType, args.some((argument) => argument.sensitive));
  },
  setunion(args, call) {
    requireArity(args, 1, Number.MAX_SAFE_INTEGER);
    const { elementType, sets } = normalizeSetArguments(args, call);
    if (sets.some((set) => set.some((item) => item.state === 'unknown'))) {
      return unknownValue({ kind: 'set', elementType }, args.some((argument) => argument.sensitive));
    }
    return typedSet(sets.flat(), elementType, args.some((argument) => argument.sensitive));
  },
  sha1(args, call) {
    requireArity(args, 1);
    return stringValue(digestTerraformString('sha1', argString(args, 0, call), 'hex'), args[0]!.sensitive);
  },
  sha256(args, call) {
    requireArity(args, 1);
    return stringValue(digestTerraformString('sha256', argString(args, 0, call), 'hex'), args[0]!.sensitive);
  },
  sha512(args, call) {
    requireArity(args, 1);
    return stringValue(digestTerraformString('sha512', argString(args, 0, call), 'hex'), args[0]!.sensitive);
  },
  split(args, call) {
    requireArity(args, 2);
    const separator = argString(args, 0, call);
    const source = argString(args, 1, call);
    const parts = separator === '' ? Array.from(source) : source.split(separator);
    return {
      ...listValue(parts.map((value) => stringValue(value)), args.some(isSensitiveMark)),
      type: { kind: 'list', elementType: { kind: 'string' } },
    };
  },
  startswith(args, call) {
    requireArity(args, 2);
    return booleanValue(argString(args, 0, call).startsWith(argString(args, 1, call)), args.some((item) => item.sensitive));
  },
  slice(args, call) {
    requireArity(args, 3);
    const input = args[0]!;
    if (input.type.kind !== 'list' && input.type.kind !== 'tuple') throw new Error('slice requires a list or tuple.');
    const values = argSequence(args, 0, call);
    const start = integerFromNumber(argNumber(args, 1, call));
    const end = integerFromNumber(argNumber(args, 2, call));
    if (start < 0n || end < start || end > BigInt(values.length)) {
      throw new Error(`Invalid slice range ${start}..${end} for collection of length ${values.length}.`);
    }
    const sensitive = isSensitiveMark(input) || args[1]!.sensitive || args[2]!.sensitive;
    if (input.type.kind === 'tuple') {
      return tupleValue(values.slice(Number(start), Number(end)), sensitive);
    }
    const elementType = sequenceElementType(input.type) ?? dynamicType;
    const result = values.slice(Number(start), Number(end)).map((item) => convertValueToType(item, elementType));
    return { ...listValue(result, sensitive), type: { kind: 'list', elementType } };
  },
  strcontains(args, call) {
    requireArity(args, 2);
    return booleanValue(argString(args, 0, call).includes(argString(args, 1, call)), args.some((item) => item.sensitive));
  },
  strrev(args, call) {
    requireArity(args, 1);
    return stringValue(reverseGraphemes(argString(args, 0, call)), args[0]!.sensitive);
  },
  sum(args, call) {
    requireArity(args, 1);
    const input = args[0]!;
    const values = argSequence(args, 0, call);
    if (values.length === 0) throw new Error('The given list or set must not be empty.');
    let hasUnknown = false;
    let sum = numberFromFraction(0n, 1n);
    for (const item of values) {
      if (item.state === 'unknown') {
        if (!['number', 'string', 'dynamic'].includes(item.type.kind)) {
          throw new Error('The given list or set must contain only numbers.');
        }
        hasUnknown = true;
        continue;
      }
      sum = addNumbers(sum, asNumber(convertValueToType(item, { kind: 'number' }), call));
    }
    if (hasUnknown) return unknownValue({ kind: 'number' }, input.sensitive);
    return numberValue(sum, input.sensitive);
  },
  substr(args, call) {
    requireArity(args, 3);
    const value = graphemeClusters(argString(args, 0, call));
    const offset = integerFromNumber(argNumber(args, 1, call));
    const length = integerFromNumber(argNumber(args, 2, call));
    const size = BigInt(value.length);
    const start = offset < 0n ? (size + offset < 0n ? 0n : size + offset) : offset > size ? size : offset;
    const end = length < 0n || (offset < 0n && length === 0n) || start + length > size ? size : start + length;
    return stringValue(value.slice(Number(start), Number(end)).join(''), args.some((item) => item.sensitive));
  },
  tobool(args, call) {
    requireArity(args, 1);
    return convertValueToType(args[0]!, { kind: 'bool' });
  },
  tolist(args, call) {
    requireArity(args, 1);
    const value = args[0]!;
    if (value.state !== 'null' && value.type.kind !== 'tuple' && value.type.kind !== 'list' && value.type.kind !== 'set') {
      throw new Error('Function tolist requires a tuple, list, or set.');
    }
    const elementType = value.type.kind === 'list' || value.type.kind === 'set' ? value.type.elementType : dynamicType;
    return convertValueToType(value, { kind: 'list', elementType });
  },
  tomap(args, call) {
    requireArity(args, 1);
    const value = args[0]!;
    if (value.state !== 'null' && value.type.kind !== 'map' && value.type.kind !== 'object') throw new Error('Function tomap requires a map or object.');
    const elementType = value.type.kind === 'map' ? value.type.elementType : dynamicType;
    return convertValueToType(value, { kind: 'map', elementType });
  },
  tonumber(args, call) {
    requireArity(args, 1);
    return convertValueToType(args[0]!, { kind: 'number' });
  },
  toset(args, call) {
    requireArity(args, 1);
    const value = args[0]!;
    if (value.state !== 'null' && value.type.kind !== 'tuple' && value.type.kind !== 'list' && value.type.kind !== 'set') {
      throw new Error('Function toset requires a tuple, list, or set.');
    }
    const elementType = value.type.kind === 'list' || value.type.kind === 'set' ? value.type.elementType : dynamicType;
    return convertValueToType(value, { kind: 'set', elementType });
  },
  transpose(args, call) {
    requireArity(args, 1);
    return transposeFunction(args[0]!, call);
  },
  tostring(args, call) {
    requireArity(args, 1);
    return convertValueToType(args[0]!, { kind: 'string' });
  },
  trimspace(args, call) {
    requireArity(args, 1);
    return stringValue(argString(args, 0, call).trim(), args[0]!.sensitive);
  },
  trim(args, call) {
    requireArity(args, 2);
    const source = Array.from(argString(args, 0, call));
    const characters = new Set(Array.from(argString(args, 1, call)));
    let start = 0;
    let end = source.length;
    while (start < end && characters.has(source[start]!)) start += 1;
    while (end > start && characters.has(source[end - 1]!)) end -= 1;
    return stringValue(source.slice(start, end).join(''), args.some((item) => item.sensitive));
  },
  trimprefix(args, call) {
    requireArity(args, 2);
    const source = argString(args, 0, call);
    const prefix = argString(args, 1, call);
    return stringValue(source.startsWith(prefix) ? source.slice(prefix.length) : source, args.some((item) => item.sensitive));
  },
  trimsuffix(args, call) {
    requireArity(args, 2);
    const source = argString(args, 0, call);
    const suffix = argString(args, 1, call);
    return stringValue(source.endsWith(suffix) ? source.slice(0, source.length - suffix.length) : source, args.some((item) => item.sensitive));
  },
  title(args, call) {
    requireArity(args, 1);
    return stringValue(titleWords(argString(args, 0, call)), args[0]!.sensitive);
  },
  timeadd(args, call) {
    requireArity(args, 2);
    return stringValue(addTerraformTime(argString(args, 0, call), argString(args, 1, call)), args.some((argument) => argument.sensitive));
  },
  timecmp(args, call) {
    requireArity(args, 2);
    return numberValue(BigInt(compareTerraformTimes(argString(args, 0, call), argString(args, 1, call))), args.some((argument) => argument.sensitive));
  },
  timestamp(args) {
    requireArity(args, 0);
    return stringValue(currentTerraformTimestamp());
  },
  upper(args, call) {
    requireArity(args, 1);
    return stringValue(terraformChangeCase(argString(args, 0, call), 'upper'), args[0]!.sensitive);
  },
  urlencode(args, call) {
    requireArity(args, 1);
    const value = argString(args, 0, call).normalize('NFC');
    const encoded = encodeURIComponent(value)
      .replace(/%20/gu, '+')
      .replace(/[!'()*]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
    return stringValue(encoded, args[0]!.sensitive);
  },
  uuidv5(args, call) {
    requireArity(args, 2);
    return stringValue(terraformUuidV5(argString(args, 0, call), argString(args, 1, call)), args.some((argument) => argument.sensitive));
  },
  uuid(args) {
    requireArity(args, 0);
    return stringValue(randomUUID());
  },
  values(args, call) {
    requireArity(args, 1);
    const input = args[0]!;
    const values = [...argMap(args, 0, call)].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([, value]) => value);
    return input.type.kind === 'map'
      ? { ...listValue(values, isSensitiveMark(input)), type: { kind: 'list', elementType: input.type.elementType } }
      : tupleValue(values, isSensitiveMark(input));
  },
  zipmap(args, call) {
    requireArity(args, 2);
    let ephemeralKey = false;
    const keys = argSequence(args, 0, call).map((item) => {
      ephemeralKey ||= containsEphemeralValue(item);
      return toStringValue(item, call);
    });
    const values = argSequence(args, 1, call);
    if (keys.length !== values.length) throw new Error('The key and value lists must have the same length.');
    const result = new Map<string, TerraformValue>();
    keys.forEach((key, index) => result.set(key, values[index]!));
    return withEphemeral(
      mapValue(result, args[0]!.sensitive || isSensitiveMark(args[1]!)),
      args[0]!.ephemeral === true || args[1]!.ephemeral === true || ephemeralKey,
    );
  },
  issensitive(args, call) {
    requireArity(args, 1);
    return booleanValue(isSensitiveMark(args[0]!));
  },
  nonsensitive(args, call) {
    requireArity(args, 1);
    return withSensitive(args[0]!, false);
  },
  sensitive(args, call) {
    requireArity(args, 1);
    return withSensitive(args[0]!, true);
  },
};

function reverseGraphemes(value: string): string {
  type SegmenterConstructor = new (
    locales?: string | readonly string[],
    options?: { readonly granularity: 'grapheme' },
  ) => { segment(input: string): Iterable<{ readonly segment: string }> };
  const Segmenter = (Intl as unknown as { readonly Segmenter?: SegmenterConstructor }).Segmenter;
  if (!Segmenter) return Array.from(value).reverse().join('');
  return [...new Segmenter(undefined, { granularity: 'grapheme' }).segment(value)]
    .map((item) => item.segment)
    .reverse()
    .join('');
}

function terraformChangeCase(value: string, direction: 'lower' | 'upper'): string {
  return Array.from(value, (character) => {
    const mapped = direction === 'upper' ? character.toUpperCase() : character.toLowerCase();
    if (Array.from(mapped).length === 1) return mapped;
    if (direction === 'lower' && character === 'İ') return 'i';
    return character;
  }).join('');
}

interface CompiledTerraformRegex {
  readonly expression: RegExp;
  readonly captureNames: readonly (string | undefined)[];
}

function replaceTerraformRegex(source: string, regex: CompiledTerraformRegex, replacement: string): string {
  const output: string[] = [];
  let lastEnd = 0;
  regex.expression.lastIndex = 0;
  for (;;) {
    const match = regex.expression.exec(source);
    if (!match) break;
    const end = match.index + match[0].length;
    output.push(source.slice(lastEnd, match.index));
    if (end > lastEnd || match.index === 0) output.push(expandTerraformReplacement(replacement, match, regex));
    lastEnd = end;
    if (match[0].length === 0) regex.expression.lastIndex = advanceStringIndex(source, regex.expression.lastIndex);
  }
  output.push(source.slice(lastEnd));
  return output.join('');
}

function expandTerraformReplacement(replacement: string, match: RegExpExecArray, regex: CompiledTerraformRegex): string {
  let output = '';
  for (let index = 0; index < replacement.length; index += 1) {
    if (replacement[index] !== '$') {
      output += replacement[index];
      continue;
    }
    if (replacement[index + 1] === '$') {
      output += '$';
      index += 1;
      continue;
    }
    const reference = replacement.slice(index + 1).match(/^(?:\{([\p{L}\p{Nd}_]+)\}|([\p{L}\p{Nd}_]+))/u);
    if (!reference) {
      output += '$';
      continue;
    }
    const name = reference[1] ?? reference[2]!;
    const numeric = /^(?:0|[1-9][0-9]{0,7})$/u.test(name);
    const capture = numeric ? Number(name) : regex.captureNames.indexOf(name) + 1;
    if (numeric || capture > 0) output += match[capture] ?? '';
    index += reference[0].length;
  }
  return output;
}

function compileTerraformRegex(pattern: string, call: FunctionCallExpression, allowMixedCaptures = false): CompiledTerraformRegex {
  const leadingModifiers = pattern.match(/^\(\?([ims]+)\)/u)?.[1] ?? '';
  if (leadingModifiers) pattern = pattern.slice(leadingModifiers.length + 3);
  let translated = '';
  let inCharacterClass = false;
  const captureNames: (string | undefined)[] = [];
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character === '\\') {
      const next = pattern[index + 1];
      if (next === undefined) {
        translated += character;
        continue;
      }
      if (!inCharacterClass && /[1-9]/u.test(next)) {
        throw new EvaluationError('Backreferences are not supported in Terraform regular expressions.', call.range);
      }
      if (!inCharacterClass && next === 'A') translated += '^';
      else if (!inCharacterClass && next === 'z') translated += '(?![\\s\\S])';
      else if (next === 's') translated += '[\\t\\n\\f\\r ]';
      else if (next === 'S') translated += '[^\\t\\n\\f\\r ]';
      else translated += `${character}${next}`;
      index += 1;
      continue;
    }
    if (character === '[' && !inCharacterClass) inCharacterClass = true;
    else if (character === ']' && inCharacterClass) inCharacterClass = false;
    if (!inCharacterClass && character === '(') {
      if (pattern.startsWith('(?=', index) || pattern.startsWith('(?!', index)
        || pattern.startsWith('(?<=', index) || pattern.startsWith('(?<!', index)
        || pattern.startsWith('(?>', index)) {
        throw new EvaluationError('Lookaround and atomic groups are not supported in Terraform regular expressions.', call.range);
      }
      if (pattern.startsWith('(?P<', index) || pattern.startsWith('(?<', index)) {
        const nameStart = index + (pattern.startsWith('(?P<', index) ? 4 : 3);
        const nameEnd = pattern.indexOf('>', nameStart);
        const name = nameEnd < 0 ? '' : pattern.slice(nameStart, nameEnd);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) {
          throw new EvaluationError(`Invalid named capture in regular expression ${JSON.stringify(pattern)}.`, call.range);
        }
        captureNames.push(name);
        translated += `(?<${name}>`;
        index = nameEnd;
        continue;
      }
      if (pattern[index + 1] !== '?') captureNames.push(undefined);
    }
    translated += character;
  }
  if (!allowMixedCaptures && captureNames.some((name) => name !== undefined) && captureNames.some((name) => name === undefined)) {
    throw new EvaluationError('Invalid regular expression pattern: cannot mix named and unnamed capture groups.', call.range);
  }
  try {
    const flags = `gu${leadingModifiers.includes('i') ? 'i' : ''}${leadingModifiers.includes('m') ? 'm' : ''}${leadingModifiers.includes('s') ? 's' : ''}`;
    return { expression: new RegExp(translated, flags), captureNames };
  } catch (error) {
    throw new EvaluationError(`Invalid regular expression pattern: ${error instanceof Error ? error.message : String(error)}.`, call.range);
  }
}

function terraformRegexResultType(regex: CompiledTerraformRegex): TerraformType {
  if (regex.captureNames.length === 0) return { kind: 'string' };
  if (regex.captureNames[0] !== undefined) {
    return {
      kind: 'object',
      attributes: new Map(regex.captureNames.map((name) => [name!, { kind: 'string' }])),
    };
  }
  return { kind: 'tuple', elements: regex.captureNames.map(() => ({ kind: 'string' })) };
}

function regexValueForMatch(regex: CompiledTerraformRegex, match: RegExpExecArray): TerraformValue {
  if (regex.captureNames.length === 0) return stringValue(match[0] ?? '');
  const captureValue = (value: string | undefined): TerraformValue => value === undefined
    ? { type: { kind: 'string' }, state: 'null', sensitive: false }
    : stringValue(value);
  if (regex.captureNames[0] !== undefined) {
    const values = new Map<string, TerraformValue>();
    regex.captureNames.forEach((name, index) => values.set(name!, captureValue(match[index + 1])));
    return objectValue(values);
  }
  return tupleValue(regex.captureNames.map((_, index) => captureValue(match[index + 1])));
}

function advanceStringIndex(value: string, index: number): number {
  if (index >= value.length) return index + 1;
  const first = value.charCodeAt(index);
  const second = value.charCodeAt(index + 1);
  return first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff
    ? index + 2
    : index + 1;
}

function decodeTerraformBase64(value: string): string {
  const bytes = decodeTerraformBase64Bytes(value);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).normalize('NFC');
  } catch {
    throw new Error('The decoded Base64 string is not valid UTF-8.');
  }
}

function digestTerraformString(
  algorithm: string,
  value: string,
  encoding: 'base64' | 'hex',
): string {
  return createHash(algorithm).update(Buffer.from(value.normalize('NFC'), 'utf8')).digest(encoding);
}

function terraformUuidV5(namespaceName: string, name: string): string {
  const namespaces: Readonly<Record<string, string>> = {
    dns: '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
    url: '6ba7b811-9dad-11d1-80b4-00c04fd430c8',
    oid: '6ba7b812-9dad-11d1-80b4-00c04fd430c8',
    x500: '6ba7b814-9dad-11d1-80b4-00c04fd430c8',
  };
  const selectedNamespace = Object.hasOwn(namespaces, namespaceName) ? namespaces[namespaceName]! : namespaceName;
  let normalized = selectedNamespace.replace(/^urn:uuid:/iu, '');
  if (normalized.startsWith('{') && normalized.endsWith('}')) normalized = normalized.slice(1, -1);
  const compact = normalized.replaceAll('-', '');
  const validUuid = /^[0-9a-f]{32}$/iu.test(compact)
    && (!normalized.includes('-') || /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(normalized));
  if (!validUuid) throw new Error(`uuidv5() doesn't support namespace ${JSON.stringify(namespaceName)} (invalid UUID format).`);

  const digest = createHash('sha1')
    .update(Buffer.from(compact, 'hex'))
    .update(Buffer.from(name.normalize('NFC'), 'utf8'))
    .digest()
    .subarray(0, 16);
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function parseIntegerBase(value: TerraformValue, call: FunctionCallExpression): number {
  const converted = convertValueToType(value, { kind: 'number' });
  const base = integerFromNumber(asNumber(converted, call));
  if (base < 2n || base > 62n) throw new EvaluationError('The base must be between 2 and 62.', call.range);
  return Number(base);
}

function parseIntegerDigits(value: string, base: number): bigint {
  const negative = value.startsWith('-');
  const digits = negative || value.startsWith('+') ? value.slice(1) : value;
  if (digits.length === 0) throw new Error(`Cannot parse ${JSON.stringify(value)} as a base ${base} integer.`);

  let result = 0n;
  for (const character of digits) {
    const code = character.codePointAt(0)!;
    const digit = code >= 48 && code <= 57
      ? code - 48
      : code >= 97 && code <= 122
        ? 10 + code - 97
        : code >= 65 && code <= 90
          ? base <= 36 ? 10 + code - 65 : 36 + code - 65
          : -1;
    if (digit < 0 || digit >= base) {
      throw new Error(`Cannot parse ${JSON.stringify(value)} as a base ${base} integer.`);
    }
    result = result * BigInt(base) + BigInt(digit);
  }
  return negative ? -result : result;
}

function titleWords(value: string): string {
  let separator = true;
  let result = '';
  for (const character of value) {
    result += separator ? simpleTitleCase(character) : character;
    const code = character.codePointAt(0)!;
    separator = code <= 0x7f ? !/[a-zA-Z0-9_]/u.test(character) : /\p{White_Space}/u.test(character);
  }
  return result;
}

function simpleTitleCase(character: string): string {
  const code = character.codePointAt(0)!;
  // Go's simple Unicode title mappings differ from JavaScript's uppercase mappings.
  if (code >= 0x1c4 && code <= 0x1cc) return String.fromCodePoint(code - (code - 0x1c4) % 3 + 1);
  if (code >= 0x1f1 && code <= 0x1f3) return 'ǲ';
  if ((code >= 0x1f80 && code <= 0x1f87) || (code >= 0x1f90 && code <= 0x1f97)
    || (code >= 0x1fa0 && code <= 0x1fa7)) return String.fromCodePoint(code + 8);
  if (code === 0x1fb3 || code === 0x1fc3 || code === 0x1ff3) return String.fromCodePoint(code + 9);
  if (code === 0x19b || code === 0x264 || code === 0x1c8a || code === 0xa7cd || code === 0xa7cf
    || code === 0xa7d3 || code === 0xa7d5 || code === 0xa7db || (code >= 0x10d0 && code <= 0x10fa)
    || (code >= 0x10fd && code <= 0x10ff) || (code >= 0x10d70 && code <= 0x10d85)
    || (code >= 0x16ebb && code <= 0x16ed3)) return character;
  const uppercase = character.toUpperCase();
  return Array.from(uppercase).length === 1 ? uppercase : character;
}

function collectionBoolean(value: TerraformValue, expression: Expression): boolean | undefined {
  if (value.state === 'null') return false;
  if (value.state === 'unknown') {
    if (value.type.kind === 'bool' || value.type.kind === 'string' || value.type.kind === 'dynamic') return undefined;
    throw new EvaluationError(`Expected a bool or string, got ${value.type.kind}.`, expression.range);
  }
  if (value.type.kind === 'bool') return asBoolean(value, expression);
  if (value.type.kind === 'string') {
    const text = value.value as string;
    if (text === 'true' || text === '1') return true;
    if (text === 'false' || text === '0') return false;
    throw new EvaluationError(`Invalid bool value ${JSON.stringify(text)}.`, expression.range);
  }
  throw new EvaluationError(`Expected a bool or string, got ${value.type.kind}.`, expression.range);
}

function couldUnifyTypes(left: TerraformType, right: TerraformType): boolean {
  if (left.kind === 'dynamic' || left.kind === 'null' || right.kind === 'dynamic' || right.kind === 'null') return true;
  return commonType(left, right).kind !== 'dynamic';
}

function normalizeSetArguments(
  args: readonly TerraformValue[],
  call: FunctionCallExpression,
): { readonly elementType: TerraformType; readonly sets: readonly (readonly TerraformValue[])[] } {
  const sets = args.map((_, index) => argSequence(args, index, call));
  const elementType = setArgumentElementType(args, call);
  return {
    elementType,
    sets: sets.map((items) => items.map((item) => convertValueToType(item, elementType))),
  };
}

function setArgumentElementType(args: readonly TerraformValue[], call: FunctionCallExpression): TerraformType {
  const elementTypes = args.map((argument) => {
    const types = sequenceElementTypes(argument.type);
    if (!types) throw new EvaluationError('Expected a list, tuple, or set value.', call.range);
    return argument.type.kind === 'tuple' ? unifySetElementTypes(types, call) : types[0]!;
  });
  const hasUntypedNull = args.some((argument) => argument.state === 'known'
    && (argument.type.kind === 'tuple' || argument.type.kind === 'list' || argument.type.kind === 'set')
    && (argument.value as readonly TerraformValue[]).some((item) => item.type.kind === 'null'));
  return unifySetElementTypes([
    ...elementTypes.filter((type) => type.kind !== 'dynamic'),
    ...(hasUntypedNull ? [{ kind: 'null' } as const] : []),
  ], call);
}

function unifySetElementTypes(types: readonly TerraformType[], call: FunctionCallExpression): TerraformType {
  const type = unifyTypesWithDynamic(types);
  if (type.kind === 'dynamic' && types.some((item) => item.kind !== 'dynamic' && item.kind !== 'null')) {
    throw new EvaluationError('All collection elements must have a single compatible type.', call.range);
  }
  return type;
}

function typedSet(items: readonly TerraformValue[], elementType: TerraformType, sensitive: boolean): TerraformValue {
  return { ...setValue(items, sensitive), type: { kind: 'set', elementType } };
}

function jsonToTerraformValue(value: JsonValue): TerraformValue {
  switch (value.kind) {
    case 'string': return stringValue(value.value);
    case 'number': return numberValue(value.raw);
    case 'boolean': return booleanValue(value.value);
    case 'null': return nullValue();
    case 'array': return tupleValue(value.items.map(jsonToTerraformValue));
    case 'object': {
      const entries = new Map<string, TerraformValue>();
      for (const property of value.properties) {
        if (entries.has(property.key)) throw new Error(`Duplicate JSON object key ${JSON.stringify(property.key)}.`);
        entries.set(property.key, jsonToTerraformValue(property.value));
      }
      return objectValue(entries);
    }
  }
}

