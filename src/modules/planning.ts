import type { ConfigurationLoadResult } from '../config/loader.js';
import type { Block, BodyItem, Expression, TraversalExpression } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import type { CheckResult } from '../operations/checks.js';
import { ConditionResults } from '../operations/condition-results.js';
import { lifecycleConditions } from '../operations/conditions.js';
import { parseStateFile, renderJson, type StateFileV4, type StateResourceV4 } from '../state/statefile.js';
import { isInstanceMove, stateAddressDetails, stateMoveSourceExists } from '../state/move.js';
import { dynamicType, nullValue, objectValue, unknownValue, withEphemeral, type TerraformValue } from '../runtime/value.js';
import { integerFromNumber } from '../runtime/number.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { withProviderFunctionRuntime, withProviderFunctionScope } from '../runtime/provider-functions.js';
import { decodeDynamicValue } from '../providers/dynamic-value.js';
import {
  buildExecutionPlanWithOutputs,
  collectLocals,
  collectVariables,
  evaluateOutputs,
  expandBlockInstances,
  providerEphemeralAddress,
  resolveLocals,
  type ConditionOnlyOperation,
  type ExecutionPlan,
  type InstanceKey,
  type PlanChange,
  type PlanOptions,
  type OutputResult,
  type ProviderChangeOperation,
  type ProviderDataOperation,
  type ProviderDataRemovalOperation,
  type ProviderEphemeralOperation,
  type ProviderActionInvocation,
  type ProviderModuleInputPlan,
  type ProviderModuleGroupPlan,
  type ProviderModuleOutputPlan,
  type TerraformDataOperation,
  validateOperationDependencyGraph,
} from '../operations/planning.js';
import {
  buildProviderExecutionPlanWithOutputs,
  createProviderConfigurationBindings,
  selectProvider,
  type PlanProviderReferences,
  type ProviderConfigurationBinding,
  type PlannedDataReadEvent,
  type ProviderParentValues,
  type TestProviderMapping,
  type NativeDataChange,
  type NativeProviderChange,
} from '../operations/provider-planning.js';
import { applyImpliedCountMoves, applyMovedBlocks, declaredResourceMoves, validateMovedBlocks } from '../operations/moved-blocks.js';
import type { ProviderStateMigration } from '../operations/planning.js';
import type { TargetAddress } from '../operations/targeting.js';
import type { ModuleImportScope } from '../operations/import-blocks.js';
import { prepareRemovedBlocks, type PreparedRemovedBlocks } from '../operations/removed-blocks.js';
import { collectProviderRequirements } from '../providers/schema.js';
import type { ModuleInstallationResult, ModuleNode } from './installer.js';
import {
  configurationItems,
  assertModuleCallFeaturesSupported,
  evaluateModuleInputs,
  firstAttribute,
  instantiateModuleNode,
  makeModuleScope,
  moduleBlockEachMode,
  moduleInstanceGroupValue,
  orderModulesByInput,
  referencesInExpression,
  resolveLocalsAvailable,
} from './outputs.js';
import { formatTerraformModuleAddress, parseTerraformModuleAddress, parseTerraformProviderAddress, terraformModuleAddress } from './address.js';
import type { ProviderMockConfiguration } from '../operations/provider-mocks.js';
import { findTestOverride } from '../operations/test-overrides.js';
import { encodeDynamicValue } from '../providers/dynamic-value.js';
import { storedModuleOutputs } from './stored-outputs.js';

export interface ModuleExecutionPlanOptions extends PlanOptions {
  readonly directory: string;
  readonly workspace: string;
  readonly stateFile: string;
  readonly installation: ModuleInstallationResult;
  readonly state: StateFileV4;
  readonly priorMoveState?: StateFileV4;
  readonly testMockProviders?: ReadonlyMap<string, ProviderMockConfiguration>;
  readonly testProviderMappings?: readonly TestProviderMapping[];
  readonly testRunValues?: ReadonlyMap<string, TerraformValue>;
  readonly testVariableValues?: ReadonlyMap<string, TerraformValue>;
  readonly onModuleImportScope?: (scope: ModuleImportScope) => void;
  readonly onModuleRemovedBlocks?: (blocks: PreparedRemovedBlocks) => void;
  readonly onRootScope?: (scope: Readonly<Record<string, TerraformValue>>) => void;
  readonly onRootOutputs?: (outputs: ReadonlyMap<string, OutputResult>) => void;
  readonly nativeResourceChanges?: ReadonlyMap<string, NativeProviderChange>;
  readonly nativeDataChanges?: ReadonlyMap<string, NativeDataChange>;
  readonly deferEphemeralResources?: boolean;
  readonly onModuleScope?: (address: string, scope: Readonly<Record<string, TerraformValue>>) => void;
  readonly onDataRead?: (event: PlannedDataReadEvent) => void;
}

export function buildModuleExecutionPlan(options: ModuleExecutionPlanOptions): ExecutionPlan {
  const originalState = options.state;
  const changes: PlanChange[] = [];
  const noOpAddresses: string[] = [];
  const activeModuleAddresses = new Set<string>();
  let currentState = originalState;
  let rootPlan: ExecutionPlan | undefined;
  let childChanged = false;
  let ephemeralValuesPresent = false;

  const planNode = (
    node: ModuleNode,
    inputValues: ReadonlyMap<string, TerraformValue>,
    isRoot: boolean,
  ): ReadonlyMap<string, TerraformValue> => {
    const items = configurationItems(node);
    const variables = collectVariables(
      items,
      inputValues,
      options.destroy ?? false,
      isRoot ? options.cliVariableNames ?? new Set() : new Set(),
      isRoot ? undefined : terraformModuleAddress(node.address),
      undefined,
      undefined,
      options.targetSelection ? (name) => options.targetSelection!.allowsVariable(isRoot ? undefined : terraformModuleAddress(node.address), name) : undefined,
    );
    const localExpressions = collectLocals(items);
    const moduleValues = new Map<string, TerraformValue>();

    for (const child of orderModulesByInput(node.children, localExpressions, items)) {
      if (!child.callBlock) throw new Error(`Module ${JSON.stringify(child.address)} has no calling module block.`);
      const availableLocals = resolveLocalsAvailable(
        localExpressions,
        makeModuleScope(options.directory, node.directory, options.workspace, variables, new Map(), moduleValues, options.installation.root.directory),
        moduleValues,
      );
      const parentScope = makeModuleScope(
        options.directory,
        node.directory,
        options.workspace,
        variables,
        availableLocals,
        moduleValues,
        options.installation.root.directory,
      );
      assertModuleCallFeaturesSupported(child);
      if (!options.destroy) assertModuleInputsDoNotReferenceParentResources(child.callBlock, items, localExpressions);
      const expanded = expandBlockInstances(child.callBlock, parentScope);
      const instanceOutputs: Array<{ key?: InstanceKey; value: TerraformValue }> = [];
      for (const entry of expanded) {
        const instance = instantiateModuleNode(child, node.address, entry.key, entry.eachMode);
        const childInputs = options.destroy ? new Map() : evaluateModuleInputs(child.callBlock, instance, entry.scope);
        const childOutputs = planNode(instance, childInputs, false);
        instanceOutputs.push({ ...(entry.key ? { key: entry.key } : {}), value: objectValue(childOutputs) });
      }
      if (!options.destroy) moduleValues.set(child.name, moduleInstanceGroupValue(moduleBlockEachMode(child.callBlock), instanceOutputs, child));
    }

    const address = isRoot ? undefined : terraformModuleAddress(node.address);
    if (address) activeModuleAddresses.add(address);
    const detailed = buildExecutionPlanWithOutputs(
      options.directory,
      options.workspace,
      options.stateFile,
      node.configuration,
      currentState,
      {
        variables: inputValues,
        ...(options.testOverrides ? { testOverrides: options.testOverrides } : {}),
        ...(isRoot && options.cliVariableNames ? { cliVariableNames: options.cliVariableNames } : {}),
        destroy: options.destroy ?? false,
        refreshOnly: options.refreshOnly ?? false,
        refresh: options.refresh ?? true,
        minimalRefresh: options.minimalRefresh ?? false,
        forceReplaceAddresses: options.forceReplaceAddresses ?? [],
        ...(options.includeExecutionScope === undefined ? {} : { includeExecutionScope: options.includeExecutionScope }),
        moduleValues,
        ...(address ? { moduleAddress: address } : {}),
        moduleDirectory: node.directory,
        rootDirectory: options.directory,
        rootModuleDirectory: options.installation.root.directory,
      },
    );
    ephemeralValuesPresent ||= detailed.plan.ephemeral_values_present === true;
    noOpAddresses.push(...(detailed.plan.no_op_addresses ?? []));
    if (detailed.plan.changed) {
      childChanged ||= !isRoot;
      changes.push(...detailed.plan.changes);
      currentState = parsePlannedState(detailed.plan.resulting_state, options.stateFile);
    }
    if (isRoot) rootPlan = detailed.plan;
    return new Map([...detailed.outputs].map(([name, output]) => [name, output.value]));
  };

  planNode(options.installation.root, options.variables ?? new Map(), true);
  if (!rootPlan) throw new Error('The root module did not produce an execution plan.');

  for (const resource of currentState.resources) {
    if (resource.module && options.targetSelection && !options.targetSelection.allowsModule(resource.module)) continue;
    if (!options.refreshOnly && resource.module && resource.mode === 'managed' && resource.type !== 'terraform_data'
      && !activeModuleAddresses.has(resource.module)) {
      throw new Error(`Removing module state for ${resource.module} requires provider-backed module cleanup support.`);
    }
  }

  const removedModuleAddresses = new Set(currentState.resources.flatMap((resource) =>
    resource.module && resource.mode === 'managed' && resource.type === 'terraform_data'
      && (!options.targetSelection || options.targetSelection.allowsModule(resource.module))
      && !activeModuleAddresses.has(resource.module) ? [resource.module] : []));
  for (const moduleAddress of removedModuleAddresses) {
    const emptyConfiguration: ConfigurationLoadResult = { directory: options.directory, files: [], diagnostics: [] };
    const removal = buildExecutionPlanWithOutputs(
      options.directory,
      options.workspace,
      options.stateFile,
      emptyConfiguration,
      currentState,
      {
        destroy: options.refreshOnly ? false : true,
        refreshOnly: options.refreshOnly ?? false,
        refresh: options.refresh ?? true,
        minimalRefresh: options.minimalRefresh ?? false,
        moduleAddress,
        moduleDirectory: options.directory,
        rootDirectory: options.directory,
      },
    ).plan;
    if (removal.changed) {
      childChanged = true;
      changes.push(...removal.changes);
      currentState = parsePlannedState(removal.resulting_state, options.stateFile);
    }
  }

  return {
    ...rootPlan,
    prior_serial: originalState.serial.toString(),
    prior_lineage: originalState.lineage,
    changes: changes.sort((left, right) => left.address.localeCompare(right.address)),
    ...(noOpAddresses.length ? { no_op_addresses: noOpAddresses.sort() } : {}),
    changed: childChanged || rootPlan.changed,
    resulting_state: currentState === originalState ? rootPlan.resulting_state : renderState(currentState),
    ...(ephemeralValuesPresent ? { ephemeral_values_present: true } : {}),
  };
}

