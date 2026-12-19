import { readdir, readFile } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import type { Block, Body, BodyItem, Expression } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import { parseHclJson, type JsonValue } from '../hcl/json.js';
import { parseHcl } from '../hcl/parser.js';
import { referencesInExpression } from '../hcl/references.js';
import { decodeJsonTestFile } from '../config/json-model.js';
import { testModuleSource, testOverrideDuring, testParallel, testStateKey } from './test-run-values.js';
import { overrideTarget } from '../operations/test-overrides.js';
import { expectedTestFailures } from './test-expected-failures.js';

export interface TestFileValidationResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly sources: ReadonlyMap<string, string>;
}

export async function validateTestFiles(
  directory: string,
  testDirectory: string,
): Promise<TestFileValidationResult> {
  const absoluteRoot = resolve(directory);
  const testRoot = resolve(absoluteRoot, testDirectory);
  const diagnostics: Diagnostic[] = [];
  const sources = new Map<string, string>();
  const filenames = new Set<string>();

  for (const searchDirectory of new Set([absoluteRoot, testRoot])) {
    let entries;
    try {
      entries = await readdir(searchDirectory, { withFileTypes: true });
    } catch (error) {
      if (searchDirectory === testRoot && isMissingDirectory(error)) continue;
      diagnostics.push({
        severity: 'error',
        summary: 'Could not read Terraform test directory',
        detail: errorMessage(error),
      });
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !isTestFile(entry.name)) continue;
      filenames.add(resolve(searchDirectory, entry.name));
    }
  }

  for (const filename of [...filenames].sort((left, right) => left.localeCompare(right))) {
    let source: string;
    try {
      source = await readFile(filename, 'utf8');
    } catch (error) {
      diagnostics.push({ severity: 'error', summary: `Could not read Terraform test file ${relativeName(absoluteRoot, filename)}`, detail: errorMessage(error) });
      continue;
    }
    sources.set(filename, source);
    const relativeFilename = relativeName(absoluteRoot, filename);
    if (filename.endsWith('.tftest.json')) {
      const parsed = parseHclJson(source, relativeFilename);
      diagnostics.push(...parsed.diagnostics);
      if (parsed.value) {
        if (parsed.value.kind !== 'object') {
          diagnostics.push({ severity: 'error', summary: 'Terraform test JSON must have an object at the root.', range: parsed.value.range });
          continue;
        }
        diagnostics.push(...duplicateJsonDiagnostics(parsed.value));
        const decoded = decodeJsonTestFile(parsed.value, relativeFilename);
        diagnostics.push(...decoded.diagnostics);
        if (!decoded.diagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
          diagnostics.push(...validateTestBody(decoded.body));
        }
      }
      continue;
    }

    const parsed = parseHcl(source, relativeFilename);
    diagnostics.push(...parsed.diagnostics);
    if (parsed.diagnostics.some((diagnostic) => diagnostic.severity === 'error')) continue;
    diagnostics.push(...validateTestBody(parsed.body));
  }

  return { diagnostics, sources };
}

