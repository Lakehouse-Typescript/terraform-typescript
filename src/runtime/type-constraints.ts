import type { Expression } from '../hcl/ast.js';
import { parseHclExpression } from '../hcl/parser.js';
import { evaluateExpression } from './evaluator.js';
import { numberToString } from './number.js';
import {
  boolType,
  booleanValue,
  dynamicType,
  isSensitiveMark,
  listValue,
  mapValue,
  numberType,
  numberValue,
  objectValue,
  setValue,
  stringType,
  stringValue,
  terraformTypesEqual,
  tupleValue,
  type TerraformType,
  type TerraformValue,
  unknownValue,
  withEphemeral,
} from './value.js';
import { TypeConstraintError } from '../error-definitions.js';


export { TypeConstraintError } from '../error-definitions.js';

export function parseTypeConstraint(expression: Expression): TerraformType {
  if (expression.kind === 'literal' && expression.literalType === 'string') {
    const parsed = parseHclExpression(expression.value as string, expression.range.filename);
    if (!parsed.expression || parsed.diagnostics.length > 0) throw new TypeConstraintError('Invalid variable type constraint.');
    return parseTypeConstraint(parsed.expression);
  }
  if (expression.kind === 'variable') {
    switch (expression.name) {
      case 'any': return dynamicType;
      case 'string': return stringType;
      case 'number': return numberType;
      case 'bool': return boolType;
      case 'list': return { kind: 'list', elementType: dynamicType };
      case 'map': return { kind: 'map', elementType: dynamicType };
      default: throw new TypeConstraintError(`Unknown type constraint ${JSON.stringify(expression.name)}.`);
    }
  }
  if (expression.kind === 'call') {
    const argumentsList = expression.arguments.map((argument) => argument.expression);
    if (['list', 'set', 'map'].includes(expression.name) && argumentsList.length === 1) {
      const elementType = parseTypeConstraint(argumentsList[0]!);
      if (expression.name === 'map') return { kind: 'map', elementType };
      return { kind: expression.name as 'list' | 'set', elementType };
    }
    if (expression.name === 'tuple' && argumentsList.length === 1 && argumentsList[0]?.kind === 'tuple') {
      return { kind: 'tuple', elements: argumentsList[0].items.map(parseTypeConstraint) };
    }
    if (expression.name === 'object' && argumentsList.length === 1 && argumentsList[0]?.kind === 'object') {
      const attributes = new Map<string, TerraformType>();
      const optionalAttributes = new Set<string>();
      const optionalDefaults = new Map<string, TerraformValue>();
      for (const item of argumentsList[0].items) {
        const name = objectTypeKey(item.key);
        if (!name) throw new TypeConstraintError('Object type attributes must have literal names.');
        if (item.value.kind === 'call' && item.value.name === 'optional') {
          const optionalArguments = item.value.arguments.map((argument) => argument.expression);
          if (optionalArguments.length < 1 || optionalArguments.length > 2) {
            throw new TypeConstraintError(`Optional object attribute ${JSON.stringify(name)} requires a type and an optional default.`);
          }
          const attributeType = parseTypeConstraint(optionalArguments[0]!);
          attributes.set(name, attributeType);
          optionalAttributes.add(name);
          if (optionalArguments[1]) {
            const defaultValue = evaluateExpression(optionalArguments[1], { functionsDisabled: true });
            optionalDefaults.set(name, convertValueToType(defaultValue, attributeType));
          }
        } else {
          attributes.set(name, parseTypeConstraint(item.value));
        }
      }
      return {
        kind: 'object',
        attributes,
        ...(optionalAttributes.size > 0 ? { optionalAttributes } : {}),
        ...(optionalDefaults.size > 0 ? { optionalDefaults } : {}),
      };
    }
  }
  throw new TypeConstraintError('Unsupported variable type constraint.');
}

