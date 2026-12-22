import { proposeProviderState } from '../providers/proposed-state.js';
import { TERRAFORM_CORE_VERSION as TERRAFORM_VERSION } from '../version.js';
import type { Block, BodyItem, Expression, TraversalExpression } from '../hcl/ast.js';
import { referencesInBody as collectBodyReferences, referencesInExpression as collectExpressionReferences } from '../hcl/references.js';
import type { ConfigurationLoadResult } from '../config/loader.js';
import { parseStateFile, renderJson as renderStateJson, stateInstances, stateResourceAddress, type StateFileV4, type StateInstanceV4, type StateResourceV4 } from '../state/statefile.js';
import { isInstanceMove, moveStateAddress, moveStateAddressWithTransform, stateAddressDetails, stateMoveSourceExists, stateMoveSourceMatches } from '../state/move.js';
import { terraformValueFromJson } from '../runtime/json-value.js';
import { convertValueToType } from '../runtime/type-constraints.js';
import { integerFromNumber } from '../runtime/number.js';
import { terraformLaunchDirectory, terraformModulePath } from '../runtime/path-functions.js';
import {
  booleanValue,
  containsEphemeralValue,
  dynamicType,
  inheritSensitiveMarks,
  isSensitiveMark,
  listValue,
  mapValue,
  nullValue,
  numberValue,
  objectValue,
  replaceValueChildren,
  setValue,
  stripEphemeralValues,
  stringValue,
  stringType,
  toJsonText,
  terraformValuesEqual,
  tupleValue,
  unknownValue,
  withEphemeral,
  withSensitive,
  type TerraformType,
  type TerraformValue,
} from '../runtime/value.js';
import { buildExecutionPlanWithOutputs, collectLocals, collectVariables, conditionScopeMetadata, evaluateOutputs, expandBlockInstances, makeConditionOnlyOperation, outputsEqual, planVariableMetadata, providerEphemeralAddress, readStoredOutputs, resolveLocals, terraformDataAddress, terraformDataResourceValues, validateOperationDependencyGraph, PlanningError, type ConditionOnlyOperation, type ExecutionPlan, type InstanceKey, type OutputResult, type PlanChange, type PlanOptions, type PlanOperationAction, type PlanOutputSnapshot, type ProviderChangeOperation, type ProviderDataOperation, type ProviderDataRemovalOperation, type ProviderEphemeralOperation, type ProviderModuleInputPlan, type ProviderModuleOutputPlan } from './planning.js';
import { assertDestroyAllowed, lifecycleConditions } from './conditions.js';
import { ConditionResults } from './condition-results.js';
import { checkDataFailure, checkResultsFromState, evaluateChecks } from './checks.js';
import { applyIgnoreChanges, replacementPaths, requiredReplacements } from './ignore-changes.js';
import { replaceTriggeredBy } from './replace-triggers.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import { collectProviderRequirements, findVerifiedInstalledProvider, readLockedProviderVersions, type InstalledProvider, type ProviderRequirement } from '../providers/schema.js';
import { evaluateProviderBlock } from '../providers/configuration.js';
import { decodeDynamicValue, encodeDynamicValue, terraformTypeToConstraintJson, type ProtocolDynamicValue } from '../providers/dynamic-value.js';
import { validateResourceProvisionerConfig } from './provisioners.js';
import {
  openProviderEphemeralResource,
  configureProvider,
  prepareProviderConfiguration,
  startProviderPlugin,
  validateProviderDataConfiguration,
  validateProviderEphemeralConfiguration,
  validateProviderResourceConfiguration,
  type ProviderPluginConnection,
} from '../providers/process.js';
import { ProviderEphemeralLease } from '../providers/ephemeral.js';
import { markProviderSensitiveValues, normalizeProviderStateValue, parseProviderProtocolSchema, type ProviderBlockSchema, type ProviderIdentitySchema, type ProviderProtocolSchema } from '../providers/schema-model.js';
import { assertNoWriteOnlyValues, stripWriteOnlyValues } from '../providers/write-only.js';
import { parseHclJson, type JsonObject, type JsonValue } from '../hcl/json.js';
import { applySensitiveAttributePaths, serializedSensitiveAttributePaths } from '../state/sensitive-attributes.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { parentTerraformModuleAddress, parseTerraformProviderAddress, terraformModuleName } from '../modules/address.js';
import { applyProviderMockValues, providerMockKey, providerMockOperation, type ProviderMockConfiguration, type ProviderMockOperation } from './provider-mocks.js';
import { readRemoteState, REMOTE_STATE_SCHEMA } from './remote-state.js';
import { planProviderActions, type ActionResourceChange } from './provider-actions.js';
import { readTerraformDataAttributes, writeTerraformDataAttributes } from '../state/terraform-data.js';
import { readTerraformRemoteStateAttributes } from '../state/terraform-remote-state.js';
import { parseActionTrigger } from './action-triggers.js';
import { runDependencyTasks, WorkLimit } from './dependency-execution.js';
import { findProviderTestOverride, findTestOverride, type TestOverrides } from './test-overrides.js';
import { matchesPlannedValue } from './planned-value.js';
import { planValuePath } from './terraform-plan-path.js';
import { withSensitivePath } from '../runtime/value.js';
import { identityBytes, identityEnvelope, readIdentityEnvelope, stateIdentityJson, stateIdentityValue } from './provider-identity.js';
import { resourceScopeReferences, selectResourceScope } from './resource-scope.js';

const BUILTIN_RESOURCE_TYPES = new Set(['terraform_data']);

export interface ProviderParentValues {
  readonly resourceValues: ReadonlyMap<string, TerraformValue>;
  readonly dataValues: ReadonlyMap<string, TerraformValue>;
}

export type PlanProviderReferences = (blocks: readonly Block[]) => Promise<ProviderParentValues>;

export interface ProviderPlanOptions extends PlanOptions {
  readonly directory: string;
  readonly workspace: string;
  readonly stateFile: string;
  readonly configuration: ConfigurationLoadResult;
  readonly state: StateFileV4;
  readonly testMockProviders?: ReadonlyMap<string, ProviderMockConfiguration>;
  readonly testProviderMappings?: readonly TestProviderMapping[];
  readonly testRunValues?: ReadonlyMap<string, TerraformValue>;
  readonly testVariableValues?: ReadonlyMap<string, TerraformValue>;
  readonly inheritedProviderBindings?: ReadonlyMap<string, ProviderConfigurationBinding>;
  readonly moduleCallBlock?: Block;
  readonly moduleInstanceKey?: InstanceKey;
  readonly moduleEachMode?: 'list' | 'map';
  readonly onDataRead?: (event: PlannedDataReadEvent) => void;
  readonly nativeResourceChanges?: ReadonlyMap<string, NativeProviderChange>;
  readonly nativeDataChanges?: ReadonlyMap<string, NativeDataChange>;
  readonly deferEphemeralResources?: boolean;
  readonly afterEphemeralResources?: (
    values: ReadonlyMap<string, TerraformValue>,
    state: StateFileV4,
    planReferences: PlanProviderReferences,
  ) => Promise<StateFileV4 | void>;
}

export interface NativeProviderChange {
  readonly provider: string;
  readonly action: PlanOperationAction | 'no-op';
  readonly before?: Buffer;
  readonly after?: Buffer;
  readonly beforeIdentity?: Buffer;
  readonly afterIdentity?: Buffer;
  readonly privateState: Buffer;
  readonly sensitivePaths: readonly (readonly (string | number)[])[];
  readonly forceReplace: boolean;
}

export interface NativeDataChange {
  readonly provider: string;
  readonly state?: StateInstanceV4;
  readonly planned?: Buffer;
  readonly deferred: boolean;
  readonly sensitivePaths: readonly (readonly (string | number)[])[];
}

export interface PlannedDataReadEvent {
  readonly address: string;
  readonly phase: 'start' | 'complete' | 'errored';
  readonly elapsedSeconds?: number;
  readonly value?: TerraformValue;
}

export interface ProviderConfigurationReference {
  readonly localName: string;
  readonly alias?: string;
}

export interface TestProviderMapping {
  readonly configuration: ProviderConfigurationReference;
  readonly testConfiguration: ProviderConfigurationReference;
  readonly range: import('../hcl/source.js').SourceRange;
}

export interface ProviderConfigurationBinding {
  readonly localName: string;
  readonly source: string;
  readonly alias?: string;
  readonly block?: Block;
  readonly scope: Readonly<Record<string, TerraformValue>>;
  readonly moduleAddress?: string;
}

export interface ProviderExecutionPlanDetails {
  readonly plan: ExecutionPlan;
  readonly scope: Readonly<Record<string, TerraformValue>>;
  readonly outputs: ReadonlyMap<string, OutputResult>;
  readonly dataValues: ReadonlyMap<string, TerraformValue>;
  readonly ephemeralValues: ReadonlyMap<string, TerraformValue>;
  readonly providerBindings: ReadonlyMap<string, ProviderConfigurationBinding>;
  readonly moduleOutput?: ProviderModuleOutputPlan;
  readonly moduleInput?: ProviderModuleInputPlan;
}

interface ResourceConfiguration {
  readonly block: Block;
  readonly type: string;
  readonly name: string;
  readonly address: string;
  readonly fullAddress: string;
  readonly dependencies: readonly string[];
  readonly instanceKey?: InstanceKey;
  readonly eachMode?: 'list' | 'map';
}

interface DataConfiguration {
  readonly block: Block;
  readonly type: string;
  readonly name: string;
  readonly address: string;
  readonly fullAddress: string;
  readonly dependencies: readonly string[];
  readonly instanceKey?: InstanceKey;
  readonly eachMode?: 'list' | 'map';
}

interface EphemeralConfiguration {
  readonly block: Block;
  readonly type: string;
  readonly name: string;
  readonly address: string;
  readonly fullAddress: string;
  readonly dependencies: readonly string[];
  readonly instanceKey?: InstanceKey;
  readonly eachMode?: 'list' | 'map';
}

interface ProviderRuntime {
  readonly source: string;
  readonly localName: string;
  readonly alias?: string;
  readonly installed: InstalledProvider;
  readonly connection: ProviderPluginConnection;
  readonly schema: ProviderProtocolSchema;
  readonly providerConfig: TerraformValue;
  readonly providerConfigWire: ProtocolDynamicValue;
  readonly providerConfigBlock?: Block;
  readonly providerConfigScope: Readonly<Record<string, TerraformValue>>;
  readonly providerConfigExplicit: boolean;
  readonly providerModuleAddress?: string;
  readonly supportsMoveResourceState: boolean;
  readonly supportsPlanDestroy: boolean;
  readonly testMockConfiguration?: ProviderMockConfiguration;
}

interface PriorResource {
  readonly resource: StateResourceV4;
  readonly instance: StateInstanceV4;
  readonly value?: TerraformValue;
  readonly privateState: Buffer;
  readonly identity?: TerraformValue;
}

interface RefreshedPriorResource extends PriorResource {
  readonly value: TerraformValue;
}

export async function buildProviderExecutionPlan(options: ProviderPlanOptions): Promise<ExecutionPlan> {
  return (await buildProviderExecutionPlanWithOutputs(options)).plan;
}