function validateTestBody(body: Body): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const allowedBlocks = new Set([
    'test', 'run', 'provider', 'mock_provider', 'variables',
    'override_resource', 'override_data', 'override_module',
  ]);
  const seenRuns = new Map<string, Block>();
  const seenProviders = new Map<string, Block>();
  const seenOverrides = new Map<string, Block>();
  let testBlock: Block | undefined;
  let variablesBlock: Block | undefined;

  for (const item of body.items) {
    if (item.kind === 'attribute') {
      diagnostics.push({
        severity: 'error',
        summary: `Attribute ${JSON.stringify(item.name)} is not expected at the top level of a Terraform test file.`,
        range: item.range,
      });
      continue;
    }
    if (!allowedBlocks.has(item.type)) {
      diagnostics.push({
        severity: 'error',
        summary: `Block type ${JSON.stringify(item.type)} is not supported in a Terraform test file.`,
        range: item.range,
      });
      continue;
    }

    if (item.type === 'test') {
      if (testBlock) diagnostics.push(duplicateBlock('test', item, testBlock));
      else testBlock = item;
      if (item.labels.length > 0) diagnostics.push({ severity: 'error', summary: 'The test block does not accept labels.', range: item.range });
      validateAttributes(item, new Set(['parallel']), diagnostics);
      validateTestParallel(item, diagnostics);
    } else if (item.type === 'run') {
      validateRunBlock(item, diagnostics);
      const name = item.labels[0];
      if (!name) {
        diagnostics.push({ severity: 'error', summary: 'Each run block requires a name label.', range: item.range });
      } else if (seenRuns.has(name)) {
        diagnostics.push(duplicateBlock(`run ${JSON.stringify(name)}`, item, seenRuns.get(name)!));
      } else {
        seenRuns.set(name, item);
      }
    } else if (item.type === 'variables') {
      if (variablesBlock) diagnostics.push(duplicateBlock('variables', item, variablesBlock));
      else variablesBlock = item;
      validateVariableValuesBlock(item, diagnostics);
    } else if (item.type === 'provider') {
      if (item.labels.length !== 1) diagnostics.push({
        severity: 'error',
        summary: 'A provider block requires exactly one provider name label.',
        range: item.range,
      });
      const alias = item.body.items.find((nested) => nested.kind === 'attribute' && nested.name === 'alias');
      let aliasName = '';
      if (alias) {
        if (alias.kind !== 'attribute' || alias.value.kind !== 'literal' || alias.value.literalType !== 'string') {
          diagnostics.push({ severity: 'error', summary: 'A test provider alias must be a string literal.', range: alias.range });
        } else {
          aliasName = String(alias.value.value);
        }
      }
      const key = `${item.labels[0] ?? ''}.${aliasName}`;
      const previous = seenProviders.get(key);
      if (previous) diagnostics.push(duplicateBlock(`provider ${JSON.stringify(key)}`, item, previous));
      else seenProviders.set(key, item);
    } else if (item.type === 'mock_provider') {
      validateMockProviderBlock(item, diagnostics);
    } else if (['override_resource', 'override_data', 'override_module'].includes(item.type)) {
      validateOverrideBlock(item, diagnostics, seenOverrides);
    }
  }

  return diagnostics;
}

export function validateMockProviderBlock(block: Block, diagnostics: Diagnostic[]): void {
  if (block.labels.length !== 1) diagnostics.push({
    severity: 'error',
    summary: 'A mock_provider block requires exactly one provider name label.',
    range: block.range,
  });
  validateAttributes(block, new Set(['alias', 'source', 'override_during']), diagnostics);
  validateMockOverrideDuring(block, diagnostics);
  const seen = new Map<string, Block>();
  const overrides = new Map<string, Block>();
  for (const item of block.body.items) {
    if (item.kind !== 'block') continue;
    if (item.type === 'override_resource' || item.type === 'override_data') {
      validateOverrideBlock(item, diagnostics, overrides);
      continue;
    }
    if (item.type !== 'mock_resource' && item.type !== 'mock_data') {
      diagnostics.push({ severity: 'error', summary: `Block type ${JSON.stringify(item.type)} is not expected in a mock_provider block.`, range: item.range });
      continue;
    }
    if (item.labels.length !== 1) diagnostics.push({
      severity: 'error',
      summary: `A ${item.type} block requires exactly one type label.`,
      range: item.range,
    });
    const key = `${item.type}:${item.labels[0] ?? ''}`;
    const previous = seen.get(key);
    if (previous) diagnostics.push(duplicateBlock(`${item.type} ${JSON.stringify(item.labels[0] ?? '')}`, item, previous));
    else seen.set(key, item);
    validateAttributes(item, new Set(['defaults', 'override_during']), diagnostics);
    validateMockOverrideDuring(item, diagnostics);
    for (const nested of item.body.items) {
      if (nested.kind === 'block') diagnostics.push({
        severity: 'error',
        summary: `A ${item.type} block cannot contain nested blocks.`,
        range: nested.range,
      });
    }
  }
}

