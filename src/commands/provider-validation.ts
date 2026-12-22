import { resolve } from 'node:path';
import type { Block, BodyItem } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import type { SourceRange } from '../hcl/source.js';
import { dynamicBlockIterator } from '../hcl/references.js';
import type { ConfigurationFile, ConfigurationLoadResult } from '../config/loader.js';
import { configurationItems, makeModuleScope, resolveLocalsAvailable } from '../modules/outputs.js';
import { loadInstalledModuleTree, type ModuleInstallationResult, type ModuleNode } from '../modules/installer.js';
import { collectLocals, validateTerraformDataBlock } from '../operations/planning.js';
import { applyIgnoreChanges } from '../operations/ignore-changes.js';
import { lifecycleConditions, outputPreconditions } from '../operations/conditions.js';
import {
  collectProviderRequirements,
  findVerifiedInstalledProvider,
  readLockedProviderVersions,
  type ProviderRequirement,
} from '../providers/schema.js';
import {
  parseProviderProtocolSchema,
  type ProviderProtocolSchema,
} from '../providers/schema-model.js';
import {
  prepareProviderConfiguration,
  startProviderPlugin,
  validateProviderDataConfiguration,
  validateProviderActionConfiguration,
  validateProviderEphemeralConfiguration,
  validateProviderResourceConfiguration,
  type ProviderPluginConnection,
} from '../providers/process.js';
import { encodeDynamicValue } from '../providers/dynamic-value.js';
import { evaluateExpression, EvaluationError } from '../runtime/evaluator.js';
import { expressionUsesProviderFunctions, withProviderFunctionRuntime, withProviderFunctionScope } from '../runtime/provider-functions.js';
import {
  dynamicType,
  nullValue,
  numberType,
  objectValue,
  stringType,
  unknownValue,
  type TerraformValue,
} from '../runtime/value.js';
import { evaluateProviderBlock } from '../providers/configuration.js';
import { REMOTE_STATE_SCHEMA } from '../operations/remote-state.js';
import { actionConfiguration, validateActionReferences } from '../operations/action-triggers.js';
import { PlanningError } from '../operations/planning-error.js';
import { validateListArguments, validateListBlock } from '../operations/query.js';

export interface ProviderValidationOptions {
  readonly includeSource?: boolean;
  readonly variables?: ReadonlyMap<string, TerraformValue>;
  readonly moduleTree?: ModuleInstallationResult;
  readonly skipImplicitProviderConfigurations?: boolean;
}

export interface ProviderValidationResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly sources: ReadonlyMap<string, string>;
}

interface ProviderRuntime {
  readonly connection: ProviderPluginConnection;
  readonly schema: ProviderProtocolSchema;
}

interface ProviderSelection {
  readonly localName: string;
  readonly alias?: string;
  readonly source: string;
  readonly block: Block;
}

export async function validateInstalledProviderConfiguration(
  rootConfiguration: ConfigurationLoadResult,
  directory: string,
  options: ProviderValidationOptions = {},
): Promise<ProviderValidationResult> {
  return withProviderFunctionRuntime(() => validateInstalledProviderConfigurationInRuntime(rootConfiguration, directory, options));
}