export async function buildProviderExecutionPlanWithOutputs(options: ProviderPlanOptions): Promise<ProviderExecutionPlanDetails> {
  const conditionResults = new ConditionResults();
  const checkConditions = conditionResults.check;
  const declareEmptyConditions = (block: Block, address: string): void => {
    if (options.refreshOnly) return;
    const conditions = lifecycleConditions(block);
    if (conditions.preconditions.length || conditions.postconditions.length) conditionResults.declare('resource', address);
  };
  const rootItems = options.configuration.files.flatMap((file) => file.parseResult?.body.items ?? []);
  const allBlocks = rootItems.filter((item): item is Block => item.kind === 'block');
  const localExpressions = collectLocals(rootItems);
  const requirements = collectProviderRequirements(options.configuration);
  const invocationDependencies = options.invokeAction?.startsWith('action.') && !options.moduleAddress
    && !allBlocks.some((block) => block.type === 'module')
    ? directActionDependencies(allBlocks, localExpressions, options.invokeAction, requirements) : undefined;
  const selected = (address: string): boolean => !invocationDependencies || invocationDependencies.has(address);
  const providerResources = allBlocks.filter((block) => block.type === 'resource' && block.labels[0]
    && !BUILTIN_RESOURCE_TYPES.has(block.labels[0]) && selected(`${block.labels[0]}.${block.labels[1]}`)
    && (!options.targetSelection || options.targetSelection.allowsBlock(options.moduleAddress, 'resource', block.labels[0], block.labels[1])));
  const builtinResources = allBlocks.filter((block) => block.type === 'resource' && block.labels[0] && BUILTIN_RESOURCE_TYPES.has(block.labels[0]));
  const checkBlocks = invocationDependencies || options.targetSelection ? [] : allBlocks.filter((block) => block.type === 'check');
  const checkDataOwners = new Map<string, string>(checkBlocks.flatMap((check) => check.body.items.flatMap((item) =>
    item.kind === 'block' && item.type === 'data' && check.labels[0]
      ? [[`data.${item.labels[0]}.${item.labels[1]}`, check.labels[0]] as const] : [])));
  const dataBlocks = [
    ...allBlocks.filter((block) => block.type === 'data' && selected(`data.${block.labels[0]}.${block.labels[1]}`)
      && (!options.targetSelection || options.targetSelection.allowsBlock(options.moduleAddress, 'data', block.labels[0] ?? '', block.labels[1]))),
    ...checkBlocks.flatMap((check) => check.body.items.filter((item): item is Block => item.kind === 'block' && item.type === 'data')),
  ];
  const ephemeralBlocks = allBlocks.filter((block) => block.type === 'ephemeral' && selected(`ephemeral.${block.labels[0]}.${block.labels[1]}`)
    && (!options.targetSelection || options.targetSelection.allowsBlock(options.moduleAddress, 'ephemeral', block.labels[0] ?? '', block.labels[1])));

  const resourceBlocks: ResourceConfiguration[] = providerResources.map((block) => {
    const type = block.labels[0];
    const name = block.labels[1];
    if (!type || !name) throw new Error('Each resource block requires a type and name label.');
    if (block.labels.length !== 2) throw new Error('Provider resources require exactly two labels.');
    const address = `${type}.${name}`;
    return { block, type, name, address, fullAddress: qualifyAddress(options.moduleAddress, address), dependencies: [] };
  });
  const resourceTypeRoots = new Set(allBlocks.flatMap((block) =>
    block.type === 'resource' && block.labels[0] ? [block.labels[0]] : []));
  const dataSourceBlocks: DataConfiguration[] = dataBlocks.map((block) => {
    const type = block.labels[0];
    const name = block.labels[1];
    if (!type || !name) throw new Error('Each data block requires a type and name label.');
    if (block.labels.length !== 2) throw new Error('Provider data sources require exactly two labels.');
    const address = `data.${type}.${name}`;
    return { block, type, name, address, fullAddress: qualifyAddress(options.moduleAddress, address), dependencies: [] };
  });
  const ephemeralResourceBlocks: EphemeralConfiguration[] = ephemeralBlocks.map((block) => {
    const type = block.labels[0];
    const name = block.labels[1];
    if (!type || !name) throw new Error('Each ephemeral block requires a type and name label.');
    if (block.labels.length !== 2) throw new Error('Ephemeral resources require exactly two labels.');
    const address = `ephemeral.${type}.${name}`;
    return { block, type, name, address, fullAddress: qualifyAddress(options.moduleAddress, address), dependencies: [] };
  });
  const outputs = invocationDependencies ? [] : allBlocks.filter((block) => block.type === 'output'
    && (!options.targetSelection || options.targetSelection.allowsBlock(options.moduleAddress, 'output', block.labels[0] ?? '')));
  const variables = collectVariables(
    rootItems,
    options.variables ?? new Map(),
    options.destroy ?? false,
    options.cliVariableNames ?? new Set(),
    options.moduleAddress,
    undefined,
    undefined,
    options.targetSelection ? (name) => options.targetSelection!.allowsVariable(options.moduleAddress, name) : undefined,
  );
  let ephemeralValuesPresent = [...variables.values()].some(containsEphemeralValue);
  const moduleValues = options.moduleValues ?? new Map();
  const unknownResources = new Map([
    ...allBlocks.filter((block) => block.type === 'resource' && block.labels[0] && block.labels[1])
      .map((block) => [`${block.labels[0]}.${block.labels[1]}`, unknownValue(dynamicType)] as const),
    ...builtinResources.map((resource) => [`terraform_data.${resource.labels[1] ?? ''}`, unknownValue(dynamicType)] as const),
  ]);
  const unknownData = new Map([
    ...dataSourceBlocks.map((data) => [data.address, unknownValue(dynamicType)] as const),
    ...allBlocks.filter((block) => block.type === 'data' && block.labels[0] && block.labels[1])
      .map((block) => [`data.${block.labels[0]}.${block.labels[1]}`, unknownValue(dynamicType)] as const),
  ]);
  const ephemeralValues = new Map(options.providerEphemeralValues ?? []);
  for (const block of allBlocks) {
    const [type, name] = block.labels;
    if (block.type === 'ephemeral' && type && name) {
      ephemeralValues.set(`ephemeral.${type}.${name}`, withEphemeral(unknownValue(dynamicType), true));
    }
  }
  const scopeOptions: ProviderPlanOptions = { ...options, providerEphemeralValues: ephemeralValues };
  const runtimeScope = makeProviderScope(options.directory, options.workspace, variables, new Map(), unknownResources, unknownData, moduleValues, scopeOptions);
  let locals = resolveLocals(localExpressions, runtimeScope, true);
  const scopeWithLocals = makeProviderScope(options.directory, options.workspace, variables, locals, new Map(), new Map(), moduleValues, scopeOptions);
  const refreshScopeWithLocals = (): void => {
    const scope = makeProviderScope(options.directory, options.workspace, variables, new Map(), unknownResources, unknownData, moduleValues, scopeOptions);
    locals = resolveLocals(localExpressions, scope, true);
    scope.local = objectValue(locals);
    Object.assign(scopeWithLocals, scope);
  };
  const sourceByLocalName = new Map(requirements.map((requirement) => [requirement.localName, requirement.source]));
  const stateSources = providerSourcesFromState(options.state, options.moduleAddress);
  for (const [localName, source] of stateSources) {
    if (!sourceByLocalName.has(localName)) {
      requirements.push({ localName, source });
      sourceByLocalName.set(localName, source);
    }
  }
  const providerBindings = createProviderConfigurationBindings(
    options.configuration,
    requirements,
    scopeWithLocals,
    options.moduleAddress,
    options.inheritedProviderBindings,
  );
  if (options.testProviderMappings && !options.moduleAddress) {
    const availableConfigurations = new Set(options.testProviderMappings.map((mapping) =>
      providerConfigurationKey(mapping.configuration.localName, mapping.configuration.alias)));
    for (const key of providerBindings.keys()) {
      if (!availableConfigurations.has(key)) providerBindings.delete(key);
    }
  }
  const locks = await readLockedProviderVersions(options.directory);
  const runtimes = new Map<string, Promise<ProviderRuntime>>();
  const parallelism = options.parallelism ?? 10;
  const instanceWork = new WorkLimit(parallelism);
  const providerTriggerResources = new Set(resourceBlocks.map((resource) => `${resource.type}.${resource.name}`));
  const triggerResources = new Set([
    ...providerTriggerResources,
    ...builtinResources.flatMap((resource) => resource.labels[1] ? [`terraform_data.${resource.labels[1]}`] : []),
  ]);
  const resultByAddress = new Map<string, TerraformValue>(terraformDataResourceValues(options.state, options.moduleAddress));
  let planningState = options.state;
  let providerMovedStateSource: string | undefined;
  const providerMovedAddresses: Array<{ readonly from: string; readonly to: string }> = [];
  const initialModuleValues = new Map(moduleValues);
  for (const block of allBlocks) {
    if (block.type === 'module' && block.labels[0] && !initialModuleValues.has(block.labels[0])) {
      initialModuleValues.set(block.labels[0], unknownValue(dynamicType));
    }
  }
  const initialBuiltinPlan = buildExecutionPlanWithOutputs(
    options.directory,
    options.workspace,
    options.stateFile,
    terraformDataConfiguration(options.configuration),
    options.state,
    {
      variables,
      ...(options.testOverrides ? { testOverrides: options.testOverrides } : {}),
      ...(options.queryListValues ? { queryListValues: options.queryListValues } : {}),
      ...(options.targetSelection ? { targetSelection: options.targetSelection } : {}),
      ...(options.cliVariableNames ? { cliVariableNames: options.cliVariableNames } : {}),
      destroy: options.destroy ?? false,
      refreshOnly: options.refreshOnly ?? false,
      refresh: options.refresh ?? true,
      forceReplaceAddresses: options.forceReplaceAddresses ?? [],
      moduleValues: initialModuleValues,
      ...(options.moduleAddress ? { moduleAddress: options.moduleAddress } : {}),
      ...(options.moduleDirectory ? { moduleDirectory: options.moduleDirectory } : {}),
      ...(options.rootDirectory ? { rootDirectory: options.rootDirectory } : {}),
      ...(options.rootModuleDirectory ? { rootModuleDirectory: options.rootModuleDirectory } : {}),
      providerResourceValues: new Map(resourceBlocks.map((resource) => [resource.address, unknownValue(dynamicType)])),
      providerDataValues: new Map(dataSourceBlocks.map((data) => [data.address, unknownValue(dynamicType)])),
      providerEphemeralValues: ephemeralValues,
      triggerResources,
      deferredTriggerResources: triggerResources,
      deferUnknownExpansions: true,
      serializeState: false,
      skipConditions: true,
    },
  );
  const triggerChanges = new Map(initialBuiltinPlan.triggerChanges);
  const plannedTerraformDataIds = new Map((initialBuiltinPlan.plan.terraform_data_operations ?? [])
    .flatMap((operation) => operation.planned_id && (operation.action === 'create' || operation.action === 'replace')
      ? [[terraformDataAddress(operation), operation.planned_id] as const] : []));
  for (const [address, value] of initialBuiltinPlan.resourceValues) resultByAddress.set(address, value);
  const dataValues = new Map(options.providerDataValues ?? []);
  if (options.destroy) {
    for (const resource of options.state.resources) {
      if (resource.module !== options.moduleAddress || resource.type === 'terraform_data') continue;
      if (resource.mode !== 'managed' && resource.mode !== 'data') continue;
      const instances = new Map<string, { readonly key?: InstanceKey; readonly value: TerraformValue }>();
      let eachMode: 'list' | 'map' | undefined = resource.eachMode === 'list' || resource.eachMode === 'map' ? resource.eachMode : undefined;
      for (const instance of resource.instances) {
        if (instance.deposed || instance.attributes?.kind !== 'object') continue;
        const key = providerStateInstanceKey(instance);
        eachMode ??= key?.kind === 'number' ? 'list' : key ? 'map' : undefined;
        const value = resource.mode === 'data' && resource.type === 'terraform_remote_state'
          ? readTerraformRemoteStateAttributes(instance.attributes, instance.sensitiveAttributes)
          : applySensitiveAttributePaths(terraformValueFromJson(instance.attributes), instance.sensitiveAttributes);
        instances.set(providerInstanceKeyId(key), { ...(key ? { key } : {}), value });
      }
      if (!instances.size) continue;
      const value = providerInstanceGroupValue(eachMode, instances);
      if (resource.mode === 'data') dataValues.set(`data.${resource.type}.${resource.name}`, value);
      else resultByAddress.set(`${resource.type}.${resource.name}`, value);
    }
  }
  const operations: ProviderChangeOperation[] = [];
  const replayedNativeChanges = new Set<string>();
  const replayedNativeData = new Set<string>();
  const providerDataOperations: ProviderDataOperation[] = [];
  const providerEphemeralOperations: ProviderEphemeralOperation[] = [];
  const providerConditionOperations: ConditionOnlyOperation[] = [];
  const conditionDiagnostics: Diagnostic[] = [];
  const checkDataFailures = new Map<string, Diagnostic>();
  const failedCheckDataReads = new Set<string>();
  const resourceInstanceAddresses = new Map<string, readonly string[]>();
  const dataInstanceAddresses = new Map<string, readonly string[]>();
  const configuredDataAddresses = new Set<string>();
  const providerDataRemovals: ProviderDataRemovalOperation[] = [];
  const pendingDataOperations: Array<{
    readonly data: DataConfiguration;
    readonly runtime: ProviderRuntime;
    readonly scope: Record<string, TerraformValue>;
  }> = [];
  const dataReads: string[] = [];
  const changes: PlanChange[] = [];
  const noOpAddresses: string[] = [];
  const configuredAddresses = new Set<string>();
  let actionInvocations: readonly import('./planning.js').ProviderActionInvocation[] = [];
  const resourceProvisionerContexts = new Map<string, { readonly resource_block: Block; readonly resource_scope: string }>();
  const builtinAddresses = new Set([
    ...builtinResources.flatMap((resource) => resource.labels[1] ? [`terraform_data.${resource.labels[1]}`] : []),
    ...options.state.resources.filter((resource) => resource.module === options.moduleAddress
      && resource.mode === 'managed' && resource.type === 'terraform_data')
      .map((resource) => `terraform_data.${resource.name}`),
  ]);
  const builtinBlocks = new Map<string, Block>(builtinResources.flatMap((block) =>
    block.labels[1] ? [[`terraform_data.${block.labels[1]}`, block] as const] : []));
  const orderedResources = orderProviderResources(resourceBlocks, dataSourceBlocks, localExpressions, builtinAddresses, builtinBlocks, allBlocks, requirements);
  const completedProviderResources = new Set<string>();
  const refreshBuiltinPlans = () => {
    const providerChanges = new Map([...triggerChanges].filter(([address]) => !address.startsWith('terraform_data.')));
    const refreshed = buildExecutionPlanWithOutputs(
      options.directory,
      options.workspace,
      options.stateFile,
      terraformDataConfiguration(options.configuration),
      planningState,
      {
        variables,
        ...(options.testOverrides ? { testOverrides: options.testOverrides } : {}),
        ...(options.queryListValues ? { queryListValues: options.queryListValues } : {}),
        ...(options.targetSelection ? { targetSelection: options.targetSelection } : {}),
        ...(options.cliVariableNames ? { cliVariableNames: options.cliVariableNames } : {}),
        destroy: options.destroy ?? false,
        refreshOnly: options.refreshOnly ?? false,
        refresh: options.refresh ?? true,
        forceReplaceAddresses: options.forceReplaceAddresses ?? [],
        moduleValues,
        ...(options.moduleAddress ? { moduleAddress: options.moduleAddress } : {}),
        ...(options.moduleDirectory ? { moduleDirectory: options.moduleDirectory } : {}),
        ...(options.rootDirectory ? { rootDirectory: options.rootDirectory } : {}),
        ...(options.rootModuleDirectory ? { rootModuleDirectory: options.rootModuleDirectory } : {}),
        providerResourceValues: new Map([...unknownResources, ...resultByAddress]),
        providerDataValues: new Map([...unknownData, ...dataValues]),
        providerEphemeralValues: ephemeralValues,
        plannedResourceIds: plannedTerraformDataIds,
        triggerChanges: providerChanges,
        triggerResources,
        deferredTriggerResources: new Set([...triggerResources].filter((address) => !completedProviderResources.has(address))),
        deferUnknownExpansions: true,
        serializeState: false,
        skipConditions: true,
      },
    );
    for (const address of triggerChanges.keys()) {
      if (address.startsWith('terraform_data.')) triggerChanges.delete(address);
    }
    for (const [address, change] of refreshed.triggerChanges) triggerChanges.set(address, change);
    for (const [address, value] of refreshed.resourceValues) resultByAddress.set(address, value);
    for (const operation of refreshed.plan.terraform_data_operations ?? []) {
      if (operation.planned_id && (operation.action === 'create' || operation.action === 'replace')) {
        plannedTerraformDataIds.set(terraformDataAddress(operation), operation.planned_id);
      }
    }
    return refreshed;
  };
  const refreshResourceLocals = (): void => {
    const scope = makeProviderScope(options.directory, options.workspace, variables, new Map(),
      new Map([...unknownResources, ...resultByAddress]), new Map([...unknownData, ...dataValues]), moduleValues, scopeOptions);
    locals = resolveLocals(localExpressions, scope, true);
    scope.local = objectValue(locals);
    Object.assign(scopeWithLocals, scope);
  };
  const orderedDataSources = orderProviderDataSources(dataSourceBlocks, resourceBlocks, options.state, options.moduleAddress,
    localExpressions, builtinAddresses, allBlocks, requirements);
  const ephemeralRoots = options.destroy && !options.state.resources.some((resource) => resource.mode === 'managed')
    ? [] : allBlocks;
  const reachableEphemerals = options.destroy || invocationDependencies
    ? referencedProviderEphemerals(ephemeralRoots, ephemeralResourceBlocks, localExpressions) : undefined;
  const orderedEphemeralResources = orderProviderEphemeralResources(
    reachableEphemerals
      ? ephemeralResourceBlocks.filter((resource) => reachableEphemerals.has(`${resource.type}.${resource.name}`))
      : ephemeralResourceBlocks,
    localExpressions,
    allBlocks,
    requirements,
  );
  const ephemeralLeases: ProviderEphemeralLease[] = [];
  const ensureEphemeralLeasesHealthy = async (): Promise<void> => {
    for (const lease of ephemeralLeases) await lease.ensureHealthy();
  };

  const getRuntime = async (
    localName: string, alias: string | undefined, sourceOverride?: string, sourceModuleAddress?: string,
  ): Promise<ProviderRuntime> => {
    if (!options.moduleAddress && options.testProviderMappings
      && !options.testProviderMappings.some((mapping) =>
        providerConfigurationKey(mapping.configuration.localName, mapping.configuration.alias)
          === providerConfigurationKey(localName, alias))) {
      throw new Error(`Provider configuration ${JSON.stringify(`${localName}${alias ? `.${alias}` : ''}`)} is not available in this test run.`);
    }
    const localProviderBlock = sourceOverride ? undefined : findProviderBlock(allBlocks, localName, alias);
    const inherited = sourceOverride
      ? [...providerBindings.values()].find((binding) => binding.source === sourceOverride
        && binding.alias === alias && binding.moduleAddress === sourceModuleAddress)
      : localProviderBlock ? undefined : providerBindings.get(providerConfigurationKey(localName, alias));
    if (options.moduleAddress && !localProviderBlock && !inherited && !sourceOverride) {
      throw new Error(`Provider configuration ${JSON.stringify(`${localName}${alias ? `.${alias}` : ''}`)} is not available to module ${JSON.stringify(options.moduleAddress)}.`);
    }
    const source = sourceOverride ?? inherited?.source ?? sourceByLocalName.get(localName) ?? `registry.terraform.io/hashicorp/${localName}`;
    const runtimeLocalName = inherited?.localName ?? localName;
    const runtimeAlias = inherited?.alias ?? alias;
    const testProviderMapping = options.testProviderMappings?.find((mapping) =>
      providerConfigurationKey(mapping.configuration.localName, mapping.configuration.alias)
        === providerConfigurationKey(runtimeLocalName, runtimeAlias));
    const mockReference = testProviderMapping?.testConfiguration ?? { localName: runtimeLocalName, alias: runtimeAlias };
    const testMockConfiguration = options.testMockProviders?.get(providerMockKey(mockReference.localName, mockReference.alias));
    const providerBlock = localProviderBlock ?? inherited?.block;
    const providerScope = options.testVariableValues && !options.moduleAddress
      ? { ...scopeWithLocals, var: objectValue(new Map([...options.testVariableValues, ...variables])) }
      : scopeWithLocals;
    const providerConfigScope = testMockConfiguration
      ? {}
      : localProviderBlock ? providerScope : inherited?.scope ?? providerScope;
    const providerModuleAddress = localProviderBlock ? options.moduleAddress : inherited?.moduleAddress;
    const key = `${source}|${runtimeLocalName}.${runtimeAlias ?? ''}|${providerModuleAddress ?? ''}`;
    const cached = runtimes.get(key);
    if (cached) return cached;
    const loading = (async (): Promise<ProviderRuntime> => {
      const requirement: ProviderRequirement = { localName, source };
      const installed = await findVerifiedInstalledProvider(options.directory, source, locks.get(source));
      if (!installed) throw new Error(`Provider ${JSON.stringify(source)} requires an installed executable for this platform.`);
      const connection = await startProviderPlugin(installed.executable);
      try {
        const protocolResponse = await connection.getProviderSchema();
        throwProviderDiagnostics(protocolResponse.diagnostics, source);
        let identityResponse: Record<string, unknown> = {};
        try {
          identityResponse = await connection.getResourceIdentitySchemas();
          throwProviderDiagnostics(identityResponse.diagnostics, source);
        } catch (error) {
          if (!isUnimplementedRpc(error)) throw error;
        }
        const schema = parseProviderProtocolSchema(protocolResponse, identityResponse);
        if (alias && !providerBlock && !testMockConfiguration) throw new Error(`Provider configuration ${JSON.stringify(`${localName}.${alias}`)} is not declared.`);
        const providerConfig = testMockConfiguration
          ? nullValueForProviderSchema(schema.provider)
          : evaluateProviderBlock(providerBlock, schema.provider, providerConfigScope, { role: 'provider' });
        const deferredProvider = options.deferEphemeralResources && containsUnknownValue(providerConfig) && containsEphemeralValue(providerConfig);
        if (options.nativeResourceChanges && containsUnknownValue(providerConfig) && !deferredProvider) {
          throw new PlanningError(`The saved plan has unknown configuration for provider ${source}.`);
        }
        ephemeralValuesPresent ||= containsEphemeralValue(providerConfig);
        const initialProviderConfig = encodeDynamicValue(providerConfig, schema.provider.valueType);
        const providerConfigExplicit = !testMockConfiguration && !!providerBlock && providerBlock.body.items.length > 0;
        if (providerConfigExplicit && !testMockConfiguration && !deferredProvider) {
          const preparation = await prepareProviderConfiguration(connection, initialProviderConfig);
          throwProviderDiagnostics(preparation.diagnostics, source);
        }
        if (!testMockConfiguration && !deferredProvider) {
          const configured = await configureProvider(connection, TERRAFORM_VERSION, initialProviderConfig);
          throwProviderDiagnostics(configured.diagnostics, source);
        }
        const runtime: ProviderRuntime = {
          source: requirement.source,
          localName: runtimeLocalName,
          ...(runtimeAlias ? { alias: runtimeAlias } : {}),
          installed,
          connection,
          schema,
          providerConfig,
          providerConfigWire: initialProviderConfig,
          ...(providerBlock && !testMockConfiguration ? { providerConfigBlock: providerBlock } : {}),
          providerConfigScope,
          providerConfigExplicit,
          ...(providerModuleAddress ? { providerModuleAddress } : {}),
          supportsMoveResourceState: recordField(protocolResponse.server_capabilities, 'move_resource_state') === true,
          supportsPlanDestroy: recordField(protocolResponse.server_capabilities, 'plan_destroy') === true,
          ...(testMockConfiguration ? { testMockConfiguration } : {}),
        };
        return runtime;
      } catch (error) {
        await connection.close();
        throw error;
      }
    })();
    runtimes.set(key, loading);
    try {
      return await loading;
    } catch (error) {
      runtimes.delete(key);
      throw error;
    }
  };

  const applyProviderStateMigrations = async (): Promise<void> => {
    const pending = [...(options.providerStateMigrations ?? [])]
      .filter((migration) => stateAddressDetails(migration.to).module === options.moduleAddress);
    while (pending.length > 0) {
      let movedInPass = false;
      for (let index = pending.length - 1; index >= 0; index -= 1) {
        const migration = pending[index]!;
        if (!stateMoveSourceExists(planningState, migration.from, migration.to)) continue;
        const sourceAddress = stateAddressDetails(migration.from);
        const destinationAddress = stateAddressDetails(migration.to);
        const targetResource = orderedResources.find((resource) =>
          resource.type === destinationAddress.type && resource.name === destinationAddress.name);
        if (sourceAddress.mode !== 'managed' || destinationAddress.mode !== 'managed') {
          throw new PlanningError('Moved blocks cannot change between managed resources and data sources.', migration.block);
        }

        if (sourceAddress.type === destinationAddress.type) {
          const configured = destinationAddress.type === 'terraform_data'
            ? builtinResources.some((resource) => resource.labels[1] === destinationAddress.name)
            : !!targetResource;
          if (!configured) {
            throw new PlanningError(
              `Moved block destination ${JSON.stringify(migration.to)} does not identify a configured managed resource.`,
              migration.block,
            );
          }
          const moved = moveStateAddress(planningState, migration.from, migration.to, {
            allowProviderRebinding: true,
            allowMixedInstanceModes: isInstanceMove(migration.from, migration.to),
            sourceInstanceOnly: isInstanceMove(migration.from, migration.to),
          });
          const parsed = parseStateFile(moved.source);
          if (parsed.diagnostics.length > 0 || !parsed.state) {
            throw new PlanningError(`Moved state is invalid: ${parsed.diagnostics.map((item) => item.summary).join('; ')}`, migration.block);
          }
          planningState = parsed.state;
          providerMovedStateSource = moved.source;
          providerMovedAddresses.push(...moved.moves);
          pending.splice(index, 1);
          movedInPass = true;
          continue;
        }

        if (destinationAddress.type === 'terraform_data') {
          if (!builtinResources.some((resource) => resource.labels[1] === destinationAddress.name)) {
            throw new PlanningError(`Moved block destination ${JSON.stringify(migration.to)} does not identify a configured managed resource.`, migration.block);
          }
          const sources = stateInstances(planningState).filter((entry) =>
            stateMoveSourceMatches(migration.from, migration.to, entry.address));
          const source = sources[0]?.resource;
          const provider = source && parseTerraformProviderAddress(source.provider);
          if (!provider?.source.endsWith('hashicorp/null')) {
            throw new PlanningError('Only the official hashicorp/null provider can move state to terraform_data.', migration.block);
          }
          if (source?.type !== 'null_resource') {
            throw new PlanningError('Only null_resource can move state to terraform_data.', migration.block);
          }
          if (sources.some((entry) => !sources.some((current) => current.address === entry.address && !current.instance.deposed))) {
            throw new PlanningError(`Moved block ${JSON.stringify(migration.from)} contains a deposed instance without a current object.`, migration.block);
          }
          const moved = moveStateAddressWithTransform(
            planningState, migration.from, migration.to, 'provider["terraform.io/builtin/terraform"]',
            (instance) => migrateNullResourceInstance(instance, migration.block),
            { sourceInstanceOnly: isInstanceMove(migration.from, migration.to) },
          );
          const parsed = parseStateFile(moved.source);
          if (parsed.diagnostics.length || !parsed.state) {
            throw new PlanningError('Migrated null_resource state is invalid.', migration.block);
          }
          planningState = parsed.state;
          providerMovedStateSource = moved.source;
          providerMovedAddresses.push(...moved.moves);
          pending.splice(index, 1);
          movedInPass = true;
          continue;
        }

        if (!targetResource) {
          throw new PlanningError(
            `Moved block destination ${JSON.stringify(migration.to)} does not identify a configured provider-managed resource.`,
            migration.block,
          );
        }
        const selection = selectProvider(targetResource.block, targetResource.type, requirements);
        const runtime = await getRuntime(selection.localName, selection.alias);
        const targetSchema = runtime.schema.resources.get(destinationAddress.type);
        if (!targetSchema) {
          throw new PlanningError(`Provider ${JSON.stringify(runtime.source)} does not define resource ${JSON.stringify(destinationAddress.type)}.`, migration.block);
        }
        if (!runtime.supportsMoveResourceState) {
          throw new PlanningError(
            `Provider ${JSON.stringify(runtime.source)} does not support moving state into resource type ${JSON.stringify(destinationAddress.type)}.`,
            migration.block,
          );
        }

        const selectedInstances = stateInstances(planningState)
          .filter((entry) => stateMoveSourceMatches(migration.from, migration.to, entry.address));
        const sourceInstances = selectedInstances.filter((entry) => entry.instance.deposed === undefined);
        const currentAddresses = new Set(sourceInstances.map((entry) => entry.address));
        if (selectedInstances.some((entry) => !currentAddresses.has(entry.address))) {
          throw new PlanningError(`Moved block ${JSON.stringify(migration.from)} contains a deposed instance without a current object.`, migration.block);
        }
        const moved: Array<{ readonly from: string; readonly to: string }> = [];
        for (const sourceEntry of sourceInstances) {
          const currentEntry = stateInstances(planningState).find((entry) =>
            entry.address === sourceEntry.address && entry.instance.deposed === undefined);
          if (!currentEntry) continue;
          const destinationKey = destinationAddress.indexKey
            ? { kind: destinationAddress.indexKey.kind, value: destinationAddress.indexKey.value } as InstanceKey
            : isInstanceMove(migration.from, migration.to) ? undefined : providerStateInstanceKey(currentEntry.instance);
          const destinationBase = `${destinationAddress.module ? `${destinationAddress.module}.` : ''}${destinationAddress.type}.${destinationAddress.name}`;
          const targetInstanceAddress = providerInstanceAddress(destinationBase, destinationKey);
          if (!currentEntry.instance.attributes) {
            throw new PlanningError(`State for ${JSON.stringify(currentEntry.address)} has no JSON attributes for provider migration.`, migration.block);
          }
          const sourceProvider = parseTerraformProviderAddress(currentEntry.resource.provider);
          if (!sourceProvider) {
            throw new PlanningError(`State for ${JSON.stringify(currentEntry.address)} has an invalid provider address.`, migration.block);
          }
          const sourceIdentity = optionalRawState(property(currentEntry.instance.raw, 'identity'));
          const response = await runtime.connection.call('moveResourceState', {
            source_provider_address: sourceProvider.source,
            source_type_name: currentEntry.resource.type,
            source_schema_version: currentEntry.instance.schemaVersion.toString(),
            source_state: { json: Buffer.from(renderStateJson(currentEntry.instance.attributes), 'utf8') },
            target_type_name: destinationAddress.type,
            source_private: Buffer.from(jsonStringField(property(currentEntry.instance.raw, 'private')) ?? '', 'base64'),
            ...(sourceIdentity ? { source_identity: sourceIdentity } : {}),
            source_identity_schema_version: jsonIntegerString(recordField(currentEntry.instance.raw, 'identity_schema_version')),
          });
          throwProviderDiagnostics(response.diagnostics, runtime.source, targetInstanceAddress);
          const targetWire = dynamicMessage(response.target_state, `Provider returned no migrated state for ${targetInstanceAddress}.`);
          const targetValue = markSchemaSensitive(decodeDynamicValue(targetWire, targetSchema.valueType), targetSchema);
          if (targetValue.state !== 'known' || containsUnknownValue(targetValue)) {
            throw new PlanningError(`Provider ${JSON.stringify(runtime.source)} returned incomplete migrated state for ${targetInstanceAddress}.`, migration.block);
          }
          assertNoWriteOnlyValues(targetValue, targetSchema, targetInstanceAddress);
          const targetIdentitySchema = runtime.schema.resourceIdentities.get(destinationAddress.type);
          const identityData = recordField(recordField(response, 'target_identity'), 'identity_data');
          const targetIdentity = hasDynamicProtocolValue(identityData)
            ? (() => {
              if (!targetIdentitySchema) throw new PlanningError(`Provider ${JSON.stringify(runtime.source)} returned identity data without an identity schema for ${destinationAddress.type}.`, migration.block);
              const value = decodeDynamicValue(dynamicMessage(identityData, `Provider returned invalid identity data for ${targetInstanceAddress}.`), targetIdentitySchema.valueType);
              if (value.state !== 'known' || containsUnknownValue(value)) {
                throw new PlanningError(`Provider ${JSON.stringify(runtime.source)} returned incomplete identity data for ${targetInstanceAddress}.`, migration.block);
              }
              return { schema: targetIdentitySchema, value };
            })()
            : undefined;
          const targetPrivate = bytes(recordField(response, 'target_private'));
          const transformedInstance = migrateStateInstance(
            currentEntry.instance.raw,
            targetValue,
            targetSchema,
            targetPrivate,
            targetIdentity,
            planningState.document.range,
          );
          const movedEntry = moveStateAddressWithTransform(
            planningState,
            currentEntry.address,
            targetInstanceAddress,
            providerAddressForRuntime(runtime),
            () => transformedInstance,
            { sourceInstanceOnly: true },
          );
          const parsed = parseStateFile(movedEntry.source);
          if (parsed.diagnostics.length > 0 || !parsed.state) {
            throw new PlanningError(`Migrated state for ${JSON.stringify(currentEntry.address)} is invalid: ${parsed.diagnostics.map((item) => item.summary).join('; ')}`, migration.block);
          }
          planningState = parsed.state;
          providerMovedStateSource = movedEntry.source;
          moved.push(...movedEntry.moves);
        }
        providerMovedAddresses.push(...moved);
        pending.splice(index, 1);
        movedInPass = true;
      }
      if (!movedInPass) break;
    }
    const unresolved = pending.find((migration) => stateMoveSourceExists(planningState, migration.from, migration.to));
    if (unresolved) throw new PlanningError(`Moved block from ${JSON.stringify(unresolved.from)} could not be migrated.`, unresolved.block);
  };

  try {
    for (const resource of orderedEphemeralResources) {
      await ensureEphemeralLeasesHealthy();
      refreshScopeWithLocals();
      const selection = selectProvider(resource.block, resource.type, requirements);
      const runtime = await getRuntime(selection.localName, selection.alias);
      const schema = runtime.schema.ephemeralResources.get(resource.type);
      if (!schema) throw new Error(`Provider ${JSON.stringify(runtime.source)} does not define ephemeral resource ${JSON.stringify(resource.type)}.`);
      const scope = makeProviderScope(options.directory, options.workspace, variables, locals, resultByAddress, dataValues, moduleValues, scopeOptions);
      const expandedInstances = expandBlockInstances(resource.block, scope);
      const eachMode = blockEachMode(resource.block);
      const instanceValues = new Map<string, { readonly key?: InstanceKey; readonly value: TerraformValue }>();
      for (const expanded of expandedInstances) {
        if (options.targetSelection && !options.targetSelection.allows(options.moduleAddress, 'ephemeral', resource.type, resource.name, expanded.key)) continue;
        const conditions = lifecycleConditions(resource.block);
        checkConditions(conditions.preconditions, 'ephemeral', 'precondition', expanded.scope, 'plan', undefined, conditionDiagnostics);
        const instanceResource: EphemeralConfiguration = {
          ...resource,
          address: providerInstanceAddress(resource.address, expanded.key),
          fullAddress: providerInstanceAddress(resource.fullAddress, expanded.key),
          ...(expanded.key ? { instanceKey: expanded.key } : {}),
          ...(expanded.eachMode ? { eachMode: expanded.eachMode } : {}),
        };
        const config = evaluateProviderBlock(resource.block, schema, expanded.scope, { role: 'ephemeral' });
        const hasApplyDependencies = referencesInBodyWithLocals(resource.block, localExpressions).some((reference) => {
          const name = firstAttribute(reference);
          return resourceBlocks.some((candidate) => candidate.type === reference.root && candidate.name === name)
            || reference.root === 'data'
            || reference.root === 'terraform_data'
            || reference.root === 'module';
        });
        let result = withEphemeral(unknownValue(schema.valueType), true);
        if (!options.deferEphemeralResources && !containsUnknownValue(config) && !hasApplyDependencies) {
          const configWire = encodeDynamicValue(config, schema.valueType);
          const validation = await validateProviderEphemeralConfiguration(runtime.connection, resource.type, configWire);
          throwProviderDiagnostics(validation.diagnostics, runtime.source, instanceResource.fullAddress);
          const response = await openProviderEphemeralResource(runtime.connection, resource.type, configWire);
          throwProviderDiagnostics(response.diagnostics, runtime.source, instanceResource.fullAddress);
          if (!hasDeferredResult(response.deferred)) {
            ephemeralLeases.push(new ProviderEphemeralLease(
              runtime.connection,
              resource.type,
              (diagnostics) => throwProviderDiagnostics(diagnostics, runtime.source, instanceResource.fullAddress),
              bytes(response.private),
              response.renew_at,
            ));
            const resultWire = dynamicMessage(response.result, `Provider returned no result for ${instanceResource.fullAddress}.`);
            result = withEphemeral(markSchemaSensitive(decodeDynamicValue(resultWire, schema.valueType), schema), true);
            if (result.state !== 'known' || containsUnknownValue(result)) {
              throw new Error(`Provider ${runtime.source} returned an incomplete value for ${instanceResource.fullAddress}.`);
            }
          }
        }
        checkConditions(conditions.postconditions, 'ephemeral', 'postcondition', expanded.scope, 'plan', result, conditionDiagnostics);
        ephemeralValuesPresent = true;
        instanceValues.set(providerInstanceKeyId(expanded.key), {
          ...(expanded.key ? { key: expanded.key } : {}),
          value: result,
        });
        providerEphemeralOperations.push(createProviderEphemeralOperation(
          instanceResource,
          runtime,
          expanded.scope,
          options.moduleAddress,
        ));
        ephemeralValues.set(resource.address, providerInstanceGroupValue(eachMode, instanceValues));
        refreshScopeWithLocals();
      }
      ephemeralValues.set(resource.address, providerInstanceGroupValue(eachMode, instanceValues));
      refreshScopeWithLocals();
    }
    await applyProviderStateMigrations();
    refreshScopeWithLocals();

    if (!options.destroy) {
      const planDataSources = async (sources: readonly DataConfiguration[]): Promise<void> => {
        await runDependencyTasks({
          tasks: sources,
          key: (data) => data.address,
          dependencies: (data) => data.dependencies,
          parallelism,
          execute: async (data) => {
            await ensureEphemeralLeasesHealthy();
            if (data.dependencies.some((dependency) => dependency.startsWith('terraform_data.'))) refreshBuiltinPlans();
            refreshResourceLocals();
            if (data.type === 'terraform_remote_state') {
              const dataScope = makeProviderScope(options.directory, options.workspace, variables, locals, resultByAddress, dataValues, moduleValues, scopeOptions);
              const expandedInstances = expandBlockInstances(data.block, dataScope);
              if (!expandedInstances.length) declareEmptyConditions(data.block, data.fullAddress);
              const eachMode = blockEachMode(data.block);
              const instanceValues = new Map<string, { readonly key?: InstanceKey; readonly value: TerraformValue }>();
              await runDependencyTasks({
                tasks: expandedInstances,
                key: (expanded) => providerInstanceKeyId(expanded.key),
                dependencies: () => [],
                parallelism,
                execute: (expanded) => instanceWork.run(async () => {
                  if (options.targetSelection && !options.targetSelection.allows(options.moduleAddress, 'data', data.type, data.name, expanded.key)) return;
                  checkConditions(lifecycleConditions(data.block).preconditions, 'data', 'precondition', expanded.scope, options.refreshOnly ? 'refresh' : 'plan', undefined, conditionDiagnostics, providerInstanceAddress(data.fullAddress, expanded.key));
                  const instanceData: DataConfiguration = {
                    ...data,
                    address: providerInstanceAddress(data.address, expanded.key),
                    fullAddress: providerInstanceAddress(data.fullAddress, expanded.key),
                    ...(expanded.key ? { instanceKey: expanded.key } : {}),
                    ...(expanded.eachMode ? { eachMode: expanded.eachMode } : {}),
                  };
                  configuredDataAddresses.add(instanceData.fullAddress);
                  const replay = options.nativeDataChanges?.get(instanceData.fullAddress);
                  if (options.nativeDataChanges) {
                    if (!replay || replay.provider !== 'provider["terraform.io/builtin/terraform"]') {
                      throw new PlanningError(`The saved plan does not contain matching data for ${instanceData.fullAddress}.`);
                    }
                    const value = replayNativeDataValue(replay, REMOTE_STATE_SCHEMA, true);
                    replayedNativeData.add(instanceData.fullAddress);
                    instanceValues.set(providerInstanceKeyId(expanded.key), { ...(expanded.key ? { key: expanded.key } : {}), value });
                    if (replay.deferred) dataReads.push(instanceData.fullAddress);
                    providerDataOperations.push(createRemoteStateOperation(instanceData, expanded.scope,
                      replay.deferred && !checkDataOwners.has(data.address) ? undefined : value, value, options.moduleAddress));
                    return;
                  }
                  const cached = providerDataInstanceValue(dataValues.get(data.address), eachMode, expanded.key);
                  const hasResourceDependencies = data.dependencies.some((dependency) => {
                    if (dependency.startsWith('data.')) return false;
                    const relative = options.moduleAddress && dependency.startsWith(`${options.moduleAddress}.`)
                      ? dependency.slice(options.moduleAddress.length + 1) : dependency;
                    const changes = [...triggerChanges].filter(([address]) => address === relative || address.startsWith(`${relative}[`));
                    return changes.length === 0 || changes.some(([, change]) => change.action !== 'no-op');
                  });
                  const hasUnresolvedDataDependencies = data.dependencies.some((dependency) => {
                    const value = dataValues.get(dependency);
                    return dependency.startsWith('data.') && !!value && containsUnknownValue(value);
                  });
                  const config = evaluateProviderBlock(data.block, REMOTE_STATE_SCHEMA, expanded.scope, { role: 'data' });
                  let value = cached && cached.state === 'known' && !containsUnknownValue(cached) ? cached : undefined;
                  if (!value && !hasResourceDependencies && !hasUnresolvedDataDependencies) {
                    if (!containsUnknownValue(config)) {
                      const override = findTestOverride(options.testOverrides, 'data', instanceData.fullAddress);
                      if (override) {
                        const fields = new Map(config.value as ReadonlyMap<string, TerraformValue>);
                        fields.set('outputs', override.values.get('outputs') ?? nullValue());
                        value = objectValue(fields);
                      }
                      try {
                        if (!value) value = await readPlannedData(instanceData.fullAddress, options.onDataRead, () => readRemoteState(config, options.directory));
                      } catch (error) {
                        const owner = checkDataOwners.get(data.address);
                        if (!owner || !(error instanceof Error) || !error.message.startsWith('Provider ')) throw error;
                        checkDataFailures.set(owner, checkDataFailure(error, data.block));
                        failedCheckDataReads.add(instanceData.fullAddress);
                      }
                    }
                  }
                  if (!value) dataReads.push(instanceData.fullAddress);
                  const partialFields = new Map(config.value as ReadonlyMap<string, TerraformValue>);
                  partialFields.set('outputs', unknownValue(dynamicType));
                  const partial = objectValue(partialFields);
                  instanceValues.set(providerInstanceKeyId(expanded.key), {
                    ...(expanded.key ? { key: expanded.key } : {}),
                    value: value ?? partial,
                  });
                  providerDataOperations.push(createRemoteStateOperation(instanceData, expanded.scope, value, partial, options.moduleAddress));
                }),
              });
              for (const expanded of expandedInstances) {
                const value = instanceValues.get(providerInstanceKeyId(expanded.key))?.value;
                if (value) checkConditions(lifecycleConditions(data.block).postconditions, 'data', 'postcondition', expanded.scope, options.refreshOnly ? 'refresh' : 'plan', value, conditionDiagnostics, providerInstanceAddress(data.fullAddress, expanded.key));
              }
              dataValues.set(data.address, providerInstanceGroupValue(eachMode, instanceValues));
              dataInstanceAddresses.set(data.address, expandedInstances
                .filter((instance) => instanceValues.has(providerInstanceKeyId(instance.key)))
                .map((instance) => providerInstanceAddress(data.address, instance.key)));
              return;
            }
            const selection = selectProvider(data.block, data.type, requirements);
            const runtime = await getRuntime(selection.localName, selection.alias);
            const dataSchema = runtime.schema.dataSources.get(data.type);
            if (!dataSchema) throw new Error(`Provider ${JSON.stringify(runtime.source)} does not define data source ${JSON.stringify(data.type)}.`);
            const dataScope = makeProviderScope(options.directory, options.workspace, variables, locals, resultByAddress, dataValues, moduleValues, scopeOptions);
            const expandedInstances = expandBlockInstances(data.block, dataScope);
            if (!expandedInstances.length) declareEmptyConditions(data.block, data.fullAddress);
            const eachMode = blockEachMode(data.block);
            const instanceValues = new Map<string, { readonly key?: InstanceKey; readonly value: TerraformValue }>();
            await runDependencyTasks({
              tasks: expandedInstances,
              key: (expanded) => providerInstanceKeyId(expanded.key),
              dependencies: () => [],
              parallelism,
              execute: (expanded) => instanceWork.run(async () => {
                if (options.targetSelection && !options.targetSelection.allows(options.moduleAddress, 'data', data.type, data.name, expanded.key)) return;
                await ensureEphemeralLeasesHealthy();
                checkConditions(lifecycleConditions(data.block).preconditions, 'data', 'precondition', expanded.scope, options.refreshOnly ? 'refresh' : 'plan', undefined, conditionDiagnostics, providerInstanceAddress(data.fullAddress, expanded.key));
                const instanceData: DataConfiguration = {
                  ...data,
                  address: providerInstanceAddress(data.address, expanded.key),
                  fullAddress: providerInstanceAddress(data.fullAddress, expanded.key),
                  ...(expanded.key ? { instanceKey: expanded.key } : {}),
                  ...(expanded.eachMode ? { eachMode: expanded.eachMode } : {}),
                };
                const mockOperation = testMockOperation(runtime, dataSchema, 'data', data.type, instanceData.fullAddress, options.testOverrides);
                configuredDataAddresses.add(instanceData.fullAddress);
                const instanceScope = expanded.scope;
                const replay = options.nativeDataChanges?.get(instanceData.fullAddress);
                if (options.nativeDataChanges) {
                  if (!replay || replay.provider !== providerAddressForRuntime(runtime)) {
                    throw new PlanningError(`The saved plan does not contain matching data for ${instanceData.fullAddress}.`);
                  }
                  const value = replayNativeDataValue(replay, dataSchema, false);
                  replayedNativeData.add(instanceData.fullAddress);
                  instanceValues.set(providerInstanceKeyId(expanded.key), { ...(expanded.key ? { key: expanded.key } : {}), value });
                  if (replay.deferred) dataReads.push(instanceData.fullAddress);
                  const operation = createProviderDataOperation(instanceData, runtime, instanceScope,
                    replay.deferred ? undefined : Buffer.from(encodeDynamicValue(value, dataSchema.valueType).msgpack ?? []).toString('base64'),
                    options.moduleAddress);
                  providerDataOperations.push({ ...operation,
                    ...(replay.deferred && !checkDataOwners.has(data.address)
                      ? { planned_partial_value: replay.planned!.toString('base64') } : {}),
                    sensitive_paths: serializedSensitiveAttributePaths(value),
                    dependencies: resolveInstanceDependencies(data.dependencies, resourceInstanceAddresses, dataInstanceAddresses, options.moduleAddress),
                  });
                  return;
                }
                const cachedValue = providerDataInstanceValue(dataValues.get(data.address), eachMode, expanded.key);
                if (cachedValue && cachedValue.state === 'known' && !containsUnknownValue(cachedValue)) {
                  instanceValues.set(providerInstanceKeyId(expanded.key), {
                    ...(expanded.key ? { key: expanded.key } : {}),
                    value: cachedValue,
                  });
                  const operation = createProviderDataOperation(
                    instanceData,
                    runtime,
                    instanceScope,
                    Buffer.from(dynamicMessage(encodeDynamicValue(cachedValue, dataSchema.valueType), 'Planned data source value is unavailable.').msgpack ?? []).toString('base64'),
                    options.moduleAddress,
                    options.testOverrides,
                  );
                  providerDataOperations.push({
                    ...operation,
                    dependencies: resolveInstanceDependencies(data.dependencies, resourceInstanceAddresses, dataInstanceAddresses, options.moduleAddress),
                  });
                  return;
                }
                const hasResourceDependencies = data.dependencies.some((dependency) => {
                  if (dependency.startsWith('data.')) return false;
                  const relative = options.moduleAddress && dependency.startsWith(`${options.moduleAddress}.`)
                    ? dependency.slice(options.moduleAddress.length + 1) : dependency;
                  const changes = [...triggerChanges].filter(([address]) => address === relative || address.startsWith(`${relative}[`));
                  return changes.length === 0 || changes.some(([, change]) => change.action !== 'no-op');
                });
                const hasUnresolvedDataDependencies = data.dependencies.some((dependency) => {
                  const value = dataValues.get(dependency);
                  return dependency.startsWith('data.') && !!value && containsUnknownValue(value);
                });
                let deferred = hasResourceDependencies || hasUnresolvedDataDependencies;
                let configWire: ProtocolDynamicValue | undefined;
                if (!deferred) {
                  const configValue = evaluateProviderBlock(data.block, dataSchema, instanceScope, { role: 'data' });
                  configWire = encodeDynamicValue(configValue, dataSchema.valueType);
                  deferred = containsUnknownValue(configValue);
                }
                if (!deferred && configWire && !mockOperation) {
                  const validation = await validateProviderDataConfiguration(runtime.connection, data.type, configWire);
                  throwProviderDiagnostics(validation.diagnostics, runtime.source, instanceData.fullAddress);
                }
                try {
                  if (!deferred && configWire) {
                    if (mockOperation) {
                      const configValue = decodeDynamicValue(configWire, dataSchema.valueType);
                      const value = applyProviderMockValues(
                        configValue,
                        dataSchema,
                        mockOperation.defaults,
                        mockOperation.overrideDuring === 'plan',
                      );
                      if (value.state !== 'known' || containsUnknownValue(value)) {
                        deferred = true;
                      } else {
                        instanceValues.set(providerInstanceKeyId(expanded.key), {
                          ...(expanded.key ? { key: expanded.key } : {}),
                          value,
                        });
                        const operation = createProviderDataOperation(
                          instanceData,
                          runtime,
                          instanceScope,
                          Buffer.from(dynamicMessage(encodeDynamicValue(value, dataSchema.valueType), 'Planned data source value is unavailable.').msgpack ?? []).toString('base64'),
                          options.moduleAddress,
                          options.testOverrides,
                        );
                        providerDataOperations.push({
                          ...operation,
                          dependencies: resolveInstanceDependencies(data.dependencies, resourceInstanceAddresses, dataInstanceAddresses, options.moduleAddress),
                        });
                      }
                    } else {
                      const value = await readPlannedData(instanceData.fullAddress, options.onDataRead, async () => {
                        const response = await runtime.connection.call('readDataSource', { type_name: data.type, config: configWire });
                        throwProviderDiagnostics(response.diagnostics, runtime.source, instanceData.fullAddress);
                        if (hasDeferredResult(response.deferred)) return undefined;
                        const wire = dynamicMessage(response.state, `Provider returned no state for ${instanceData.fullAddress}.`);
                        const value = markSchemaSensitive(decodeDynamicValue(wire, dataSchema.valueType), dataSchema);
                        if (value.state !== 'known' || containsUnknownValue(value)) {
                          throw new Error(`Provider ${runtime.source} returned an incomplete value for ${instanceData.fullAddress}.`);
                        }
                        return value;
                      });
                      if (!value) {
                        deferred = true;
                      } else {
                        instanceValues.set(providerInstanceKeyId(expanded.key), {
                          ...(expanded.key ? { key: expanded.key } : {}),
                          value,
                        });
                        const operation = createProviderDataOperation(
                          instanceData,
                          runtime,
                          instanceScope,
                          Buffer.from(dynamicMessage(encodeDynamicValue(value, dataSchema.valueType), 'Planned data source value is unavailable.').msgpack ?? []).toString('base64'),
                          options.moduleAddress,
                          options.testOverrides,
                        );
                        providerDataOperations.push({
                          ...operation,
                          dependencies: resolveInstanceDependencies(data.dependencies, resourceInstanceAddresses, dataInstanceAddresses, options.moduleAddress),
                        });
                      }
                    }
                  }
                } catch (error) {
                  const owner = checkDataOwners.get(data.address);
                  if (!owner || !(error instanceof Error) || !error.message.startsWith('Provider ')) throw error;
                  checkDataFailures.set(owner, checkDataFailure(error, data.block));
                  failedCheckDataReads.add(instanceData.fullAddress);
                  deferred = true;
                }
                if (deferred) {
                  const unknown = unknownValue(dataSchema.valueType);
                  instanceValues.set(providerInstanceKeyId(expanded.key), {
                    ...(expanded.key ? { key: expanded.key } : {}),
                    value: unknown,
                  });
                  pendingDataOperations.push({ data: instanceData, runtime, scope: instanceScope });
                  dataReads.push(instanceData.fullAddress);
                }
              }),
            });
            for (const expanded of expandedInstances) {
              const value = instanceValues.get(providerInstanceKeyId(expanded.key))?.value;
              if (value) checkConditions(lifecycleConditions(data.block).postconditions, 'data', 'postcondition', expanded.scope, options.refreshOnly ? 'refresh' : 'plan', value, conditionDiagnostics, providerInstanceAddress(data.fullAddress, expanded.key));
            }
            dataValues.set(data.address, providerInstanceGroupValue(eachMode, instanceValues));
            dataInstanceAddresses.set(data.address, expandedInstances
              .filter((instance) => instanceValues.has(providerInstanceKeyId(instance.key)))
              .map((instance) => providerInstanceAddress(data.address, instance.key)));
          },
        });
      };
      const planResource = async (resource: ResourceConfiguration): Promise<void> => {
        await ensureEphemeralLeasesHealthy();
        if (resource.dependencies.some((dependency) => dependency.startsWith('terraform_data.'))) refreshBuiltinPlans();
        refreshResourceLocals();
        validateResourceProvisionerConfig(resource.block);
        const selection = selectProvider(resource.block, resource.type, requirements);
        const runtime = await getRuntime(selection.localName, selection.alias);
        const resourceSchema = runtime.schema.resources.get(resource.type);
        if (!resourceSchema) throw new Error(`Provider ${JSON.stringify(runtime.source)} does not define resource ${JSON.stringify(resource.type)}.`);
        const resourceScope = makeProviderScope(options.directory, options.workspace, variables, locals, resultByAddress, dataValues, moduleValues, scopeOptions);
        const expandedInstances = expandBlockInstances(resource.block, resourceScope);
        if (!expandedInstances.length) declareEmptyConditions(resource.block, resource.fullAddress);
        const references = resourceScopeReferences(resource.block, localExpressions, resourceTypeRoots);
        const resourceRoots = new Map([...resourceTypeRoots, 'terraform_data', 'resource', 'data', 'ephemeral']
          .flatMap((root) => scopeWithLocals[root] ? [[root, scopeWithLocals[root]!] as const] : []));
        const savedScope = (scope: Readonly<Record<string, TerraformValue>>): string => {
          const complete = { ...scope, ...Object.fromEntries(resourceRoots) };
          return encodeSafeScope(selectResourceScope(complete, references, resourceTypeRoots));
        };
        const encodedResourceScope = savedScope(resourceScope);
        resourceProvisionerContexts.set(resource.fullAddress, {
          resource_block: resource.block,
          resource_scope: encodedResourceScope,
        });
        const eachMode = blockEachMode(resource.block);
        const instanceValues = new Map<string, { readonly key?: InstanceKey; readonly value: TerraformValue }>();
        await runDependencyTasks({
          tasks: expandedInstances,
          key: (expanded) => providerInstanceKeyId(expanded.key),
          dependencies: () => [],
          parallelism,
          execute: (expanded) => instanceWork.run(async () => {
            if (options.targetSelection && !options.targetSelection.allows(options.moduleAddress, 'resource', resource.type, resource.name, expanded.key)) return;
            await ensureEphemeralLeasesHealthy();
            const instanceAddress = providerInstanceAddress(resource.fullAddress, expanded.key);
            resourceProvisionerContexts.set(instanceAddress, {
              resource_block: resource.block,
              resource_scope: savedScope(expanded.scope),
            });
            const instanceResource: ResourceConfiguration = {
              ...resource,
              address: providerInstanceAddress(resource.address, expanded.key),
              fullAddress: instanceAddress,
              ...(expanded.key ? { instanceKey: expanded.key } : {}),
              ...(expanded.eachMode ? { eachMode: expanded.eachMode } : {}),
            };
            const mockOperation = testMockOperation(runtime, resourceSchema, 'resource', resource.type, instanceAddress, options.testOverrides);
            configuredAddresses.add(instanceAddress);
            const storedPrior = findPriorResource(planningState, resource.type, resource.name, options.moduleAddress, resourceSchema, expanded.key);
            const replay = options.nativeResourceChanges?.get(instanceAddress);
            if (options.nativeResourceChanges && !options.refreshOnly && (!replay || replay.action === 'delete')) {
              throw new PlanningError(`The saved plan does not contain a matching change for ${instanceAddress}.`);
            }
            if (replay) {
              validateNativeProviderPrior(replay, storedPrior, resourceSchema, providerAddressForRuntime(runtime), instanceAddress,
                runtime.schema.resourceIdentities.get(resource.type));
              replayedNativeChanges.add(instanceAddress);
            }
            const planBeforeRefresh = !!options.minimalRefresh && !options.destroy && !options.refreshOnly
              && !!storedPrior && storedPrior.instance.schemaVersion === BigInt(resourceSchema.version);
            let prior = storedPrior
              ? await refreshPriorResource(runtime, resource.type, storedPrior, resourceSchema, !options.nativeResourceChanges && !replay && !mockOperation && !planBeforeRefresh && (options.refresh ?? true))
              : undefined;
            const instanceScope = expanded.scope;
            if (options.refreshOnly) {
              if (prior) {
                const conditions = lifecycleConditions(resource.block);
                checkConditions(conditions.preconditions, 'resource', 'precondition', instanceScope, 'refresh', undefined, conditionDiagnostics);
                checkConditions(conditions.postconditions, 'resource', 'postcondition', instanceScope, 'refresh', prior.value, conditionDiagnostics);
              }
              instanceValues.set(providerInstanceKeyId(expanded.key), {
                ...(expanded.key ? { key: expanded.key } : {}),
                value: prior?.value ?? unknownValue(dynamicType),
              });
              const dependencies = dependenciesFor(resource, orderedResources, dataSourceBlocks);
              const refreshOperation = storedPrior
                ? createRefreshOnlyProviderOperation(
                  runtime,
                  resource.type,
                  resource.name,
                  resourceSchema,
                  storedPrior,
                  prior,
                  options.moduleAddress,
                  expanded.key,
                  expanded.eachMode,
                  resolveInstanceDependencies(dependencies, resourceInstanceAddresses, dataInstanceAddresses, options.moduleAddress),
                  runtime.providerModuleAddress,
                  mockOperation,
                )
                : undefined;
              if (refreshOperation) operations.push(refreshOperation);
              return;
            }
            const conditions = lifecycleConditions(resource.block);
            checkConditions(conditions.preconditions, 'resource', 'precondition', instanceScope, 'plan', undefined, conditionDiagnostics, instanceAddress);
            const trigger = replaceTriggeredBy(resource.block, resource.address, instanceScope, triggerResources, triggerChanges);
            const originalConfig = evaluateProviderBlock(resource.block, resourceSchema, instanceScope, { role: 'resource' });
            ephemeralValuesPresent ||= containsEphemeralValue(originalConfig);
            const requestedReplace = options.forceReplaceAddresses?.includes(instanceResource.fullAddress) === true;
            let changePlan = replay
              ? replayProviderChange(replay, resource.block, resourceSchema, prior, originalConfig, runtime.schema.resourceIdentities.get(resource.type))
              : await planProviderResourceChange(runtime, resource, resourceSchema, prior, originalConfig, mockOperation, instanceAddress);
            let action = replay?.action ?? plannedProviderAction(prior, changePlan, requestedReplace || !!trigger, !!mockOperation);
            if (planBeforeRefresh && action !== 'no-op' && storedPrior && !mockOperation) {
              prior = await refreshPriorResource(runtime, resource.type, storedPrior, resourceSchema, true);
              changePlan = await planProviderResourceChange(runtime, resource, resourceSchema, prior, originalConfig, mockOperation, instanceAddress);
              action = plannedProviderAction(prior, changePlan, requestedReplace || !!trigger, false);
            }
            const priorValue = prior ? prior.value : nullValue();
            const priorWire = encodeDynamicValue(priorValue, resourceSchema.valueType);
            const forceReplace = !!prior && (replay?.forceReplace || requestedReplace || !!trigger);
            const requiresReplace = changePlan.requiresReplace;
            let { configValue, plannedWire, plannedPrivate, plannedValue, plannedIdentity } = changePlan;
            if (action !== 'create' && action !== 'replace' && plannedIdentity && containsUnknownValue(plannedIdentity)) {
              throw new Error(`Provider ${runtime.source} returned an unknown identity for ${instanceAddress}.`);
            }
            if (action === 'replace' && !replay) {
              configValue = originalConfig;
              const createProposed = stripWriteOnlyValues(proposeProviderState(resourceSchema, nullValue(), originalConfig), resourceSchema);
              if (mockOperation) {
                plannedValue = applyProviderMockValues(createProposed, resourceSchema, mockOperation.defaults, mockOperation.overrideDuring === 'plan');
                plannedWire = encodeDynamicValue(plannedValue, resourceSchema.valueType);
              } else {
                const response = await runtime.connection.call('planResourceChange', {
                  type_name: resource.type,
                  prior_state: encodeDynamicValue(nullValue(), resourceSchema.valueType),
                  proposed_new_state: encodeDynamicValue(createProposed, resourceSchema.valueType),
                  config: encodeDynamicValue(originalConfig, resourceSchema.valueType),
                  prior_private: plannedPrivate,
                  ...plannedIdentity && runtime.schema.resourceIdentities.get(resource.type)
                    ? { prior_identity: identityEnvelope(plannedIdentity, runtime.schema.resourceIdentities.get(resource.type)!) } : {},
                  client_capabilities: { write_only_attributes_allowed: true },
                });
                throwProviderDiagnostics(response.diagnostics, runtime.source, instanceResource.fullAddress);
                if (hasDeferredResult(response.deferred)) throw new Error(`Provider ${runtime.source} deferred planning ${instanceResource.fullAddress}; deferred changes are not supported yet.`);
                plannedWire = dynamicMessage(response.planned_state, `Provider returned no replacement state for ${instanceResource.fullAddress}.`);
                const decoded = decodeDynamicValue(plannedWire, resourceSchema.valueType);
                assertNoWriteOnlyValues(decoded, resourceSchema, instanceResource.fullAddress);
                plannedValue = inheritSensitiveMarks(markSchemaSensitive(decoded, resourceSchema), createProposed);
                plannedPrivate = bytes(response.planned_private);
                plannedIdentity = readIdentityEnvelope(response.planned_identity, runtime.schema.resourceIdentities.get(resource.type), instanceAddress, true);
              }
            }
            if (action === 'replace' && replay) configValue = originalConfig;
            triggerChanges.set(instanceResource.address, {
              action, before: priorValue, after: action === 'no-op' ? priorValue : plannedValue,
              attributes: new Set([...resourceSchema.attributes.keys(), ...resourceSchema.nestedBlocks.keys()]),
            });
            if (action === 'replace') assertDestroyAllowed(resource.block, instanceAddress);
            checkConditions(conditions.postconditions, 'resource', 'postcondition', instanceScope, 'plan', action === 'no-op' ? priorValue : plannedValue, conditionDiagnostics, instanceAddress);
            instanceValues.set(providerInstanceKeyId(expanded.key), {
              ...(expanded.key ? { key: expanded.key } : {}),
              value: action === 'no-op' ? priorValue : plannedValue,
            });
            if (action === 'no-op') {
              if (!options.invokeAction) noOpAddresses.push(instanceResource.fullAddress);
              const stateChanged = !!storedPrior && !!prior && (!storedPrior.value
                || storedPrior.instance.schemaVersion !== BigInt(resourceSchema.version)
                || !terraformValuesEqual(storedPrior.value, prior.value)
                || !storedPrior.privateState.equals(prior.privateState)
                || !storedIdentityMatches(storedPrior, prior, runtime.schema.resourceIdentities.get(resource.type)));
              const bindingChanged = !!storedPrior && storedPrior.resource.provider !== providerAddressForRuntime(runtime);
              if (storedPrior && prior && (stateChanged || bindingChanged)) {
                const refreshedWire = encodeDynamicValue(prior.value, resourceSchema.valueType);
                operations.push({
                  source: runtime.source,
                  provider_version: runtime.installed.version,
                  protocol_version: runtime.connection.protocolVersion,
                  provider_local_name: runtime.localName,
                  ...(runtime.alias ? { provider_alias: runtime.alias } : {}),
                  provider_config_explicit: runtime.providerConfigExplicit,
                  ...(runtime.providerModuleAddress ? { provider_module_address: runtime.providerModuleAddress } : {}),
                  type_name: resource.type,
                  resource_name: resource.name,
                  ...(expanded.key ? { instance_key: expanded.key } : {}),
                  ...(expanded.eachMode ? { each_mode: expanded.eachMode } : {}),
                  action: 'update',
                  refresh_only: true,
                  ...(!stateChanged && bindingChanged ? { binding_only: true } : {}),
                  resource_block: resource.block,
                  resource_scope: savedScope(instanceScope),
                  ...conditionScopeMetadata(instanceScope),
                  schema_version: resourceSchema.version,
                  ...providerConfigPlanFields(runtime),
                  resource_config: Buffer.from(dynamicMessage(encodeDynamicValue(stripEphemeralValues(configValue), resourceSchema.valueType), 'Resource config is unavailable.').msgpack ?? []).toString('base64'),
                  prior_state: Buffer.from(dynamicMessage(encodeDynamicValue(storedPrior.value ?? prior.value, resourceSchema.valueType), 'Stored prior state is unavailable.').msgpack ?? []).toString('base64'),
                  planned_state: Buffer.from(dynamicMessage(refreshedWire, 'Refreshed state is unavailable.').msgpack ?? []).toString('base64'),
                  sensitive_paths: serializedSensitiveAttributePaths(prior.value),
                  prior_private: storedPrior.privateState.toString('base64'),
                  planned_private: prior.privateState.toString('base64'),
                  ...providerIdentityFields(runtime.schema.resourceIdentities.get(resource.type), prior.identity, prior.identity),
                  ...(mockOperation ? { test_mock: mockOperation } : {}),
                  dependencies: resolveInstanceDependencies(
                    dependenciesFor(resource, orderedResources, dataSourceBlocks),
                    resourceInstanceAddresses,
                    dataInstanceAddresses,
                    options.moduleAddress,
                  ),
                  ...(options.moduleAddress ? { module_address: options.moduleAddress } : {}),
                });
              } else if (conditions.preconditions.length || conditions.postconditions.length) {
                providerConditionOperations.push(makeConditionOnlyOperation(
                  instanceAddress, resource.block, instanceScope, priorValue,
                  resolveInstanceDependencies(dependenciesFor(resource, orderedResources, dataSourceBlocks), resourceInstanceAddresses, dataInstanceAddresses, options.moduleAddress),
                  options.moduleAddress,
                  localExpressions,
                ));
              }
              return;
            }
            const dependencies = dependenciesFor(resource, orderedResources, dataSourceBlocks);
            changes.push({
              address: instanceResource.fullAddress,
              action,
              ...(action === 'replace' && prior?.instance.status !== 'tainted' && Array.isArray(requiresReplace) && requiresReplace.length
                ? { replace_paths: replacementPaths(requiresReplace) } : {}),
              ...(trigger ? { reason: 'replace by triggers' }
                : action === 'replace' && prior?.instance.status === 'tainted' ? { reason: 'resource is tainted' }
                  : forceReplace && requestedReplace ? { reason: 'replace by request' }
                    : action === 'replace' && Array.isArray(requiresReplace) && requiresReplace.length ? { reason: 'cannot update' } : {}),
            });
            operations.push({
              source: runtime.source,
              provider_version: runtime.installed.version,
              protocol_version: runtime.connection.protocolVersion,
              provider_local_name: runtime.localName,
              ...(runtime.alias ? { provider_alias: runtime.alias } : {}),
              provider_config_explicit: runtime.providerConfigExplicit,
              ...(runtime.providerModuleAddress ? { provider_module_address: runtime.providerModuleAddress } : {}),
              type_name: resource.type,
              resource_name: resource.name,
              ...(expanded.key ? { instance_key: expanded.key } : {}),
              ...(expanded.eachMode ? { each_mode: expanded.eachMode } : {}),
              ...(options.moduleAddress ? { module_address: options.moduleAddress } : {}),
              action,
              ...(prior?.instance.status === 'tainted' ? { prior_tainted: true } : {}),
              ...(forceReplace ? { force_replace: true } : {}),
              resource_block: resource.block,
              resource_scope: savedScope(instanceScope),
              ...conditionScopeMetadata(instanceScope),
              schema_version: resourceSchema.version,
              ...providerConfigPlanFields(runtime),
              resource_config: Buffer.from(dynamicMessage(encodeDynamicValue(stripEphemeralValues(configValue), resourceSchema.valueType), 'Resource config is unavailable.').msgpack ?? []).toString('base64'),
              prior_state: Buffer.from(dynamicMessage(priorWire, 'Prior resource state is unavailable.').msgpack ?? []).toString('base64'),
              planned_state: Buffer.from(dynamicMessage(plannedWire, 'Planned resource state is unavailable.').msgpack ?? []).toString('base64'),
              sensitive_paths: serializedSensitiveAttributePaths(plannedValue),
              prior_private: prior?.privateState.toString('base64') ?? '',
              planned_private: plannedPrivate.toString('base64'),
              ...providerIdentityFields(runtime.schema.resourceIdentities.get(resource.type), prior?.identity, plannedIdentity),
              ...(mockOperation ? { test_mock: mockOperation } : {}),
              dependencies: resolveInstanceDependencies(dependencies, resourceInstanceAddresses, dataInstanceAddresses, options.moduleAddress),
            });
          }),
        });
        resultByAddress.set(resource.address, providerInstanceGroupValue(eachMode, instanceValues));
        completedProviderResources.add(resource.address);
        resourceInstanceAddresses.set(resource.address, expandedInstances
          .filter((instance) => instanceValues.has(providerInstanceKeyId(instance.key)))
          .map((instance) => providerInstanceAddress(resource.address, instance.key)));
      };
      type PlanningTask =
        | { readonly kind: 'resource'; readonly configuration: ResourceConfiguration }
        | { readonly kind: 'data'; readonly configuration: DataConfiguration };
      const tasks = new Map<string, PlanningTask>([
        ...orderedResources.map((configuration) => [configuration.address, { kind: 'resource', configuration }] as const),
        ...orderedDataSources.filter((data) => !checkDataOwners.has(data.address))
          .map((configuration) => [configuration.address, { kind: 'data', configuration }] as const),
      ]);
      const planned = new Set<string>();
      const referenceAddress = (reference: TraversalExpression): string | undefined => {
        const first = firstAttribute(reference);
        if (!first) return undefined;
        if (reference.root === 'data' || reference.root === 'resource') {
          const second = secondAttribute(reference);
          return second ? reference.root === 'data' ? `data.${first}.${second}` : `${first}.${second}` : undefined;
        }
        return `${reference.root}.${first}`;
      };
      const expandedDependencies = (addresses: Iterable<string>): string[] => {
        const dependencies = new Set<string>();
        const visitedBuiltins = new Set<string>();
        const visit = (address: string): void => {
          if (tasks.has(address)) {
            dependencies.add(address);
            return;
          }
          const builtin = builtinBlocks.get(address);
          if (!builtin || visitedBuiltins.has(address)) return;
          visitedBuiltins.add(address);
          for (const reference of referencesInBodyWithLocals(builtin, localExpressions)) {
            const dependency = referenceAddress(reference);
            if (dependency) visit(dependency);
          }
        };
        for (const address of addresses) visit(address);
        return [...dependencies];
      };
      const planTasks = async (addresses: ReadonlySet<string>): Promise<void> => {
        await runDependencyTasks({
          tasks: [...tasks.values()].filter((task) => addresses.has(task.configuration.address) && !planned.has(task.configuration.address)),
          key: (task) => task.configuration.address,
          dependencies: (task) => expandedDependencies(task.configuration.dependencies),
          parallelism,
          execute: async (task) => {
            if (task.kind === 'resource') await planResource(task.configuration);
            else await planDataSources([task.configuration]);
            planned.add(task.configuration.address);
          },
        });
      };
      const planReferences: PlanProviderReferences = async (blocks) => {
        const required = new Set<string>();
        let needsBuiltins = false;
        const visit = (address: string): void => {
          const task = tasks.get(address);
          if (task) {
            if (required.has(address)) return;
            required.add(address);
            for (const dependency of task.configuration.dependencies) visit(dependency);
            return;
          }
          const builtin = builtinBlocks.get(address);
          if (!builtin || needsVisitedBuiltins.has(address)) return;
          needsVisitedBuiltins.add(address);
          needsBuiltins = true;
          for (const reference of referencesInBodyWithLocals(builtin, localExpressions)) {
            const dependency = referenceAddress(reference);
            if (dependency) visit(dependency);
          }
        };
        const needsVisitedBuiltins = new Set<string>();
        for (const block of blocks) {
          const relevant = block.type === 'module' ? {
            ...block,
            body: { ...block.body, items: block.body.items.filter((item) =>
              item.kind !== 'attribute' || !['source', 'version', 'providers'].includes(item.name)) },
          } : block;
          for (const reference of referencesInBodyWithLocals(relevant, localExpressions)) {
            const address = referenceAddress(reference);
            if (address) visit(address);
          }
        }
        await planTasks(required);
        if (needsBuiltins) refreshBuiltinPlans();
        refreshResourceLocals();
        return { resourceValues: new Map(resultByAddress), dataValues: new Map(dataValues) };
      };
      const stateAfterChildren = await options.afterEphemeralResources?.(ephemeralValues, planningState, planReferences);
      if (stateAfterChildren) planningState = stateAfterChildren;
      refreshResourceLocals();
      await planTasks(new Set(tasks.keys()));
      if (checkDataOwners.size) {
        refreshBuiltinPlans();
        await planDataSources(orderedDataSources.filter((data) => checkDataOwners.has(data.address)));
      }
    } else {
      const stateAfterChildren = await options.afterEphemeralResources?.(ephemeralValues, planningState, async () => ({
        resourceValues: new Map(resultByAddress), dataValues: new Map(dataValues),
      }));
      if (stateAfterChildren) planningState = stateAfterChildren;
      refreshResourceLocals();
    }

    for (const resource of planningState.resources) {
      if (resource.mode !== 'data' || resource.module !== options.moduleAddress) continue;
      if (!selected(`data.${resource.type}.${resource.name}`)) continue;
      const instances = resource.instances.length > 0 ? resource.instances : [undefined];
      for (const instance of instances) {
        const key = instance ? providerStateInstanceKey(instance) : undefined;
        if (options.targetSelection && !options.targetSelection.allows(options.moduleAddress, 'data', resource.type, resource.name, key)) continue;
        const address = instance ? stateResourceAddress(resource, instance) : `${resource.module ? `${resource.module}.` : ''}data.${resource.type}.${resource.name}`;
        if (configuredDataAddresses.has(address) && !options.destroy) continue;
        const instanceKey = instance ? providerStateInstanceKey(instance) : undefined;
        const eachMode = resource.eachMode === 'list' || resource.eachMode === 'map'
          ? resource.eachMode
          : instanceKey?.kind === 'number' ? 'list' : instanceKey ? 'map' : undefined;
        providerDataRemovals.push({
          type_name: resource.type,
          data_name: resource.name,
          ...(instanceKey ? { instance_key: instanceKey } : {}),
          ...(eachMode ? { each_mode: eachMode } : {}),
          ...(resource.module ? { module_address: resource.module } : {}),
        });
      }
    }

    for (const stateEntry of providerStateEntries(planningState, options.moduleAddress, true)) {
      if (!selected(`${stateEntry.resource.type}.${stateEntry.resource.name}`)) continue;
      if (options.targetSelection && !options.targetSelection.allows(options.moduleAddress, 'resource', stateEntry.resource.type, stateEntry.resource.name, providerStateInstanceKey(stateEntry.instance))) continue;
      await ensureEphemeralLeasesHealthy();
      const address = stateResourceAddress(stateEntry.resource, stateEntry.instance);
      if ((options.providerStateMigrations ?? []).some((migration) => stateMoveSourceMatches(migration.from, migration.to, address))) continue;
      const deposedKey = stateEntry.instance.deposed;
      if (deposedKey && options.refreshOnly) continue;
      if (!deposedKey && configuredAddresses.has(address) && !options.destroy) continue;
      const instanceKey = providerStateInstanceKey(stateEntry.instance);
      const eachMode = stateEntry.resource.eachMode === 'list' || stateEntry.resource.eachMode === 'map'
        ? stateEntry.resource.eachMode
        : instanceKey?.kind === 'number' ? 'list' : instanceKey ? 'map' : undefined;
      const source = providerAddressSource(stateEntry.resource.provider);
      const localName = stateEntry.resource.type.split('_', 1)[0]!;
      if (!sourceByLocalName.has(localName)) {
        requirements.push({ localName, source });
        sourceByLocalName.set(localName, source);
      }
      const alias = providerAddressAlias(stateEntry.resource.provider);
      const runtime = await getRuntime(localName, alias, source, providerAddressModule(stateEntry.resource.provider));
      const resourceSchema = runtime.schema.resources.get(stateEntry.resource.type);
      if (!resourceSchema) throw new Error(`Provider ${JSON.stringify(source)} does not define resource ${JSON.stringify(stateEntry.resource.type)} from state.`);
      const testMock = testMockOperation(runtime, resourceSchema, 'resource', stateEntry.resource.type, address, options.testOverrides);
      const storedPrior = priorFromState(stateEntry.resource, stateEntry.instance, resourceSchema);
      const replay = options.nativeResourceChanges?.get(address);
      if (options.nativeResourceChanges && !options.refreshOnly && (!replay || replay.action !== 'delete')) {
        throw new PlanningError(`The saved plan does not contain a matching deletion for ${address}.`);
      }
      if (replay) {
        validateNativeProviderPrior(replay, storedPrior, resourceSchema, providerAddressForRuntime(runtime), address,
          runtime.schema.resourceIdentities.get(stateEntry.resource.type));
        replayedNativeChanges.add(address);
      }
      const prior = await refreshPriorResource(
        runtime,
        stateEntry.resource.type,
        storedPrior,
        resourceSchema,
        !options.nativeResourceChanges && !replay && !testMock && !options.minimalRefresh && (options.refresh ?? true),
      );
      if (options.refreshOnly) {
        const refreshOperation = createRefreshOnlyProviderOperation(
          runtime,
          stateEntry.resource.type,
          stateEntry.resource.name,
          resourceSchema,
          storedPrior,
          prior,
          stateEntry.resource.module,
          instanceKey,
          eachMode,
          stateEntry.instance.dependencies,
          runtime.providerModuleAddress ?? providerAddressModule(stateEntry.resource.provider),
          testMock,
        );
        if (refreshOperation) operations.push(refreshOperation);
        continue;
      }
      const exactProvisionerContext = resourceProvisionerContexts.get(address);
      let resourceProvisionerContext = exactProvisionerContext
        ?? resourceProvisionerContexts.get(`${stateEntry.resource.module ? `${stateEntry.resource.module}.` : ''}${stateEntry.resource.type}.${stateEntry.resource.name}`);
      if (!exactProvisionerContext && resourceProvisionerContext && instanceKey?.kind === 'number') {
        const decodedScope = decodeDynamicValue(
          { msgpack: Buffer.from(resourceProvisionerContext.resource_scope, 'base64') },
          { kind: 'dynamic' },
        );
        if (decodedScope.state !== 'known' || decodedScope.type.kind !== 'object') {
          throw new Error(`Saved destroy scope for ${address} is invalid.`);
        }
        const scope = new Map(decodedScope.value as ReadonlyMap<string, TerraformValue>);
        scope.set('count', objectValue(new Map([['index', numberValue(BigInt(instanceKey.value))]])));
        resourceProvisionerContext = {
          ...resourceProvisionerContext,
          resource_scope: encodeSafeScope(Object.fromEntries(scope)),
        };
      }
      const nullValueForSchema: TerraformValue = { ...nullValue(), type: resourceSchema.valueType };
      const nullWire = encodeDynamicValue(nullValueForSchema, resourceSchema.valueType);
      if (!prior) {
        operations.push({
          source,
          provider_version: runtime.installed.version,
          protocol_version: runtime.connection.protocolVersion,
          provider_local_name: runtime.localName,
          ...(runtime.alias ? { provider_alias: runtime.alias } : {}),
          provider_config_explicit: runtime.providerConfigExplicit,
          ...providerModuleAddressField(runtime.providerModuleAddress ?? providerAddressModule(stateEntry.resource.provider)),
          type_name: stateEntry.resource.type,
          resource_name: stateEntry.resource.name,
          ...(instanceKey ? { instance_key: instanceKey } : {}),
          ...(eachMode ? { each_mode: eachMode } : {}),
          ...(stateEntry.resource.module ? { module_address: stateEntry.resource.module } : {}),
          action: 'delete',
          refresh_only: true,
          ...(deposedKey ? { deposed_key: deposedKey } : resourceProvisionerContext ?? {}),
          schema_version: resourceSchema.version,
          ...providerConfigPlanFields(runtime),
          resource_config: Buffer.from(dynamicMessage(nullWire, 'Resource config is unavailable.').msgpack ?? []).toString('base64'),
          prior_state: Buffer.from(dynamicMessage(
            storedPrior.value ? encodeDynamicValue(storedPrior.value, resourceSchema.valueType) : nullWire,
            'Stored prior state is unavailable.',
          ).msgpack ?? []).toString('base64'),
          planned_state: Buffer.from(dynamicMessage(nullWire, 'Null planned state is unavailable.').msgpack ?? []).toString('base64'),
          prior_private: storedPrior.privateState.toString('base64'),
          planned_private: '',
          ...(testMock ? { test_mock: testMock } : {}),
          dependencies: stateEntry.instance.dependencies,
        });
        continue;
      }
      const configuredResource = resourceBlocks.find((resource) => resource.type === stateEntry.resource.type && resource.name === stateEntry.resource.name);
      if (!deposedKey) assertDestroyAllowed(configuredResource?.block, address);
      if (testMock) {
        changes.push({ address, action: 'delete', ...(deposedKey ? { deposed_key: deposedKey, reason: 'deposed object' }
          : { reason: options.destroy ? 'destroy mode' : 'removed from configuration' }) });
        operations.push({
          source,
          provider_version: runtime.installed.version,
          protocol_version: runtime.connection.protocolVersion,
          provider_local_name: runtime.localName,
          ...(runtime.alias ? { provider_alias: runtime.alias } : {}),
          provider_config_explicit: runtime.providerConfigExplicit,
          ...providerModuleAddressField(runtime.providerModuleAddress ?? providerAddressModule(stateEntry.resource.provider)),
          type_name: stateEntry.resource.type,
          resource_name: stateEntry.resource.name,
          ...(instanceKey ? { instance_key: instanceKey } : {}),
          ...(eachMode ? { each_mode: eachMode } : {}),
          ...(stateEntry.resource.module ? { module_address: stateEntry.resource.module } : {}),
          action: 'delete',
          ...(deposedKey ? { deposed_key: deposedKey } : resourceProvisionerContext ?? {}),
          schema_version: resourceSchema.version,
          ...providerConfigPlanFields(runtime),
          resource_config: Buffer.from(dynamicMessage(nullWire, 'Resource config is unavailable.').msgpack ?? []).toString('base64'),
          prior_state: Buffer.from(dynamicMessage(encodeDynamicValue(prior.value, resourceSchema.valueType), 'Prior resource state is unavailable.').msgpack ?? []).toString('base64'),
          planned_state: Buffer.from(dynamicMessage(nullWire, 'Null planned state is unavailable.').msgpack ?? []).toString('base64'),
          prior_private: prior.privateState.toString('base64'),
          planned_private: '',
          test_mock: testMock,
          dependencies: stateEntry.instance.dependencies,
        });
        continue;
      }
      const priorWire = encodeDynamicValue(prior.value, resourceSchema.valueType);
      const response = replay || !runtime.supportsPlanDestroy ? {
        planned_state: nullWire, planned_private: replay?.privateState ?? prior.privateState,
      } : await runtime.connection.call('planResourceChange', {
        type_name: stateEntry.resource.type,
        prior_state: priorWire,
        proposed_new_state: nullWire,
        config: nullWire,
        prior_private: prior.privateState,
        ...prior.identity && runtime.schema.resourceIdentities.get(stateEntry.resource.type)
          ? { prior_identity: identityEnvelope(prior.identity, runtime.schema.resourceIdentities.get(stateEntry.resource.type)!) } : {},
        client_capabilities: { write_only_attributes_allowed: true },
      });
      throwProviderDiagnostics(response.diagnostics, source, address);
      if (hasDeferredResult(response.deferred)) {
        throw new Error(`Provider ${source} deferred planning ${address}; deferred changes are not supported yet.`);
      }
      const plannedWire = dynamicMessage(response.planned_state, `Provider returned no planned state for ${address}.`);
      const plannedValue = decodeDynamicValue(plannedWire, resourceSchema.valueType);
      if (plannedValue.state !== 'null') {
        throw new PlanningError(`Provider ${source} returned a non-null destroy plan for ${address}.`);
      }
      const action = resourceAction(prior.value, plannedValue, response.requires_replace);
      if (action === 'no-op') continue;
      triggerChanges.set(providerInstanceAddress(`${stateEntry.resource.type}.${stateEntry.resource.name}`, instanceKey), {
        action: 'delete', before: prior.value, after: nullValue(),
      });
      changes.push({ address, action: 'delete', ...(deposedKey ? { deposed_key: deposedKey, reason: 'deposed object' }
        : { reason: options.destroy ? 'destroy mode' : 'removed from configuration' }) });
      operations.push({
        source,
        provider_version: runtime.installed.version,
        protocol_version: runtime.connection.protocolVersion,
        provider_local_name: runtime.localName,
        ...(runtime.alias ? { provider_alias: runtime.alias } : {}),
        provider_config_explicit: runtime.providerConfigExplicit,
        ...providerModuleAddressField(runtime.providerModuleAddress ?? providerAddressModule(stateEntry.resource.provider)),
        type_name: stateEntry.resource.type,
        resource_name: stateEntry.resource.name,
        ...(instanceKey ? { instance_key: instanceKey } : {}),
        ...(eachMode ? { each_mode: eachMode } : {}),
        ...(stateEntry.resource.module ? { module_address: stateEntry.resource.module } : {}),
        action: 'delete',
        ...(deposedKey ? { deposed_key: deposedKey } : resourceProvisionerContext ?? {}),
        schema_version: resourceSchema.version,
        ...providerConfigPlanFields(runtime),
        resource_config: Buffer.from(dynamicMessage(nullWire, 'Resource config is unavailable.').msgpack ?? []).toString('base64'),
        prior_state: Buffer.from(dynamicMessage(priorWire, 'Prior resource state is unavailable.').msgpack ?? []).toString('base64'),
        planned_state: Buffer.from(dynamicMessage(plannedWire, 'Planned resource state is unavailable.').msgpack ?? []).toString('base64'),
        prior_private: prior.privateState.toString('base64'),
        planned_private: bytes(response.planned_private).toString('base64'),
        ...providerIdentityFields(runtime.schema.resourceIdentities.get(stateEntry.resource.type), prior.identity),
        dependencies: stateEntry.instance.dependencies,
      });
    }

    for (const { data, runtime, scope } of pendingDataOperations) {
      await ensureEphemeralLeasesHealthy();
      const operation = createProviderDataOperation(data, runtime, scope, undefined, options.moduleAddress, options.testOverrides);
      providerDataOperations.push({
        ...operation,
        dependencies: resolveInstanceDependencies(data.dependencies, resourceInstanceAddresses, dataInstanceAddresses, options.moduleAddress),
      });
    }
    if (allBlocks.some((block) => block.type === 'action') || options.invokeAction
      || allBlocks.some((block) => block.type === 'resource' && block.body.items.some((item) =>
        item.kind === 'block' && item.type === 'lifecycle' && item.body.items.some((nested) => nested.kind === 'block' && nested.type === 'action_trigger')))) {
      if (!options.refreshOnly || options.invokeAction) {
        const builtins = refreshBuiltinPlans();
        refreshResourceLocals();
        const resourceChanges: ActionResourceChange[] = [];
        for (const operation of operations) {
          if (operation.refresh_only || operation.deposed_key) continue;
          const block = operation.resource_block ?? resourceBlocks.find((resource) =>
            resource.type === operation.type_name && resource.name === operation.resource_name)?.block;
          if (!block) continue;
          const relative = providerInstanceAddress(`${operation.type_name}.${operation.resource_name}`, operation.instance_key);
          const change = triggerChanges.get(relative);
          if (!change) continue;
          const scope = operationScopeValues(operation.resource_scope)
            ?? expandBlockInstances(block, scopeWithLocals).find((entry) =>
              providerInstanceKeyId(entry.key) === providerInstanceKeyId(operation.instance_key))?.scope;
          if (!scope) continue;
          resourceChanges.push({ address: qualifyAddress(options.moduleAddress, relative), ...(operation.instance_key ? { instanceKey: operation.instance_key } : {}), block, action: operation.action,
            scope, before: change.before, after: change.after });
        }
        for (const operation of builtins.plan.terraform_data_operations ?? []) {
          if (!operation.resource_block || operation.deposed_key) continue;
          const address = terraformDataAddress(operation);
          const relative = options.moduleAddress ? address.slice(options.moduleAddress.length + 1) : address;
          const change = builtins.triggerChanges.get(relative);
          const prior = operation.action === 'delete'
            ? stateInstances(options.state).find((entry) => entry.address === address && !entry.instance.deposed)?.instance
            : undefined;
          const before = change?.before ?? (prior?.attributes?.kind === 'object'
            ? readTerraformDataAttributes(prior.attributes, prior.sensitiveAttributes) : nullValue());
          const scope = operationScopeValues(operation.resource_scope) ?? scopeWithLocals;
          resourceChanges.push({ address, ...(operation.instance_key ? { instanceKey: operation.instance_key } : {}), block: operation.resource_block, action: operation.action, scope,
            before, after: change?.after ?? nullValue() });
        }
        const existingCallers = options.invokeAction ? stateInstances(planningState).flatMap((entry) => {
          if (entry.resource.module !== options.moduleAddress || entry.resource.mode !== 'managed' || entry.instance.deposed) return [];
          const block = allBlocks.find((candidate) => candidate.type === 'resource'
            && candidate.labels[0] === entry.resource.type && candidate.labels[1] === entry.resource.name);
          if (!block) return [];
          const key = stateAddressDetails(entry.address).indexKey;
          const instanceKey: InstanceKey | undefined = key?.kind === 'number' && typeof key.value === 'number'
            ? { kind: 'number', value: key.value }
            : key?.kind === 'string' && typeof key.value === 'string' ? { kind: 'string', value: key.value } : undefined;
          const mode = instanceKey?.kind === 'number' ? 'list' : instanceKey?.kind === 'string' ? 'map' : undefined;
          const value = providerDataInstanceValue(resultByAddress.get(`${entry.resource.type}.${entry.resource.name}`), mode, instanceKey);
          return value && value.state === 'known' ? [{ address: entry.address, block, value }] : [];
        }) : [];
        actionInvocations = await planProviderActions({
          blocks: allBlocks, resources: resourceChanges, scope: scopeWithLocals,
          existingCallers,
          replay: !!options.nativeResourceChanges,
          ...(options.moduleAddress ? { moduleAddress: options.moduleAddress } : {}),
          ...(options.invokeAction ? { invokeAction: options.invokeAction } : {}),
          encodeScope: encodeSafeScope, checkDiagnostics: throwProviderDiagnostics,
          providerFor: async (block, type) => {
            const selection = selectProvider(block, type, requirements);
            const runtime = await getRuntime(selection.localName, selection.alias);
            if (runtime.testMockConfiguration) throw new PlanningError('Provider actions cannot be invoked through a mock provider.', block);
            return {
              fields: { source: runtime.source, provider_version: runtime.installed.version, protocol_version: runtime.connection.protocolVersion,
                provider_local_name: runtime.localName, ...(runtime.alias ? { provider_alias: runtime.alias } : {}),
                provider_config_explicit: runtime.providerConfigExplicit,
                ...providerModuleAddressField(runtime.providerModuleAddress), ...providerConfigPlanFields(runtime) },
              connection: runtime.connection, schema: runtime.schema.actions,
            };
          },
        });
      }
    }
  } finally {
    const leaseErrors: unknown[] = [];
    for (const lease of ephemeralLeases.reverse()) {
      try {
        await lease.close();
      } catch (error) {
        leaseErrors.push(error);
      }
    }
    await Promise.all([...runtimes.values()].map(async (runtime) => (await runtime).connection.close()));
    if (leaseErrors.length > 0) throw new AggregateError(leaseErrors, 'One or more ephemeral resources could not be closed after planning.');
  }

  const builtinDetail = buildExecutionPlanWithOutputs(
    options.directory,
    options.workspace,
    options.stateFile,
    terraformDataConfiguration(options.configuration),
    planningState,
    {
      variables,
      ...(options.targetSelection ? { validateVariable: (name: string) => options.targetSelection!.allowsVariable(options.moduleAddress, name) } : {}),
      ...(options.testOverrides ? { testOverrides: options.testOverrides } : {}),
      ...(options.queryListValues ? { queryListValues: options.queryListValues } : {}),
      ...(options.targetSelection ? { targetSelection: options.targetSelection } : {}),
      ...(options.cliVariableNames ? { cliVariableNames: options.cliVariableNames } : {}),
      destroy: options.destroy ?? false,
      refreshOnly: options.refreshOnly ?? false,
      refresh: options.refresh ?? true,
      forceReplaceAddresses: options.forceReplaceAddresses ?? [],
      moduleValues,
      ...(options.moduleAddress ? { moduleAddress: options.moduleAddress } : {}),
      ...(options.moduleDirectory ? { moduleDirectory: options.moduleDirectory } : {}),
      ...(options.rootDirectory ? { rootDirectory: options.rootDirectory } : {}),
      ...(options.rootModuleDirectory ? { rootModuleDirectory: options.rootModuleDirectory } : {}),
      providerResourceValues: resultByAddress,
      providerDataValues: dataValues,
      providerEphemeralValues: ephemeralValues,
      plannedResourceIds: plannedTerraformDataIds,
      triggerChanges,
      triggerResources,
      serializeState: false,
    },
  );
  conditionResults.merge(builtinDetail.plan.planned_condition_results ?? []);
  for (const [address, value] of builtinDetail.resourceValues) resultByAddress.set(address, value);
  refreshResourceLocals();
  changes.push(...builtinDetail.plan.changes);
  if (!options.invokeAction) noOpAddresses.push(...(builtinDetail.plan.no_op_addresses ?? []));
  let conditionOperations = [...providerConditionOperations, ...(builtinDetail.plan.condition_operations ?? [])];
  let terraformDataOperations = (builtinDetail.plan.terraform_data_operations ?? []).map((operation) => ({
    ...operation,
    dependencies: uniqueStrings([
      ...operation.dependencies.map((dependency) => qualifyDependency(dependency, options.moduleAddress)),
      ...operationProviderDependencies(
        operation.resource_block,
        localExpressions,
        operations,
        providerDataOperations,
        options.moduleAddress,
        operationScopeValues(operation.resource_scope),
      ),
      ...operationProviderEphemeralDependencies(
        operation.resource_block,
        localExpressions,
        providerEphemeralOperations,
        options.moduleAddress,
        operationScopeValues(operation.resource_scope),
      ),
      ...operationConditionDependencies(operation.resource_block, localExpressions, conditionOperations, options.moduleAddress, operationScopeValues(operation.resource_scope)),
    ]),
  }));
  const terraformDataOperationAddresses = new Set(terraformDataOperations.map(terraformDataAddress));
  const actionDependencies = (address: string): string[] => {
    const dependencies: string[] = [];
    for (const action of actionInvocations) {
      if (action.trigger.kind !== 'lifecycle' || action.trigger.resource_address !== address
        || action.trigger.event.endsWith('_destroy')) continue;
      const scope = operationScopeValues(action.action_scope);
      dependencies.push(
        ...operationProviderDependencies(action.action_block, localExpressions, operations, providerDataOperations, options.moduleAddress, scope),
        ...operationProviderDependencies(action.provider_config_block, localExpressions, operations, providerDataOperations,
          action.provider_module_address, operationScopeValues(action.provider_config_scope)),
        ...operationProviderBuiltinDependencies(action.provider_config_block, localExpressions, terraformDataOperationAddresses,
          operationScopeValues(action.provider_config_scope), action.provider_module_address),
        ...operationProviderBuiltinDependencies(action.action_block, localExpressions, terraformDataOperationAddresses, scope, options.moduleAddress),
        ...operationProviderEphemeralDependencies(action.action_block, localExpressions, providerEphemeralOperations, options.moduleAddress, scope),
        ...operationProviderEphemeralDependencies(action.provider_config_block, localExpressions, providerEphemeralOperations,
          action.provider_module_address ?? options.moduleAddress, operationScopeValues(action.provider_config_scope)),
      );
    }
    return uniqueStrings(dependencies.filter((dependency) => dependency !== address));
  };
  terraformDataOperations = terraformDataOperations.map((operation) => ({
    ...operation,
    dependencies: uniqueStrings([...operation.dependencies, ...actionDependencies(terraformDataAddress(operation))]),
  }));
  for (let index = 0; index < operations.length; index += 1) {
    const operation = operations[index]!;
    const references = operation.resource_block
      ? operationProviderDependencies(
        operation.resource_block,
        localExpressions,
        operations,
        providerDataOperations,
        options.moduleAddress,
        operationScopeValues(operation.resource_scope),
      )
      : operation.dependencies;
    const builtinReferences = operationProviderBuiltinDependencies(
      operation.resource_block,
      localExpressions,
      terraformDataOperationAddresses,
      operationScopeValues(operation.resource_scope),
      options.moduleAddress,
    );
    const ephemeralReferences = operationProviderEphemeralDependencies(
      operation.resource_block,
      localExpressions,
      providerEphemeralOperations,
      options.moduleAddress,
      operationScopeValues(operation.resource_scope),
    );
    const providerConfigEphemeralReferences = operationProviderEphemeralDependencies(
      operation.provider_config_block,
      localExpressions,
      providerEphemeralOperations,
      operation.provider_module_address ?? options.moduleAddress,
      operationScopeValues(operation.provider_config_scope),
    );
    const providerConfigReferences = operationProviderDependencies(
      operation.provider_config_block, localExpressions, operations, providerDataOperations,
      operation.provider_module_address, operationScopeValues(operation.provider_config_scope),
    );
    const providerConfigBuiltinReferences = operationProviderBuiltinDependencies(
      operation.provider_config_block, localExpressions, terraformDataOperationAddresses,
      operationScopeValues(operation.provider_config_scope), operation.provider_module_address,
    );
    operations[index] = {
      ...operation,
      dependencies: uniqueStrings([...references, ...builtinReferences, ...ephemeralReferences, ...providerConfigEphemeralReferences,
        ...providerConfigReferences, ...providerConfigBuiltinReferences,
        ...actionDependencies(qualifyAddress(options.moduleAddress, providerInstanceAddress(`${operation.type_name}.${operation.resource_name}`, operation.instance_key))),
        ...operationConditionDependencies(operation.resource_block, localExpressions, conditionOperations, options.moduleAddress, operationScopeValues(operation.resource_scope))]),
    };
  }
  for (let index = 0; index < providerDataOperations.length; index += 1) {
    const operation = providerDataOperations[index]!;
    const references = operationProviderDependencies(
      operation.data_block,
      localExpressions,
      operations,
      providerDataOperations,
      options.moduleAddress,
      operationScopeValues(operation.data_scope),
    );
    const builtinReferences = operationProviderBuiltinDependencies(
      operation.data_block,
      localExpressions,
      terraformDataOperationAddresses,
      operationScopeValues(operation.data_scope),
      options.moduleAddress,
    );
    const ephemeralReferences = operationProviderEphemeralDependencies(
      operation.data_block,
      localExpressions,
      providerEphemeralOperations,
      options.moduleAddress,
      operationScopeValues(operation.data_scope),
    );
    const providerConfigEphemeralReferences = operationProviderEphemeralDependencies(
      operation.provider_config_block,
      localExpressions,
      providerEphemeralOperations,
      operation.provider_module_address ?? options.moduleAddress,
      operationScopeValues(operation.provider_config_scope),
    );
    const providerConfigReferences = operationProviderDependencies(
      operation.provider_config_block, localExpressions, operations, providerDataOperations,
      operation.provider_module_address, operationScopeValues(operation.provider_config_scope),
    );
    const providerConfigBuiltinReferences = operationProviderBuiltinDependencies(
      operation.provider_config_block, localExpressions, terraformDataOperationAddresses,
      operationScopeValues(operation.provider_config_scope), operation.provider_module_address,
    );
    providerDataOperations[index] = {
      ...operation,
      dependencies: uniqueStrings([...references, ...builtinReferences, ...ephemeralReferences, ...providerConfigEphemeralReferences,
        ...providerConfigReferences, ...providerConfigBuiltinReferences,
        ...operationConditionDependencies(operation.data_block, localExpressions, conditionOperations, options.moduleAddress, operationScopeValues(operation.data_scope))]),
    };
  }
  for (let index = 0; index < providerEphemeralOperations.length; index += 1) {
    const operation = providerEphemeralOperations[index]!;
    const scope = operationScopeValues(operation.ephemeral_scope);
    const references = operationProviderDependencies(
      operation.ephemeral_block,
      localExpressions,
      operations,
      providerDataOperations,
      options.moduleAddress,
      scope,
    );
    const builtinReferences = operationProviderBuiltinDependencies(
      operation.ephemeral_block,
      localExpressions,
      terraformDataOperationAddresses,
      scope,
      options.moduleAddress,
    );
    const ephemeralReferences = operationProviderEphemeralDependencies(
      operation.ephemeral_block,
      localExpressions,
      providerEphemeralOperations,
      options.moduleAddress,
      scope,
    );
    const providerConfigEphemeralReferences = operationProviderEphemeralDependencies(
      operation.provider_config_block,
      localExpressions,
      providerEphemeralOperations,
      operation.provider_module_address ?? options.moduleAddress,
      operationScopeValues(operation.provider_config_scope),
    );
    const providerConfigReferences = operationProviderDependencies(
      operation.provider_config_block, localExpressions, operations, providerDataOperations,
      operation.provider_module_address, operationScopeValues(operation.provider_config_scope),
    );
    const providerConfigBuiltinReferences = operationProviderBuiltinDependencies(
      operation.provider_config_block, localExpressions, terraformDataOperationAddresses,
      operationScopeValues(operation.provider_config_scope), operation.provider_module_address,
    );
    providerEphemeralOperations[index] = {
      ...operation,
      dependencies: uniqueStrings([...references, ...builtinReferences, ...ephemeralReferences, ...providerConfigEphemeralReferences,
        ...providerConfigReferences, ...providerConfigBuiltinReferences,
        ...operationConditionDependencies(operation.ephemeral_block, localExpressions, conditionOperations, options.moduleAddress, scope)]),
    };
  }
  conditionOperations = conditionOperations.map((operation) => {
    const scope = operationScopeValues(operation.resource_scope);
    return { ...operation, dependencies: uniqueStrings([
      ...operation.dependencies,
      ...operationProviderDependencies(operation.resource_block, localExpressions, operations, providerDataOperations, options.moduleAddress, scope),
      ...operationProviderBuiltinDependencies(operation.resource_block, localExpressions, terraformDataOperationAddresses, scope, options.moduleAddress),
      ...operationProviderEphemeralDependencies(operation.resource_block, localExpressions, providerEphemeralOperations, options.moduleAddress, scope),
      ...operationConditionDependencies(operation.resource_block, localExpressions, conditionOperations, options.moduleAddress, scope).filter((address) => address !== operation.address),
    ]) };
  });
  validateOperationDependencyGraph(operations, providerDataOperations, terraformDataOperations, providerEphemeralOperations);

  refreshResourceLocals();
  const outputScope = makeProviderScope(options.directory, options.workspace, variables, locals, resultByAddress, dataValues, moduleValues, scopeOptions);
  const checkEvaluation = evaluateChecks(checkBlocks, outputScope, options.moduleAddress,
    options.destroy ? 'destroy' : 'plan', checkDataFailures);
  const desiredOutputs = options.destroy ? new Map<string, OutputResult>()
    : evaluateOutputs(outputs, outputScope, options.moduleAddress !== undefined, options.refreshOnly ? 'refresh' : 'plan', conditionDiagnostics, options.moduleAddress, undefined, conditionResults);
  const moduleOutputs = new Map(desiredOutputs);
  const moduleOutputBlocks = options.destroy ? outputs.map((block) => ({
    ...block,
    body: { ...block.body, items: block.body.items.filter((item) => item.kind !== 'block' || item.type !== 'precondition') },
  })) : outputs;
  if (options.destroy && options.moduleAddress) {
    for (const block of moduleOutputBlocks) {
      const name = block.labels[0];
      if (!name) continue;
      try {
        const value = evaluateOutputs([block], outputScope, true).get(name);
        if (value) moduleOutputs.set(name, value);
      } catch {
        moduleOutputs.set(name, { value: unknownValue(dynamicType), sensitive: false });
      }
    }
  }
  if (options.targetSelection && options.moduleAddress === undefined) {
    for (const [name, output] of readStoredOutputs(planningState)) if (!desiredOutputs.has(name)) desiredOutputs.set(name, output);
  }
  conditionDiagnostics.push(...(builtinDetail.plan.condition_diagnostics ?? []));
  const outputsChanged = options.moduleAddress === undefined && !outputsEqual(planningState.outputs, desiredOutputs);
  if (options.nativeResourceChanges && replayedNativeChanges.size !== options.nativeResourceChanges.size) {
    throw new PlanningError('The saved plan contains provider changes that are not represented by the configuration or state.');
  }
  if (options.nativeDataChanges && replayedNativeData.size !== options.nativeDataChanges.size) {
    throw new PlanningError('The saved plan contains data sources that are not represented by the configuration.');
  }
  const changed = actionInvocations.length > 0 || changes.length > 0 || outputsChanged || !options.refreshOnly && providerMovedAddresses.length > 0
    || !!options.refreshOnly && operations.some((operation) => operation.refresh_only && !operation.binding_only)
    || dataReads.some((address) => ![...checkDataOwners.keys()].some((checkAddress) => {
      const qualified = qualifyAddress(options.moduleAddress, checkAddress);
      return address === qualified || address.startsWith(`${qualified}[`);
    }))
    || terraformDataOperations.length > 0;
  const outputScopeValue = objectValue(new Map(Object.entries(outputScope)));
  const parentAddress = options.moduleAddress ? parentTerraformModuleAddress(options.moduleAddress) : undefined;
  const localBlocks = allBlocks.filter((block) => block.type === 'locals');
  const moduleOutput = options.moduleAddress ? {
    module_address: options.moduleAddress,
    ...(parentAddress ? { parent_module_address: parentAddress } : {}),
    module_name: terraformModuleName(options.moduleAddress),
    ...(options.moduleInstanceKey ? { instance_key: options.moduleInstanceKey } : {}),
    ...(options.moduleEachMode ? { each_mode: options.moduleEachMode } : {}),
    blocks: moduleOutputBlocks,
    ...(options.destroy ? { destroy_scope: true } : {}),
    ...(options.targetSelection && !options.destroy ? {
      unselected_output_names: allBlocks.filter((block) => block.type === 'output' && !outputs.includes(block))
        .flatMap((block) => block.labels[0] ? [block.labels[0]] : []),
    } : {}),
    ...(checkBlocks.length && !options.destroy ? { check_blocks: checkBlocks } : {}),
    scope: encodeSafeScope(Object.fromEntries(outputScopeValue.value as ReadonlyMap<string, TerraformValue>)),
    ...conditionScopeMetadata(outputScope),
    local_blocks: localBlocks,
  } satisfies ProviderModuleOutputPlan : undefined;
  const moduleInput = options.moduleAddress && options.moduleCallBlock ? {
    module_address: options.moduleAddress,
    ...(parentAddress ? { parent_module_address: parentAddress } : {}),
    module_name: terraformModuleName(options.moduleAddress),
    ...(options.moduleInstanceKey ? { instance_key: options.moduleInstanceKey } : {}),
    ...(options.moduleEachMode ? { each_mode: options.moduleEachMode } : {}),
    call_block: options.moduleCallBlock,
    variable_blocks: allBlocks.filter((block) => block.type === 'variable'),
  } satisfies ProviderModuleInputPlan : undefined;
  return {
    plan: {
      format_version: 1,
      terraform_version: TERRAFORM_VERSION,
      directory: options.directory,
      workspace: options.workspace,
      state_file: options.stateFile,
      prior_serial: options.state.serial.toString(),
      prior_lineage: options.state.lineage,
      changes: changes.sort((left, right) => left.address.localeCompare(right.address)),
      ...(noOpAddresses.length ? { no_op_addresses: noOpAddresses.sort() } : {}),
      ...(options.moduleAddress === undefined ? { planned_outputs: snapshotPlanOutputs(options.targetSelection
        ? new Map([...desiredOutputs].filter(([name]) => !options.destroy && outputs.some((block) => block.labels[0] === name))) : desiredOutputs) } : {}),
      planning_mode: options.destroy ? 'destroy' : options.refreshOnly ? 'refresh-only' : 'normal',
      ...(options.targetSelection ? { targeted: true } : {}),
      ...(dataReads.length > 0 ? { data_reads: dataReads.sort() } : {}),
      outputs_changed: outputsChanged,
      changed,
      resulting_state: renderStateJson(planningState.document),
      ...(providerMovedAddresses.length > 0
        ? { moved_state: renderStateJson(planningState.document) }
        : providerMovedStateSource ? { moved_state: providerMovedStateSource } : {}),
      ...(providerMovedAddresses.length > 0 ? { moved_addresses: providerMovedAddresses } : {}),
      ephemeral_values_scrubbed: true,
      ...(ephemeralValuesPresent ? { ephemeral_values_present: true } : {}),
      ...(options.moduleAddress === undefined
        ? planVariableMetadata(rootItems, variables, options.variables ?? new Map())
        : {}),
      ...(options.includeExecutionScope
        ? { execution_scope: encodeSafeScope(Object.fromEntries(outputScopeValue.value as ReadonlyMap<string, TerraformValue>)) }
        : {}),
      provider_operations: operations.sort((left, right) => {
        const address = (operation: ProviderChangeOperation) => providerInstanceAddress(
          `${operation.type_name}.${operation.resource_name}`, operation.instance_key,
        );
        return address(left).localeCompare(address(right)) || (left.deposed_key ?? '').localeCompare(right.deposed_key ?? '');
      }),
      provider_data_operations: providerDataOperations.map((operation) => {
        const owner = checkDataOwners.get(`data.${operation.type_name}.${operation.data_name}`);
        const address = qualifyAddress(options.moduleAddress, providerInstanceAddress(
          `data.${operation.type_name}.${operation.data_name}`, operation.instance_key,
        ));
        return owner ? { ...operation, check_name: owner, ...(failedCheckDataReads.has(address) ? { check_read_failed: true } : {}) } : operation;
      }).sort((left, right) => providerInstanceAddress(`data.${left.type_name}.${left.data_name}`, left.instance_key)
        .localeCompare(providerInstanceAddress(`data.${right.type_name}.${right.data_name}`, right.instance_key))),
      ...(providerEphemeralOperations.length > 0 ? { provider_ephemeral_operations: providerEphemeralOperations } : {}),
      ...(providerDataRemovals.length > 0 ? { provider_data_removals: providerDataRemovals } : {}),
      ...(terraformDataOperations.length > 0 ? { terraform_data_operations: terraformDataOperations } : {}),
      ...(actionInvocations.length > 0 ? { action_invocations: actionInvocations } : {}),
      ...(conditionOperations.length > 0 ? { condition_operations: conditionOperations } : {}),
      ...(conditionDiagnostics.length > 0 ? { condition_diagnostics: conditionDiagnostics } : {}),
      ...(conditionResults.results().length ? { planned_condition_results: conditionResults.results() } : {}),
      ...(checkEvaluation.results.length || options.moduleAddress === undefined && checkResultsFromState(options.state).length
        ? { check_results: checkEvaluation.results } : {}),
      ...(checkEvaluation.diagnostics.length ? { check_diagnostics: checkEvaluation.diagnostics } : {}),
      ...(options.moduleAddress === undefined ? { provider_outputs: {
        blocks: options.destroy ? [] : outputs,
        ...(checkBlocks.length && !options.destroy ? { check_blocks: checkBlocks } : {}),
        scope: encodeSafeScope(Object.fromEntries(outputScopeValue.value as ReadonlyMap<string, TerraformValue>)),
        ...conditionScopeMetadata(outputScope),
        local_blocks: localBlocks,
      } } : {}),
      ...(options.moduleAddress === undefined ? { root_local_blocks: localBlocks } : {}),
    },
    scope: outputScope,
    outputs: moduleOutputs,
    dataValues: new Map(dataValues),
    ephemeralValues: new Map(ephemeralValues),
    providerBindings,
    ...(moduleOutput ? { moduleOutput } : {}),
    ...(moduleInput ? { moduleInput } : {}),
  };
}

