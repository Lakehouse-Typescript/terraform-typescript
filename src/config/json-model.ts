import type { Attribute, Block, Body, Expression, ObjectItem } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import { parseHclExpression } from '../hcl/parser.js';
import type { ParseResult } from '../hcl/parser.js';
import type { SourceRange } from '../hcl/source.js';
import type { JsonArray, JsonObject, JsonObjectProperty, JsonValue } from '../hcl/json.js';
import type { ProviderBlockSchema } from '../providers/schema-model.js';

const configurationTopLevelLabelCounts: Readonly<Record<string, number>> = {
  resource: 2,
  data: 2,
  ephemeral: 2,
  action: 2,
  module: 1,
  variable: 1,
  output: 1,
  provider: 1,
  check: 1,
};

const configurationUnlabelledTopLevel = new Set(['terraform', 'locals', 'moved', 'import', 'removed']);

const configurationNestedBlockLabels: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  resource: { lifecycle: 0, provisioner: 1, dynamic: 1, connection: 0 },
  action: { config: 0 },
  provider: { dynamic: 1 },
  dynamic: { content: 0 },
  content: { dynamic: 1 },
  removed: { lifecycle: 0, provisioner: 1, connection: 0 },
  data: { lifecycle: 0, dynamic: 1 },
  ephemeral: { lifecycle: 0, dynamic: 1 },
  terraform: { backend: 1, cloud: 0, required_providers: 0, provider_meta: 1 },
  variable: { validation: 0 },
  output: { precondition: 0 },
  lifecycle: { precondition: 0, postcondition: 0, action_trigger: 0 },
  provisioner: { connection: 0 },
  check: { assert: 0, data: 2 },
};

const testTopLevelLabelCounts: Readonly<Record<string, number>> = {
  ...configurationTopLevelLabelCounts,
  run: 1,
  mock_provider: 1,
};
const testUnlabelledTopLevel = new Set([
  ...configurationUnlabelledTopLevel,
  'test', 'variables', 'override_resource', 'override_data', 'override_module',
]);
const testNestedBlockLabels: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  ...configurationNestedBlockLabels,
  run: {
    assert: 0,
    variables: 0,
    plan_options: 0,
    module: 0,
    override_resource: 0,
    override_data: 0,
    override_module: 0,
    backend: 1,
  },
  mock_provider: { mock_resource: 1, mock_data: 1, override_resource: 0, override_data: 0 },
};

export interface JsonConfigurationParseResult extends ParseResult {}

export function decodeJsonConfiguration(value: JsonValue | undefined, filename: string): JsonConfigurationParseResult {
  return decodeJsonDocument(value, filename, false);
}

export function decodeJsonTestFile(value: JsonValue | undefined, filename: string): JsonConfigurationParseResult {
  return decodeJsonDocument(value, filename, true);
}

export function decodeJsonMockFile(value: JsonValue | undefined, filename: string): JsonConfigurationParseResult {
  return decodeJsonDocument(value, filename, true, false, true);
}

export function decodeJsonQueryFile(value: JsonValue | undefined, filename: string): JsonConfigurationParseResult {
  return decodeJsonDocument(value, filename, false, true);
}

export function decodeJsonStackConfiguration(value: JsonValue | undefined, filename: string): JsonConfigurationParseResult {
  return decodeJsonDocument(value, filename, false, false, false, true);
}