async function validateInstalledProviderConfigurationInRuntime(
  rootConfiguration: ConfigurationLoadResult,
  directory: string,
  options: ProviderValidationOptions,
): Promise<ProviderValidationResult> {
  const diagnostics: Diagnostic[] = [];
  let installation;
  try {
    installation = options.moduleTree ?? await loadInstalledModuleTree(rootConfiguration, {
      directory,
      variables: options.variables ?? new Map(),
      ...(options.includeSource ? { includeSource: true } : {}),
    });
  } catch (error) {
    return {
      diagnostics: [{ severity: 'error', summary: errorMessage(error) }],
      sources: sourceMap([rootConfiguration]),
    };
  }

  const configurations = installation.configurations;
  const sources = sourceMap(configurations);
  let lockedVersions: ReadonlyMap<string, string>;
  try {
    lockedVersions = await readLockedProviderVersions(directory);
  } catch (error) {
    return {
      diagnostics: [{ severity: 'error', summary: 'Could not read provider selections', detail: errorMessage(error) }],
      sources,
    };
  }

  const connections: ProviderPluginConnection[] = [];
  const runtimes = new Map<string, ProviderRuntime | undefined>();
  const runtimeFor = async (source: string): Promise<ProviderRuntime | undefined> => {
    if (runtimes.has(source)) return runtimes.get(source);
    try {
      const installed = await findVerifiedInstalledProvider(directory, source, lockedVersions.get(source));
      if (!installed) throw new Error(`Provider ${JSON.stringify(source)} has no installed executable for this platform. Run terraform init to install it.`);
      const connection = await startProviderPlugin(installed.executable);
      connections.push(connection);
      const response = await connection.getProviderSchema();
      const schemaDiagnostics = providerDiagnostics(response.diagnostics, source);
      diagnostics.push(...schemaDiagnostics);
      if (schemaDiagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
        runtimes.set(source, undefined);
        return undefined;
      }
      const schema = parseProviderProtocolSchema(response);
      const runtime = { connection, schema };
      runtimes.set(source, runtime);
      return runtime;
    } catch (error) {
      diagnostics.push({
        severity: 'error',
        summary: `Could not load provider ${JSON.stringify(source)}`,
        detail: errorMessage(error),
      });
      runtimes.set(source, undefined);
      return undefined;
    }
  };

  try {
    for (const module of moduleNodes(installation.root)) {
      await withProviderFunctionScope(module.configuration, directory, async () => {
        const items = configurationItems(module);
        try {
          validateActionReferences(items.filter((item): item is Block => item.kind === 'block'));
        } catch (error) {
          const source = error instanceof PlanningError ? error.source : undefined;
          diagnostics.push({ severity: 'error', summary: errorMessage(error),
            ...(source ? { range: absoluteRange(source.range, module) } : {}) });
        }
        for (const block of items.filter((item): item is Block => item.kind === 'block'
          && ['resource', 'data', 'ephemeral', 'output'].includes(item.type))) {
          try {
            if (block.type === 'output') outputPreconditions(block);
            else lifecycleConditions(block);
          } catch (error) {
            diagnostics.push(diagnosticForBlock(errorMessage(error), block, module));
          }
        }
        const requirements = collectProviderRequirements(module.configuration);
        const requirementsByName = new Map(requirements.map((requirement) => [requirement.localName, requirement]));
        let scope: Record<string, TerraformValue>;
        try {
          scope = validationScope(directory, module, items);
        } catch (error) {
          diagnostics.push({
            severity: 'error', summary: 'Invalid local value', detail: errorMessage(error),
            ...(error instanceof EvaluationError && error.range ? { range: absoluteRange(error.range, module) } : {}),
          });
          return;
        }
        validateProviderFunctionExpressions(items, {
          ...scope,
          each: objectValue(new Map([['key', unknownValue()], ['value', unknownValue()]])),
          count: objectValue(new Map([['index', unknownValue(numberType)]])),
          self: unknownValue(),
        }, module, diagnostics);
        const explicitProviderConfigurations = new Set<string>();

        for (const block of items.filter((item): item is Block => item.kind === 'block' && item.type === 'provider')) {
          const localName = block.labels[0];
          if (!localName) {
            diagnostics.push(diagnosticForBlock('Provider configuration requires a provider type label.', block, module));
            continue;
          }
          let alias: string | undefined;
          try {
            alias = providerBlockAlias(block);
          } catch (error) {
            diagnostics.push(diagnosticForBlock(errorMessage(error), block, module));
            continue;
          }
          const key = providerKey(localName, alias);
          explicitProviderConfigurations.add(key);
          const source = providerSource(localName, requirementsByName);
          const runtime = await runtimeFor(source);
          if (runtime) await validateProviderBlock(runtime, block, scope, source, module, diagnostics);
        }

        const usedConfigurations = new Map<string, ProviderSelection>();
        const checkData = items.flatMap((item) => item.kind === 'block' && item.type === 'check'
          ? item.body.items.filter((nested): nested is Block => nested.kind === 'block' && nested.type === 'data') : []);
        for (const block of [...items.filter(isProviderOperationBlock), ...checkData]) {
          const typeName = block.labels[0];
          const name = block.labels[1];
          if (!typeName || !name) {
            diagnostics.push(diagnosticForBlock(`${block.type} block requires a type and name label.`, block, module));
            continue;
          }
          if (block.type === 'list') {
            try {
              validateListBlock(block);
              validateListArguments(block, scope);
            } catch (error) {
              diagnostics.push(diagnosticForBlock(errorMessage(error), block, module));
              continue;
            }
          }
          if (block.type === 'resource' && typeName === 'terraform_data') {
            try {
              validateTerraformDataBlock(block);
            } catch (error) {
              diagnostics.push(diagnosticForBlock(errorMessage(error), block, module));
            }
            continue;
          }
          if (block.type === 'data' && typeName === 'terraform_remote_state') {
            try {
              evaluateProviderBlock(block, REMOTE_STATE_SCHEMA, scope, { role: 'data' });
            } catch (error) {
              diagnostics.push(diagnosticForBlock(errorMessage(error), block, module));
            }
            continue;
          }

          let selection: ProviderSelection;
          try {
            selection = selectValidationProvider(block, typeName, requirements);
          } catch (error) {
            diagnostics.push(diagnosticForBlock(errorMessage(error), block, module));
            continue;
          }
          usedConfigurations.set(providerKey(selection.localName, selection.alias), selection);
          const runtime = await runtimeFor(selection.source);
          if (runtime) await validateProviderOperation(runtime, block, typeName, scope, selection.source, module, diagnostics);
        }

        for (const [key, selection] of usedConfigurations) {
          if (explicitProviderConfigurations.has(key)) continue;
          if (selection.alias) {
            if (module.address === '') {
              diagnostics.push(diagnosticForBlock(
                `Provider configuration ${JSON.stringify(`${selection.localName}.${selection.alias}`)} is not declared.`,
                selection.block,
                module,
              ));
            }
            continue;
          }
          if (module.address !== '') continue;
          if (options.skipImplicitProviderConfigurations) continue;
          const runtime = await runtimeFor(selection.source);
          if (runtime) await validateProviderBlock(runtime, undefined, scope, selection.source, module, diagnostics);
        }
      });
    }
  } finally {
    await Promise.all(connections.map((connection) => connection.close()));
  }

  return { diagnostics, sources };
}