async function readPlannedData<T extends TerraformValue | undefined>(
  address: string,
  notify: ((event: PlannedDataReadEvent) => void) | undefined,
  read: () => Promise<T>,
): Promise<T> {
  if (!notify) return read();
  const started = Math.round(Date.now() / 1000);
  notify({ address, phase: 'start' });
  try {
    const value = await read();
    notify({ address, phase: 'complete', elapsedSeconds: Math.round(Date.now() / 1000) - started, ...(value ? { value } : {}) });
    return value;
  } catch (error) {
    notify({ address, phase: 'errored', elapsedSeconds: Math.round(Date.now() / 1000) - started });
    throw error;
  }
}

function snapshotPlanOutputs(outputs: ReadonlyMap<string, OutputResult>): readonly PlanOutputSnapshot[] {
  return [...outputs].sort(([left], [right]) => left.localeCompare(right)).map(([name, output]) => {
    const encoded = encodeDynamicValue(output.value, output.value.type);
    if (!encoded.msgpack?.length) throw new Error(`Planned output ${JSON.stringify(name)} could not be serialized.`);
    return {
      name,
      type: JSON.stringify(terraformTypeToConstraintJson(output.value.type)),
      value: Buffer.from(encoded.msgpack).toString('base64'),
      sensitive: output.sensitive,
    };
  });
}