export function convertValueToType(value: TerraformValue, type: TerraformType): TerraformValue {
  const resolvedType = type.kind === 'dynamic' ? type : resolveTypeConstraint(type, [value]);
  const converted = convertValueToTypeValue(value, resolvedType);
  return withEphemeral(converted, converted.ephemeral === true || value.ephemeral === true);
}

function resolveTypeConstraint(type: TerraformType, values: readonly TerraformValue[]): TerraformType {
  if (!containsDynamicType(type)) return type;
  if (type.kind === 'dynamic') return unifyTypes(values.map((value) => value.type));
  if (type.kind === 'list' || type.kind === 'set') {
    const elements = values.flatMap(sequenceElements);
    const elementType = type.elementType.kind === 'dynamic'
      ? unifyTypesWithDynamic(elements.map((item) => item.type))
      : resolveTypeConstraint(type.elementType, elements);
    if (elementType.kind === 'dynamic' && elements.some((item) => item.type.kind !== 'dynamic' && item.type.kind !== 'null')) {
      throw new TypeConstraintError(`Cannot convert to ${type.kind} of any single type.`);
    }
    return { ...type, elementType };
  }
  if (type.kind === 'map') {
    const elements = values.flatMap(mappingElements);
    let elementType = type.elementType.kind === 'dynamic'
      ? unifyTypesWithDynamic(elements.map((item) => item.type))
      : resolveTypeConstraint(type.elementType, elements);
    if (elementType.kind === 'dynamic') {
      const concrete = elements.filter((item) => item.type.kind !== 'dynamic' && item.type.kind !== 'null');
      if (concrete.length) {
        const first = concrete[0]!.type;
        if (!concrete.every((item) => terraformTypesEqual(item.type, first))) {
          throw new TypeConstraintError('Cannot convert to map of any single type.');
        }
        elementType = first;
      }
    }
    return { ...type, elementType };
  }
  if (type.kind === 'tuple') {
    return { ...type, elements: type.elements.map((element, index) => resolveTypeConstraint(element,
      values.flatMap((value) => [sequenceElements(value)[index]].filter((item): item is TerraformValue => item !== undefined)),
    )) };
  }
  if (type.kind === 'object') {
    const attributes = new Map<string, TerraformType>();
    for (const [name, attributeType] of type.attributes) {
      const children = values.flatMap((value) => {
        const child = value.state === 'known' && (value.type.kind === 'object' || value.type.kind === 'map')
          ? (value.value as ReadonlyMap<string, TerraformValue>).get(name)
          : value.state === 'unknown' && value.type.kind === 'object' && value.type.attributes.has(name)
            ? unknownValue(value.type.attributes.get(name)!) : undefined;
        const fallback = type.optionalDefaults?.get(name);
        const effective = (!child || child.state === 'null') && fallback ? fallback : child;
        return effective ? [effective] : [];
      });
      attributes.set(name, resolveTypeConstraint(attributeType, children));
    }
    return { ...type, attributes };
  }
  return type;
}

export function containsDynamicType(type: TerraformType): boolean {
  if (type.kind === 'dynamic') return true;
  if (type.kind === 'list' || type.kind === 'set' || type.kind === 'map') return containsDynamicType(type.elementType);
  if (type.kind === 'tuple') return type.elements.some(containsDynamicType);
  if (type.kind === 'object') return [...type.attributes.values()].some(containsDynamicType);
  return false;
}

function sequenceElements(value: TerraformValue): readonly TerraformValue[] {
  const type = value.type;
  if (type.kind !== 'tuple' && type.kind !== 'list' && type.kind !== 'set') return [];
  if (value.state === 'known') return value.value as readonly TerraformValue[];
  if (value.state === 'unknown') return type.kind === 'tuple'
    ? type.elements.map((element) => unknownValue(element)) : [unknownValue(type.elementType)];
  return [];
}