function validateMockOverrideDuring(block: Block, diagnostics: Diagnostic[]): void {
  const attribute = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'override_during');
  if (attribute?.kind !== 'attribute') return;
  const keyword = bareKeyword(attribute.value);
  if (keyword !== 'plan' && keyword !== 'apply') diagnostics.push({
    severity: 'error',
    summary: 'Invalid override_during value',
    detail: 'The value must be the unquoted keyword plan or apply.',
    range: attribute.value.range,
  });
}

function validateRunBlock(block: Block, diagnostics: Diagnostic[]): void {
  validateAttributes(block, new Set(['command', 'providers', 'expect_failures', 'state_key', 'parallel', 'skip_cleanup']), diagnostics);
  const skipCleanup = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'skip_cleanup');
  if (skipCleanup?.kind === 'attribute') diagnostics.push({
    severity: 'error',
    summary: 'Invalid attribute',
    detail: 'The skip_cleanup attribute is only available in experimental builds of Terraform.',
    range: skipCleanup.range,
  });
  validateTestParallel(block, diagnostics);
  const expected = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'expect_failures');
  if (expected?.kind === 'attribute') {
    try { expectedTestFailures(expected.value); }
    catch (error) {
      diagnostics.push({ severity: 'error', summary: 'Invalid expect_failures value', detail: errorMessage(error), range: expected.value.range });
    }
  }
  const stateKey = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'state_key');
  if (stateKey?.kind === 'attribute') {
    try {
      testStateKey(stateKey.value);
    } catch (error) {
      diagnostics.push({ severity: 'error', summary: 'Invalid state_key', detail: errorMessage(error), range: stateKey.value.range });
    }
  }
  const providers = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'providers');
  if (providers?.kind === 'attribute') validateRunProviderMappings(providers.value, diagnostics);
  const command = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'command');
  if (command?.kind === 'attribute') {
    const keyword = bareKeyword(command.value);
    if (keyword !== 'plan' && keyword !== 'apply') {
      diagnostics.push({
        severity: 'error',
        summary: 'Invalid run command',
        detail: 'The command argument must be the unquoted keyword plan or apply.',
        range: command.value.range,
      });
    }
  }

  const seenBlocks = new Map<string, Block>();
  const seenOverrides = new Map<string, Block>();
  for (const item of block.body.items) {
    if (item.kind !== 'block') continue;
    if (!['assert', 'variables', 'plan_options', 'module', 'override_resource', 'override_data', 'override_module', 'backend'].includes(item.type)) {
      diagnostics.push({ severity: 'error', summary: `Block type ${JSON.stringify(item.type)} is not expected in a run block.`, range: item.range });
      continue;
    }
    if (item.type === 'backend') {
      diagnostics.push({
        severity: 'error',
        summary: 'Invalid block',
        detail: 'The backend block is only available within run blocks in experimental builds of Terraform.',
        range: item.range,
      });
      continue;
    }
    if (['variables', 'plan_options', 'module'].includes(item.type)) {
      const previous = seenBlocks.get(item.type);
      if (previous) diagnostics.push(duplicateBlock(item.type, item, previous));
      else seenBlocks.set(item.type, item);
    }
    if (item.type === 'assert') validateAssertBlock(item, diagnostics);
    else if (item.type === 'variables') validateVariableValuesBlock(item, diagnostics);
    else if (item.type === 'plan_options') validatePlanOptionsBlock(item, diagnostics);
    else if (item.type === 'module') {
      validateAttributes(item, new Set(['source', 'version']), diagnostics);
      if (item.labels.length || item.body.items.some((entry) => entry.kind === 'block')) {
        diagnostics.push({ severity: 'error', summary: 'A test module block accepts source and version arguments only.', range: item.range });
      }
      try { testModuleSource(item); }
      catch (error) { diagnostics.push({ severity: 'error', summary: 'Invalid test module source', detail: errorMessage(error), range: item.range }); }
    }
    else if (['override_resource', 'override_data', 'override_module'].includes(item.type)) {
      validateOverrideBlock(item, diagnostics, seenOverrides);
    }
  }
}