export function decodeProviderJsonBlocks(block: Block, schema: ProviderBlockSchema): Block {
  const diagnostics: Diagnostic[] = [];
  const decode = (current: Block, currentSchema: ProviderBlockSchema): Block => {
    const items: Array<Block | Attribute> = [];
    for (const item of current.body.items) {
      if (item.kind === 'attribute' && item.jsonValue) {
        const nested = currentSchema.nestedBlocks.get(item.name);
        if (nested || item.name === 'dynamic') {
          decodeNestedBlocks(item.name, item.jsonValue, nested?.mode === 'map' || item.name === 'dynamic' ? 1 : 0,
            item.range, items, diagnostics, configurationNestedBlockLabels);
          continue;
        }
      }
      items.push(item);
    }
    return { ...current, body: { ...current.body, items: items.map((item) => {
      if (item.kind !== 'block') return item;
      const nested = currentSchema.nestedBlocks.get(item.type);
      if (nested) return decode(item, nested.schema);
      const dynamic = item.type === 'dynamic' ? currentSchema.nestedBlocks.get(item.labels[0] ?? '') : undefined;
      if (!dynamic) return item;
      return { ...item, body: { ...item.body, items: item.body.items.map((child) =>
        child.kind === 'block' && child.type === 'content' ? decode(child, dynamic.schema) : child) } };
    }) } };
  };
  const result = decode(block, schema);
  if (diagnostics.length) throw new Error(diagnostics[0]!.summary);
  return result;
}

function decodeJsonDocument(
  value: JsonValue | undefined,
  filename: string,
  testFile: boolean,
  queryFile = false,
  mockFile = false,
  stackFile = false,
): JsonConfigurationParseResult {
  const topLevelLabelCounts: Readonly<Record<string, number>> = stackFile ? {
    component: 1, stack: 1, variable: 1, output: 1, provider: 2,
    deployment: 1, deployment_group: 1, deployment_auto_approve: 1, identity_token: 1,
  } : mockFile ? { mock_resource: 1, mock_data: 1 }
    : queryFile ? { list: 2, provider: 1, variable: 1 }
    : testFile ? testTopLevelLabelCounts : configurationTopLevelLabelCounts;
  const unlabelledTopLevel = stackFile ? new Set(['locals', 'required_providers', 'removed'])
    : mockFile ? new Set(['override_resource', 'override_data'])
    : queryFile ? new Set(['locals']) : testFile ? testUnlabelledTopLevel : configurationUnlabelledTopLevel;
  const nestedBlockLabels = stackFile ? { variable: { validation: 0 }, provider: { config: 0 },
    output: { precondition: 0 }, deployment_auto_approve: { check: 0 } }
    : queryFile ? { ...configurationNestedBlockLabels, list: { config: 0, dynamic: 1 } }
    : testFile ? testNestedBlockLabels : configurationNestedBlockLabels;
  const diagnostics: Diagnostic[] = [];
  if (!value || value.kind !== 'object') {
    return {
      body: { items: [], range: value?.range ?? emptyRange(filename) },
      diagnostics: [{ severity: 'error', summary: 'Terraform JSON configuration must have an object at the root.', ...(value ? { range: value.range } : {}) }],
    };
  }
  const items: Array<Block | Attribute> = [];
  for (const property of value.properties) {
    if (property.key === '//') continue;
    const count = topLevelLabelCounts[property.key];
    if (count !== undefined) {
      decodeLabelledTopLevel(property.key, property.value, count, property.range, items, diagnostics, nestedBlockLabels);
    } else if (unlabelledTopLevel.has(property.key)) {
      if (property.key === 'locals') {
        if (property.value.kind !== 'object') {
          diagnostics.push({ severity: 'error', summary: 'The locals value must be a JSON object.', range: property.value.range });
        } else {
          items.push({ kind: 'block', type: 'locals', labels: [], body: decodeBody(property.value, 'locals', diagnostics, nestedBlockLabels), range: property.range });
        }
      } else {
        const blocks = property.value.kind === 'array' ? property.value.items : [property.value];
        for (const blockValue of blocks) {
          if (blockValue.kind !== 'object') {
            diagnostics.push({ severity: 'error', summary: `The ${JSON.stringify(property.key)} block value must be a JSON object.`, range: blockValue.range });
            continue;
          }
          items.push({
            kind: 'block',
            type: property.key,
            labels: [],
            body: decodeBody(blockValue, property.key, diagnostics, nestedBlockLabels),
            range: blockValue.range,
          });
        }
      }
    } else {
      diagnostics.push({ severity: 'error', summary: `Unknown top-level block type ${JSON.stringify(property.key)}.`, range: property.range });
    }
  }
  return { body: { items, range: value.range }, diagnostics };
}