function findProviderBlock(blocks: readonly Block[], localName: string, alias: string | undefined): Block | undefined {
  return blocks.find((block) => {
    if (block.type !== 'provider' || block.labels[0] !== localName) return false;
    const aliasExpression = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'alias');
    const configuredAlias = aliasExpression?.kind === 'attribute'
      && aliasExpression.value.kind === 'literal'
      && aliasExpression.value.literalType === 'string'
      ? String(aliasExpression.value.value)
      : undefined;
    return configuredAlias === alias;
  });
}

export function createProviderConfigurationBindings(
  configuration: ConfigurationLoadResult,
  requirements: readonly ProviderRequirement[],
  scope: Readonly<Record<string, TerraformValue>>,
  moduleAddress?: string,
  inherited: ReadonlyMap<string, ProviderConfigurationBinding> = new Map(),
): Map<string, ProviderConfigurationBinding> {
  const blocks = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .filter((item): item is Block => item.kind === 'block');
  const sources = new Map(requirements.map((requirement) => [requirement.localName, requirement.source]));
  const bindings = new Map(inherited);
  for (const requirement of requirements) {
    const localBlock = findProviderBlock(blocks, requirement.localName, undefined);
    const parentBinding = bindings.get(providerConfigurationKey(requirement.localName, undefined));
    if (parentBinding && parentBinding.source !== requirement.source && !localBlock) {
      throw new Error(`Provider ${JSON.stringify(requirement.localName)} in module ${JSON.stringify(moduleAddress ?? '')} resolves to ${JSON.stringify(requirement.source)}, but its inherited configuration uses ${JSON.stringify(parentBinding.source)}.`);
    }
    if (localBlock) {
      bindings.set(providerConfigurationKey(requirement.localName, undefined), {
        localName: requirement.localName,
        source: requirement.source,
        block: localBlock,
        scope,
        ...(moduleAddress ? { moduleAddress } : {}),
      });
    } else if (!parentBinding) {
      bindings.set(providerConfigurationKey(requirement.localName, undefined), {
        localName: requirement.localName,
        source: requirement.source,
        scope,
      });
    }
  }
  for (const block of blocks.filter((item) => item.type === 'provider')) {
    const localName = block.labels[0];
    if (!localName) continue;
    const alias = providerBlockAlias(block);
    bindings.set(providerConfigurationKey(localName, alias), {
      localName,
      source: sources.get(localName) ?? `registry.terraform.io/hashicorp/${localName}`,
      ...(alias ? { alias } : {}),
      block,
      scope,
      ...(moduleAddress ? { moduleAddress } : {}),
    });
  }
  return bindings;
}