function validateOverrideBlock(block: Block, diagnostics: Diagnostic[], seen: Map<string, Block>): void {
  const kind = block.type === 'override_resource' ? 'resource' : block.type === 'override_data' ? 'data' : 'module';
  if (block.labels.length) diagnostics.push({ severity: 'error', summary: `${block.type} does not accept labels.`, range: block.range });
  validateAttributes(block, new Set(['target', 'override_during', kind === 'module' ? 'outputs' : 'values']), diagnostics);
  for (const item of block.body.items) {
    if (item.kind === 'block') diagnostics.push({ severity: 'error', summary: `${block.type} cannot contain nested blocks.`, range: item.range });
  }
  const target = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'target');
  if (target?.kind !== 'attribute') {
    diagnostics.push({ severity: 'error', summary: `${block.type} requires a target.`, range: block.range });
  } else {
    try {
      const parsed = overrideTarget(target.value);
      if (parsed.target.mode !== kind) throw new Error(`${block.type} cannot target ${JSON.stringify(parsed.address)}.`);
      const previous = seen.get(parsed.address);
      if (previous) diagnostics.push(duplicateBlock(`${block.type} ${parsed.address}`, block, previous));
      else seen.set(parsed.address, block);
    } catch (error) {
      diagnostics.push({ severity: 'error', summary: 'Invalid override target', detail: errorMessage(error), range: target.value.range });
    }
  }
  const during = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'override_during');
  if (during?.kind === 'attribute') {
    try { testOverrideDuring(during.value); }
    catch (error) {
      diagnostics.push({ severity: 'error', summary: 'Invalid override_during', detail: errorMessage(error), range: during.value.range });
    }
  }
}

function validateTestParallel(block: Block, diagnostics: Diagnostic[]): void {
  const parallel = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'parallel');
  if (parallel?.kind !== 'attribute') return;
  try {
    testParallel(parallel.value);
  } catch (error) {
    diagnostics.push({ severity: 'error', summary: 'Invalid parallel value', detail: errorMessage(error), range: parallel.value.range });
  }
}

function validatePlanOptionsBlock(block: Block, diagnostics: Diagnostic[]): void {
  validateAttributes(block, new Set(['mode', 'refresh', 'replace', 'target']), diagnostics);
  const mode = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'mode');
  if (mode?.kind === 'attribute') {
    const keyword = bareKeyword(mode.value);
    if (keyword !== 'normal' && keyword !== 'refresh-only') diagnostics.push({
      severity: 'error',
      summary: 'Invalid plan mode',
      detail: 'The mode argument must be the unquoted keyword normal or refresh-only.',
      range: mode.value.range,
    });
  }
  const replace = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'replace');
  if (replace?.kind === 'attribute' && replace.value.kind !== 'tuple') diagnostics.push({
    severity: 'error',
    summary: 'The replace argument must be a list of resource addresses.',
    range: replace.value.range,
  });
  const target = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'target');
  if (target?.kind === 'attribute' && target.value.kind !== 'tuple') diagnostics.push({
    severity: 'error', summary: 'The target argument must be a list of resource or module addresses.', range: target.value.range,
  });
}

function validateRunProviderMappings(expression: Expression, diagnostics: Diagnostic[]): void {
  if (expression.kind !== 'object') {
    diagnostics.push({ severity: 'error', summary: 'The providers argument must be an object of provider references.', range: expression.range });
    return;
  }
  const seen = new Map<string, Expression>();
  for (const item of expression.items) {
    const configuration = providerConfigurationReference(item.key);
    const testConfiguration = providerConfigurationReference(item.value);
    if (!configuration) diagnostics.push({
      severity: 'error',
      summary: 'A run provider mapping key must be a provider configuration reference.',
      range: item.key.range,
    });
    if (!testConfiguration) diagnostics.push({
      severity: 'error',
      summary: 'A run provider mapping value must be a provider configuration reference.',
      range: item.value.range,
    });
    if (!configuration) continue;
    const previous = seen.get(configuration);
    if (previous) diagnostics.push({
      severity: 'error',
      summary: `Provider configuration ${JSON.stringify(configuration)} is mapped more than once.`,
      range: item.key.range,
    });
    else seen.set(configuration, item.key);
  }
}