function mappingElements(value: TerraformValue): readonly TerraformValue[] {
  const type = value.type;
  if (type.kind !== 'object' && type.kind !== 'map') return [];
  if (value.state === 'known') return [...(value.value as ReadonlyMap<string, TerraformValue>).values()];
  if (value.state === 'unknown') return type.kind === 'object'
    ? [...type.attributes.values()].map((attribute) => unknownValue(attribute)) : [unknownValue(type.elementType)];
  return [];
}

export function unifyTypes(types: readonly TerraformType[]): TerraformType {
  const concrete = types.filter((type) => type.kind !== 'dynamic' && type.kind !== 'null');
  const first = concrete[0];
  if (!first) return dynamicType;
  if (concrete.every((type) => ['string', 'number', 'bool'].includes(type.kind))) {
    if (concrete.some((type) => type.kind === 'string')) return stringType;
    if (concrete.every((type) => type.kind === first.kind)) return first;
  }
  if (concrete.every((type) => type.kind === 'object' || type.kind === 'map')) {
    const objects = concrete.filter((type): type is Extract<TerraformType, { kind: 'object' }> => type.kind === 'object');
    if (objects.length === concrete.length && first.kind === 'object'
      && objects.every((object) => object.attributes.size === first.attributes.size
        && [...first.attributes.keys()].every((name) => object.attributes.has(name)))) {
      return { kind: 'object', attributes: new Map([...first.attributes.keys()].map((name) => [name,
        unifyTypes(objects.map((object) => object.attributes.get(name)!)),
      ])) };
    }
    const elementTypes: TerraformType[] = [];
    for (const type of concrete) {
      if (type.kind === 'map') elementTypes.push(type.elementType);
      else if (type.kind === 'object') elementTypes.push(...type.attributes.values());
    }
    return { kind: 'map', elementType: unifyTypes(elementTypes) };
  }
  if (concrete.every((type) => type.kind === 'tuple' || type.kind === 'list' || type.kind === 'set')) {
    if (concrete.some((type) => type.kind === 'set') && concrete.some((type) => type.kind !== 'set')) {
      // When collection kinds differ, cty prefers an existing list type, then
      // an existing set type. Tuple values can convert to either kind.
      for (const kind of ['list', 'set'] as const) {
        const candidates = concrete.filter((type) => type.kind === kind);
        if (!candidates.length) continue;
        let candidate: TerraformType;
        try { candidate = unifyTypes(candidates); } catch { continue; }
        if (concrete.every((type) => canConvertType(type, candidate))) return candidate;
      }
      throw new TypeConstraintError('All collection elements must have a single compatible type.');
    }
    const tuples = concrete.filter((type): type is Extract<TerraformType, { kind: 'tuple' }> => type.kind === 'tuple');
    if (tuples.length === concrete.length && first.kind === 'tuple'
      && tuples.every((tuple) => tuple.elements.length === first.elements.length)) {
      return { kind: 'tuple', elements: first.elements.map((_, index) => unifyTypes(tuples.map((tuple) => tuple.elements[index]!))) };
    }
    const elementTypes: TerraformType[] = [];
    for (const type of concrete) {
      if (type.kind === 'tuple') elementTypes.push(...type.elements);
      else if (type.kind === 'list' || type.kind === 'set') elementTypes.push(type.elementType);
    }
    const elementType = unifyTypes(elementTypes);
    return { kind: concrete.some((type) => type.kind === 'set') && !concrete.some((type) => type.kind === 'list') ? 'set' : 'list', elementType };
  }
  throw new TypeConstraintError('All collection elements must have a single compatible type.');
}

export function unifyTypesWithDynamic(types: readonly TerraformType[]): TerraformType {
  const concrete = types.filter((type) => type.kind !== 'dynamic' && type.kind !== 'null');
  if (concrete.length === types.length) return unifyTypes(types);
  const first = concrete[0];
  if (!first) return dynamicType;
  if (concrete.some((type) => type.kind === 'object') && concrete.some((type) => type.kind === 'tuple')) {
    throw new TypeConstraintError('All arguments must have the same type.');
  }
  if (['tuple', 'list', 'set', 'object', 'map'].includes(first.kind)
    && concrete.every((type) => type.kind === first.kind)) return dynamicType;
  const candidates = concrete.filter((candidate) => concrete.every((type) => canConvertType(type, candidate)));
  return candidates.reduce<TerraformType>((best, candidate) => compareTypePreference(candidate, best) < 0 ? candidate : best,
    candidates[0] ?? dynamicType);
}

