import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { evaluateExpression } from '../runtime/evaluator.js';
import { terraformValueFromJson } from '../runtime/json-value.js';
import { stringValue, type TerraformValue } from '../runtime/value.js';
import { parseHclJson, type JsonValue } from '../hcl/json.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import { parseHcl, parseHclExpression } from '../hcl/parser.js';
import type { Expression } from '../hcl/ast.js';
import { parseTypeConstraint } from '../runtime/type-constraints.js';

const textualInputs = new WeakMap<TerraformValue, string>();

export async function loadAutomaticVariableValues(
  directory: string,
  options: { readonly includeEnvironment?: boolean } = {},
): Promise<Map<string, TerraformValue>> {
  const names = await readdir(directory);
  const autoFiles = names
    .filter((name) => name.endsWith('.auto.tfvars') || name.endsWith('.auto.tfvars.json'))
    .sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  const assignments = new Map<string, TerraformValue>();
  if (options.includeEnvironment !== false) {
    for (const [key, value] of Object.entries(process.env)) {
      if (!key.startsWith('TF_VAR_')) continue;
      assignments.set(key.slice('TF_VAR_'.length), parseEnvironmentValue(value ?? ''));
    }
  }
  for (const filename of ['terraform.tfvars', 'terraform.tfvars.json', ...autoFiles]) {
    if (!names.includes(filename)) continue;
    for (const [name, value] of await loadVariableFile(resolve(directory, filename))) assignments.set(name, value);
  }
  return assignments;
}

export async function loadVariableFile(filename: string): Promise<Map<string, TerraformValue>> {
  const source = await readFile(filename, 'utf8');
  if (filename.endsWith('.json')) {
    const parsed = parseHclJson(source, filename);
    if (parsed.diagnostics.length) throw new Error(parsed.diagnostics.map(formatDiagnostic).join('\n'));
    if (!parsed.value || parsed.value.kind !== 'object') throw new Error(`${filename}: variable definition JSON must have an object at the root.`);
    assertUniqueJsonProperties(parsed.value, filename);
    return new Map(parsed.value.properties.map((property) => [property.key, terraformValueFromJson(property.value)]));
  }

  const parsed = parseHcl(source, filename);
  if (parsed.diagnostics.length) throw new Error(parsed.diagnostics.map(formatDiagnostic).join('\n'));
  const result = new Map<string, TerraformValue>();
  for (const item of parsed.body.items) {
    if (item.kind !== 'attribute') throw new Error(`${filename}:${item.range.start.line}:${item.range.start.column}: variable definition files contain assignments only.`);
    try {
      result.set(item.name, evaluateExpression(item.value, { functionsDisabled: true }));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`${filename}:${item.range.start.line}:${item.range.start.column}: ${detail}`);
    }
  }
  return result;
}

export function parseVariableValue(source: string): TerraformValue {
  const value = stringValue(source);
  textualInputs.set(value, source);
  return value;
}

export function resolveVariableInput(value: TerraformValue, type: Expression | undefined, name: string): TerraformValue {
  const source = textualInputs.get(value);
  if (source === undefined) return value;
  const constraint = type ? parseTypeConstraint(type) : undefined;
  if (!constraint || ['string', 'number', 'bool'].includes(constraint.kind)) return stringValue(source);
  const parsed = parseHclExpression(source, '<value for var.' + name + '>');
  if (!parsed.expression || parsed.diagnostics.length > 0) {
    throw new Error(parsed.diagnostics.map(formatDiagnostic).join('\n') || 'Invalid variable value.');
  }
  return evaluateExpression(parsed.expression, { functionsDisabled: true });
}

function parseEnvironmentValue(source: string): TerraformValue {
  return parseVariableValue(source);
}

function assertUniqueJsonProperties(value: JsonValue, filename: string): void {
  if (value.kind === 'array') {
    for (const item of value.items) assertUniqueJsonProperties(item, filename);
    return;
  }
  if (value.kind !== 'object') return;
  const seen = new Set<string>();
  for (const property of value.properties) {
    if (seen.has(property.key)) {
      throw new Error(`${filename}:${property.range.start.line}:${property.range.start.column}: JSON property ${JSON.stringify(property.key)} is defined more than once.`);
    }
    seen.add(property.key);
    assertUniqueJsonProperties(property.value, filename);
  }
}