function providerConfigurationReference(expression: Expression): string | undefined {
  if (expression.kind === 'variable') return expression.name;
  if (expression.kind === 'traversal') {
    if (expression.steps.length > 1 || expression.steps.some((step) => step.kind !== 'attribute')) return undefined;
    const alias = expression.steps[0];
    return `${expression.root}${alias?.kind === 'attribute' ? `.${alias.name}` : ''}`;
  }
  if (expression.kind === 'literal' && expression.literalType === 'string') {
    const value = String(expression.value);
    const parts = value.split('.');
    if (parts.length < 1 || parts.length > 2 || parts.some((part) => !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(part))) return undefined;
    return value;
  }
  return undefined;
}

function validateAssertBlock(block: Block, diagnostics: Diagnostic[]): void {
  if (block.labels.length > 0) diagnostics.push({ severity: 'error', summary: 'An assert block does not accept labels.', range: block.range });
  validateAttributes(block, new Set(['condition', 'error_message']), diagnostics);
  const condition = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'condition');
  if (condition?.kind === 'attribute' && referencesInExpression(condition.value, true).length === 0) diagnostics.push({
    severity: 'error',
    summary: 'Invalid assert expression',
    detail: 'The condition expression must refer to at least one object from elsewhere in the configuration, or else its result would not be checking anything.',
    range: condition.value.range,
  });
  for (const name of ['condition', 'error_message']) {
    if (!block.body.items.some((item) => item.kind === 'attribute' && item.name === name)) {
      diagnostics.push({ severity: 'error', summary: `An assert block requires a ${JSON.stringify(name)} argument.`, range: block.range });
    }
  }
  for (const item of block.body.items) {
    if (item.kind === 'block') diagnostics.push({ severity: 'error', summary: 'An assert block cannot contain nested blocks.', range: item.range });
  }
}

function validateVariableValuesBlock(block: Block, diagnostics: Diagnostic[]): void {
  if (block.labels.length > 0) diagnostics.push({ severity: 'error', summary: 'A variables block does not accept labels.', range: block.range });
  for (const item of block.body.items) {
    if (item.kind === 'block') diagnostics.push({ severity: 'error', summary: 'A variables block contains variable assignments only.', range: item.range });
  }
}

function validateAttributes(block: Block, allowed: ReadonlySet<string>, diagnostics: Diagnostic[]): void {
  for (const item of block.body.items) {
    if (item.kind === 'attribute' && !allowed.has(item.name)) {
      diagnostics.push({
        severity: 'error',
        summary: `Argument ${JSON.stringify(item.name)} is not expected in ${JSON.stringify(block.type)} block.`,
        range: item.range,
      });
    }
  }
}

function duplicateBlock(name: string, duplicate: Block, original: Block): Diagnostic {
  return {
    severity: 'error',
    summary: `Duplicate ${JSON.stringify(name)} block.`,
    detail: `The earlier block is at ${original.range.filename}:${original.range.start.line}:${original.range.start.column}.`,
    range: duplicate.range,
  };
}

function bareKeyword(expression: Expression): string | undefined {
  return expression.kind === 'variable' ? expression.name : undefined;
}

function duplicateJsonDiagnostics(value: JsonValue): Diagnostic[] {
  if (value.kind === 'array') return value.items.flatMap(duplicateJsonDiagnostics);
  if (value.kind !== 'object') return [];
  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  for (const property of value.properties) {
    if (seen.has(property.key)) {
      diagnostics.push({
        severity: 'error',
        summary: `JSON property ${JSON.stringify(property.key)} is defined more than once.`,
        range: property.range,
      });
    } else {
      seen.add(property.key);
    }
    diagnostics.push(...duplicateJsonDiagnostics(property.value));
  }
  return diagnostics;
}

function isTestFile(filename: string): boolean {
  return filename.endsWith('.tftest.hcl') || filename.endsWith('.tftest.json');
}

function relativeName(root: string, filename: string): string {
  return relative(root, filename).split(sep).join('/') || filename;
}

function isMissingDirectory(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