function providerBlockAlias(block: Block): string | undefined {
  const aliasExpression = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'alias');
  if (!aliasExpression) return undefined;
  if (aliasExpression.kind !== 'attribute' || aliasExpression.value.kind !== 'literal'
    || aliasExpression.value.literalType !== 'string') {
    throw new Error(`Provider ${JSON.stringify(block.labels[0])} alias must be a string literal.`);
  }
  return String(aliasExpression.value.value);
}

export function selectProvider(block: Block, resourceType: string, requirements: readonly ProviderRequirement[]): { localName: string; alias?: string } {
  const explicit = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'provider');
  let localName: string | undefined;
  let alias: string | undefined;
  if (explicit?.kind === 'attribute') {
    const reference = explicit.value;
    if (reference.kind === 'variable') localName = reference.name;
    else if (reference.kind === 'traversal' && reference.steps.length === 1 && reference.steps[0]?.kind === 'attribute') {
      localName = reference.root;
      alias = reference.steps[0].name;
    } else throw new Error(`The provider selection for ${resourceType} must be a provider reference.`);
  } else {
    const prefix = resourceType.split('_', 1)[0]!;
    const matching = requirements.filter((requirement) => requirement.localName === prefix || requirement.source.split('/').at(-1) === prefix);
    if (matching.length > 1) throw new Error(`Resource ${resourceType} matches more than one provider source.`);
    localName = matching[0]?.localName ?? prefix;
  }
  const requirement = requirements.find((candidate) => candidate.localName === localName);
  if (!requirement && !localName) throw new Error(`Unable to resolve a provider for resource ${resourceType}.`);
  return { localName: localName!, ...(alias ? { alias } : {}) };
}