function decodeLabelledTopLevel(
  type: string,
  value: JsonValue,
  labelCount: number,
  range: SourceRange,
  output: Array<Block | Attribute>,
  diagnostics: Diagnostic[],
  nestedBlockLabels: Readonly<Record<string, Readonly<Record<string, number>>>>,
): void {
  if (type === 'provider' && labelCount === 1 && value.kind === 'object') {
    for (const property of value.properties) {
      if (property.key === '//') continue;
      const entries = property.value.kind === 'array' ? property.value.items : [property.value];
      for (const entry of entries) {
        if (entry.kind !== 'object') {
          diagnostics.push({ severity: 'error', summary: `Provider ${JSON.stringify(property.key)} block values must be JSON objects.`, range: entry.range });
          continue;
        }
        output.push({ kind: 'block', type, labels: [property.key], body: decodeBody(entry, type, diagnostics, nestedBlockLabels), range: entry.range });
      }
    }
    return;
  }
  if (type === 'provider' && value.kind === 'array') {
    for (const entry of value.items) {
      if (entry.kind !== 'object') {
        diagnostics.push({ severity: 'error', summary: 'Provider block entries must be JSON objects.', range: entry.range });
        continue;
      }
      const providerName = entry.properties.find((property) => property.key !== '//')?.key;
      if (!providerName) {
        diagnostics.push({ severity: 'error', summary: 'Provider block entries require a provider type label.', range: entry.range });
        continue;
      }
      const providerBody = entry.properties.find((property) => property.key === providerName)?.value;
      if (!providerBody || providerBody.kind !== 'object') {
        diagnostics.push({ severity: 'error', summary: `Provider ${JSON.stringify(providerName)} requires an object body.`, range: entry.range });
        continue;
      }
      output.push({ kind: 'block', type, labels: [providerName], body: decodeBody(providerBody, type, diagnostics, nestedBlockLabels), range: entry.range });
    }
    return;
  }
  const visit = (current: JsonValue, labels: string[], currentRange: SourceRange): void => {
    if (labels.length === labelCount) {
      if (current.kind !== 'object') {
        diagnostics.push({ severity: 'error', summary: `The body of ${type} ${labels.map((label) => JSON.stringify(label)).join(' ')} must be a JSON object.`, range: current.range });
        return;
      }
      const labelsForBody = type === 'resource' && labels[0] === 'terraform_data'
        ? { ...nestedBlockLabels, resource: { ...nestedBlockLabels.resource, store: 0 } } : nestedBlockLabels;
      output.push({ kind: 'block', type, labels, body: decodeBody(current, type, diagnostics, labelsForBody), range: currentRange });
      return;
    }
    if (current.kind !== 'object') {
      diagnostics.push({ severity: 'error', summary: `The JSON label map for ${JSON.stringify(type)} must be an object.`, range: current.range });
      return;
    }
    const seen = new Set<string>();
    for (const property of current.properties) {
      if (property.key === '//') continue;
      if (seen.has(property.key)) {
        diagnostics.push({ severity: 'error', summary: `The ${JSON.stringify(type)} label ${JSON.stringify(property.key)} is declared more than once.`, range: property.range });
      }
      seen.add(property.key);
      visit(property.value, [...labels, property.key], property.range ?? currentRange);
    }
  };
  visit(value, [], range);
}

