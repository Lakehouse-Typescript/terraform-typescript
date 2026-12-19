import type { Block, BodyItem, Expression } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import { isHclIdentifier } from '../hcl/lexer.js';
import { referencesInExpression } from '../hcl/references.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { convertValueToType, parseTypeConstraint } from '../runtime/type-constraints.js';
import { boolType, type TerraformType } from '../runtime/value.js';

const variableAttributes = new Set([
  'type', 'default', 'description', 'sensitive', 'ephemeral', 'const', 'nullable', 'deprecated',
]);
const reservedVariableNames = new Set([
  'source', 'version', 'count', 'for_each', 'depends_on', 'providers', 'ignore_nested_deprecations',
  '_', 'lifecycle', 'locals', 'provider',
]);

export function staticBoolean(expression: Expression): boolean {
  const value = convertValueToType(evaluateExpression(expression, { functionsDisabled: true }), boolType);
  if (value.state !== 'known' || value.type.kind !== 'bool') throw new Error('A non-null boolean is required.');
  return value.value as boolean;
}

export function validateVariableDeclarations(
  items: readonly BodyItem[], options: { readonly allowReservedNames?: boolean } = {},
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const declarations = new Map<string, Block>();
  for (const block of items) {
    if (block.kind !== 'block' || block.type !== 'variable') continue;
    const name = block.labels[0];
    if (block.labels.length !== 1 || !name) {
      diagnostics.push({ severity: 'error', summary: 'Invalid variable declaration', detail: 'A variable requires one name label.', range: block.range });
      continue;
    }
    if (!isHclIdentifier(name) || !options.allowReservedNames && reservedVariableNames.has(name)) {
      diagnostics.push({ severity: 'error', summary: 'Invalid variable name', detail: 'Variable names must be valid identifiers and avoid reserved module arguments.', range: block.range });
      continue;
    }
    if (declarations.has(name)) {
      diagnostics.push({ severity: 'error', summary: 'Duplicate variable declaration', detail: 'Variable ' + JSON.stringify(name) + ' was already declared.', range: block.range });
      continue;
    }
    declarations.set(name, block);
    for (const item of block.body.items) {
      if (item.kind === 'attribute' ? !variableAttributes.has(item.name) : item.type !== 'validation') {
        diagnostics.push({ severity: 'error', summary: 'Unsupported variable configuration', range: item.range });
      } else if (item.kind === 'block') {
        const condition = item.body.items.find((entry) => entry.kind === 'attribute' && entry.name === 'condition');
        const message = item.body.items.find((entry) => entry.kind === 'attribute' && entry.name === 'error_message');
        if (item.labels.length || !condition || !message || item.body.items.some((entry) => entry.kind !== 'attribute'
          || !['condition', 'error_message'].includes(entry.name))) {
          diagnostics.push({ severity: 'error', summary: 'Invalid variable validation block', range: item.range });
        } else if (condition.kind === 'attribute' && !referencesInExpression(condition.value).some((reference) => {
          const step = reference.steps[0];
          return reference.root === 'var' && (step?.kind === 'attribute' && step.name === name
            || step?.kind === 'index' && step.expression.kind === 'literal' && step.expression.value === name);
        })) {
          diagnostics.push({ severity: 'error', summary: 'Invalid variable validation condition',
            detail: 'The condition must refer to var.' + name + '.', range: condition.range });
        }
      }
    }

    const attributes = new Map(block.body.items.flatMap((item) => item.kind === 'attribute' ? [[item.name, item.value] as const] : []));
    let type: TerraformType | undefined;
    const typeExpression = attributes.get('type');
    if (typeExpression) {
      try {
        if (typeExpression.kind === 'literal' && typeExpression.literalType === 'string' && !typeExpression.range.filename.endsWith('.json')) {
          throw new Error('Type constraints in native configuration use unquoted type keywords.');
        }
        type = parseTypeConstraint(typeExpression);
      } catch (error) {
        diagnostics.push({ severity: 'error', summary: 'Invalid variable type constraint', detail: message(error), range: typeExpression.range });
      }
    }

    const flags = new Map<string, boolean>();
    for (const flag of ['sensitive', 'ephemeral', 'const', 'nullable']) {
      const expression = attributes.get(flag);
      if (!expression) continue;
      try {
        flags.set(flag, staticBoolean(expression));
      } catch (error) {
        diagnostics.push({ severity: 'error', summary: 'Invalid variable ' + flag + ' setting', detail: message(error), range: expression.range });
      }
    }
    if (flags.get('const') && (flags.get('sensitive') || flags.get('ephemeral'))) {
      diagnostics.push({ severity: 'error', summary: 'Const variable cannot be sensitive or ephemeral', range: block.range });
    }

    const fallback = attributes.get('default');
    if (!fallback) continue;
    try {
      const value = evaluateExpression(fallback, { functionsDisabled: true });
      if (flags.get('nullable') === false && value.state === 'null') throw new Error('A null default value is not valid when nullable is false.');
      if (type) convertValueToType(value, type);
    } catch (error) {
      diagnostics.push({ severity: 'error', summary: 'Invalid default value for variable', detail: message(error), range: fallback.range });
    }
  }
  return diagnostics;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