function orderProviderResources(
  resources: readonly ResourceConfiguration[],
  dataSources: readonly DataConfiguration[],
  locals: ReadonlyMap<string, Expression>,
  builtinAddresses: ReadonlySet<string> = new Set(),
  builtinBlocks: ReadonlyMap<string, Block> = new Map(),
  blocks: readonly Block[] = [],
  requirements: readonly ProviderRequirement[] = [],
): ResourceConfiguration[] {
  const byAddress = new Map(resources.map((resource) => [resource.address, resource]));
  const dataAddresses = new Set(dataSources.map((data) => data.address));
  const dependencies = new Map<string, Set<string>>();
  for (const resource of resources) {
    const found = new Set<string>();
    const visitedBuiltins = new Set<string>();
    const addReference = (reference: TraversalExpression): void => {
      if (reference.root === 'data') {
        const type = firstAttribute(reference);
        const name = secondAttribute(reference);
        if (type && name && dataAddresses.has(`data.${type}.${name}`)) found.add(`data.${type}.${name}`);
      } else if (reference.root === 'resource') {
        const type = firstAttribute(reference);
        const name = secondAttribute(reference);
        const dependency = type && name ? `${type}.${name}` : undefined;
        if (dependency && byAddress.has(dependency)) found.add(dependency);
      } else if (reference.root === 'terraform_data') {
        const name = firstAttribute(reference);
        const dependency = name ? `terraform_data.${name}` : undefined;
        if (!dependency || !builtinAddresses.has(dependency)) return;
        found.add(dependency);
        if (visitedBuiltins.has(dependency)) return;
        visitedBuiltins.add(dependency);
        const block = builtinBlocks.get(dependency);
        if (block) referencesInBodyWithLocals(block, locals).forEach(addReference);
      } else {
        const name = firstAttribute(reference);
        if (!name) return;
        const dependency = `${reference.root}.${name}`;
        if (byAddress.has(dependency)) found.add(dependency);
      }
    };
    referencesInBodyWithLocals(resource.block, locals).forEach(addReference);
    const selection = selectProvider(resource.block, resource.type, requirements);
    const provider = findProviderBlock(blocks, selection.localName, selection.alias);
    if (provider) referencesInBodyWithLocals(provider, locals).forEach(addReference);
    dependencies.set(resource.address, found);
  }
  const pending = new Set(resources.map((resource) => resource.address));
  const ordered: ResourceConfiguration[] = [];
  while (pending.size > 0) {
    const ready = [...pending].filter((address) => [...(dependencies.get(address) ?? [])].every((dependency) => !pending.has(dependency)));
    if (ready.length === 0) throw new Error(`Provider resource dependency cycle includes ${JSON.stringify([...pending][0])}.`);
    for (const address of ready) {
      pending.delete(address);
      ordered.push(byAddress.get(address)!);
    }
  }
  return ordered.map((resource) => ({
    ...resource,
    dependencies: [...(dependencies.get(resource.address) ?? [])].sort(),
  }));
}

function orderProviderDataSources(
  dataSources: readonly DataConfiguration[],
  resources: readonly ResourceConfiguration[],
  state: StateFileV4,
  moduleAddress?: string,
  locals: ReadonlyMap<string, Expression> = new Map(),
  builtinAddresses: ReadonlySet<string> = new Set(),
  blocks: readonly Block[] = [],
  requirements: readonly ProviderRequirement[] = [],
): DataConfiguration[] {
  const byAddress = new Map(dataSources.map((data) => [data.address, data]));
  const resourceAddresses = new Set([
    ...resources.map((resource) => resource.address),
    ...providerStateEntries(state, moduleAddress).map(({ resource }) => absoluteResourceAddress(resource.module, resource.type, resource.name)),
    ...[...builtinAddresses, ...[...builtinAddresses].map((address) => moduleAddress ? `${moduleAddress}.${address}` : address)],
  ]);
  const dependencies = new Map<string, Set<string>>();
  for (const data of dataSources) {
    const found = new Set<string>();
    const selection = data.type === 'terraform_remote_state' ? undefined : selectProvider(data.block, data.type, requirements);
    const provider = selection ? findProviderBlock(blocks, selection.localName, selection.alias) : undefined;
    const references = [data.block, ...(provider ? [provider] : [])]
      .flatMap((block) => referencesInBodyWithLocals(block, locals));
    for (const reference of references) {
      if (reference.root === 'data') {
        const type = firstAttribute(reference);
        const name = secondAttribute(reference);
        const dependency = type && name ? `data.${type}.${name}` : undefined;
        if (dependency && byAddress.has(dependency) && dependency !== data.address) found.add(dependency);
      } else if (reference.root === 'resource') {
        const type = firstAttribute(reference);
        const name = secondAttribute(reference);
        const dependency = type && name ? `${type}.${name}` : undefined;
        if (dependency && resourceAddresses.has(dependency)) found.add(dependency);
      } else {
        const name = firstAttribute(reference);
        const dependency = name ? `${reference.root}.${name}` : undefined;
        if (dependency && resourceAddresses.has(dependency)) found.add(dependency);
      }
    }
    dependencies.set(data.address, found);
  }
  const pending = new Set(dataSources.map((data) => data.address));
  const ordered: DataConfiguration[] = [];
  while (pending.size > 0) {
    const ready = [...pending].filter((address) => [...(dependencies.get(address) ?? [])]
      .filter((dependency) => dependency.startsWith('data.'))
      .every((dependency) => !pending.has(dependency)));
    if (ready.length === 0) throw new Error(`Data source dependency cycle includes ${JSON.stringify([...pending][0])}.`);
    for (const address of ready) {
      pending.delete(address);
      ordered.push({ ...byAddress.get(address)!, dependencies: [...(dependencies.get(address) ?? [])].sort() });
    }
  }
  return ordered;
}

function referencedProviderEphemerals(
  blocks: readonly Block[],
  resources: readonly EphemeralConfiguration[],
  locals: ReadonlyMap<string, Expression>,
): Set<string> {
  const byName = new Map(resources.map((resource) => [`${resource.type}.${resource.name}`, resource]));
  const required = new Set<string>();
  const addReferences = (block: Block, target: Set<string>): void => {
    for (const reference of referencesInBodyWithLocals(block, locals)) {
      if (reference.root !== 'ephemeral') continue;
      const type = firstAttribute(reference);
      const name = secondAttribute(reference);
      if (type && name && byName.has(`${type}.${name}`)) target.add(`${type}.${name}`);
    }
  };
  for (const block of blocks) {
    if (block.type !== 'ephemeral') addReferences(block, required);
  }
  let pending = [...required];
  while (pending.length > 0) {
    const name = pending.pop()!;
    const resource = byName.get(name);
    if (!resource) continue;
    const dependencies = new Set<string>();
    addReferences(resource.block, dependencies);
    for (const dependency of dependencies) {
      if (required.has(dependency)) continue;
      required.add(dependency);
      pending.push(dependency);
    }
  }
  return required;
}

function orderProviderEphemeralResources(
  resources: readonly EphemeralConfiguration[],
  locals: ReadonlyMap<string, Expression>,
  blocks: readonly Block[],
  requirements: readonly ProviderRequirement[],
): EphemeralConfiguration[] {
  const byAddress = new Map(resources.map((resource) => [resource.address, resource]));
  const dependencies = new Map<string, Set<string>>();
  for (const resource of resources) {
    const found = new Set<string>();
    const providerSelection = selectProvider(resource.block, resource.type, requirements);
    const providerBlock = findProviderBlock(blocks, providerSelection.localName, providerSelection.alias);
    for (const block of [resource.block, ...(providerBlock ? [providerBlock] : [])]) {
      for (const reference of referencesInBodyWithLocals(block, locals)) {
        if (reference.root !== 'ephemeral') continue;
        const type = firstAttribute(reference);
        const name = secondAttribute(reference);
        if (!type || !name) continue;
        const dependency = `ephemeral.${type}.${name}`;
        if (!byAddress.has(dependency)) continue;
        found.add(dependency);
      }
    }
    dependencies.set(resource.address, found);
  }
  const pending = new Set(resources.map((resource) => resource.address));
  const ordered: EphemeralConfiguration[] = [];
  while (pending.size > 0) {
    const ready = [...pending].filter((address) => [...(dependencies.get(address) ?? [])].every((dependency) => !pending.has(dependency)));
    if (ready.length === 0) throw new Error(`Ephemeral resource dependency cycle includes ${JSON.stringify([...pending][0])}.`);
    for (const address of ready) {
      pending.delete(address);
      ordered.push(byAddress.get(address)!);
    }
  }
  return ordered;
}

function dependenciesFor(
  resource: ResourceConfiguration,
  ordered: readonly ResourceConfiguration[],
  dataSources: readonly DataConfiguration[],
): string[] {
  const addresses = new Set(ordered.map((item) => item.address));
  for (const data of dataSources) addresses.add(data.address);
  return resource.dependencies.filter((address) => addresses.has(address));
}

function referencesInBody(block: Block): TraversalExpression[] {
  return collectBodyReferences(block);
}

function referencesInBodyWithLocals(block: Block, locals: ReadonlyMap<string, Expression>): TraversalExpression[] {
  const result = referencesInBody(block);
  const seen = new Set<string>();
  const visitLocal = (name: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    const expression = locals.get(name);
    if (!expression) return;
    const references = referencesInExpression(expression);
    result.push(...references);
    for (const reference of references) {
      if (reference.root === 'local') {
        const dependency = firstAttribute(reference);
        if (dependency) visitLocal(dependency);
      }
    }
  };
  for (const reference of [...result]) {
    if (reference.root !== 'local') continue;
    const name = firstAttribute(reference);
    if (name) visitLocal(name);
  }
  return result;
}

function directActionDependencies(
  blocks: readonly Block[],
  locals: ReadonlyMap<string, Expression>,
  address: string,
  requirements: readonly ProviderRequirement[],
): ReadonlySet<string> {
  const byAddress = new Map<string, Block>();
  for (const block of blocks) {
    const [type, name] = block.labels;
    if (!type || !name) continue;
    if (block.type === 'resource') byAddress.set(`${type}.${name}`, block);
    if (block.type === 'data' || block.type === 'ephemeral') byAddress.set(`${block.type}.${type}.${name}`, block);
  }
  const selected = new Set<string>();
  const visited = new Set<Block>();
  const visit = (block: Block): void => {
    if (visited.has(block)) return;
    visited.add(block);
    if (['resource', 'data', 'ephemeral', 'action'].includes(block.type)) {
      const type = block.labels[0];
      if (type && type !== 'terraform_data' && type !== 'terraform_remote_state') {
        const provider = selectProvider(block, type, requirements);
        const configuration = findProviderBlock(blocks, provider.localName, provider.alias);
        if (configuration) visit(configuration);
      }
    }
    for (const reference of referencesInBodyWithLocals(block, locals)) {
      const first = firstAttribute(reference);
      const second = secondAttribute(reference);
      const dependency = reference.root === 'data' || reference.root === 'ephemeral'
        ? first && second ? `${reference.root}.${first}.${second}` : undefined
        : first ? `${reference.root}.${first}` : undefined;
      const target = dependency ? byAddress.get(dependency) : undefined;
      if (dependency && target) {
        selected.add(dependency);
        visit(target);
      }
    }
  };
  const action = blocks.find((block) => block.type === 'action' && block.labels[0] && block.labels[1]
    && (address === `action.${block.labels[0]}.${block.labels[1]}`
      || address.startsWith(`action.${block.labels[0]}.${block.labels[1]}[`)));
  if (!action) return selected;
  visit(action);
  if (referencesInBodyWithLocals(action, locals).some((reference) => reference.root === 'caller')) {
    for (const [resourceAddress, block] of byAddress) {
      if (block.type !== 'resource') continue;
      const lifecycle = block.body.items.find((item): item is Block => item.kind === 'block' && item.type === 'lifecycle');
      if (!lifecycle?.body.items.some((item) => item.kind === 'block' && item.type === 'action_trigger'
        && parseActionTrigger(item).actions.some((reference) => reference.type === action.labels[0] && reference.name === action.labels[1]))) continue;
      selected.add(resourceAddress);
      visit(block);
    }
  }
  return selected;
}

function terraformDataConfiguration(configuration: ConfigurationLoadResult): ConfigurationLoadResult {
  return {
    ...configuration,
    files: configuration.files.map((file) => {
      if (!file.parseResult) return file;
      return {
        ...file,
        parseResult: {
          ...file.parseResult,
          body: {
            ...file.parseResult.body,
            items: file.parseResult.body.items.filter((item) => item.kind !== 'block'
              || (item.type !== 'data' && item.type !== 'ephemeral' && item.type !== 'output' && item.type !== 'check'
                && (item.type !== 'resource' || item.labels[0] === 'terraform_data'))
            ),
          },
        },
      };
    }),
  };
}

function operationProviderDependencies(
  block: Block | undefined,
  locals: ReadonlyMap<string, Expression>,
  resources: readonly ProviderChangeOperation[],
  dataSources: readonly ProviderDataOperation[],
  moduleAddress?: string,
  scope?: Readonly<Record<string, TerraformValue>>,
): string[] {
  if (!block) return [];
  const resourceAddresses = new Map<string, string[]>();
  for (const operation of resources) {
    const base = `${operation.module_address ? `${operation.module_address}.` : ''}${operation.type_name}.${operation.resource_name}`;
    const entries = resourceAddresses.get(base) ?? [];
    entries.push(providerInstanceAddress(base, operation.instance_key));
    resourceAddresses.set(base, entries);
  }
  const dataAddresses = new Map<string, string[]>();
  for (const operation of dataSources) {
    const base = `${operation.module_address ? `${operation.module_address}.` : ''}data.${operation.type_name}.${operation.data_name}`;
    const entries = dataAddresses.get(base) ?? [];
    entries.push(providerInstanceAddress(base, operation.instance_key));
    dataAddresses.set(base, entries);
  }
  const dependencies = new Set<string>();
  for (const reference of referencesInBodyWithLocals(block, locals)) {
    const name = firstAttribute(reference);
    if (reference.root === 'data') {
      const type = name;
      const dataName = secondAttribute(reference);
      if (!type || !dataName) continue;
      const dependency = `${moduleAddress ? `${moduleAddress}.` : ''}data.${type}.${dataName}`;
      const suffix = referenceInstanceSuffix(reference, 2, scope);
      for (const address of dataAddresses.get(dependency) ?? []) {
        if (!suffix || address.endsWith(suffix)) dependencies.add(address);
      }
      continue;
    }
    if (!name || reference.root === 'terraform_data' || reference.root === 'module' || reference.root === 'local') continue;
    const dependency = `${moduleAddress ? `${moduleAddress}.` : ''}${reference.root}.${name}`;
    const suffix = referenceInstanceSuffix(reference, 1, scope);
    for (const address of resourceAddresses.get(dependency) ?? []) {
      if (!suffix || address.endsWith(suffix)) dependencies.add(address);
    }
  }
  return [...dependencies];
}