function decodeBody(
  object: JsonObject,
  owner: string,
  diagnostics: Diagnostic[],
  nestedBlockLabels: Readonly<Record<string, Readonly<Record<string, number>>>>,
): Body {
  const items: Array<Block | Attribute> = [];
  const seenAttributes = new Set<string>();
  for (const property of object.properties) {
    if (property.key === '//') continue;
    const labelCount = nestedBlockLabels[owner]?.[property.key];
    if (labelCount !== undefined) {
      decodeNestedBlocks(property.key, property.value, labelCount, property.range, items, diagnostics, nestedBlockLabels);
      continue;
    }
    if (seenAttributes.has(property.key)) {
      diagnostics.push({ severity: 'error', summary: `The argument ${JSON.stringify(property.key)} is defined more than once.`, range: property.range });
    }
    seenAttributes.add(property.key);
    items.push({ kind: 'attribute', name: property.key, value: expressionForAttribute(owner, property.key, property.value, diagnostics), jsonValue: property.value, range: property.range });
  }
  return { items, range: object.range };
}

function decodeNestedBlocks(
  type: string,
  value: JsonValue,
  labelCount: number,
  range: SourceRange,
  output: Array<Block | Attribute>,
  diagnostics: Diagnostic[],
  nestedBlockLabels: Readonly<Record<string, Readonly<Record<string, number>>>>,
): void {
  const visit = (current: JsonValue, labels: string[], currentRange: SourceRange): void => {
    if (current.kind === 'array') {
      for (const item of current.items) visit(item, labels, item.range);
      return;
    }
    if (labels.length === labelCount) {
      if (current.kind !== 'object') {
        diagnostics.push({ severity: 'error', summary: `The body of nested ${JSON.stringify(type)} block must be a JSON object.`, range: current.range });
        return;
      }
      output.push({ kind: 'block', type, labels, body: decodeBody(current, type, diagnostics, nestedBlockLabels), range: currentRange });
      return;
    }
    if (current.kind !== 'object') {
      diagnostics.push({ severity: 'error', summary: `The JSON label map for nested ${JSON.stringify(type)} blocks must be an object or array.`, range: current.range });
      return;
    }
    for (const property of current.properties) {
      if (property.key === '//') continue;
      visit(property.value, [...labels, property.key], property.range ?? currentRange);
    }
  };
  visit(value, [], range);
}

function expressionForAttribute(owner: string, name: string, value: JsonValue, diagnostics: Diagnostic[]): Expression {
  if (owner === 'dynamic' && name === 'iterator') return keywordFromJson(value, diagnostics);
  if (owner === 'run' && name === 'command' || ['run', 'mock_provider', 'mock_resource', 'mock_data', 'override_resource', 'override_data', 'override_module'].includes(owner) && name === 'override_during'
    || owner === 'plan_options' && name === 'mode') {
    return keywordFromJson(value, diagnostics);
  }
  if (owner === 'variable' && ['default', 'type', 'description'].includes(name)) return expressionFromJson(value, true);
  if (owner === 'output' && name === 'description') return expressionFromJson(value, true);
  if (owner === 'mock_provider' && ['alias', 'source'].includes(name)) return expressionFromJson(value, true);
  if (['mock_resource', 'mock_data'].includes(owner) && name === 'defaults') return expressionFromJson(value, false);
  if (owner === 'assert' && ['condition', 'error_message'].includes(name)) return expressionFromJson(value, false);
  if (owner === 'run' && name === 'expect_failures') return referencesFromJson(value, diagnostics);
  if (['override_resource', 'override_data', 'override_module'].includes(owner) && name === 'target') return referenceFromJson(value, diagnostics);
  if (owner === 'plan_options' && ['replace', 'target'].includes(name)) return referencesFromJson(value, diagnostics);
  if (owner === 'terraform' || owner === 'backend' || owner === 'cloud'
    || owner === 'provider' && ['alias', 'version'].includes(name)
    || ['module', 'component', 'stack', 'removed'].includes(owner) && ['source', 'version'].includes(name)) return expressionFromJson(value, true);
  if (['resource', 'data', 'ephemeral', 'module', 'output'].includes(owner) && name === 'depends_on') {
    return referencesFromJson(value, diagnostics);
  }
  if (['resource', 'data', 'action', 'list'].includes(owner) && name === 'provider') return referenceFromJson(value, diagnostics);
  if (owner === 'action_trigger' && ['events', 'actions'].includes(name)) return referencesFromJson(value, diagnostics);
  if (owner === 'action_trigger' && name === 'on_failure') return keywordFromJson(value, diagnostics);
  if (owner === 'lifecycle' && name === 'ignore_changes') return referencesFromJson(value, diagnostics, true);
  if (owner === 'lifecycle' && name === 'replace_triggered_by') return referencesFromJson(value, diagnostics);
  return expressionFromJson(value, false);
}