export async function buildProviderModuleExecutionPlan(options: ModuleExecutionPlanOptions): Promise<ExecutionPlan> {
  return withProviderFunctionRuntime(() => buildProviderModuleExecutionPlanInRuntime(options));
}

async function buildProviderModuleExecutionPlanInRuntime(options: ModuleExecutionPlanOptions): Promise<ExecutionPlan> {
  const conditionResults = new ConditionResults();
  const recordEmptyModuleConditions = (node: ModuleNode, address: string): void => {
    const selection = options.targetSelection;
    if (!selection?.allowsModule(address)) return;
    for (const item of configurationItems(node)) {
      if (item.kind !== 'block') continue;
      const [type, name] = item.labels;
      if (item.type === 'variable' && type && selection.allowsVariable(address, type)
        && item.body.items.some((entry) => entry.kind === 'block' && entry.type === 'validation')) {
        conditionResults.declare('var', `${address}.var.${type}`);
      } else if ((item.type === 'resource' || item.type === 'data') && type && name
        && selection.allowsBlock(address, item.type, type, name)) {
        const conditions = lifecycleConditions(item);
        if (conditions.preconditions.length || conditions.postconditions.length) {
          conditionResults.declare('resource', `${address}.${item.type === 'data' ? 'data.' : ''}${type}.${name}`);
        }
      }
    }
    for (const child of node.children) recordEmptyModuleConditions(child, `${address}.module.${child.name}`);
  };
  const originalState = options.state;
  const storedOutputs = options.targetSelection && !options.destroy
    ? storedModuleOutputs(options.directory, options.workspace, originalState, options.installation.root.directory) : undefined;
  let currentState = originalState;
  const changes: PlanChange[] = [];
  const noOpAddresses: string[] = [];
  const dataReads: string[] = [];
  const providerOperations: ProviderChangeOperation[] = [];
  const providerDataOperations: ProviderDataOperation[] = [];
  const providerEphemeralOperations: ProviderEphemeralOperation[] = [];
  const providerDataRemovals: ProviderDataRemovalOperation[] = [];
  const terraformDataOperations: TerraformDataOperation[] = [];
  const actionInvocations: ProviderActionInvocation[] = [];
  const conditionOperations: ConditionOnlyOperation[] = [];
  const conditionDiagnostics: Diagnostic[] = [];
  const checkResults: CheckResult[] = [];
  const checkDiagnostics: Diagnostic[] = [];
  const providerModuleOutputs: ProviderModuleOutputPlan[] = [];
  const providerModuleInputs: ProviderModuleInputPlan[] = [];
  const providerModuleGroups: ProviderModuleGroupPlan[] = [];
  const activeModuleAddresses = new Set<string>();
  const providerBindingsByModule = new Map<string, ReadonlyMap<string, ProviderConfigurationBinding>>();
  const localExpressionsByModule = new Map<string, ReadonlyMap<string, Expression>>();
  let rootPlan: ExecutionPlan | undefined;
  let childChanged = false;
  let ephemeralValuesPresent = false;
  const providerMovedAddresses: Array<{ readonly from: string; readonly to: string }> = [];
  const nestedProviderStateMigrations: ProviderStateMigration[] = [];

  const moveNestedModules = (node: ModuleNode, address = '', inheritedMoves: readonly TargetAddress[] = []): void => {
    const declaredMoves = [...inheritedMoves, ...declaredResourceMoves(node.configuration, address || undefined)];
    if (address) {
      const moved = applyMovedBlocks(node.configuration, currentState, address);
      currentState = moved.state;
      providerMovedAddresses.push(...moved.addresses);
      nestedProviderStateMigrations.push(...(moved.providerMigrations ?? []));
      const implied = applyImpliedCountMoves(node.configuration, currentState, options.priorMoveState ?? originalState, address, inheritedMoves);
      currentState = implied.state;
      providerMovedAddresses.push(...implied.addresses);
    }
    const parentSteps = address ? parseTerraformModuleAddress(address)! : [];
    const children = new Set<string>();
    for (const resource of currentState.resources) {
      if (!resource.module) continue;
      const steps = parseTerraformModuleAddress(resource.module);
      if (!steps || steps.length <= parentSteps.length
        || formatTerraformModuleAddress(steps.slice(0, parentSteps.length)) !== address) continue;
      children.add(formatTerraformModuleAddress(steps.slice(0, parentSteps.length + 1)));
    }
    for (const childAddress of children) {
      const steps = parseTerraformModuleAddress(childAddress)!;
      const child = node.children.find((candidate) => candidate.name === steps.at(-1)!.name);
      if (child) moveNestedModules(child, childAddress, declaredMoves);
    }
  };
  moveNestedModules(options.installation.root);

  interface NodeResult {
    readonly outputs: ReadonlyMap<string, TerraformValue>;
    readonly operationAddresses: readonly string[];
  }

  const planNode = async (
    node: ModuleNode,
    inputValues: ReadonlyMap<string, TerraformValue>,
    isRoot: boolean,
    inheritedBindings: ReadonlyMap<string, ProviderConfigurationBinding>,
  ): Promise<NodeResult> => withProviderFunctionScope(node.configuration, options.directory, async () => {
    validateMovedBlocks(node.configuration);
    const items = configurationItems(node);
    const variables = collectVariables(
      items,
      inputValues,
      options.destroy ?? false,
      isRoot ? options.cliVariableNames ?? new Set() : new Set(),
      isRoot ? undefined : terraformModuleAddress(node.address),
      undefined,
      undefined,
      options.targetSelection ? (name) => options.targetSelection!.allowsVariable(isRoot ? undefined : terraformModuleAddress(node.address), name) : undefined,
    );
    const localExpressions = collectLocals(items);
    const resourceTypes = new Set(items.flatMap((item) => item.kind === 'block'
      && item.type === 'resource' && item.labels[0] ? [item.labels[0]] : []));
    const moduleAddress = isRoot ? undefined : terraformModuleAddress(node.address);
    const moduleScope = (locals: ReadonlyMap<string, TerraformValue>, modules: ReadonlyMap<string, TerraformValue>) => ({
      ...makeModuleScope(options.directory, node.directory, options.workspace, variables, locals, modules, options.installation.root.directory),
      ...(isRoot && options.queryListValues ? { list: options.queryListValues } : {}),
    });
    if (moduleAddress && !options.destroy && !options.refreshOnly) {
      const removed = prepareRemovedBlocks(node.configuration, currentState, false, moduleAddress,
        options.targetSelection ? (address) => options.targetSelection!.allowsAddress(address) : undefined);
      if (removed.targets.length) {
        currentState = removed.state;
        options.onModuleRemovedBlocks?.(removed);
      }
    }
    const nodeProviderStateMigrations = [
      ...(options.providerStateMigrations ?? []),
      ...nestedProviderStateMigrations,
    ];
    localExpressionsByModule.set(moduleAddress ?? '', localExpressions);
    if (moduleAddress) activeModuleAddresses.add(moduleAddress);
    const moduleValues = new Map<string, TerraformValue>();
    const independentOutputs = new Map<string, ReadonlySet<string>>();
    for (const child of node.children) {
      const childAddress = `${moduleAddress ? `${moduleAddress}.` : ''}module.${child.name}`;
      if (!options.destroy && findTestOverride(options.testOverrides, 'module', childAddress)) {
        moduleValues.set(child.name, unknownValue(dynamicType));
        continue;
      }
      const independent = independentModuleOutputs(
        child, options.directory, node.directory, options.workspace, variables, localExpressions, options.installation.root.directory,
      );
      if (!independent.size) {
        moduleValues.set(child.name, unknownValue(dynamicType));
        continue;
      }
      independentOutputs.set(child.name, new Set(independent.keys()));
      const values = new Map<string, TerraformValue>();
      for (const item of configurationItems(child)) {
        if (item.kind === 'block' && item.type === 'output' && item.labels[0]) {
          values.set(item.labels[0], independent.get(item.labels[0]) ?? unknownValue(dynamicType));
        }
      }
      moduleValues.set(child.name, objectValue(values));
    }
    const availableLocals = resolveLocalsAvailable(
      localExpressions,
      withUnknownResourceValues(
        withEphemeralPlaceholders(
          moduleScope(new Map(), moduleValues),
          items,
        ),
        items,
      ),
      moduleValues,
      resourceTypes,
    );
    const localProviderScope = withUnknownResourceValues(withEphemeralPlaceholders(
      moduleScope(availableLocals, moduleValues),
      items,
    ), items);
    const requirements = collectProviderRequirements(node.configuration);
    const inheritedForCurrent = createProviderConfigurationBindings(
      node.configuration,
      requirements,
      localProviderScope,
      moduleAddress,
      inheritedBindings,
    );
    const childOperationAddresses = new Map<string, readonly string[]>();
    const childOutputDependenciesByModuleAddress = new Map<string, readonly string[]>();
    const childCallRanges: Array<{
      readonly block: Block;
      readonly providerBlocks: readonly Block[];
      readonly scope: Readonly<Record<string, TerraformValue>>;
      readonly module_address: string;
      readonly resourceStart: number;
      readonly dataStart: number;
      readonly resourceEnd: number;
      readonly dataEnd: number;
      readonly ephemeralStart: number;
      readonly ephemeralEnd: number;
      readonly terraformDataStart: number;
      readonly terraformDataEnd: number;
      readonly conditionStart: number;
      readonly conditionEnd: number;
    }> = [];
    const childProviders = new Map<ModuleNode, {
      readonly bindings: ReadonlyMap<string, ProviderConfigurationBinding>;
      readonly blocks: readonly Block[];
    }>();
    const providersForChild = (child: ModuleNode) => {
      const cached = childProviders.get(child);
      if (cached) return cached;
      const bindings = moduleProviderBindings(child, inheritedForCurrent);
      const result = { bindings, blocks: inheritedProviderBlocks(child, bindings, localProviderScope) };
      childProviders.set(child, result);
      return result;
    };
    const providerBlockForResource = (block: Block): Block | undefined => {
      const type = block.labels[0];
      if (!type || type === 'terraform_data' || type === 'terraform_remote_state') return undefined;
      const selection = selectProvider(block, type, requirements);
      const binding = inheritedForCurrent.get(providerConfigurationKey(selection.localName, selection.alias));
      return binding?.scope === localProviderScope ? binding.block : undefined;
    };
    const parentScopeFor = (
      ephemeralValues: ReadonlyMap<string, TerraformValue>,
      values: ProviderParentValues,
      locals: ReadonlyMap<string, TerraformValue>,
    ): Record<string, TerraformValue> => withProviderDataValues(withProviderResourceValues(withUnknownResourceValues(
      withModuleEphemeralValues(
        moduleScope(locals, moduleValues),
        ephemeralValues,
      ),
      items,
    ), values.resourceValues), values.dataValues);
    const refreshProviderScope = (ephemeralValues: ReadonlyMap<string, TerraformValue>, values: ProviderParentValues): void => {
      const scope = parentScopeFor(ephemeralValues, values, new Map());
      const refreshedLocals = resolveLocalsAvailable(localExpressions, scope, moduleValues, resourceTypes, true);
      Object.assign(localProviderScope, parentScopeFor(ephemeralValues, values, refreshedLocals));
    };
    const planChildren = async (ephemeralValues: ReadonlyMap<string, TerraformValue>, planReferences: PlanProviderReferences): Promise<void> => {
      for (const child of orderModulesByInput(node.children, localExpressions, items, {
        additionalBlocksForChild: (candidate) => providersForChild(candidate).blocks,
        providerBlockForResource,
        independentOutputs,
      })) {
        const childAddress = `${moduleAddress ? `${moduleAddress}.` : ''}module.${child.name}`;
        if (options.targetSelection && !options.targetSelection.allowsModule(childAddress)) {
          moduleValues.set(child.name, unknownValue(dynamicType));
          childOperationAddresses.set(child.name, []);
          continue;
        }
        if (!child.callBlock) throw new Error(`Module ${JSON.stringify(child.address)} has no calling module block.`);
        const wholeOverride = !options.destroy && findTestOverride(options.testOverrides, 'module', childAddress);
        const { bindings: childBindings, blocks: providerBlocks } = wholeOverride
          ? { bindings: new Map<string, ProviderConfigurationBinding>(), blocks: [] as readonly Block[] }
          : providersForChild(child);
        const values = await planReferences([child.callBlock, ...providerBlocks]);
        refreshProviderScope(ephemeralValues, values);
        const parentLocals = resolveLocalsAvailable(
          localExpressions,
          parentScopeFor(ephemeralValues, values, new Map()),
          moduleValues,
          resourceTypes,
          true,
        );
        const parentScope = parentScopeFor(ephemeralValues, values, parentLocals);
        assertModuleCallFeaturesSupported(child);
        const expanded = expandBlockInstances(child.callBlock, parentScope);
        if (!expanded.length) recordEmptyModuleConditions(child, childAddress);
        const eachMode = moduleBlockEachMode(child.callBlock);
        const childOutputs: Array<{ key?: InstanceKey; value: TerraformValue }> = [];
        const childAddresses: string[] = [];
        for (const entry of expanded) {
          const resourceOperationStart = providerOperations.length;
          const dataOperationStart = providerDataOperations.length;
          const ephemeralOperationStart = providerEphemeralOperations.length;
          const terraformDataOperationStart = terraformDataOperations.length;
          const conditionOperationStart = conditionOperations.length;
          const instance = instantiateModuleNode(child, node.address, entry.key, entry.eachMode);
          const childModuleAddress = terraformModuleAddress(instance.address);
          if (options.targetSelection && !options.targetSelection.allowsModule(childModuleAddress)) {
            const values = storedOutputs && child.callBlock
              ? await storedOutputs(instance, evaluateModuleInputs(child.callBlock, instance, entry.scope)) : undefined;
            childOutputs.push({ ...(entry.key ? { key: entry.key } : {}), value: values ? objectValue(values) : unknownValue(dynamicType) });
            continue;
          }
          const override = !options.destroy ? findTestOverride(options.testOverrides, 'module', childModuleAddress) : undefined;
          if (override) {
            activeModuleAddresses.add(childModuleAddress);
            for (const resource of currentState.resources) {
              if (resource.module?.startsWith(`${childModuleAddress}.`)) activeModuleAddresses.add(resource.module);
            }
            const outputs = new Map<string, TerraformValue>();
            for (const item of configurationItems(instance)) {
              if (item.kind === 'block' && item.type === 'output' && item.labels[0]) {
                outputs.set(item.labels[0], override.values.get(item.labels[0]) ?? nullValue());
              }
            }
            const value = objectValue(outputs);
            childOutputs.push({ ...(entry.key ? { key: entry.key } : {}), value });
            childOutputDependenciesByModuleAddress.set(childModuleAddress, []);
            providerModuleOutputs.push({
              module_address: childModuleAddress,
              ...(moduleAddress ? { parent_module_address: moduleAddress } : {}),
              module_name: child.name,
              ...(entry.key ? { instance_key: entry.key } : {}),
              ...(eachMode ? { each_mode: eachMode } : {}),
              blocks: [],
              scope: '',
              test_override: Buffer.from(encodeDynamicValue(value, dynamicType).msgpack!).toString('base64'),
            });
            continue;
          }
          const childInputs = evaluateModuleInputs(child.callBlock, instance, entry.scope);
          const childResult = await planNode(instance, childInputs, false, childBindings);
          childOutputDependenciesByModuleAddress.set(childModuleAddress, childResult.operationAddresses);
          const moduleDependencies = moduleOperationDependencies(
            child.callBlock,
            localExpressions,
            childOperationAddresses,
            moduleAddress,
            entry.scope,
            childOutputDependenciesByModuleAddress,
            independentOutputs,
          );
          for (let index = resourceOperationStart; index < providerOperations.length; index += 1) {
            const operation = providerOperations[index]!;
            providerOperations[index] = { ...operation, dependencies: uniqueStrings([...operation.dependencies, ...moduleDependencies]) };
          }
          for (let index = dataOperationStart; index < providerDataOperations.length; index += 1) {
            const operation = providerDataOperations[index]!;
            providerDataOperations[index] = { ...operation, dependencies: uniqueStrings([...operation.dependencies, ...moduleDependencies]) };
          }
          for (let index = ephemeralOperationStart; index < providerEphemeralOperations.length; index += 1) {
            const operation = providerEphemeralOperations[index]!;
            providerEphemeralOperations[index] = { ...operation, dependencies: uniqueStrings([...operation.dependencies, ...moduleDependencies]) };
          }
          for (let index = terraformDataOperationStart; index < terraformDataOperations.length; index += 1) {
            const operation = terraformDataOperations[index]!;
            terraformDataOperations[index] = {
              ...operation,
              dependencies: uniqueStrings([...operation.dependencies, ...moduleDependencies]),
            };
          }
          for (let index = conditionOperationStart; index < conditionOperations.length; index += 1) {
            const operation = conditionOperations[index]!;
            conditionOperations[index] = { ...operation, dependencies: uniqueStrings([...operation.dependencies, ...moduleDependencies]) };
          }
          childCallRanges.push({
            block: child.callBlock,
            providerBlocks,
            scope: entry.scope,
            module_address: childModuleAddress,
            resourceStart: resourceOperationStart,
            dataStart: dataOperationStart,
            resourceEnd: providerOperations.length,
            dataEnd: providerDataOperations.length,
            ephemeralStart: ephemeralOperationStart,
            ephemeralEnd: providerEphemeralOperations.length,
            terraformDataStart: terraformDataOperationStart,
            terraformDataEnd: terraformDataOperations.length,
            conditionStart: conditionOperationStart,
            conditionEnd: conditionOperations.length,
          });
          const childValues = new Map(childResult.outputs);
          if (options.targetSelection) {
            for (const item of configurationItems(instance)) {
              if (item.kind === 'block' && item.type === 'output' && item.labels[0] && !childValues.has(item.labels[0])) {
                childValues.set(item.labels[0], unknownValue(dynamicType));
              }
            }
          }
          childOutputs.push({ ...(entry.key ? { key: entry.key } : {}), value: objectValue(childValues) });
          childAddresses.push(...childResult.operationAddresses);
        }
        moduleValues.set(child.name, moduleInstanceGroupValue(eachMode, childOutputs, child));
        childOperationAddresses.set(child.name, childAddresses);
        if (eachMode) {
          providerModuleGroups.push({
            ...(moduleAddress ? { parent_module_address: moduleAddress } : {}),
            module_name: child.name,
            each_mode: eachMode,
            instance_keys: expanded.flatMap((entry) => entry.key ? [entry.key] : []),
          });
        }
      }
    };

    const detail = await buildProviderExecutionPlanWithOutputs({
      directory: options.directory,
      workspace: options.workspace,
      stateFile: options.stateFile,
      configuration: node.configuration,
      state: currentState,
      ...(options.testOverrides ? { testOverrides: options.testOverrides } : {}),
      variables: inputValues,
      ...(isRoot && options.queryListValues ? { queryListValues: options.queryListValues } : {}),
      ...(options.targetSelection ? { targetSelection: options.targetSelection } : {}),
      ...(isRoot && options.cliVariableNames ? { cliVariableNames: options.cliVariableNames } : {}),
      destroy: options.destroy ?? false,
      refreshOnly: options.refreshOnly ?? false,
      refresh: options.refresh ?? true,
      minimalRefresh: options.minimalRefresh ?? false,
      parallelism: options.parallelism ?? 10,
      forceReplaceAddresses: options.forceReplaceAddresses ?? [],
      ...(options.invokeAction ? { invokeAction: options.invokeAction } : {}),
      ...(options.includeExecutionScope === undefined ? {} : { includeExecutionScope: options.includeExecutionScope }),
      ...(options.onDataRead ? { onDataRead: options.onDataRead } : {}),
      moduleValues,
      ...(moduleAddress ? { moduleAddress } : {}),
      moduleDirectory: node.directory,
      rootDirectory: options.directory,
      rootModuleDirectory: options.installation.root.directory,
      inheritedProviderBindings: inheritedBindings,
      ...(options.nativeResourceChanges ? { nativeResourceChanges: new Map([...options.nativeResourceChanges]
        .filter(([address]) => stateAddressDetails(address).module === moduleAddress)) } : {}),
      ...(options.nativeDataChanges ? { nativeDataChanges: new Map([...options.nativeDataChanges]
        .filter(([address]) => stateAddressDetails(address).module === moduleAddress)) } : {}),
      ...(options.deferEphemeralResources ? { deferEphemeralResources: true } : {}),
      ...(options.testMockProviders ? { testMockProviders: options.testMockProviders } : {}),
      ...(options.testProviderMappings ? { testProviderMappings: options.testProviderMappings } : {}),
      ...(options.testRunValues ? { testRunValues: options.testRunValues } : {}),
      ...(isRoot && options.testVariableValues ? { testVariableValues: options.testVariableValues } : {}),
      ...(nodeProviderStateMigrations.length > 0 ? { providerStateMigrations: nodeProviderStateMigrations } : {}),
      ...(node.callBlock ? { moduleCallBlock: node.callBlock } : {}),
      ...(node.instanceKey ? { moduleInstanceKey: node.instanceKey } : {}),
      ...(node.eachMode ? { moduleEachMode: node.eachMode } : {}),
      afterEphemeralResources: async (ephemeralValues, stateBeforeChildren, planReferences) => {
        currentState = stateBeforeChildren;
        await planChildren(ephemeralValues, planReferences);
        return currentState;
      },
    });
    if (moduleAddress && !options.destroy && !options.refreshOnly && detail.moduleOutput
      && items.some((item) => item.kind === 'block' && item.type === 'import')) {
      options.onModuleImportScope?.({ moduleAddress, configuration: node.configuration, scope: detail.moduleOutput.scope });
    }
    ephemeralValuesPresent ||= detail.plan.ephemeral_values_present === true;
    providerBindingsByModule.set(moduleAddress ?? '', detail.providerBindings);
    for (const childCall of childCallRanges) {
      const dependencyBlocks = [childCall.block, ...childCall.providerBlocks];
      const inputDependencies = dependencyBlocks.flatMap((block) => blockResourceDependencies(
        block,
        localExpressions,
        moduleAddress,
        detail.plan.provider_operations ?? [],
        detail.plan.provider_data_operations ?? [],
        detail.plan.terraform_data_operations ?? [],
        detail.plan.provider_ephemeral_operations ?? [],
        detail.plan.condition_operations ?? [],
        childCall.scope,
        detail.plan.no_op_addresses ?? [],
      ));
      const moduleDependencies = dependencyBlocks.flatMap((block) => moduleOperationDependencies(
        block,
        localExpressions,
        childOperationAddresses,
        moduleAddress,
        childCall.scope,
        childOutputDependenciesByModuleAddress,
        independentOutputs,
      ));
      const callDependencies = uniqueStrings([...inputDependencies, ...moduleDependencies]);
      childOutputDependenciesByModuleAddress.set(
        childCall.module_address,
        uniqueStrings([
          ...(childOutputDependenciesByModuleAddress.get(childCall.module_address) ?? []),
          ...callDependencies,
        ]),
      );
      if (callDependencies.length === 0) continue;
      for (let index = childCall.resourceStart; index < childCall.resourceEnd; index += 1) {
        const operation = providerOperations[index]!;
        providerOperations[index] = { ...operation, dependencies: uniqueStrings([...operation.dependencies, ...callDependencies]) };
      }
      for (let index = childCall.dataStart; index < childCall.dataEnd; index += 1) {
        const operation = providerDataOperations[index]!;
        providerDataOperations[index] = { ...operation, dependencies: uniqueStrings([...operation.dependencies, ...callDependencies]) };
      }
      for (let index = childCall.ephemeralStart; index < childCall.ephemeralEnd; index += 1) {
        const operation = providerEphemeralOperations[index]!;
        providerEphemeralOperations[index] = { ...operation, dependencies: uniqueStrings([...operation.dependencies, ...callDependencies]) };
      }
      for (let index = childCall.terraformDataStart; index < childCall.terraformDataEnd; index += 1) {
        const operation = terraformDataOperations[index]!;
        terraformDataOperations[index] = {
          ...operation,
          dependencies: uniqueStrings([...operation.dependencies, ...callDependencies]),
        };
      }
      for (let index = childCall.conditionStart; index < childCall.conditionEnd; index += 1) {
        const operation = conditionOperations[index]!;
        conditionOperations[index] = { ...operation, dependencies: uniqueStrings([...operation.dependencies, ...callDependencies]) };
      }
    }
    const providerModuleDependencies = (operation: {
      readonly provider_config_block?: Block;
      readonly provider_config_scope?: string;
      readonly provider_module_address?: string;
    }): string[] => operation.provider_config_block && operation.provider_module_address === moduleAddress
      ? moduleOperationDependencies(operation.provider_config_block, localExpressions, childOperationAddresses, moduleAddress,
        moduleScopeValues(operation.provider_config_scope), childOutputDependenciesByModuleAddress, independentOutputs)
      : [];
    const scopedOperations = (detail.plan.provider_operations ?? []).map((operation) => ({
      ...operation,
      dependencies: uniqueStrings([
        ...operation.dependencies,
        ...providerModuleDependencies(operation),
        ...moduleOperationDependencies(operation.resource_block, localExpressions, childOperationAddresses, moduleAddress, moduleScopeValues(operation.resource_scope), childOutputDependenciesByModuleAddress, independentOutputs),
      ]),
    }));
    const scopedDataOperations = (detail.plan.provider_data_operations ?? []).map((operation) => ({
      ...operation,
      dependencies: uniqueStrings([
        ...operation.dependencies,
        ...providerModuleDependencies(operation),
        ...moduleOperationDependencies(operation.data_block, localExpressions, childOperationAddresses, moduleAddress, moduleScopeValues(operation.data_scope), childOutputDependenciesByModuleAddress, independentOutputs),
      ]),
    }));
    const scopedTerraformDataOperations = (detail.plan.terraform_data_operations ?? []).map((operation) => ({
      ...operation,
      dependencies: uniqueStrings([
        ...operation.dependencies,
        ...moduleOperationDependencies(operation.resource_block, localExpressions, childOperationAddresses, moduleAddress, moduleScopeValues(operation.resource_scope), childOutputDependenciesByModuleAddress, independentOutputs),
      ]),
    }));
    const scopedEphemeralOperations = (detail.plan.provider_ephemeral_operations ?? []).map((operation) => ({
      ...operation,
      dependencies: uniqueStrings([
        ...operation.dependencies,
        ...providerModuleDependencies(operation),
        ...moduleOperationDependencies(operation.ephemeral_block, localExpressions, childOperationAddresses, moduleAddress, moduleScopeValues(operation.ephemeral_scope), childOutputDependenciesByModuleAddress, independentOutputs),
      ]),
    }));
    const scopedConditionOperations = (detail.plan.condition_operations ?? []).map((operation) => ({
      ...operation,
      dependencies: uniqueStrings([
        ...operation.dependencies,
        ...moduleOperationDependencies(operation.resource_block, localExpressions, childOperationAddresses, moduleAddress, moduleScopeValues(operation.resource_scope), childOutputDependenciesByModuleAddress, independentOutputs),
      ]),
    }));
    changes.push(...detail.plan.changes);
    noOpAddresses.push(...(detail.plan.no_op_addresses ?? []));
    dataReads.push(...(detail.plan.data_reads ?? []));
    providerOperations.push(...scopedOperations);
    providerDataOperations.push(...scopedDataOperations);
    providerEphemeralOperations.push(...scopedEphemeralOperations);
    providerDataRemovals.push(...(detail.plan.provider_data_removals ?? []));
    terraformDataOperations.push(...scopedTerraformDataOperations);
    actionInvocations.push(...(detail.plan.action_invocations ?? []));
    conditionOperations.push(...scopedConditionOperations);
    conditionDiagnostics.push(...(detail.plan.condition_diagnostics ?? []));
    conditionResults.merge(detail.plan.planned_condition_results ?? []);
    checkResults.push(...(detail.plan.check_results ?? []));
    checkDiagnostics.push(...(detail.plan.check_diagnostics ?? []));
    if (detail.moduleOutput) providerModuleOutputs.push(detail.moduleOutput);
    if (detail.moduleInput) providerModuleInputs.push(detail.moduleInput);
    if (detail.plan.moved_state) {
      const parsed = parseStateFile(detail.plan.moved_state, options.stateFile);
      if (parsed.diagnostics.length > 0) {
        throw new Error(`Moved module state is invalid: ${parsed.diagnostics.map((item) => item.summary).join('; ')}`);
      }
      currentState = parsed.state!;
    }
    providerMovedAddresses.push(...(detail.plan.moved_addresses ?? []));
    if (!isRoot && detail.plan.changed) childChanged = true;
    if (isRoot) {
      rootPlan = detail.plan;
      options.onRootScope?.(detail.scope);
      options.onRootOutputs?.(detail.outputs);
    } else if (moduleAddress) {
      options.onModuleScope?.(moduleAddress, detail.scope);
    }
    const currentAddresses = [
      ...scopedOperations.map(providerResourceAddress),
      ...scopedDataOperations.map(providerDataAddress),
      ...scopedTerraformDataOperations.map(terraformDataOperationAddress),
      ...scopedEphemeralOperations.map(providerEphemeralAddress),
      ...scopedConditionOperations.map((operation) => operation.address),
    ];
    const operationAddresses = uniqueStrings([
      ...currentAddresses,
      ...(detail.plan.no_op_addresses ?? []),
      ...[...childOperationAddresses.values()].flat(),
      ...[...childOutputDependenciesByModuleAddress.values()].flat(),
    ]);
    return {
      outputs: new Map([...detail.outputs].map(([name, output]) => [name, output.value])),
      operationAddresses,
    };
  });

  await planNode(options.installation.root, options.variables ?? new Map(), true, new Map());
  if (!rootPlan) throw new Error('The root module did not produce a provider execution plan.');

  const stateModuleAddresses = new Set(currentState.resources.flatMap((resource) =>
    resource.module && (resource.mode === 'managed' || resource.mode === 'data') ? [resource.module] : []));
  for (const moduleAddress of stateModuleAddresses) {
    if (options.targetSelection && !options.targetSelection.allowsModule(moduleAddress)) continue;
    if (activeModuleAddresses.has(moduleAddress)) continue;
    const stateEntries = currentState.resources.filter((resource) => resource.module === moduleAddress
      && resource.mode === 'managed' && resource.type !== 'terraform_data');
    const inheritedForRemoved = bindingsForRemovedModule(stateEntries, providerBindingsByModule);
    const emptyConfiguration: ConfigurationLoadResult = { directory: options.directory, files: [], diagnostics: [] };
    const removal = await buildProviderExecutionPlanWithOutputs({
      directory: options.directory,
      workspace: options.workspace,
      stateFile: options.stateFile,
      configuration: emptyConfiguration,
      state: currentState,
      destroy: options.refreshOnly ? false : true,
      refreshOnly: options.refreshOnly ?? false,
      refresh: options.refresh ?? true,
      minimalRefresh: options.minimalRefresh ?? false,
      parallelism: options.parallelism ?? 10,
      moduleAddress,
      moduleDirectory: options.directory,
      rootDirectory: options.directory,
      inheritedProviderBindings: inheritedForRemoved,
      ...(options.nativeResourceChanges ? { nativeResourceChanges: new Map([...options.nativeResourceChanges]
        .filter(([address]) => stateAddressDetails(address).module === moduleAddress)) } : {}),
      ...(options.nativeDataChanges ? { nativeDataChanges: new Map([...options.nativeDataChanges]
        .filter(([address]) => stateAddressDetails(address).module === moduleAddress)) } : {}),
      ...(options.deferEphemeralResources ? { deferEphemeralResources: true } : {}),
      ...(options.testMockProviders ? { testMockProviders: options.testMockProviders } : {}),
      ...(options.testProviderMappings ? { testProviderMappings: options.testProviderMappings } : {}),
      ...(options.testRunValues ? { testRunValues: options.testRunValues } : {}),
      ...(options.testVariableValues ? { testVariableValues: options.testVariableValues } : {}),
    });
    changes.push(...removal.plan.changes);
    dataReads.push(...(removal.plan.data_reads ?? []));
    providerOperations.push(...(removal.plan.provider_operations ?? []));
    providerDataOperations.push(...(removal.plan.provider_data_operations ?? []));
    providerDataRemovals.push(...(removal.plan.provider_data_removals ?? []));
    terraformDataOperations.push(...(removal.plan.terraform_data_operations ?? []));
    if (removal.plan.changed) childChanged = true;
  }

  for (const migration of [...(options.providerStateMigrations ?? []), ...nestedProviderStateMigrations]) {
    if (!stateMoveSourceExists(originalState, migration.from, migration.to)) continue;
    const wasMoved = providerMovedAddresses.some((address) => address.from === migration.from
      || !isInstanceMove(migration.from, migration.to) && address.from.startsWith(`${migration.from}[`));
    if (!wasMoved) {
      throw new Error(`Moved block destination ${JSON.stringify(migration.to)} does not identify an active provider-managed resource.`);
    }
  }

  const addProviderConfigurationDependencies = <T extends {
    readonly provider_config_block?: Block;
    readonly provider_config_scope?: string;
    readonly provider_module_address?: string;
    readonly dependencies: readonly string[];
  }>(operations: readonly T[]): T[] => operations.map((operation) => {
    const providerModule = operation.provider_module_address;
    const block = operation.provider_config_block;
    const dependencies = block ? blockResourceDependencies(
      block, localExpressionsByModule.get(providerModule ?? '') ?? new Map(), providerModule,
      providerOperations, providerDataOperations, terraformDataOperations, providerEphemeralOperations,
      conditionOperations, moduleScopeValues(operation.provider_config_scope) ?? {}, noOpAddresses,
    ) : [];
    return { ...operation, dependencies: uniqueStrings([...operation.dependencies, ...dependencies]) };
  });
  const configuredProviderOperations = addProviderConfigurationDependencies(providerOperations);
  const configuredProviderDataOperations = addProviderConfigurationDependencies(providerDataOperations);
  const configuredProviderEphemeralOperations = addProviderConfigurationDependencies(providerEphemeralOperations);
  validateOperationDependencyGraph(configuredProviderOperations, configuredProviderDataOperations, terraformDataOperations, configuredProviderEphemeralOperations);

  return {
    ...rootPlan,
    prior_serial: originalState.serial.toString(),
    prior_lineage: originalState.lineage,
    changes: changes.sort((left, right) => left.address.localeCompare(right.address)),
    ...(noOpAddresses.length ? { no_op_addresses: noOpAddresses.sort() } : {}),
    ...(dataReads.length > 0 ? { data_reads: uniqueStrings(dataReads).sort() } : {}),
    changed: childChanged || rootPlan.changed || !options.refreshOnly && providerMovedAddresses.some((move) => stateAddressDetails(move.to).mode === 'managed')
      || !!options.refreshOnly && providerOperations.some((operation) => operation.refresh_only && !operation.binding_only)
      || terraformDataOperations.length > 0,
    provider_operations: configuredProviderOperations,
    provider_data_operations: configuredProviderDataOperations,
    ...(configuredProviderEphemeralOperations.length > 0 ? { provider_ephemeral_operations: configuredProviderEphemeralOperations } : {}),
    ...(providerDataRemovals.length > 0 ? { provider_data_removals: providerDataRemovals } : {}),
    ...(terraformDataOperations.length > 0 ? { terraform_data_operations: terraformDataOperations } : {}),
    ...(actionInvocations.length > 0 ? { action_invocations: actionInvocations } : {}),
    ...(conditionOperations.length > 0 ? { condition_operations: conditionOperations } : {}),
    ...(conditionDiagnostics.length > 0 ? { condition_diagnostics: conditionDiagnostics } : {}),
    ...(conditionResults.results().length ? { planned_condition_results: conditionResults.results() } : {}),
    ...(checkResults.length > 0 ? { check_results: checkResults } : {}),
    ...(checkDiagnostics.length > 0 ? { check_diagnostics: checkDiagnostics } : {}),
    ...(providerModuleOutputs.length > 0 ? { provider_module_outputs: providerModuleOutputs } : {}),
    ...(providerModuleInputs.length > 0 ? { provider_module_inputs: providerModuleInputs } : {}),
    ...(providerModuleGroups.length > 0 ? { provider_module_groups: providerModuleGroups } : {}),
    ...(ephemeralValuesPresent ? { ephemeral_values_present: true } : {}),
    ...(providerMovedAddresses.length > 0 ? {
      moved_state: renderState(currentState),
      moved_addresses: [...new Map(providerMovedAddresses.map((address) => [`${address.from}\u0000${address.to}`, address])).values()],
      resulting_state: renderState(currentState),
    } : {}),
  };
}