function validateProviderFunctionExpressions(
  items: readonly BodyItem[],
  scope: Readonly<Record<string, TerraformValue>>,
  module: ModuleNode,
  diagnostics: Diagnostic[],
): void {
  for (const item of items) {
    if (item.kind === 'block') {
      const iterator = item.type === 'dynamic' ? dynamicBlockIterator(item) : undefined;
      validateProviderFunctionExpressions(item.body.items, iterator ? { ...scope, [iterator]: unknownValue() } : scope, module, diagnostics);
    } else if (expressionUsesProviderFunctions(item.value)) {
      try {
        evaluateExpression(item.value, { scope });
      } catch (error) {
        diagnostics.push({
          severity: 'error', summary: 'Invalid provider function call', detail: errorMessage(error),
          range: absoluteRange(error instanceof EvaluationError && error.range ? error.range : item.range, module),
        });
      }
    }
  }
}

async function validateProviderBlock(
  runtime: ProviderRuntime,
  block: Block | undefined,
  scope: Readonly<Record<string, TerraformValue>>,
  source: string,
  module: ModuleNode,
  diagnostics: Diagnostic[],
): Promise<void> {
  try {
    const config = evaluateProviderBlock(block, runtime.schema.provider, scope, { role: 'provider' });
    const response = await prepareProviderConfiguration(
      runtime.connection,
      encodeDynamicValue(config, runtime.schema.provider.valueType),
    );
    diagnostics.push(...providerDiagnostics(response.diagnostics, source, block, module));
  } catch (error) {
    diagnostics.push({
      severity: 'error',
      summary: 'Provider configuration validation failed',
      detail: errorMessage(error),
      ...(block ? { range: absoluteRange(block.range, module) } : {}),
    });
  }
}

async function validateProviderOperation(
  runtime: ProviderRuntime,
  block: Block,
  typeName: string,
  scope: Readonly<Record<string, TerraformValue>>,
  source: string,
  module: ModuleNode,
  diagnostics: Diagnostic[],
): Promise<void> {
  const schema = block.type === 'resource'
    ? runtime.schema.resources.get(typeName)
    : block.type === 'data'
      ? runtime.schema.dataSources.get(typeName)
      : block.type === 'action' ? runtime.schema.actions.get(typeName)
        : block.type === 'list' ? runtime.schema.listResources.get(typeName) : runtime.schema.ephemeralResources.get(typeName);
  if (!schema) {
    const kind = block.type === 'resource' ? 'resource' : block.type === 'data' ? 'data source'
      : block.type === 'action' ? 'action' : block.type === 'list' ? 'list resource' : 'ephemeral resource';
    diagnostics.push(diagnosticForBlock(
      `Provider ${JSON.stringify(source)} does not define ${kind} ${JSON.stringify(typeName)}.`,
      block,
      module,
    ));
    return;
  }

  try {
    const configBlock = block.type === 'resource' ? withoutLifecycleBlock(block) : block.type === 'action' ? actionConfiguration(block)
      : block.type === 'list' ? block.body.items.find((item): item is Block => item.kind === 'block' && item.type === 'config') : block;
    if (block.type === 'resource') applyIgnoreChanges(block, nullValue(), nullValue(), schema);
    const role = block.type === 'resource' ? 'resource' : block.type === 'data' ? 'data'
      : block.type === 'action' ? 'action' : block.type === 'list' ? 'list' : 'ephemeral';
    const config = evaluateProviderBlock(configBlock, schema, scope, { role });
    const configWire = encodeDynamicValue(config, schema.valueType);
    const response = block.type === 'resource'
      ? await validateProviderResourceConfiguration(runtime.connection, typeName, configWire)
      : block.type === 'data'
        ? await validateProviderDataConfiguration(runtime.connection, typeName, configWire)
        : block.type === 'action' ? await validateProviderActionConfiguration(runtime.connection, typeName, configWire)
          : block.type === 'list' ? await runtime.connection.call('validateListResourceConfig', { type_name: typeName, config: configWire })
            : await validateProviderEphemeralConfiguration(runtime.connection, typeName, configWire);
    diagnostics.push(...providerDiagnostics(response.diagnostics, source, block, module));
  } catch (error) {
    diagnostics.push(diagnosticForBlock(errorMessage(error), block, module));
  }
}