function compareTypePreference(left: TerraformType, right: TerraformType): number {
  if (left.kind === right.kind) {
    if ((left.kind === 'list' || left.kind === 'set' || left.kind === 'map')
      && (right.kind === 'list' || right.kind === 'set' || right.kind === 'map')) {
      return compareTypePreference(left.elementType, right.elementType);
    }
    let pairs: readonly (readonly [TerraformType, TerraformType])[] = [];
    if (left.kind === 'tuple' && right.kind === 'tuple' && left.elements.length === right.elements.length) {
      pairs = left.elements.map((type, index) => [type, right.elements[index]!] as const);
    } else if (left.kind === 'object' && right.kind === 'object' && left.attributes.size === right.attributes.size
      && [...left.attributes.keys()].every((name) => right.attributes.has(name))) {
      pairs = [...left.attributes].map(([name, type]) => [type, right.attributes.get(name)!] as const);
    }
    const comparisons = pairs.map(([a, b]) => compareTypePreference(a, b));
    return comparisons.some((value) => value < 0) && comparisons.some((value) => value > 0) ? 0
      : comparisons.find((value) => value !== 0) ?? 0;
  }
  if (left.kind === 'string' && ['number', 'bool'].includes(right.kind)) return -1;
  if (right.kind === 'string' && ['number', 'bool'].includes(left.kind)) return 1;
  const ranks: Readonly<Record<string, number>> = { list: 3, tuple: 2, set: 1, map: 2, object: 1 };
  const sequence = (type: TerraformType): boolean => ['list', 'tuple', 'set'].includes(type.kind);
  const mapping = (type: TerraformType): boolean => ['map', 'object'].includes(type.kind);
  return (sequence(left) && sequence(right)) || (mapping(left) && mapping(right))
    ? ranks[right.kind]! - ranks[left.kind]! : 0;
}

function canConvertType(from: TerraformType, to: TerraformType): boolean {
  if (from.kind === 'dynamic' || from.kind === 'null' || to.kind === 'dynamic') return true;
  if (['string', 'number', 'bool'].includes(from.kind) && ['string', 'number', 'bool'].includes(to.kind)) {
    return from.kind === to.kind || from.kind === 'string' || to.kind === 'string';
  }
  if (to.kind === 'list' || to.kind === 'set') {
    if (from.kind === 'tuple') return from.elements.every((type) => canConvertType(type, to.elementType));
    if (from.kind === 'list' || from.kind === 'set') return canConvertType(from.elementType, to.elementType);
    return false;
  }
  if (to.kind === 'tuple') {
    return from.kind === 'tuple' && from.elements.length === to.elements.length
      && from.elements.every((type, index) => canConvertType(type, to.elements[index]!));
  }
  if (to.kind === 'map') {
    if (from.kind === 'map') return canConvertType(from.elementType, to.elementType);
    if (from.kind === 'object') return [...from.attributes.values()].every((type) => canConvertType(type, to.elementType));
  }
  if (to.kind === 'object') {
    if (from.kind === 'map') return [...to.attributes.values()].every((type) => canConvertType(from.elementType, type));
    if (from.kind === 'object') return [...to.attributes].every(([name, type]) => {
      const source = from.attributes.get(name);
      return source ? canConvertType(source, type) : to.optionalAttributes?.has(name) === true;
    });
  }
  return from.kind === to.kind;
}