function independentExpression(
  expression: Expression,
  locals: ReadonlyMap<string, Expression>,
  variables: ReadonlySet<string>,
  visiting: ReadonlySet<string> = new Set(),
): boolean {
  const independent = (value: Expression): boolean => independentExpression(value, locals, variables, visiting);
  switch (expression.kind) {
    case 'literal': return expression.literalType !== 'string' || !/\$\{|%\{/.test(String(expression.value));
    case 'traversal': {
      const name = firstAttribute(expression);
      if (!name || expression.steps.some((step) => step.kind === 'splat'
        || step.kind === 'index' && !independent(step.expression))) return false;
      if (expression.root === 'var') return variables.has(name);
      const local = locals.get(name);
      return expression.root === 'local' && !!local && !visiting.has(name)
        && independentExpression(local, locals, variables, new Set([...visiting, name]));
    }
    case 'access': return independent(expression.expression)
      && expression.steps.every((step) => step.kind === 'attribute' || step.kind === 'index' && independent(step.expression));
    case 'group': return independent(expression.expression);
    case 'tuple': return expression.items.every(independent);
    case 'object': return expression.items.every((item) => independent(item.key) && independent(item.value));
    case 'unary': return independent(expression.operand);
    case 'binary': return independent(expression.left) && independent(expression.right);
    case 'conditional': return independent(expression.condition) && independent(expression.whenTrue) && independent(expression.whenFalse);
    default: return false;
  }
}

function independentModuleOutputs(
  node: ModuleNode,
  rootDirectory: string,
  parentDirectory: string,
  workspace: string,
  parentVariables: ReadonlyMap<string, TerraformValue>,
  parentLocals: ReadonlyMap<string, Expression>,
  rootModuleDirectory: string,
): Map<string, TerraformValue> {
  if (!node.callBlock || moduleBlockEachMode(node.callBlock)
    || node.callBlock.body.items.some((item) => item.kind === 'attribute' && item.name === 'depends_on')) return new Map();
  const items = configurationItems(node);
  const parentVariableNames = new Set(parentVariables.keys());
  const availableParentLocals = new Map([...parentLocals].filter(([name, expression]) =>
    independentExpression(expression, parentLocals, parentVariableNames, new Set([name]))));
  const parentScope = makeModuleScope(rootDirectory, parentDirectory, workspace, parentVariables, new Map(), new Map(), rootModuleDirectory);
  parentScope.local = objectValue(resolveLocals(availableParentLocals, parentScope, true));
  const childVariables = new Map<string, TerraformValue>();
  for (const item of items) {
    if (item.kind !== 'block' || item.type !== 'variable' || !item.labels[0]) continue;
    const name = item.labels[0];
    const input = node.callBlock.body.items.find((argument) => argument.kind === 'attribute' && argument.name === name);
    const defaultValue = item.body.items.find((argument) => argument.kind === 'attribute' && argument.name === 'default');
    if (input?.kind === 'attribute' && !independentExpression(input.value, parentLocals, parentVariableNames)) continue;
    if (!input && !defaultValue) continue;
    try {
      const supplied = input?.kind === 'attribute' ? new Map([[name, evaluateExpression(input.value, { scope: parentScope })]]) : new Map();
      const definition = { ...item, body: { ...item.body, items: item.body.items.filter((part) =>
        part.kind !== 'block' || part.type !== 'validation') } };
      const value = collectVariables([definition], supplied, true).get(name);
      if (value) childVariables.set(name, value);
    } catch {
      continue;
    }
  }
  const locals = collectLocals(items);
  const variableNames = new Set(childVariables.keys());
  const availableLocals = new Map([...locals].filter(([name, expression]) =>
    independentExpression(expression, locals, variableNames, new Set([name]))));
  const scope = makeModuleScope(rootDirectory, node.directory, workspace, childVariables, new Map(), new Map(), rootModuleDirectory);
  scope.local = objectValue(resolveLocals(availableLocals, scope, true));
  const result = new Map<string, TerraformValue>();
  for (const item of items) {
    if (item.kind !== 'block' || item.type !== 'output' || !item.labels[0]) continue;
    if (!item.body.items.every((member) => member.kind === 'attribute' && member.name !== 'depends_on'
      && independentExpression(member.value, locals, variableNames))) continue;
    try {
      const output = evaluateOutputs([item], scope, true).get(item.labels[0]);
      if (output) result.set(item.labels[0], output.value);
    } catch {
      continue;
    }
  }
  return result;
}


function moduleProviderBindings(
  child: ModuleNode,
  parentBindings: ReadonlyMap<string, ProviderConfigurationBinding>,
): Map<string, ProviderConfigurationBinding> {
  const requirements = collectProviderRequirements(child.configuration);
  const providers = child.callBlock?.body.items.find((item) => item.kind === 'attribute' && item.name === 'providers');
  const result = new Map<string, ProviderConfigurationBinding>();
  if (!providers || providers.kind !== 'attribute') {
    for (const [key, binding] of parentBindings) {
      if (!key.endsWith('.')) continue;
      const parentLocalName = key.slice(0, -1);
      const childRequirement = requirements.find((requirement) => requirement.localName === parentLocalName);
      if (childRequirement && childRequirement.source !== binding.source) continue;
      result.set(key, binding);
    }
    return result;
  }
  if (providers.value.kind !== 'object') throw new Error(`The providers argument for module ${JSON.stringify(child.name)} must be an object of provider references.`);
  for (const mapping of providers.value.items) {
    const childProvider = providerConfigurationReference(mapping.key, 'module provider mapping key');
    const parentProvider = providerConfigurationReference(mapping.value, 'module provider mapping value');
    const binding = parentBindings.get(providerConfigurationKey(parentProvider.localName, parentProvider.alias));
    if (!binding) throw new Error(`Module ${JSON.stringify(child.name)} maps to unavailable provider configuration ${JSON.stringify(providerConfigurationKey(parentProvider.localName, parentProvider.alias))}.`);
    const requirement = requirements.find((item) => item.localName === childProvider.localName);
    if (requirement && requirement.source !== binding.source) {
      throw new Error(`Module ${JSON.stringify(child.name)} requires provider ${JSON.stringify(requirement.source)} for ${JSON.stringify(childProvider.localName)}, but the mapping supplies ${JSON.stringify(binding.source)}.`);
    }
    const key = providerConfigurationKey(childProvider.localName, childProvider.alias);
    if (result.has(key)) throw new Error(`Module ${JSON.stringify(child.name)} maps provider configuration ${JSON.stringify(key)} more than once.`);
    result.set(key, binding);
  }
  return result;
}

function inheritedProviderBlocks(
  child: ModuleNode,
  bindings: ReadonlyMap<string, ProviderConfigurationBinding>,
  parentScope: Readonly<Record<string, TerraformValue>>,
): Block[] {
  const blocks = new Set<Block>();
  const visit = (node: ModuleNode, inherited: ReadonlyMap<string, ProviderConfigurationBinding>): void => {
    const requirements = collectProviderRequirements(node.configuration);
    const localBindings = createProviderConfigurationBindings(
      node.configuration, requirements, {}, terraformModuleAddress(node.address), inherited,
    );
    const useProvider = (block: Block): void => {
      const type = block.labels[0];
      if (!type || type === 'terraform_data' || type === 'terraform_remote_state') return;
      const selection = selectProvider(block, type, requirements);
      const binding = localBindings.get(providerConfigurationKey(selection.localName, selection.alias));
      if (binding?.scope === parentScope && binding.block) blocks.add(binding.block);
    };
    for (const item of configurationItems(node)) {
      if (item.kind !== 'block') continue;
      if (['resource', 'data', 'ephemeral', 'action'].includes(item.type)) useProvider(item);
      if (item.type === 'check') {
        for (const nested of item.body.items) {
          if (nested.kind === 'block' && nested.type === 'data') useProvider(nested);
        }
      }
    }
    for (const nested of node.children) visit(nested, moduleProviderBindings(nested, localBindings));
  };
  visit(child, bindings);
  return [...blocks];
}

function providerConfigurationReference(expression: Expression, role: string): { localName: string; alias?: string } {
  if (expression.kind === 'variable') return { localName: expression.name };
  if (expression.kind === 'literal' && expression.literalType === 'string') {
    const parts = String(expression.value).split('.');
    if (parts.length < 1 || parts.length > 2 || !parts[0]) throw new Error(`The ${role} is not a provider configuration reference.`);
    return { localName: parts[0], ...(parts[1] ? { alias: parts[1] } : {}) };
  }
  if (expression.kind !== 'traversal') throw new Error(`The ${role} is not a provider configuration reference.`);
  if (expression.steps.some((step) => step.kind !== 'attribute') || expression.steps.length > 1) {
    throw new Error(`The ${role} has an unsupported provider configuration address.`);
  }
  const alias = expression.steps[0];
  return {
    localName: expression.root,
    ...(alias?.kind === 'attribute' ? { alias: alias.name } : {}),
  };
}

function moduleOperationDependencies(
  block: Block | undefined,
  locals: ReadonlyMap<string, Expression>,
  childOperationAddresses: ReadonlyMap<string, readonly string[]>,
  parentModuleAddress?: string,
  scope?: Readonly<Record<string, TerraformValue>>,
  childOutputDependenciesByModuleAddress?: ReadonlyMap<string, readonly string[]>,
  independentOutputs?: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  if (!block) return [];
  const moduleReferences: Array<{ readonly name: string; readonly suffix?: string }> = [];
  const seenLocals = new Set<string>();
  const collectExpression = (expression: Expression): void => {
    for (const reference of referencesInExpression(expression)) {
      if (reference.root === 'module') {
        const name = firstAttribute(reference);
        const output = reference.steps[1]?.kind === 'attribute' ? reference.steps[1].name : undefined;
        if (name && output && independentOutputs?.get(name)?.has(output)) continue;
        if (name && childOperationAddresses.has(name)) {
          const suffix = moduleInstanceReferenceSuffix(reference, scope);
          moduleReferences.push({ name, ...(suffix ? { suffix } : {}) });
        }
      } else if (reference.root === 'local') {
        const name = firstAttribute(reference);
        if (!name || seenLocals.has(name)) continue;
        seenLocals.add(name);
        const localExpression = locals.get(name);
        if (localExpression) collectExpression(localExpression);
      }
    }
  };
  const collectItems = (items: readonly BodyItem[]): void => {
    for (const item of items) {
      if (item.kind === 'attribute') collectExpression(item.value);
      else collectItems(item.body.items);
    }
  };
  collectItems(block.body.items);
  const dependencies = new Set<string>();
  for (const reference of moduleReferences) {
    const moduleBase = `${parentModuleAddress ? `${parentModuleAddress}.` : ''}module.${reference.name}`;
    const base = `${moduleBase}${reference.suffix ?? ''}`;
    for (const address of childOperationAddresses.get(reference.name) ?? []) {
      if (reference.suffix
        ? address === base || address.startsWith(`${base}.`)
        : address === base || address.startsWith(`${base}.`) || address.startsWith(`${base}[`)) {
        dependencies.add(address);
      }
    }
    for (const [moduleAddress, outputDependencies] of childOutputDependenciesByModuleAddress ?? []) {
      const matchesReference = reference.suffix
        ? moduleAddress === base
        : moduleAddress === moduleBase || moduleAddress.startsWith(`${moduleBase}[`);
      if (!matchesReference) continue;
      for (const address of outputDependencies) dependencies.add(address);
    }
  }
  return [...dependencies];
}

export function moduleInstanceReferenceSuffix(
  reference: TraversalExpression,
  scope?: Readonly<Record<string, TerraformValue>>,
): string | undefined {
  const step = reference.steps[1];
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
    const numericIndex = Number(integer);
    return integer >= 0n && Number.isSafeInteger(numericIndex) ? `[${numericIndex}]` : undefined;
  } catch {
    return undefined;
  }
}

export function moduleScopeValues(encoded: string | undefined): Readonly<Record<string, TerraformValue>> | undefined {
  if (!encoded) return undefined;
  try {
    const decoded = decodeDynamicValue({ msgpack: Buffer.from(encoded, 'base64') }, { kind: 'dynamic' });
    if (decoded.state !== 'known' || decoded.type.kind !== 'object') return undefined;
    return Object.fromEntries(decoded.value as ReadonlyMap<string, TerraformValue>);
  } catch {
    return undefined;
  }
}

export function withProviderResourceValues(
  scope: Readonly<Record<string, TerraformValue>>,
  resourceValues: ReadonlyMap<string, TerraformValue>,
): Record<string, TerraformValue> {
  const result = { ...scope };
  const byType = new Map<string, Map<string, TerraformValue>>();
  for (const [address, value] of resourceValues) {
    const parts = address.split('.');
    if (parts.length !== 2) continue;
    const type = parts[0]!;
    let resources = byType.get(type);
    if (!resources) {
      const existing = scope[type];
      resources = existing?.state === 'known' && (existing.type.kind === 'object' || existing.type.kind === 'map')
        ? new Map(existing.value as ReadonlyMap<string, TerraformValue>) : new Map();
      byType.set(type, resources);
    }
    resources.set(parts[1]!, value);
  }
  for (const [type, resources] of byType) result[type] = objectValue(resources);
  const namespace = result.resource;
  const resourceTypes = namespace?.state === 'known' && (namespace.type.kind === 'object' || namespace.type.kind === 'map')
    ? new Map(namespace.value as ReadonlyMap<string, TerraformValue>) : new Map<string, TerraformValue>();
  for (const [type, resources] of byType) resourceTypes.set(type, objectValue(resources));
  result.resource = objectValue(resourceTypes);
  return result;
}

export function withProviderDataValues(
  scope: Readonly<Record<string, TerraformValue>>,
  dataValues: ReadonlyMap<string, TerraformValue>,
): Record<string, TerraformValue> {
  const byType = new Map<string, Map<string, TerraformValue>>();
  const current = scope.data;
  if (current?.state === 'known' && (current.type.kind === 'object' || current.type.kind === 'map')) {
    for (const [type, value] of current.value as ReadonlyMap<string, TerraformValue>) {
      if (value.state === 'known' && (value.type.kind === 'object' || value.type.kind === 'map')) {
        byType.set(type, new Map(value.value as ReadonlyMap<string, TerraformValue>));
      }
    }
  }
  for (const [address, value] of dataValues) {
    const parts = address.split('.');
    if (parts.length !== 3 || parts[0] !== 'data') continue;
    const values = byType.get(parts[1]!) ?? new Map<string, TerraformValue>();
    values.set(parts[2]!, value);
    byType.set(parts[1]!, values);
  }
  return { ...scope, data: objectValue(new Map([...byType].map(([type, values]) => [type, objectValue(values)]))) };
}

function withEphemeralPlaceholders(
  scope: Readonly<Record<string, TerraformValue>>,
  items: readonly BodyItem[],
): Record<string, TerraformValue> {
  const values = new Map<string, TerraformValue>();
  for (const item of items) {
    if (item.kind !== 'block' || item.type !== 'ephemeral') continue;
    const type = item.labels[0];
    const name = item.labels[1];
    if (type && name) values.set(`ephemeral.${type}.${name}`, withEphemeral(unknownValue(dynamicType), true));
  }
  return withModuleEphemeralValues(scope, values);
}

function withModuleEphemeralValues(
  scope: Readonly<Record<string, TerraformValue>>,
  ephemeralValues: ReadonlyMap<string, TerraformValue>,
): Record<string, TerraformValue> {
  const byType = new Map<string, Map<string, TerraformValue>>();
  for (const [address, value] of ephemeralValues) {
    const parts = address.split('.');
    if (parts.length !== 3 || parts[0] !== 'ephemeral') continue;
    const resources = byType.get(parts[1]!) ?? new Map<string, TerraformValue>();
    resources.set(parts[2]!, value);
    byType.set(parts[1]!, resources);
  }
  return {
    ...scope,
    ephemeral: objectValue(new Map([...byType].map(([type, resources]) => [type, objectValue(resources)]))),
  };
}

function blockResourceDependencies(
  block: Block,
  locals: ReadonlyMap<string, Expression>,
  moduleAddress: string | undefined,
  resources: readonly ProviderChangeOperation[],
  dataSources: readonly ProviderDataOperation[],
  builtinResources: readonly TerraformDataOperation[],
  ephemeralResources: readonly ProviderEphemeralOperation[],
  conditions: readonly ConditionOnlyOperation[],
  scope: Readonly<Record<string, TerraformValue>>,
  noOpAddresses: readonly string[],
): string[] {
  const resourceAddresses = new Map<string, string[]>();
  const dataAddresses = new Map<string, string[]>();
  const builtinAddresses = new Map<string, string[]>();
  const ephemeralAddresses = new Map<string, string[]>();
  const add = (addresses: Map<string, string[]>, name: string, address: string): void => {
    const current = addresses.get(name) ?? [];
    current.push(address);
    addresses.set(name, current);
  };
  for (const operation of resources) {
    if (operation.module_address === moduleAddress) add(resourceAddresses, `${operation.type_name}.${operation.resource_name}`, providerResourceAddress(operation));
  }
  for (const operation of dataSources) {
    if (operation.module_address === moduleAddress) add(dataAddresses, `data.${operation.type_name}.${operation.data_name}`, providerDataAddress(operation));
  }
  for (const operation of builtinResources) {
    if (operation.module_address === moduleAddress) add(builtinAddresses, `terraform_data.${operation.resource_name}`, terraformDataOperationAddress(operation));
  }
  for (const operation of conditions) {
    if (operation.module_address !== moduleAddress) continue;
    const [type, name] = operation.resource_block.labels;
    if (!type || !name) continue;
    add(type === 'terraform_data' ? builtinAddresses : resourceAddresses, `${type}.${name}`, operation.address);
  }
  for (const operation of ephemeralResources) {
    if (operation.module_address === moduleAddress) add(
      ephemeralAddresses,
      `${operation.type_name}.${operation.ephemeral_name}`,
      providerEphemeralAddress(operation),
    );
  }
  for (const address of noOpAddresses) {
    const details = stateAddressDetails(address);
    if (details.module !== moduleAddress) continue;
    const addresses = details.mode === 'data'
      ? dataAddresses
      : details.type === 'terraform_data' ? builtinAddresses : resourceAddresses;
    const key = details.mode === 'data'
      ? `data.${details.type}.${details.name}`
      : details.type === 'terraform_data' ? `terraform_data.${details.name}` : `${details.type}.${details.name}`;
    add(addresses, key, address);
  }
  const dependencies = new Set<string>();
  const seenLocals = new Set<string>();
  const collectExpression = (expression: Expression): void => {
    for (const reference of referencesInExpression(expression)) {
      if (reference.root === 'local') {
        const name = firstAttribute(reference);
        if (!name || seenLocals.has(name)) continue;
        seenLocals.add(name);
        const local = locals.get(name);
        if (local) collectExpression(local);
        continue;
      }
      if (reference.root === 'data') {
        const type = firstAttribute(reference);
        const name = secondAttribute(reference);
        if (type && name) {
          const suffix = dependencyInstanceSuffix(reference, 2, scope);
          for (const address of dataAddresses.get(`data.${type}.${name}`) ?? []) {
            if (!suffix || address.endsWith(suffix)) dependencies.add(address);
          }
        }
        continue;
      }
      if (reference.root === 'ephemeral') {
        const type = firstAttribute(reference);
        const name = secondAttribute(reference);
        if (!type || !name) continue;
        const suffix = dependencyInstanceSuffix(reference, 2, scope);
        for (const address of ephemeralAddresses.get(`${type}.${name}`) ?? []) {
          if (!suffix || address.endsWith(suffix)) dependencies.add(address);
        }
        continue;
      }
      const name = firstAttribute(reference);
      if (!name) continue;
      if (reference.root === 'terraform_data') {
        const suffix = dependencyInstanceSuffix(reference, 1, scope);
        for (const address of builtinAddresses.get(`terraform_data.${name}`) ?? []) {
          if (!suffix || address.endsWith(suffix)) dependencies.add(address);
        }
        continue;
      }
      const suffix = dependencyInstanceSuffix(reference, 1, scope);
      for (const address of resourceAddresses.get(`${reference.root}.${name}`) ?? []) {
        if (!suffix || address.endsWith(suffix)) dependencies.add(address);
      }
    }
  };
  const ignored = new Set(['source', 'version', 'providers']);
  const collectItems = (items: readonly BodyItem[], root = false): void => {
    for (const item of items) {
      if (item.kind === 'attribute') {
        if (!root || block.type !== 'module' || !ignored.has(item.name)) collectExpression(item.value);
      } else collectItems(item.body.items);
    }
  };
  collectItems(block.body.items, true);
  return [...dependencies];
}

function dependencyInstanceSuffix(
  reference: TraversalExpression,
  stepIndex: number,
  scope: Readonly<Record<string, TerraformValue>>,
): string | undefined {
  const step = reference.steps[stepIndex];
  if (step?.kind !== 'index') return undefined;
  try {
    const value = evaluateExpression(step.expression, { scope });
    if (value.state !== 'known' || value.sensitive) return undefined;
    if (value.type.kind === 'string') return `[${JSON.stringify(value.value as string)}]`;
    if (value.type.kind !== 'number') return undefined;
    const integer = integerFromNumber(value.value as { readonly numerator: bigint; readonly denominator: bigint });
    const index = Number(integer);
    return integer >= 0n && Number.isSafeInteger(index) ? `[${index}]` : undefined;
  } catch {
    return undefined;
  }
}

function terraformDataOperationAddress(operation: TerraformDataOperation): string {
  return moduleInstanceOperationAddress(
    `${operation.module_address ? `${operation.module_address}.` : ''}terraform_data.${operation.resource_name}`,
    operation.instance_key,
  );
}

export function withUnknownResourceValues(
  scope: Readonly<Record<string, TerraformValue>>,
  items: readonly BodyItem[],
): Record<string, TerraformValue> {
  const result = { ...scope };
  const dataTypes = new Map<string, Map<string, TerraformValue>>();
  const resourceTypes = new Map<string, TerraformValue>();
  const existingData = result.data;
  if (existingData?.state === 'known' && (existingData.type.kind === 'object' || existingData.type.kind === 'map')) {
    for (const [type, group] of existingData.value as ReadonlyMap<string, TerraformValue>) {
      if (group.state === 'known' && (group.type.kind === 'object' || group.type.kind === 'map')) {
        dataTypes.set(type, new Map(group.value as ReadonlyMap<string, TerraformValue>));
      }
    }
  }
  for (const item of items) {
    if (item.kind !== 'block') continue;
    if (item.type === 'resource' && item.labels[0] && item.labels[1]) {
      const type = item.labels[0];
      const current = result[type];
      const resources = current?.state === 'known' && (current.type.kind === 'object' || current.type.kind === 'map')
        ? new Map(current.value as ReadonlyMap<string, TerraformValue>)
        : new Map<string, TerraformValue>();
      if (!resources.has(item.labels[1])) resources.set(item.labels[1], unknownValue(dynamicType));
      result[type] = objectValue(resources);
      resourceTypes.set(type, result[type]!);
    } else if (item.type === 'data' && item.labels[0] && item.labels[1]) {
      const values = dataTypes.get(item.labels[0]) ?? new Map<string, TerraformValue>();
      if (!values.has(item.labels[1])) values.set(item.labels[1], unknownValue(dynamicType));
      dataTypes.set(item.labels[0], values);
    }
  }
  result.resource = objectValue(resourceTypes);
  result.data = objectValue(new Map([...dataTypes].map(([type, values]) => [type, objectValue(values)])));
  return result;
}

function secondAttribute(reference: TraversalExpression): string | undefined {
  const second = reference.steps[1];
  return second?.kind === 'attribute' ? second.name : undefined;
}

function providerResourceAddress(operation: ProviderChangeOperation): string {
  return moduleInstanceOperationAddress(
    `${operation.module_address ? `${operation.module_address}.` : ''}${operation.type_name}.${operation.resource_name}`,
    operation.instance_key,
  );
}

function providerDataAddress(operation: ProviderDataOperation): string {
  return moduleInstanceOperationAddress(
    `${operation.module_address ? `${operation.module_address}.` : ''}data.${operation.type_name}.${operation.data_name}`,
    operation.instance_key,
  );
}

export function moduleInstanceOperationAddress(address: string, key?: InstanceKey): string {
  if (!key) return address;
  return key.kind === 'number' ? `${address}[${key.value}]` : `${address}[${JSON.stringify(key.value)}]`;
}

function bindingsForRemovedModule(
  resources: readonly StateResourceV4[],
  bindingsByModule: ReadonlyMap<string, ReadonlyMap<string, ProviderConfigurationBinding>>,
): Map<string, ProviderConfigurationBinding> {
  const available = [...bindingsByModule.values()].flatMap((bindings) => [...bindings.values()]);
  const result = new Map<string, ProviderConfigurationBinding>();
  for (const resource of resources) {
    const source = stateProviderSource(resource.provider);
    const alias = stateProviderAlias(resource.provider);
    const configModuleAddress = stateProviderModuleAddress(resource.provider);
    const matches = [...new Set(available)].filter((binding) => binding.source === source
      && binding.alias === alias && binding.moduleAddress === configModuleAddress);
    if (!matches.length) {
      throw new Error(`Provider configuration for ${JSON.stringify(`${resource.module ?? ''}.${resource.type}.${resource.name}`)} is unavailable for module cleanup.`);
    }
    const localName = resource.type.split('_', 1)[0]!;
    result.set(providerConfigurationKey(localName, alias), matches[0]!);
  }
  return result;
}

function stateProviderSource(provider: string): string {
  const parsed = parseTerraformProviderAddress(provider);
  if (!parsed) throw new Error(`State provider address ${JSON.stringify(provider)} is invalid.`);
  return parsed.source;
}

function stateProviderAlias(provider: string): string | undefined {
  return parseTerraformProviderAddress(provider)?.alias;
}

function stateProviderModuleAddress(provider: string): string | undefined {
  return parseTerraformProviderAddress(provider)?.moduleAddress;
}

function providerConfigurationKey(localName: string, alias: string | undefined): string {
  return `${localName}.${alias ?? ''}`;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function assertModuleInputsDoNotReferenceParentResources(
  callBlock: Block,
  parentItems: ReturnType<typeof configurationItems>,
  locals: ReadonlyMap<string, Expression>,
): void {
  const resourceTypes = new Set(parentItems.flatMap((item) => item.kind === 'block'
    && (item.type === 'resource' || item.type === 'data') && item.labels[0] ? [item.labels[0]] : []));
  const ignored = new Set(['source', 'version', 'providers', 'count', 'for_each']);
  for (const item of callBlock.body.items) {
    if (item.kind !== 'attribute' || ignored.has(item.name)) continue;
    if (item.name !== 'depends_on' && !parentItems.some((parentItem) => parentItem.kind === 'block'
      && parentItem.type === 'variable' && parentItem.labels[0] === item.name)) continue;
    for (const reference of referencesInExpression(item.value)) {
      if (reference.root === 'data' || reference.root === 'terraform_data' || resourceTypes.has(reference.root)) {
        throw new Error('Module inputs that depend on resources in the parent module require graph-aware module planning.');
      }
      if (reference.root === 'local') {
        const localName = firstAttribute(reference);
        if (localName && localReferencesResources(localName, locals, resourceTypes, new Set())) {
          throw new Error('Module inputs that depend on resources in the parent module require graph-aware module planning.');
        }
      }
    }
  }
}

function localReferencesResources(
  name: string,
  locals: ReadonlyMap<string, Expression>,
  resourceTypes: ReadonlySet<string>,
  seen: Set<string>,
): boolean {
  if (seen.has(name)) return false;
  seen.add(name);
  const expression = locals.get(name);
  if (!expression) return false;
  for (const reference of referencesInExpression(expression)) {
    if (reference.root === 'data' || reference.root === 'terraform_data' || resourceTypes.has(reference.root)) return true;
    if (reference.root === 'local') {
      const dependency = firstAttribute(reference);
      if (dependency && localReferencesResources(dependency, locals, resourceTypes, seen)) return true;
    }
  }
  return false;
}

function parsePlannedState(source: string, filename: string): StateFileV4 {
  const parsed = parseStateFile(source, filename);
  if (parsed.diagnostics.length > 0) {
    throw new Error(`Planned module state is invalid: ${parsed.diagnostics.map((diagnostic) => diagnostic.summary).join('; ')}`);
  }
  return parsed.state!;
}

function renderState(state: StateFileV4): string {
  return renderJson(state.document);
}