function operationConditionDependencies(
  block: Block | undefined,
  locals: ReadonlyMap<string, Expression>,
  operations: readonly ConditionOnlyOperation[],
  moduleAddress?: string,
  scope?: Readonly<Record<string, TerraformValue>>,
): string[] {
  if (!block) return [];
  const dependencies = new Set<string>();
  for (const reference of referencesInBodyWithLocals(block, locals)) {
    const name = firstAttribute(reference);
    if (!name) continue;
    const base = `${moduleAddress ? `${moduleAddress}.` : ''}${reference.root}.${name}`;
    const suffix = referenceInstanceSuffix(reference, 1, scope);
    for (const operation of operations) {
      if (operation.address === (suffix ? `${base}${suffix}` : base)
        || (!suffix && operation.address.startsWith(`${base}[`))) dependencies.add(operation.address);
    }
  }
  return [...dependencies];
}

function operationScopeValues(encoded: string | undefined): Readonly<Record<string, TerraformValue>> | undefined {
  if (!encoded) return undefined;
  try {
    const decoded = decodeDynamicValue({ msgpack: Buffer.from(encoded, 'base64') }, { kind: 'dynamic' });
    if (decoded.state !== 'known' || decoded.type.kind !== 'object') return undefined;
    return Object.fromEntries(decoded.value as ReadonlyMap<string, TerraformValue>);
  } catch {
    return undefined;
  }
}

function operationProviderBuiltinDependencies(
  block: Block | undefined,
  locals: ReadonlyMap<string, Expression>,
  available: ReadonlySet<string>,
  scope?: Readonly<Record<string, TerraformValue>>,
  moduleAddress?: string,
): string[] {
  if (!block) return [];
  const dependencies = new Set<string>();
  for (const reference of referencesInBodyWithLocals(block, locals)) {
    if (reference.root !== 'terraform_data') continue;
    const name = firstAttribute(reference);
    if (!name) continue;
    const requestedSuffix = referenceInstanceSuffix(reference, 1, scope);
    const base = `${moduleAddress ? `${moduleAddress}.` : ''}terraform_data.${name}`;
    for (const address of available) {
      if (address !== base && !address.startsWith(`${base}[`)) continue;
      const suffix = address.slice(base.length);
      if (requestedSuffix && suffix !== requestedSuffix) continue;
      dependencies.add(address);
    }
  }
  return [...dependencies];
}

function operationProviderEphemeralDependencies(
  block: Block | undefined,
  locals: ReadonlyMap<string, Expression>,
  available: readonly ProviderEphemeralOperation[],
  moduleAddress?: string,
  scope?: Readonly<Record<string, TerraformValue>>,
): string[] {
  if (!block) return [];
  const addresses = new Map<string, string[]>();
  for (const operation of available) {
    if (operation.module_address !== moduleAddress) continue;
    const base = `${moduleAddress ? `${moduleAddress}.` : ''}ephemeral.${operation.type_name}.${operation.ephemeral_name}`;
    const entries = addresses.get(base) ?? [];
    entries.push(providerEphemeralAddress(operation));
    addresses.set(base, entries);
  }
  const dependencies = new Set<string>();
  for (const reference of referencesInBodyWithLocals(block, locals)) {
    if (reference.root !== 'ephemeral') continue;
    const type = firstAttribute(reference);
    const name = secondAttribute(reference);
    if (!type || !name) continue;
    const base = `${moduleAddress ? `${moduleAddress}.` : ''}ephemeral.${type}.${name}`;
    const suffix = referenceInstanceSuffix(reference, 2, scope);
    for (const address of addresses.get(base) ?? []) {
      if (!suffix || address.endsWith(suffix)) dependencies.add(address);
    }
  }
  return [...dependencies];
}

function referenceInstanceSuffix(
  reference: TraversalExpression,
  stepIndex = 1,
  scope?: Readonly<Record<string, TerraformValue>>,
): string | undefined {
  const step = reference.steps[stepIndex];
  if (step?.kind !== 'index') return undefined;
  if (step.expression.kind === 'literal' && step.expression.literalType === 'string'
    && typeof step.expression.value === 'string') {
    return `[${JSON.stringify(step.expression.value)}]`;
  }
  if (step.expression.kind === 'literal' && step.expression.literalType === 'number'
    && typeof step.expression.value === 'string') {
    const index = Number(step.expression.value);
    return Number.isSafeInteger(index) && index >= 0 ? `[${index}]` : undefined;
  }
  if (!scope) return undefined;
  try {
    const value = evaluateExpression(step.expression, { scope });
    if (value.state !== 'known') return undefined;
    if (value.type.kind === 'string') return `[${JSON.stringify(value.value as string)}]`;
    if (value.type.kind !== 'number') return undefined;
    const integer = integerFromNumber(value.value as { readonly numerator: bigint; readonly denominator: bigint });
    const index = Number(integer);
    return integer >= 0n && Number.isSafeInteger(index) ? `[${index}]` : undefined;
  } catch {
    return undefined;
  }
}

function qualifyDependency(dependency: string, moduleAddress: string | undefined): string {
  if (!moduleAddress || dependency.startsWith(`${moduleAddress}.`)) return dependency;
  return `${moduleAddress}.${dependency}`;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function firstAttribute(reference: TraversalExpression): string | undefined {
  const first = reference.steps[0];
  return first?.kind === 'attribute' ? first.name : undefined;
}

function secondAttribute(reference: TraversalExpression): string | undefined {
  const second = reference.steps[1];
  return second?.kind === 'attribute' ? second.name : undefined;
}

interface ProviderChangePlan {
  readonly configValue: TerraformValue;
  readonly plannedWire: ProtocolDynamicValue;
  readonly plannedPrivate: Buffer<ArrayBufferLike>;
  readonly plannedValue: TerraformValue;
  readonly plannedIdentity?: TerraformValue;
  readonly requiresReplace?: unknown;
}

function validateNativeProviderPrior(
  change: NativeProviderChange,
  prior: PriorResource | undefined,
  schema: ProviderBlockSchema,
  provider: string,
  address: string,
  identitySchema?: ProviderIdentitySchema,
): void {
  if (change.provider !== provider || prior && (prior.instance.schemaVersion !== BigInt(schema.version)
    || prior.instance.status && (prior.instance.status !== 'tainted' || !['replace', 'delete'].includes(change.action))
    || prior.instance.deposed)) {
    throw new PlanningError(`The saved provider change for ${address} does not match its state or schema.`);
  }
  if (change.action === 'create') {
    if (prior || change.before) throw new PlanningError(`The saved creation for ${address} has prior state.`);
    return;
  }
  if (!prior?.value || !change.before
    || !matchesPlannedValue(decodeDynamicValue({ msgpack: change.before }, schema.valueType), prior.value)) {
    throw new PlanningError(`The saved prior state for ${address} does not match the state snapshot.`);
  }
  if (change.beforeIdentity) {
    const stored = stateIdentityJson(prior.instance);
    if (!stored || !identitySchema || stored.version !== BigInt(identitySchema.version)
      || !matchesPlannedValue(decodeDynamicValue({ msgpack: change.beforeIdentity }, identitySchema.valueType),
        stateIdentityValue(stored.json, identitySchema))) throw new PlanningError(`The saved identity for ${address} does not match the state snapshot.`);
  }
}

function replayNativeDataValue(change: NativeDataChange, schema: ProviderBlockSchema, builtin: boolean): TerraformValue {
  let value: TerraformValue;
  if (change.planned) {
    value = decodeDynamicValue({ msgpack: change.planned }, schema.valueType);
  } else {
    const attributes = change.state?.attributes;
    if (!attributes || attributes.kind !== 'object' || change.state!.schemaVersion !== BigInt(schema.version)) {
      throw new PlanningError('The saved data source state does not match its provider schema.');
    }
    value = builtin ? readTerraformRemoteStateAttributes(attributes, change.state!.sensitiveAttributes)
      : applySensitiveAttributePaths(normalizeProviderStateValue(terraformValueFromJson(attributes), schema.valueType),
        change.state!.sensitiveAttributes);
  }
  value = markSchemaSensitive(value, schema);
  for (const path of change.sensitivePaths) value = withSensitivePath(value, planValuePath(value, path));
  if (!change.deferred && containsUnknownValue(value)) throw new PlanningError('The saved data source value is incomplete.');
  return value;
}

function replayProviderChange(
  change: NativeProviderChange,
  block: Block,
  schema: ProviderBlockSchema,
  prior: RefreshedPriorResource | undefined,
  originalConfig: TerraformValue,
  identitySchema: ProviderIdentitySchema | undefined,
): ProviderChangePlan {
  if (!change.after) throw new PlanningError('The saved provider change has no planned state.');
  const plannedWire = { msgpack: change.after };
  let plannedValue = markSchemaSensitive(decodeDynamicValue(plannedWire, schema.valueType), schema);
  for (const path of change.sensitivePaths) plannedValue = withSensitivePath(plannedValue, planValuePath(plannedValue, path));
  assertNoWriteOnlyValues(plannedValue, schema, 'saved resource');
  const configValue = applyIgnoreChanges(block, prior?.value ?? nullValue(), originalConfig, schema);
  if (change.afterIdentity && !identitySchema) throw new PlanningError('The saved resource identity has no provider schema.');
  const plannedIdentity = change.afterIdentity && identitySchema
    ? decodeDynamicValue({ msgpack: change.afterIdentity }, identitySchema.valueType) : undefined;
  return { configValue, plannedWire, plannedValue, plannedPrivate: change.privateState,
    ...(plannedIdentity && plannedIdentity.state !== 'null' ? { plannedIdentity } : {}) };
}

function providerIdentityFields(schema: ProviderIdentitySchema | undefined, prior?: TerraformValue, planned?: TerraformValue):
  Pick<ProviderChangeOperation, 'identity_schema_version' | 'prior_identity' | 'planned_identity'> {
  if (!schema) return {};
  return { identity_schema_version: schema.version,
    ...(prior ? { prior_identity: identityBytes(prior, schema) } : {}),
    ...(planned ? { planned_identity: identityBytes(planned, schema) } : {}) };
}

function storedIdentityMatches(stored: PriorResource, refreshed: PriorResource, schema: ProviderIdentitySchema | undefined): boolean {
  const identity = stateIdentityJson(stored.instance);
  if (!identity || !refreshed.identity) return !identity && !refreshed.identity;
  return !!schema && identity.version === BigInt(schema.version)
    && terraformValuesEqual(stateIdentityValue(identity.json, schema), refreshed.identity);
}

async function planProviderResourceChange(
  runtime: ProviderRuntime,
  resource: ResourceConfiguration,
  schema: ProviderBlockSchema,
  prior: RefreshedPriorResource | undefined,
  originalConfig: TerraformValue,
  mock: ProviderMockOperation | undefined,
  address: string,
): Promise<ProviderChangePlan> {
  const priorValue = prior?.value ?? nullValue();
  const ignorePrior = prior?.instance.status === 'tainted' ? nullValue() : priorValue;
  const configValue = applyIgnoreChanges(resource.block, ignorePrior, originalConfig, schema);
  const proposedValue = stripWriteOnlyValues(proposeProviderState(schema, priorValue, configValue), schema);
  if (mock) {
    const plannedValue = applyProviderMockValues(proposedValue, schema, mock.defaults, mock.overrideDuring === 'plan');
    return { configValue, plannedValue, plannedWire: encodeDynamicValue(plannedValue, schema.valueType), plannedPrivate: Buffer.alloc(0) };
  }
  const validation = await validateProviderResourceConfiguration(runtime.connection, resource.type, encodeDynamicValue(originalConfig, schema.valueType));
  throwProviderDiagnostics(validation.diagnostics, runtime.source, address);
  const response = await runtime.connection.call('planResourceChange', {
    type_name: resource.type,
    prior_state: encodeDynamicValue(priorValue, schema.valueType),
    proposed_new_state: encodeDynamicValue(proposedValue, schema.valueType),
    config: encodeDynamicValue(configValue, schema.valueType),
    prior_private: prior?.privateState ?? Buffer.alloc(0),
    ...prior?.identity && runtime.schema.resourceIdentities.get(resource.type)
      ? { prior_identity: identityEnvelope(prior.identity, runtime.schema.resourceIdentities.get(resource.type)!) } : {},
    client_capabilities: { write_only_attributes_allowed: true },
  });
  throwProviderDiagnostics(response.diagnostics, runtime.source, address);
  if (hasDeferredResult(response.deferred)) {
    throw new Error(`Provider ${runtime.source} deferred planning ${address}; deferred changes are not supported yet.`);
  }
  let plannedWire = dynamicMessage(response.planned_state, `Provider returned no planned state for ${address}.`);
  let decoded = decodeDynamicValue(plannedWire, schema.valueType);
  assertNoWriteOnlyValues(decoded, schema, address);
  if (response.legacy_type_system === true) {
    decoded = applyIgnoreChanges(resource.block, ignorePrior, decoded, schema, true);
    plannedWire = encodeDynamicValue(decoded, schema.valueType);
  }
  const plannedValue = inheritSensitiveMarks(markSchemaSensitive(decoded, schema), proposedValue);
  const plannedIdentity = readIdentityEnvelope(response.planned_identity, runtime.schema.resourceIdentities.get(resource.type), address, true);
  return {
    configValue, plannedWire, plannedValue, plannedPrivate: bytes(response.planned_private),
    ...(plannedIdentity ? { plannedIdentity } : {}),
    requiresReplace: requiredReplacements(response.requires_replace, priorValue, plannedValue, schema),
  };
}

function plannedProviderAction(
  prior: RefreshedPriorResource | undefined,
  plan: ProviderChangePlan,
  forceReplace: boolean,
  mocked: boolean,
): PlanOperationAction | 'no-op' {
  if (prior && (prior.instance.status === 'tainted' || forceReplace)) return 'replace';
  const priorValue = prior?.value ?? nullValue();
  return mocked ? mockResourceAction(priorValue, plan.plannedValue, plan.requiresReplace)
    : resourceAction(priorValue, plan.plannedValue, plan.requiresReplace);
}

function resourceAction(prior: TerraformValue, planned: TerraformValue, requiresReplace: unknown): PlanOperationAction | 'no-op' {
  if (planned.state === 'null') return prior.state === 'null' ? 'no-op' : 'delete';
  if (prior.state === 'null') return 'create';
  if (Array.isArray(requiresReplace) && requiresReplace.length > 0) return 'replace';
  return terraformValuesEqual(prior, planned) ? 'no-op' : 'update';
}

function mockResourceAction(prior: TerraformValue, planned: TerraformValue, requiresReplace: unknown): PlanOperationAction | 'no-op' {
  if (planned.state === 'null') return prior.state === 'null' ? 'no-op' : 'delete';
  if (prior.state === 'null') return 'create';
  if (Array.isArray(requiresReplace) && requiresReplace.length > 0) return 'replace';
  return valuesEqualWithUnknowns(prior, planned) ? 'no-op' : 'update';
}

function valuesEqualWithUnknowns(left: TerraformValue, right: TerraformValue): boolean {
  if (left.state === 'unknown' || right.state === 'unknown') return true;
  if (left.state !== right.state || left.type.kind !== right.type.kind) return false;
  if (left.state === 'null') return true;
  if (left.type.kind === 'object' || left.type.kind === 'map') {
    if (right.type.kind !== 'object' && right.type.kind !== 'map') return false;
    const leftValues = left.value as ReadonlyMap<string, TerraformValue>;
    const rightValues = right.value as ReadonlyMap<string, TerraformValue>;
    return leftValues.size === rightValues.size
      && [...leftValues].every(([name, value]) => {
        const other = rightValues.get(name);
        return other !== undefined && valuesEqualWithUnknowns(value, other);
      });
  }
  if (left.type.kind === 'tuple' || left.type.kind === 'list' || left.type.kind === 'set') {
    if (right.type.kind !== 'tuple' && right.type.kind !== 'list' && right.type.kind !== 'set') return false;
    const leftValues = left.value as readonly TerraformValue[];
    const rightValues = right.value as readonly TerraformValue[];
    return leftValues.length === rightValues.length
      && leftValues.every((value, index) => valuesEqualWithUnknowns(value, rightValues[index]!));
  }
  return terraformValuesEqual(left, right);
}

function providerStateEntries(state: StateFileV4, moduleAddress?: string, includeDeposed = false): Array<{ resource: StateResourceV4; instance: StateInstanceV4 }> {
  return state.resources.flatMap((resource) => {
    if (resource.module !== moduleAddress) return [];
    if (resource.mode !== 'managed' || BUILTIN_RESOURCE_TYPES.has(resource.type)) return [];
    return resource.instances.filter((instance) => includeDeposed || !instance.deposed).map((instance) => ({ resource, instance }));
  });
}

function absoluteResourceAddress(moduleAddress: string | undefined, type: string, name: string): string {
  return `${moduleAddress ? `${moduleAddress}.` : ''}${type}.${name}`;
}

function providerInstanceAddress(address: string, key?: InstanceKey): string {
  if (!key) return address;
  return key.kind === 'number' ? `${address}[${key.value}]` : `${address}[${JSON.stringify(key.value)}]`;
}

function blockEachMode(block: Block): 'list' | 'map' | undefined {
  if (block.body.items.some((item) => item.kind === 'attribute' && item.name === 'count')) return 'list';
  if (block.body.items.some((item) => item.kind === 'attribute' && item.name === 'for_each')) return 'map';
  return undefined;
}

function providerInstanceKeyId(key?: InstanceKey): string {
  return key ? `${key.kind}:${key.value}` : 'singleton';
}

function providerStateInstanceKey(instance: StateInstanceV4): InstanceKey | undefined {
  if (!instance.indexKey) return undefined;
  if (instance.indexKey.kind === 'string') return { kind: 'string', value: instance.indexKey.value };
  if (instance.indexKey.kind === 'number') {
    const value = Number(instance.indexKey.raw);
    if (Number.isSafeInteger(value) && value >= 0) return { kind: 'number', value };
  }
  throw new Error('Provider state contains an invalid instance key.');
}

function providerInstanceGroupValue(
  eachMode: 'list' | 'map' | undefined,
  instances: ReadonlyMap<string, { readonly key?: InstanceKey; readonly value: TerraformValue }>,
): TerraformValue {
  const entries = [...instances.values()].sort((left, right) => {
    if (left.key?.kind === 'number' && right.key?.kind === 'number') {
      return left.key.value - right.key.value;
    }
    return String(left.key?.value ?? '').localeCompare(String(right.key?.value ?? ''));
  });
  if (eachMode === 'list') return tupleValue(entries.map((entry) => entry.value));
  if (eachMode === 'map') {
    return objectValue(new Map(entries.flatMap((entry) => entry.key?.kind === 'string' ? [[entry.key.value, entry.value] as const] : [])));
  }
  return entries[0]?.value ?? nullValue();
}

function providerDataInstanceValue(
  group: TerraformValue | undefined,
  eachMode: 'list' | 'map' | undefined,
  key?: InstanceKey,
): TerraformValue | undefined {
  if (!group) return undefined;
  if (eachMode === 'list' && key?.kind === 'number'
    && group.state === 'known' && (group.type.kind === 'list' || group.type.kind === 'tuple')) {
    return (group.value as readonly TerraformValue[])[key.value];
  }
  if (eachMode === 'map' && key?.kind === 'string'
    && group.state === 'known' && (group.type.kind === 'map' || group.type.kind === 'object')) {
    return (group.value as ReadonlyMap<string, TerraformValue>).get(key.value);
  }
  return eachMode ? undefined : group;
}

function nullValueForProviderSchema(schema: ProviderBlockSchema): TerraformValue {
  const values = new Map<string, TerraformValue>();
  for (const [name, attribute] of schema.attributes) {
    values.set(name, { ...nullValue(attribute.sensitive), type: attribute.type });
  }
  for (const [name, nested] of schema.nestedBlocks) {
    const type = nested.schema.valueType;
    if (nested.mode === 'single') values.set(name, { ...nullValue(), type });
    else if (nested.mode === 'group') values.set(name, nullValueForProviderSchema(nested.schema));
    else if (nested.mode === 'list') values.set(name, { ...listValue([]), type: { kind: 'list', elementType: type } });
    else if (nested.mode === 'set') values.set(name, { ...setValue([]), type: { kind: 'set', elementType: type } });
    else values.set(name, { ...mapValue(new Map()), type: { kind: 'map', elementType: type } });
  }
  return markProviderSensitiveValues({ ...objectValue(values), type: schema.valueType }, schema);
}

function qualifyAddress(moduleAddress: string | undefined, address: string): string {
  return moduleAddress ? `${moduleAddress}.${address}` : address;
}

function qualifyDependencies(dependencies: readonly string[], moduleAddress: string | undefined): string[] {
  return dependencies.map((dependency) => qualifyAddress(moduleAddress, dependency));
}

function resolveInstanceDependencies(
  dependencies: readonly string[],
  resources: ReadonlyMap<string, readonly string[]>,
  dataSources: ReadonlyMap<string, readonly string[]>,
  moduleAddress?: string,
): string[] {
  return [...new Set(dependencies.flatMap((dependency) => {
    const instances = resources.get(dependency) ?? dataSources.get(dependency);
    return (instances?.length ? instances : [dependency]).map((address) => qualifyAddress(moduleAddress, address));
  }))].sort();
}

function createRemoteStateOperation(
  data: DataConfiguration,
  scope: Readonly<Record<string, TerraformValue>>,
  value: TerraformValue | undefined,
  partial: TerraformValue,
  moduleAddress?: string,
): ProviderDataOperation {
  return {
    builtin: 'terraform_remote_state',
    source: 'terraform.io/builtin/terraform',
    provider_version: TERRAFORM_VERSION,
    protocol_version: 6,
    provider_local_name: 'terraform',
    type_name: data.type,
    data_name: data.name,
    ...(data.instanceKey ? { instance_key: data.instanceKey } : {}),
    ...(data.eachMode ? { each_mode: data.eachMode } : {}),
    ...(moduleAddress ? { module_address: moduleAddress } : {}),
    schema_version: REMOTE_STATE_SCHEMA.version,
    provider_config: encodeSafeScope({}),
    data_block: data.block,
    data_scope: encodeSafeScope(scope),
    ...conditionScopeMetadata(scope),
    ...(value ? { planned_value: Buffer.from(dynamicMessage(encodeDynamicValue(value, REMOTE_STATE_SCHEMA.valueType), 'Planned remote state is unavailable.').msgpack ?? []).toString('base64') } : {}),
    ...(!value ? { planned_partial_value: Buffer.from(dynamicMessage(encodeDynamicValue(partial, REMOTE_STATE_SCHEMA.valueType), 'Planned remote state is unavailable.').msgpack ?? []).toString('base64') } : {}),
    sensitive_paths: serializedSensitiveAttributePaths(value ?? partial),
    dependencies: qualifyDependencies(data.dependencies, moduleAddress),
  };
}

function testMockOperation(
  runtime: ProviderRuntime,
  schema: ProviderBlockSchema,
  kind: 'resource' | 'data',
  type: string,
  address: string,
  overrides: TestOverrides | undefined,
): ProviderMockOperation | undefined {
  const override = findProviderTestOverride(overrides, runtime.testMockConfiguration?.overrides, kind, address);
  if (override) {
    return {
      schema,
      defaults: override.values,
      overrideDuring: kind === 'data' ? 'plan' : override.during,
      ...(!runtime.testMockConfiguration ? { configureProvider: true } : {}),
    };
  }
  return runtime.testMockConfiguration
    ? providerMockOperation(runtime.testMockConfiguration, schema, kind, type)
    : undefined;
}

function createProviderDataOperation(
  data: DataConfiguration,
  runtime: ProviderRuntime,
  scope: Readonly<Record<string, TerraformValue>>,
  plannedValue: string | undefined,
  moduleAddress?: string,
  overrides?: TestOverrides,
): ProviderDataOperation {
  const schema = runtime.schema.dataSources.get(data.type);
  if (!schema) throw new Error(`Provider ${JSON.stringify(runtime.source)} does not define data source ${JSON.stringify(data.type)}.`);
  const testMock = testMockOperation(runtime, schema, 'data', data.type, data.fullAddress, overrides);
  const scopeValue = objectValue(new Map(Object.entries(scope)));
  const inputsAreEphemeral = containsEphemeralValue(scopeValue) || containsEphemeralValue(runtime.providerConfig);
  return {
    source: runtime.source,
    provider_version: runtime.installed.version,
    protocol_version: runtime.connection.protocolVersion,
    provider_local_name: runtime.localName,
    ...(runtime.alias ? { provider_alias: runtime.alias } : {}),
    provider_config_explicit: runtime.providerConfigExplicit,
    ...(runtime.providerModuleAddress ? { provider_module_address: runtime.providerModuleAddress } : {}),
    type_name: data.type,
    data_name: data.name,
    ...(data.instanceKey ? { instance_key: data.instanceKey } : {}),
    ...(data.eachMode ? { each_mode: data.eachMode } : {}),
    ...(moduleAddress ? { module_address: moduleAddress } : {}),
    schema_version: schema.version,
    ...providerConfigPlanFields(runtime),
    data_block: data.block,
    data_scope: encodeSafeScope(scope),
    ...conditionScopeMetadata(scope),
    ...(plannedValue && !inputsAreEphemeral ? { planned_value: plannedValue } : {}),
    ...(testMock ? { test_mock: testMock } : {}),
    dependencies: qualifyDependencies(data.dependencies, moduleAddress),
  };
}

function createProviderEphemeralOperation(
  resource: EphemeralConfiguration,
  runtime: ProviderRuntime,
  scope: Readonly<Record<string, TerraformValue>>,
  moduleAddress?: string,
): ProviderEphemeralOperation {
  const schema = runtime.schema.ephemeralResources.get(resource.type);
  if (!schema) throw new Error(`Provider ${JSON.stringify(runtime.source)} does not define ephemeral resource ${JSON.stringify(resource.type)}.`);
  return {
    source: runtime.source,
    provider_version: runtime.installed.version,
    protocol_version: runtime.connection.protocolVersion,
    provider_local_name: runtime.localName,
    ...(runtime.alias ? { provider_alias: runtime.alias } : {}),
    provider_config_explicit: runtime.providerConfigExplicit,
    ...(runtime.providerModuleAddress ? { provider_module_address: runtime.providerModuleAddress } : {}),
    type_name: resource.type,
    ephemeral_name: resource.name,
    ...(resource.instanceKey ? { instance_key: resource.instanceKey } : {}),
    ...(resource.eachMode ? { each_mode: resource.eachMode } : {}),
    ...(moduleAddress ? { module_address: moduleAddress } : {}),
    schema_version: schema.version,
    ...providerConfigPlanFields(runtime),
    ephemeral_block: resource.block,
    ephemeral_scope: encodeSafeScope(scope),
    ...conditionScopeMetadata(scope),
    dependencies: [],
  };
}

function providerConfigPlanFields(runtime: ProviderRuntime): Pick<ProviderChangeOperation, 'provider_config' | 'provider_config_block' | 'provider_config_scope'> {
  const safeConfig = encodeDynamicValue(stripEphemeralValues(runtime.providerConfig), runtime.schema.provider.valueType);
  return {
    provider_config: Buffer.from(dynamicMessage(safeConfig, 'Provider config is unavailable.').msgpack ?? []).toString('base64'),
    ...(runtime.providerConfigBlock ? {
      provider_config_block: runtime.providerConfigBlock,
      provider_config_scope: encodeSafeScope(runtime.providerConfigScope),
    } : {}),
  };
}

function encodeSafeScope(scope: Readonly<Record<string, TerraformValue>>): string {
  const safe = new Map([...Object.entries(scope)].map(([name, value]) => [name, stripEphemeralValues(value)]));
  return Buffer.from(encodeDynamicValue(objectValue(safe), { kind: 'dynamic' }).msgpack ?? []).toString('base64');
}

function providerConfigurationKey(localName: string, alias: string | undefined): string {
  return `${localName}.${alias ?? ''}`;
}

function providerModuleAddressField(address: string | undefined): { readonly provider_module_address?: string } {
  return address ? { provider_module_address: address } : {};
}

function providerSourcesFromState(state: StateFileV4, moduleAddress?: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const entry of providerStateEntries(state, moduleAddress)) {
    const source = providerAddressSource(entry.resource.provider);
    const localName = entry.resource.type.split('_', 1)[0]!;
    result.set(localName, source);
  }
  return result;
}