function keywordFromJson(value: JsonValue, diagnostics: Diagnostic[]): Expression {
  if (value.kind !== 'string') {
    diagnostics.push({ severity: 'error', summary: 'This JSON argument must be a keyword string.', range: value.range });
    return expressionFromJson(value, true);
  }
  const parsed = parseHclExpression(value.value, value.range.filename);
  if (parsed.expression?.kind === 'variable' && parsed.diagnostics.length === 0) {
    return { ...parsed.expression, range: value.range };
  }
  diagnostics.push({ severity: 'error', summary: `Invalid keyword ${JSON.stringify(value.value)} in JSON configuration.`, range: value.range });
  return literal('string', value.value, value.range);
}

function expressionFromJson(value: JsonValue, literalStrings: boolean): Expression {
  switch (value.kind) {
    case 'string': return literal('string', literalStrings ? escapeTemplate(value.value) : value.value, value.range);
    case 'number': return literal('number', value.raw, value.range);
    case 'boolean': return literal('boolean', value.value, value.range);
    case 'null': return literal('null', null, value.range);
    case 'array': return {
      kind: 'tuple',
      items: value.items.map((item) => expressionFromJson(item, literalStrings)),
      range: value.range,
    };
    case 'object': {
      const items: ObjectItem[] = value.properties.map((property) => ({
        key: literal('string', escapeTemplate(property.key), property.range),
        value: expressionFromJson(property.value, literalStrings),
        range: property.range,
      }));
      return { kind: 'object', items, range: value.range };
    }
  }
}

function referencesFromJson(value: JsonValue, diagnostics: Diagnostic[], allowAll = false): Expression {
  if (value.kind === 'string' && allowAll && value.value === 'all') return literal('string', value.value, value.range);
  if (value.kind !== 'array') {
    diagnostics.push({ severity: 'error', summary: 'This JSON argument must be an array of references.', range: value.range });
    return expressionFromJson(value, true);
  }
  const items = value.items.map((item) => {
    if (item.kind !== 'string') {
      diagnostics.push({ severity: 'error', summary: 'References in this JSON array must be strings.', range: item.range });
      return expressionFromJson(item, true);
    }
    return parseReference(item.value, item.range, diagnostics);
  });
  return { kind: 'tuple', items, range: value.range };
}

function referenceFromJson(value: JsonValue, diagnostics: Diagnostic[]): Expression {
  if (value.kind !== 'string') {
    diagnostics.push({ severity: 'error', summary: 'The provider reference must be a string in JSON configuration.', range: value.range });
    return expressionFromJson(value, true);
  }
  return parseReference(value.value, value.range, diagnostics);
}

function parseReference(source: string, range: SourceRange, diagnostics: Diagnostic[]): Expression {
  const parsed = parseHclExpression(source, range.filename);
  if (parsed.expression && parsed.diagnostics.length === 0) return { ...parsed.expression, range };
  diagnostics.push({ severity: 'error', summary: `Invalid reference ${JSON.stringify(source)} in JSON configuration.`, range });
  return literal('string', source, range);
}

function literal(
  literalType: 'string' | 'number' | 'boolean' | 'null',
  value: string | boolean | null,
  range: SourceRange,
): Expression {
  return { kind: 'literal', literalType, value, range };
}

function escapeTemplate(source: string): string {
  return source.replace(/(?<!\$)\$\{/g, '$${');
}

function emptyRange(filename: string): SourceRange {
  const position = { line: 1, column: 1, offset: 0 };
  return { filename, start: position, end: position };
}
