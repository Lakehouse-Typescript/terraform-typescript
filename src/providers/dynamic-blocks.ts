import type { Block, Expression } from '../hcl/ast.js';
import { isHclIdentifier } from '../hcl/lexer.js';
import { dynamicBlockIterator } from '../hcl/references.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { convertValueToType } from '../runtime/type-constraints.js';
import {
  dynamicType, isSensitiveMark, numberValue, objectValue, stringType, stringValue, unknownValue,
  type TerraformValue,
} from '../runtime/value.js';
import type { ProviderNestedBlockSchema } from './schema-model.js';

export interface ScopedProviderBlock {
  readonly block: Block;
  readonly scope: Readonly<Record<string, TerraformValue>>;
  readonly sensitive?: boolean;
  readonly ephemeral?: boolean;
  readonly unknown?: boolean;
}

export function expandDynamicProviderBlock(
  block: Block,
  schemas: ReadonlyMap<string, ProviderNestedBlockSchema>,
  scope: Readonly<Record<string, TerraformValue>>,
  marks: { readonly sensitive?: boolean; readonly ephemeral?: boolean },
): readonly ScopedProviderBlock[] {
  const name = block.labels[0];
  const schema = name ? schemas.get(name) : undefined;
  if (block.labels.length !== 1 || !name || !schema) {
    throw new Error(`Dynamic block ${JSON.stringify(name ?? '')} is not defined in the provider schema.`);
  }
  const attributes = new Map<string, Expression>();
  const contents: Block[] = [];
  for (const item of block.body.items) {
    if (item.kind === 'attribute' && ['for_each', 'iterator', 'labels'].includes(item.name)) {
      if (attributes.has(item.name)) throw new Error(`Argument ${JSON.stringify(item.name)} is specified more than once.`);
      attributes.set(item.name, item.value);
    } else if (item.kind === 'block' && item.type === 'content' && item.labels.length === 0) {
      contents.push(item);
    } else {
      throw new Error('A dynamic block accepts for_each, iterator, labels, and one content block.');
    }
  }
  const forEach = attributes.get('for_each');
  if (!forEach) throw new Error('A dynamic block requires a for_each argument.');
  if (contents.length !== 1) throw new Error('A dynamic block requires exactly one content block.');
  const iteratorName = dynamicBlockIterator(block);
  if (!iteratorName || !isHclIdentifier(iteratorName)) throw new Error('A dynamic iterator must be a single variable name.');
  const labels = attributes.get('labels');
  const labelCount = schema.mode === 'map' ? 1 : 0;
  if (labels && (labels.kind !== 'tuple' || labels.items.length !== labelCount)) {
    throw new Error(`Blocks of type ${JSON.stringify(name)} require ${labelCount} dynamic label(s).`);
  }
  const collection = evaluateExpression(forEach, { scope });
  if (collection.state === 'null') throw new Error('A dynamic for_each value cannot be null.');
  if (!['dynamic', 'tuple', 'list', 'set', 'object', 'map'].includes(collection.type.kind)) {
    throw new Error(`A dynamic for_each requires an iterable collection, received ${collection.type.kind}.`);
  }
  const sensitive = marks.sensitive || isSensitiveMark(collection);
  const ephemeral = marks.ephemeral || collection.ephemeral === true;
  const entries: Array<readonly [TerraformValue, TerraformValue]> = [];
  if (collection.state === 'unknown') {
    entries.push([unknownValue(dynamicType), unknownValue(dynamicType)]);
  } else if (collection.type.kind === 'object' || collection.type.kind === 'map') {
    for (const [key, value] of [...collection.value as ReadonlyMap<string, TerraformValue>].sort(([a], [b]) => a.localeCompare(b))) {
      entries.push([stringValue(key), value]);
    }
  } else if (collection.type.kind === 'tuple' || collection.type.kind === 'list' || collection.type.kind === 'set') {
    for (const [index, value] of (collection.value as readonly TerraformValue[]).entries()) {
      entries.push([collection.type.kind === 'set' ? value : numberValue(BigInt(index)), value]);
    }
  }
  return entries.map(([key, value]) => {
    const childScope = { ...scope, [iteratorName]: objectValue(new Map([['key', key], ['value', value]])) };
    const blockLabels = labels?.kind === 'tuple' ? labels.items.map((expression) => {
      const label = convertValueToType(evaluateExpression(expression, { scope: childScope }), stringType);
      if (label.state !== 'known' || label.sensitive || label.ephemeral) {
        throw new Error('A dynamic block label must be a known, unmarked string.');
      }
      return label.value as string;
    }) : [];
    return {
      block: { ...contents[0]!, type: name, labels: blockLabels }, scope: childScope,
      ...(sensitive ? { sensitive: true } : {}), ...(ephemeral ? { ephemeral: true } : {}),
      ...(collection.state === 'unknown' ? { unknown: true } : {}),
    };
  });
}