function providerAddressSource(provider: string): string {
  const parsed = parseTerraformProviderAddress(provider);
  if (!parsed) throw new Error(`State provider address ${JSON.stringify(provider)} is invalid.`);
  return parsed.source;
}

function providerAddressAlias(provider: string): string | undefined {
  return parseTerraformProviderAddress(provider)?.alias;
}

function providerAddressModule(provider: string): string | undefined {
  return parseTerraformProviderAddress(provider)?.moduleAddress;
}

function findPriorResource(
  state: StateFileV4,
  type: string,
  name: string,
  moduleAddress: string | undefined,
  schema: ProviderBlockSchema,
  instanceKey?: InstanceKey,
): PriorResource | undefined {
  const entry = providerStateEntries(state, moduleAddress).find((candidate) => candidate.resource.type === type
    && candidate.resource.name === name && candidate.resource.module === moduleAddress
    && providerInstanceKeyId(providerStateInstanceKey(candidate.instance)) === providerInstanceKeyId(instanceKey));
  if (!entry) return undefined;
  return priorFromState(entry.resource, entry.instance, schema);
}

function createRefreshOnlyProviderOperation(
  runtime: ProviderRuntime,
  typeName: string,
  resourceName: string,
  schema: ProviderBlockSchema,
  storedPrior: PriorResource,
  refreshedPrior: RefreshedPriorResource | undefined,
  moduleAddress: string | undefined,
  instanceKey: InstanceKey | undefined,
  eachMode: 'list' | 'map' | undefined,
  dependencies: readonly string[],
  providerModuleAddress?: string,
  testMock?: ProviderMockOperation,
): ProviderChangeOperation | undefined {
  const sameState = !!refreshedPrior && !!storedPrior.value
    && storedPrior.instance.schemaVersion === BigInt(schema.version)
    && terraformValuesEqual(storedPrior.value, refreshedPrior.value)
    && storedPrior.privateState.equals(refreshedPrior.privateState)
    && storedIdentityMatches(storedPrior, refreshedPrior, runtime.schema.resourceIdentities.get(typeName));
  const bindingChanged = storedPrior.resource.provider !== providerAddressForRuntime(runtime);
  if (sameState && !bindingChanged) return undefined;

  const nullValueForSchema: TerraformValue = { ...nullValue(), type: schema.valueType };
  const nullWire = encodeDynamicValue(nullValueForSchema, schema.valueType);
  const priorWire = encodeDynamicValue(storedPrior.value ?? refreshedPrior?.value ?? nullValueForSchema, schema.valueType);
  const plannedWire = refreshedPrior ? encodeDynamicValue(refreshedPrior.value, schema.valueType) : nullWire;
  const resolvedProviderModuleAddress = providerModuleAddress ?? runtime.providerModuleAddress;
  return {
    source: runtime.source,
    provider_version: runtime.installed.version,
    protocol_version: runtime.connection.protocolVersion,
    provider_local_name: runtime.localName,
    ...(runtime.alias ? { provider_alias: runtime.alias } : {}),
    provider_config_explicit: runtime.providerConfigExplicit,
    ...(resolvedProviderModuleAddress ? { provider_module_address: resolvedProviderModuleAddress } : {}),
    type_name: typeName,
    resource_name: resourceName,
    ...(instanceKey ? { instance_key: instanceKey } : {}),
    ...(eachMode ? { each_mode: eachMode } : {}),
    ...(moduleAddress ? { module_address: moduleAddress } : {}),
    action: refreshedPrior ? 'update' : 'delete',
    refresh_only: true,
    ...(sameState && bindingChanged ? { binding_only: true } : {}),
    schema_version: schema.version,
    ...providerConfigPlanFields(runtime),
    resource_config: Buffer.from(dynamicMessage(nullWire, 'Resource config is unavailable.').msgpack ?? []).toString('base64'),
    prior_state: Buffer.from(dynamicMessage(priorWire, 'Prior resource state is unavailable.').msgpack ?? []).toString('base64'),
    planned_state: Buffer.from(dynamicMessage(plannedWire, 'Refreshed state is unavailable.').msgpack ?? []).toString('base64'),
    ...(refreshedPrior ? { sensitive_paths: serializedSensitiveAttributePaths(refreshedPrior.value) } : {}),
    prior_private: storedPrior.privateState.toString('base64'),
    planned_private: refreshedPrior?.privateState.toString('base64') ?? '',
    ...providerIdentityFields(runtime.schema.resourceIdentities.get(typeName), refreshedPrior?.identity, refreshedPrior?.identity),
    ...(testMock ? { test_mock: testMock } : {}),
    dependencies,
  };
}

async function refreshPriorResource(
  runtime: ProviderRuntime,
  typeName: string,
  prior: PriorResource,
  schema: ProviderBlockSchema,
  refresh: boolean,
): Promise<RefreshedPriorResource | undefined> {
  let value = prior.value;
  const identitySchema = runtime.schema.resourceIdentities.get(typeName);
  const storedIdentity = stateIdentityJson(prior.instance);
  let identity: TerraformValue | undefined;
  if (storedIdentity) {
    if (!identitySchema) throw new Error(`Provider ${runtime.source} does not define an identity schema for ${typeName}.`);
    if (storedIdentity.version === BigInt(identitySchema.version)) {
      identity = stateIdentityValue(storedIdentity.json, identitySchema);
    } else {
      const upgraded = await runtime.connection.call('upgradeResourceIdentity', {
        type_name: typeName, version: storedIdentity.version.toString(), raw_identity: { json: Buffer.from(storedIdentity.json) },
      });
      throwProviderDiagnostics(upgraded.diagnostics, runtime.source, `${typeName}.${prior.resource.name}`);
      identity = readIdentityEnvelope(upgraded.upgraded_identity, identitySchema, `${typeName}.${prior.resource.name}`);
      if (!identity) throw new Error(`Provider returned no upgraded identity for ${typeName}.${prior.resource.name}.`);
    }
  }
  if (prior.instance.schemaVersion !== BigInt(schema.version)) {
    const attributes = prior.instance.attributes;
    if (!attributes) {
      throw new Error(`State for ${typeName}.${prior.resource.name} has no JSON attributes to upgrade from schema version ${prior.instance.schemaVersion}.`);
    }
    const response = await runtime.connection.call('upgradeResourceState', {
      type_name: typeName,
      version: prior.instance.schemaVersion.toString(),
      raw_state: { json: Buffer.from(renderStateJson(attributes), 'utf8') },
    });
    throwProviderDiagnostics(response.diagnostics, runtime.source, `${typeName}.${prior.resource.name}`);
    const upgraded = dynamicMessage(response.upgraded_state, `Provider returned no upgraded state for ${typeName}.${prior.resource.name}.`);
    value = markSchemaSensitive(decodeDynamicValue(upgraded, schema.valueType), schema);
  }
  if (!value) throw new Error(`State for ${typeName}.${prior.resource.name} could not be decoded.`);
  if (!refresh || runtime.testMockConfiguration) return { ...prior, value, ...(identity ? { identity } : {}) };
  const currentState = encodeDynamicValue(value, schema.valueType);
  const response = await runtime.connection.call('readResource', {
    type_name: typeName,
    current_state: currentState,
    private: prior.privateState,
    ...identity && identitySchema ? { current_identity: identityEnvelope(identity, identitySchema) } : {},
  });
  throwProviderDiagnostics(response.diagnostics, runtime.source, `${typeName}.${prior.resource.name}`);
  if (hasDeferredResult(response.deferred)) {
    throw new Error(`Provider ${runtime.source} deferred refreshing ${typeName}.${prior.resource.name}.`);
  }
  const newState = dynamicMessage(response.new_state, `Provider returned no refreshed state for ${typeName}.${prior.resource.name}.`);
  const refreshed = inheritSensitiveMarks(markSchemaSensitive(decodeDynamicValue(newState, schema.valueType), schema), value);
  if (refreshed.state === 'null') return undefined;
  if (refreshed.state === 'unknown') throw new Error(`Provider ${runtime.source} returned unknown state while refreshing ${typeName}.${prior.resource.name}.`);
  const refreshedIdentity = readIdentityEnvelope(response.new_identity, identitySchema, `${typeName}.${prior.resource.name}`);
  return { ...prior, value: refreshed, privateState: bytes(response.private), ...(refreshedIdentity ? { identity: refreshedIdentity } : {}) };
}

function hasDeferredResult(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length > 0;
}

function isUnimplementedRpc(error: unknown): boolean {
  let current = error;
  while (current instanceof Error) {
    const record = current as Error & { readonly code?: unknown; readonly cause?: unknown };
    if (record.code === 12 || record.code === 'UNIMPLEMENTED') return true;
    current = record.cause;
  }
  return false;
}

function referencesInExpression(expression: Expression): TraversalExpression[] {
  return collectExpressionReferences(expression);
}

function priorFromState(
  resource: StateResourceV4,
  instance: StateInstanceV4,
  schema: ProviderBlockSchema,
): PriorResource {
  const attributes = instance.attributes;
  let value: TerraformValue | undefined;
  if (instance.schemaVersion === BigInt(schema.version)) {
    if (!attributes || attributes.kind !== 'object') throw new Error(`State for ${resource.type}.${resource.name} has no object attributes.`);
    const raw = normalizeProviderStateValue(terraformValueFromJson(attributes), schema.valueType);
    value = applySensitiveAttributePaths(raw, instance.sensitiveAttributes);
  }
  const privateValue = property(instance.raw, 'private');
  const privateState = privateValue?.kind === 'string' ? Buffer.from(privateValue.value, 'base64') : Buffer.alloc(0);
  return { resource, instance, ...(value ? { value } : {}), privateState };
}

function markSchemaSensitive(value: TerraformValue, schema: ProviderBlockSchema): TerraformValue {
  return markProviderSensitiveValues(value, schema);
}

function makeProviderScope(
  directory: string,
  workspace: string,
  variables: ReadonlyMap<string, TerraformValue>,
  locals: ReadonlyMap<string, TerraformValue>,
  resources: ReadonlyMap<string, TerraformValue> = new Map(),
  dataSources: ReadonlyMap<string, TerraformValue> = new Map(),
  moduleValues: ReadonlyMap<string, TerraformValue> = new Map(),
  options?: ProviderPlanOptions,
): Record<string, TerraformValue> {
  const resourcesByType = new Map<string, Map<string, TerraformValue>>();
  for (const [address, value] of resources) {
    const [type, name] = splitResourceAddress(address);
    const values = resourcesByType.get(type) ?? new Map<string, TerraformValue>();
    values.set(name, value);
    resourcesByType.set(type, values);
  }
  const scope: Record<string, TerraformValue> = {
    var: objectValue(variables),
    local: objectValue(locals),
    module: objectValue(moduleValues),
    terraform: objectValue(new Map([['workspace', stringValue(workspace)]])),
    path: objectValue(new Map([
      ['module', stringValue(terraformModulePath(options?.rootDirectory ?? directory, options?.moduleDirectory ?? directory))],
      ['root', stringValue(terraformModulePath(options?.rootDirectory ?? directory, options?.rootModuleDirectory ?? options?.rootDirectory ?? directory))],
      ['cwd', stringValue(terraformLaunchDirectory())],
    ])),
    ...(options?.testRunValues ? { run: objectValue(options.testRunValues) } : {}),
    ...(options?.queryListValues ? { list: options.queryListValues } : {}),
  };
  for (const [type, values] of resourcesByType) scope[type] = objectValue(values);
  scope.resource = objectValue(new Map([...resourcesByType].map(([type, values]) => [type, objectValue(values)])));
  const dataByType = new Map<string, Map<string, TerraformValue>>();
  for (const [address, value] of dataSources) {
    const parts = address.split('.');
    if (parts.length !== 3 || parts[0] !== 'data') throw new Error(`Data source address ${JSON.stringify(address)} is invalid.`);
    const type = parts[1]!;
    const name = parts[2]!;
    const values = dataByType.get(type) ?? new Map<string, TerraformValue>();
    values.set(name, value);
    dataByType.set(type, values);
  }
  scope.data = objectValue(new Map([...dataByType].map(([type, values]) => [type, objectValue(values)])));
  const ephemeralByType = new Map<string, Map<string, TerraformValue>>();
  for (const [address, value] of options?.providerEphemeralValues ?? []) {
    const parts = address.split('.');
    if (parts.length !== 3 || parts[0] !== 'ephemeral') continue;
    const values = ephemeralByType.get(parts[1]!) ?? new Map<string, TerraformValue>();
    values.set(parts[2]!, value);
    ephemeralByType.set(parts[1]!, values);
  }
  scope.ephemeral = objectValue(new Map([...ephemeralByType].map(([type, values]) => [type, objectValue(values)])));
  return scope;
}

function containsUnknownValue(value: TerraformValue): boolean {
  if (value.state === 'unknown') return true;
  if (value.state !== 'known') return false;
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    return [...(value.value as ReadonlyMap<string, TerraformValue>).values()].some(containsUnknownValue);
  }
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    return (value.value as readonly TerraformValue[]).some(containsUnknownValue);
  }
  return false;
}

function splitResourceAddress(address: string): [string, string] {
  const separator = address.indexOf('.');
  if (separator < 1) throw new Error(`Resource address ${JSON.stringify(address)} is invalid.`);
  return [address.slice(0, separator), address.slice(separator + 1)];
}

function dynamicMessage(value: unknown, message: string): ProtocolDynamicValue {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(message);
  const dynamic = value as Record<string, unknown>;
  const msgpack = bytes(dynamic.msgpack);
  const json = bytes(dynamic.json);
  if (msgpack.length > 0) return { msgpack };
  if (json.length > 0) return { json };
  throw new Error(message);
}

function bytes(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  return Buffer.alloc(0);
}

function throwProviderDiagnostics(value: unknown, source: string, address?: string): void {
  if (!Array.isArray(value)) return;
  const errors: string[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) throw new Error(`Provider ${source} returned an invalid diagnostic.`);
    const diagnostic = item as Record<string, unknown>;
    const severity = typeof diagnostic.severity === 'string' ? diagnostic.severity.toLowerCase() : 'error';
    const summary = typeof diagnostic.summary === 'string' ? diagnostic.summary : 'Provider error';
    const detail = typeof diagnostic.detail === 'string' ? diagnostic.detail : '';
    const text = `${summary}${detail ? `: ${detail}` : ''}`;
    if (severity === 'warning') process.stderr.write(`Warning from provider ${source}${address ? ` for ${address}` : ''}: ${text}\n`);
    else errors.push(text);
  }
  if (errors.length > 0) throw new Error(`Provider ${source}${address ? ` for ${address}` : ''}: ${errors.join('\n')}`);
}

function property(object: JsonObject, name: string): JsonValue | undefined {
  return object.properties.find((item) => item.key === name)?.value;
}

function recordField(value: unknown, name: string): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return (value as Record<string, unknown>)[name];
}

function jsonStringField(value: JsonValue | undefined): string | undefined {
  return value?.kind === 'string' ? value.value : undefined;
}

function optionalRawState(value: JsonValue | undefined): { readonly json: Buffer } | undefined {
  return !value || value.kind === 'null'
    ? undefined
    : { json: Buffer.from(renderStateJson(value), 'utf8') };
}

function jsonIntegerString(value: unknown): string {
  if (typeof value === 'string' && /^\d+$/.test(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'object' && value !== null && 'kind' in value
    && (value as JsonValue).kind === 'number') return ((value as Extract<JsonValue, { kind: 'number' }>).raw);
  return '0';
}

function hasDynamicProtocolValue(value: unknown): boolean {
  const hasBytes = (candidate: unknown): boolean =>
    (Buffer.isBuffer(candidate) || candidate instanceof Uint8Array) && candidate.byteLength > 0;
  return hasBytes(recordField(value, 'msgpack')) || hasBytes(recordField(value, 'json'));
}

function migrateNullResourceInstance(instance: StateInstanceV4, block: Block): JsonObject {
  const attributes = instance.attributes;
  const id = attributes?.kind === 'object' ? property(attributes, 'id') : undefined;
  const triggers = attributes?.kind === 'object' ? property(attributes, 'triggers') : undefined;
  if (!id || (id.kind !== 'string' && id.kind !== 'null') || !triggers
    || (triggers.kind !== 'object' && triggers.kind !== 'null')
    || triggers.kind === 'object' && triggers.properties.some(({ value }) => value.kind !== 'string' && value.kind !== 'null')) {
    throw new PlanningError('The null_resource state has invalid attributes for migration.', block);
  }
  const triggerValue = triggers.kind === 'null' ? nullValue() : objectValue(new Map(triggers.properties.map(({ key, value }) =>
    [key, convertValueToType(terraformValueFromJson(value), stringType)])));
  const migrated = writeTerraformDataAttributes(new Map<string, TerraformValue>([
    ['id', convertValueToType(terraformValueFromJson(id), stringType)],
    ['input', nullValue()], ['output', nullValue()], ['store', nullValue()], ['triggers_replace', triggerValue],
  ]));
  let result = replaceJsonProperty(instance.raw, 'schema_version', jsonValue('0'));
  result = replaceJsonProperty(result, 'attributes', jsonValue(migrated));
  result = replaceJsonProperty(result, 'sensitive_attributes', jsonValue('[]'));
  result = replaceJsonProperty(result, 'identity_schema_version', jsonValue('0'));
  for (const name of ['private', 'identity']) result = removeJsonProperty(result, name);
  return result;
}

function migrateStateInstance(
  raw: JsonObject,
  value: TerraformValue,
  schema: ProviderBlockSchema,
  privateState: Buffer,
  identity: { readonly schema: ProviderIdentitySchema; readonly value: TerraformValue } | undefined,
  range: JsonObject['range'],
): JsonObject {
  let result = replaceJsonProperty(raw, 'schema_version', jsonValue(String(schema.version)));
  result = replaceJsonProperty(result, 'attributes', jsonValue(toJsonText(value)));
  result = replaceJsonProperty(result, 'sensitive_attributes', jsonValue(
    serializedSensitiveAttributePaths(markProviderSensitiveValues(value, schema)),
  ));
  result = privateState.length > 0
    ? replaceJsonProperty(result, 'private', { kind: 'string', value: privateState.toString('base64'), range })
    : removeJsonProperty(result, 'private');
  if (identity) {
    result = replaceJsonProperty(result, 'identity_schema_version', jsonValue(String(identity.schema.version)));
    result = replaceJsonProperty(result, 'identity', jsonValue(toJsonText(identity.value)));
  } else {
    result = removeJsonProperty(result, 'identity_schema_version');
    result = removeJsonProperty(result, 'identity');
  }
  return result;
}

function jsonValue(source: string): JsonValue {
  const parsed = parseHclJson(source, '<provider state migration>');
  if (!parsed.value || parsed.diagnostics.length > 0) {
    throw new Error(`Provider state migration produced invalid JSON: ${parsed.diagnostics.map((item) => item.summary).join('; ')}`);
  }
  return parsed.value;
}

function replaceJsonProperty(object: JsonObject, name: string, value: JsonValue): JsonObject {
  let found = false;
  const properties = object.properties.map((item) => {
    if (item.key !== name) return item;
    found = true;
    return { ...item, value };
  });
  if (!found) properties.push({ key: name, value, range: object.range });
  return { ...object, properties };
}

function removeJsonProperty(object: JsonObject, name: string): JsonObject {
  return { ...object, properties: object.properties.filter((item) => item.key !== name) };
}

function providerAddressForRuntime(runtime: ProviderRuntime): string {
  return `${runtime.providerModuleAddress ? `${runtime.providerModuleAddress}.` : ''}provider[${JSON.stringify(runtime.source)}]${runtime.alias ? `.${runtime.alias}` : ''}`;
}