function convertValueToTypeValue(value: TerraformValue, type: TerraformType): TerraformValue {
  if (type.kind === 'dynamic') return value;
  if (value.state === 'null') return { ...value, type };
  if (value.state === 'unknown') return { ...value, type };

  switch (type.kind) {
    case 'string':
      if (value.type.kind === 'string') return { ...value, type };
      if (value.type.kind === 'number') return stringValue(numberToString(value.value as import('./number.js').TerraformNumber), value.sensitive);
      if (value.type.kind === 'bool') return stringValue(String(value.value), value.sensitive);
      throw cannotConvert(value, type);
    case 'number':
      if (value.type.kind === 'number') return { ...value, type };
      if (value.type.kind === 'string') {
        try {
          return numberValue(value.value as string, value.sensitive);
        } catch {
          throw cannotConvert(value, type);
        }
      }
      throw cannotConvert(value, type);
    case 'bool':
      if (value.type.kind === 'bool') return { ...value, type };
      if (value.type.kind === 'string') {
        const text = value.value as string;
        if (text === 'true' || text === '1') return booleanValue(true, value.sensitive);
        if (text === 'false' || text === '0') return booleanValue(false, value.sensitive);
      }
      throw cannotConvert(value, type);
    case 'tuple': {
      const values = asSequence(value);
      if (values.length !== type.elements.length) throw cannotConvert(value, type);
      return typed(tupleValue(values.map((item, index) => convertValueToType(item, type.elements[index]!)), isSensitiveMark(value)), type);
    }
    case 'list':
    case 'set': {
      const values = asSequence(value);
      const converted = values.map((item) => convertValueToType(item, type.elementType));
      return typed(type.kind === 'list' ? listValue(converted, isSensitiveMark(value)) : setValue(converted, isSensitiveMark(value)), type);
    }
    case 'map': {
      const values = asMap(value);
      const converted = new Map([...values].map(([key, item]) => [key, convertValueToType(item, type.elementType)]));
      return typed(mapValue(converted, isSensitiveMark(value)), type);
    }
    case 'object': {
      const values = asMap(value);
      const converted = new Map<string, TerraformValue>();
      for (const [key, attributeType] of type.attributes) {
        const child = values.get(key);
        if (!child) {
          if (!type.optionalAttributes?.has(key)) {
            throw new TypeConstraintError(`Object value is missing required attribute ${JSON.stringify(key)}.`);
          }
          const defaultValue = type.optionalDefaults?.get(key);
          converted.set(key, defaultValue
            ? convertValueToType(defaultValue, attributeType)
            : { type: attributeType, state: 'null', sensitive: isSensitiveMark(value), sensitiveMark: isSensitiveMark(value) });
          continue;
        }
        const defaultValue = type.optionalDefaults?.get(key);
        if (child.state === 'null' && defaultValue) {
          converted.set(key, convertValueToType(defaultValue, attributeType));
          continue;
        }
        converted.set(key, convertValueToType(child, attributeType));
      }
      return objectValue(converted, isSensitiveMark(value));
    }
    case 'null': return value;
  }
}

function objectTypeKey(expression: Expression): string | undefined {
  if (expression.kind === 'variable') return expression.name;
  if (expression.kind === 'literal' && expression.literalType === 'string') return expression.value as string;
  return undefined;
}

function asSequence(value: TerraformValue): readonly TerraformValue[] {
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    return value.value as readonly TerraformValue[];
  }
  throw cannotConvert(value, { kind: 'list', elementType: dynamicType });
}

function asMap(value: TerraformValue): ReadonlyMap<string, TerraformValue> {
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    return value.value as ReadonlyMap<string, TerraformValue>;
  }
  throw cannotConvert(value, { kind: 'map', elementType: dynamicType });
}

function typed(value: TerraformValue, type: TerraformType): TerraformValue {
  return { ...value, type };
}

function cannotConvert(value: TerraformValue, type: TerraformType): TypeConstraintError {
  return new TypeConstraintError(`Value of type ${value.type.kind} cannot be converted to ${type.kind}.`);
}