function validationScope(
  rootDirectory: string,
  module: ModuleNode,
  items: readonly BodyItem[],
): Record<string, TerraformValue> {
  const variables = new Map<string, TerraformValue>();
  const modules = new Map<string, TerraformValue>();
  const resourcesByType = new Map<string, Map<string, TerraformValue>>();
  const dataByType = new Map<string, Map<string, TerraformValue>>();
  const ephemeralByType = new Map<string, Map<string, TerraformValue>>();
  const listsByType = new Map<string, Map<string, TerraformValue>>();
  const resourceTypes = new Set<string>();

  for (const item of items) {
    if (item.kind !== 'block') continue;
    const name = item.labels[0];
    if (item.type === 'variable' && name) variables.set(name, unknownValue(dynamicType));
    if (item.type === 'module' && name) modules.set(name, unknownValue(dynamicType));
    if (item.type === 'check') {
      for (const nested of item.body.items) {
        if (nested.kind === 'block' && nested.type === 'data' && nested.labels[0] && nested.labels[1]) {
          addUnknownByType(dataByType, nested.labels[0], nested.labels[1]);
        }
      }
    }
    if (!name || !item.labels[1]) continue;
    if (item.type === 'resource') {
      addUnknownByType(resourcesByType, name, item.labels[1]!);
      resourceTypes.add(name);
    } else if (item.type === 'data') {
      addUnknownByType(dataByType, name, item.labels[1]!);
    } else if (item.type === 'ephemeral') {
      addUnknownByType(ephemeralByType, name, item.labels[1]!);
    } else if (item.type === 'list') {
      addUnknownByType(listsByType, name, item.labels[1]!);
    }
  }

  const scope = makeModuleScope(rootDirectory, module.directory, 'default', variables, new Map(), modules);
  for (const [typeName, values] of resourcesByType) scope[typeName] = objectValue(values);
  scope.data = objectValue(new Map([...dataByType].map(([typeName, values]) => [typeName, objectValue(values)])));
  scope.ephemeral = objectValue(new Map([...ephemeralByType].map(([typeName, values]) => [typeName, objectValue(values)])));
  scope.list = objectValue(new Map([...listsByType].map(([typeName, values]) => [typeName, objectValue(values)])));
  scope.count = objectValue(new Map([['index', unknownValue(numberType)]]));
  scope.each = objectValue(new Map([
    ['key', unknownValue(stringType)],
    ['value', unknownValue(dynamicType)],
  ]));
  scope.caller = unknownValue(dynamicType);
  const locals = resolveLocalsAvailable(collectLocals(items), scope, new Map(), resourceTypes);
  scope.local = objectValue(locals);
  scope.terraform = objectValue(new Map([['workspace', unknownValue(stringType)]]));
  return scope;
}

function addUnknownByType(
  valuesByType: Map<string, Map<string, TerraformValue>>,
  typeName: string,
  name: string,
): void {
  const values = valuesByType.get(typeName) ?? new Map<string, TerraformValue>();
  values.set(name, unknownValue(dynamicType));
  valuesByType.set(typeName, values);
}

function selectValidationProvider(
  block: Block,
  typeName: string,
  requirements: readonly ProviderRequirement[],
): ProviderSelection {
  const explicit = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'provider');
  let localName: string;
  let alias: string | undefined;
  if (explicit?.kind === 'attribute') {
    const reference = explicit.value;
    if (reference.kind === 'variable') localName = reference.name;
    else if (reference.kind === 'traversal' && reference.steps.length === 1 && reference.steps[0]?.kind === 'attribute') {
      localName = reference.root;
      alias = reference.steps[0].name;
    } else throw new Error(`The provider selection for ${typeName} must be a provider reference.`);
  } else {
    const prefix = typeName.split('_', 1)[0]!;
    const matching = requirements.filter((requirement) =>
      requirement.localName === prefix || requirement.source.split('/').at(-1) === prefix);
    if (matching.length > 1) throw new Error(`Resource ${typeName} matches more than one provider source.`);
    localName = matching[0]?.localName ?? prefix;
  }
  const requirement = requirements.find((item) => item.localName === localName);
  const source = requirement?.source ?? `registry.terraform.io/hashicorp/${localName}`;
  return { localName, ...(alias ? { alias } : {}), source, block };
}

function providerSource(
  localName: string,
  requirements: ReadonlyMap<string, ProviderRequirement>,
): string {
  return requirements.get(localName)?.source ?? `registry.terraform.io/hashicorp/${localName}`;
}

function providerBlockAlias(block: Block): string | undefined {
  const alias = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'alias');
  if (!alias) return undefined;
  if (alias.kind !== 'attribute' || alias.value.kind !== 'literal' || alias.value.literalType !== 'string') {
    throw new Error('Provider alias must be a string literal.');
  }
  return String(alias.value.value);
}

function providerKey(localName: string, alias: string | undefined): string {
  return `${localName}.${alias ?? ''}`;
}

function isProviderOperationBlock(item: BodyItem): item is Block {
  return item.kind === 'block' && ['resource', 'data', 'ephemeral', 'action', 'list'].includes(item.type);
}

function withoutLifecycleBlock(block: Block): Block {
  return {
    ...block,
    body: {
      ...block.body,
      items: block.body.items.filter((item) => item.kind !== 'block' || item.type !== 'lifecycle'),
    },
  };
}

export function providerDiagnostics(
  value: unknown,
  source: string,
  block?: Block,
  module?: ModuleNode,
): Diagnostic[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw): Diagnostic[] => {
    if (typeof raw !== 'object' || raw === null) {
      return [{ severity: 'error', summary: `Provider ${JSON.stringify(source)} returned an invalid diagnostic.` }];
    }
    const diagnostic = raw as Record<string, unknown>;
    const severityValue = diagnostic.severity;
    const severity = typeof severityValue === 'string'
      ? severityValue.toLowerCase() === 'warning' ? 'warning' : 'error'
      : severityValue === 2 ? 'warning' : 'error';
    const summary = typeof diagnostic.summary === 'string' ? diagnostic.summary : 'Provider diagnostic';
    const detail = typeof diagnostic.detail === 'string' ? diagnostic.detail : undefined;
    const range = block && module ? providerDiagnosticRange(diagnostic, block, module) : undefined;
    return [{
      severity,
      summary,
      ...(detail ? { detail } : {}),
      ...(range ? { range } : {}),
    }];
  });
}

function providerDiagnosticRange(diagnostic: Record<string, unknown>, block: Block, module: ModuleNode): SourceRange {
  const attribute = record(diagnostic.attribute);
  const steps = Array.isArray(attribute?.steps) ? attribute.steps : [];
  const firstStep = record(steps[0]);
  const attributeName = typeof firstStep?.attribute_name === 'string'
    ? firstStep.attribute_name
    : typeof firstStep?.attributeName === 'string' ? firstStep.attributeName : undefined;
  const sourceItem = attributeName
    ? block.body.items.find((item) => item.kind === 'attribute' && item.name === attributeName)
    : undefined;
  return absoluteRange(sourceItem?.range ?? block.range, module);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function diagnosticForBlock(summary: string, block: Block, module: ModuleNode): Diagnostic {
  return { severity: 'error', summary, range: absoluteRange(block.range, module) };
}

function absoluteRange(range: SourceRange, module: ModuleNode): SourceRange {
  return { ...range, filename: resolve(module.directory, range.filename) };
}

function moduleNodes(root: ModuleNode): ModuleNode[] {
  return [root, ...root.children.flatMap(moduleNodes)];
}

function sourceMap(configurations: readonly ConfigurationLoadResult[]): ReadonlyMap<string, string> {
  const sources = new Map<string, string>();
  for (const configuration of configurations) {
    for (const file of configuration.files) {
      if (file.source !== undefined) sources.set(resolve(configuration.directory, file.filename), file.source);
    }
  }
  return sources;
}

export function configurationFileSourceMap(configuration: ConfigurationLoadResult): ReadonlyMap<string, string> {
  return sourceMap([configuration]);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
