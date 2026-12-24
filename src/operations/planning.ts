import { TERRAFORM_CORE_VERSION as TERRAFORM_VERSION } from '../version.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { JsonObject } from '../hcl/json.js';
import { formatCompactWarnings, formatDiagnostic, type Diagnostic } from '../hcl/diagnostic.js';
import type { Attribute, Block, Body, Expression } from '../hcl/ast.js';
import { CustomConditionFailure, PlanningError } from './planning-error.js';
export { PlanningError } from './planning-error.js';
import { assertDestroyAllowed, checkConditions, conditionSensitivePaths, lifecycleConditions, outputPreconditions, type ConditionEvaluation } from './conditions.js';
import { ConditionResults } from './condition-results.js';
import type { ConfigurationFile, ConfigurationLoadResult } from '../config/loader.js';
import type { ParseResult } from '../hcl/parser.js';
import { parseVariableValue, resolveVariableInput } from '../config/variables.js';
import { actionInstanceAddress, validateActionReferences } from './action-triggers.js';
import { staticBoolean } from '../config/validation.js';
import { removeDeposedStateInstance } from '../state/instance-lifecycle.js';
import { referencesInExpression as collectReferences } from '../hcl/references.js';
import { isHclIdentifier } from '../hcl/lexer.js';
import { evaluateExpression, EvaluationError } from '../runtime/evaluator.js';
import { terraformLaunchDirectory, terraformModulePath } from '../runtime/path-functions.js';
import { integerFromNumber } from '../runtime/number.js';
import {
  boolType,
  containsEphemeralValue,
  dynamicType,
  formatValue,
  isSensitiveMark,
  nullValue,
  numberValue,
  objectValue,
  sensitiveMarksEqual,
  stringValue,
  stringType,
  stripEphemeralValues,
  stripEphemeralMarks,
  stripSensitiveMarks,
  terraformValuesEqual,
  terraformValuesRawEqual,
  toJsonText,
  tupleValue,
  unknownValue,
  withEphemeral,
  withSensitive,
  type TerraformType,
  type TerraformValue,
} from '../runtime/value.js';
import type { StateFileV4 } from '../state/statefile.js';
import { renderJson } from '../state/statefile.js';
import { stateDependencyAddresses } from '../state/dependencies.js';
import { serializedSensitiveAttributePaths } from '../state/sensitive-attributes.js';
import { nullTerraformDataStore, readDynamicAttribute, readTerraformDataAttributes, terraformDataType, writeTerraformDataAttributes } from '../state/terraform-data.js';
import type { TargetSelection } from './targeting.js';
import { terraformValueFromJson } from '../runtime/json-value.js';
import { convertValueToType, parseTypeConstraint, TypeConstraintError } from '../runtime/type-constraints.js';
import { decodeDynamicValue, encodeDynamicValue } from '../providers/dynamic-value.js';
import { validateResourceProvisionerConfig } from './provisioners.js';
import { applyIgnoreChanges, ignoreChangesFor } from './ignore-changes.js';
import { replaceTriggeredBy, type TriggerChange } from './replace-triggers.js';
import type { ProviderMockOperation } from './provider-mocks.js';
import { findTestOverride, type TestOverride, type TestOverrides } from './test-overrides.js';
import type { CheckResult, NativeConditionResult } from './checks.js';
import type { HumanPlanDetails } from './plan-human-output.js';
import { matchesPlannedValue } from './planned-value.js';
import { resourceScopeReferences, selectResourceScope, selectTerraformDataValues } from './resource-scope.js';

const BUILTIN_PROVIDER = 'provider["terraform.io/builtin/terraform"]';
const TERRAFORM_DATA_ATTRIBUTES = new Set(['id', 'input', 'output', 'triggers_replace', 'store']);

export interface PlanChange {
  readonly address: string;
  readonly action: PlanChangeAction;
  readonly imported?: boolean;
  readonly import_id?: string;
  readonly import_identity?: string;
  readonly generated_config?: string;
  readonly reason?: string;
  readonly create_before_destroy?: boolean;
  readonly deposed_key?: string;
  readonly replace_paths?: readonly (readonly (string | number)[])[];
}

export interface LifecycleStateUpdate {
  readonly address: string;
  readonly create_before_destroy: boolean;
}

export interface DependencyStateUpdate {
  readonly address: string;
  readonly dependencies: readonly string[];
}

export interface PlanOutputSnapshot {
  readonly name: string;
  readonly type: string;
  readonly value: string;
  readonly sensitive: boolean;
}

export interface PlanConfigurationModuleSnapshot {
  readonly address: string;
  readonly name: string;
  readonly source: string;
  readonly directory?: string;
  readonly version?: string;
  readonly call_block?: Block;
  readonly blocks: readonly Block[];
  readonly children: readonly PlanConfigurationModuleSnapshot[];
}

export type PlanOperationAction = 'create' | 'update' | 'replace' | 'delete';
export type PlanChangeAction = PlanOperationAction | 'forget' | 'no-op';

export interface ProviderStateMigration {
  readonly from: string;
  readonly to: string;
  readonly block: Block;
}

export interface ProviderChangeOperation {
  readonly source: string;
  readonly provider_version: string;
  readonly protocol_version: 5 | 6;
  readonly provider_local_name: string;
  readonly provider_alias?: string;
  readonly provider_config_explicit?: boolean;
  readonly provider_module_address?: string;
  readonly provider_config_block?: Block;
  readonly provider_config_scope?: string;
  readonly type_name: string;
  readonly resource_name: string;
  readonly instance_key?: InstanceKey;
  readonly each_mode?: 'list' | 'map';
  readonly module_address?: string;
  readonly action: PlanOperationAction;
  readonly refresh_only?: boolean;
  readonly binding_only?: boolean;
  readonly prior_tainted?: boolean;
  readonly force_replace?: boolean;
  readonly create_before_destroy?: boolean;
  readonly deposed_key?: string;
  readonly resource_block?: Block;
  readonly resource_scope?: string;
  readonly condition_scope_paths?: string;
  readonly schema_version: number;
  readonly provider_config: string;
  readonly resource_config: string;
  readonly prior_state: string;
  readonly planned_state: string;
  readonly sensitive_paths?: string;
  readonly prior_private: string;
  readonly planned_private: string;
  readonly identity_schema_version?: number;
  readonly prior_identity?: string;
  readonly planned_identity?: string;
  readonly dependencies: readonly string[];
  readonly test_mock?: ProviderMockOperation;
}

export interface ProviderOutputPlan {
  readonly blocks: readonly Block[];
  readonly check_blocks?: readonly Block[];
  readonly scope: string;
  readonly condition_scope_paths?: string;
  readonly local_blocks?: readonly Block[];
}

export interface RemovedProvisionerPlan {
  readonly address: string;
  readonly provisioners: readonly Block[];
  readonly connection?: Block;
  readonly scope: string;
}

export interface ProviderModuleOutputPlan {
  readonly module_address: string;
  readonly parent_module_address?: string;
  readonly module_name: string;
  readonly instance_key?: InstanceKey;
  readonly each_mode?: 'list' | 'map';
  readonly blocks: readonly Block[];
  readonly destroy_scope?: true;
  readonly unselected_output_names?: readonly string[];
  readonly check_blocks?: readonly Block[];
  readonly scope: string;
  readonly condition_scope_paths?: string;
  readonly local_blocks?: readonly Block[];
  readonly test_override?: string;
}

export interface ProviderModuleInputPlan {
  readonly module_address: string;
  readonly parent_module_address?: string;
  readonly module_name: string;
  readonly instance_key?: InstanceKey;
  readonly each_mode?: 'list' | 'map';
  readonly call_block: Block;
  readonly variable_blocks: readonly Block[];
}

export interface ProviderModuleGroupPlan {
  readonly parent_module_address?: string;
  readonly module_name: string;
  readonly each_mode: 'list' | 'map';
  readonly instance_keys: readonly InstanceKey[];
}

export interface ProviderDataOperation {
  readonly builtin?: 'terraform_remote_state';
  readonly source: string;
  readonly provider_version: string;
  readonly protocol_version: 5 | 6;
  readonly provider_local_name: string;
  readonly provider_alias?: string;
  readonly provider_config_explicit?: boolean;
  readonly provider_module_address?: string;
  readonly provider_config_block?: Block;
  readonly provider_config_scope?: string;
  readonly type_name: string;
  readonly data_name: string;
  readonly check_name?: string;
  readonly check_read_failed?: boolean;
  readonly instance_key?: InstanceKey;
  readonly each_mode?: 'list' | 'map';
  readonly module_address?: string;
  readonly schema_version?: number;
  readonly provider_config: string;
  readonly data_block: Block;
  readonly data_scope: string;
  readonly condition_scope_paths?: string;
  readonly planned_value?: string;
  readonly planned_partial_value?: string;
  readonly sensitive_paths?: string;
  readonly test_mock?: ProviderMockOperation;
  readonly dependencies: readonly string[];
}

export interface ProviderEphemeralOperation {
  readonly source: string;
  readonly provider_version: string;
  readonly protocol_version: 5 | 6;
  readonly provider_local_name: string;
  readonly provider_alias?: string;
  readonly provider_config_explicit?: boolean;
  readonly provider_module_address?: string;
  readonly provider_config_block?: Block;
  readonly provider_config_scope?: string;
  readonly type_name: string;
  readonly ephemeral_name: string;
  readonly instance_key?: InstanceKey;
  readonly each_mode?: 'list' | 'map';
  readonly module_address?: string;
  readonly schema_version: number;
  readonly provider_config: string;
  readonly ephemeral_block: Block;
  readonly ephemeral_scope: string;
  readonly condition_scope_paths?: string;
  readonly dependencies: readonly string[];
}

export interface ProviderDataRemovalOperation {
  readonly type_name: string;
  readonly data_name: string;
  readonly instance_key?: InstanceKey;
  readonly each_mode?: 'list' | 'map';
  readonly module_address?: string;
}

export interface TerraformDataOperation {
  readonly resource_name: string;
  readonly instance_key?: InstanceKey;
  readonly each_mode?: 'list' | 'map';
  readonly module_address?: string;
  readonly action: PlanOperationAction;
  readonly create_before_destroy?: boolean;
  readonly deposed_key?: string;
  readonly resource_block?: Block;
  readonly resource_scope?: string;
  readonly condition_scope_paths?: string;
  readonly planned_id?: string;
  readonly planned_value?: string;
  readonly native_planned_value?: string;
  readonly sensitive_paths?: string;
  readonly test_override?: string;
  readonly dependencies: readonly string[];
}

export interface ConditionOnlyOperation {
  readonly address: string;
  readonly module_address?: string;
  readonly resource_block: Block;
  readonly resource_scope: string;
  readonly condition_scope_paths?: string;
  readonly dependencies: readonly string[];
}

export interface ExecutionPlan {
  readonly targeted?: boolean;
  readonly target_addresses?: readonly string[];
  readonly format_version: 1;
  readonly terraform_version: string;
  readonly planning_mode?: 'normal' | 'destroy' | 'refresh-only';
  readonly refresh?: boolean;
  readonly directory: string;
  readonly workspace: string;
  readonly state_file: string;
  readonly legacy_state_path?: true;
  readonly prior_serial: string;
  readonly prior_lineage: string;
  readonly prior_state_snapshot?: string;
  readonly native_refreshed_state?: true;
  readonly plan_timestamp?: string;
  readonly configuration_snapshot?: PlanConfigurationModuleSnapshot;
  readonly changes: readonly PlanChange[];
  readonly no_op_addresses?: readonly string[];
  readonly lifecycle_state_updates?: readonly LifecycleStateUpdate[];
  readonly dependency_state_updates?: readonly DependencyStateUpdate[];
  readonly planned_outputs?: readonly PlanOutputSnapshot[];
  readonly native_planned_outputs?: readonly { readonly name: string; readonly value?: string }[];
  readonly data_reads?: readonly string[];
  readonly outputs_changed: boolean;
  readonly changed: boolean;
  readonly resulting_state: string;
  readonly ephemeral_values_present?: boolean;
  readonly ephemeral_values_scrubbed?: boolean;
  readonly variable_values?: string;
  readonly variable_blocks?: readonly Block[];
  readonly ephemeral_variables?: readonly string[];
  readonly apply_time_variables?: readonly string[];
  readonly provider_operations?: readonly ProviderChangeOperation[];
  readonly provider_data_operations?: readonly ProviderDataOperation[];
  readonly provider_ephemeral_operations?: readonly ProviderEphemeralOperation[];
  readonly provider_data_removals?: readonly ProviderDataRemovalOperation[];
  readonly provider_outputs?: ProviderOutputPlan;
  readonly root_local_blocks?: readonly Block[];
  readonly provider_module_outputs?: readonly ProviderModuleOutputPlan[];
  readonly provider_module_inputs?: readonly ProviderModuleInputPlan[];
  readonly provider_module_groups?: readonly ProviderModuleGroupPlan[];
  readonly terraform_data_operations?: readonly TerraformDataOperation[];
  readonly action_invocations?: readonly ProviderActionInvocation[];
  readonly invoke_action?: string;
  readonly condition_operations?: readonly ConditionOnlyOperation[];
  readonly condition_diagnostics?: readonly Diagnostic[];
  readonly planned_condition_results?: readonly NativeConditionResult[];
  readonly check_results?: readonly CheckResult[];
  readonly native_condition_results?: readonly NativeConditionResult[];
  readonly check_diagnostics?: readonly Diagnostic[];
  readonly imported_state?: string;
  readonly imported_addresses?: readonly string[];
  readonly moved_state?: string;
  readonly moved_addresses?: readonly { readonly from: string; readonly to: string }[];
  readonly forgotten_state?: string;
  readonly forgotten_addresses?: readonly string[];
  readonly execution_scope?: string;
  readonly removed_provisioners?: readonly RemovedProvisionerPlan[];
}

export type ActionTriggerEvent = 'before_create' | 'after_create' | 'before_update' | 'after_update' | 'before_destroy' | 'after_destroy';
export type ActionFailure = 'halt' | 'continue' | 'taint';

export interface ProviderActionInvocation {
  readonly source: string;
  readonly provider_version: string;
  readonly protocol_version: 5 | 6;
  readonly provider_local_name: string;
  readonly provider_alias?: string;
  readonly provider_config_explicit?: boolean;
  readonly provider_module_address?: string;
  readonly provider_config: string;
  readonly provider_config_block?: Block;
  readonly provider_config_scope?: string;
  readonly type_name: string;
  readonly action_name: string;
  readonly instance_key?: InstanceKey;
  readonly module_address?: string;
  readonly action_block: Block;
  readonly schema_version: number;
  readonly action_scope: string;
  readonly condition_scope_paths?: string;
  readonly config_value: string;
  readonly sensitive_paths?: string;
  readonly trigger:
    | { readonly kind: 'invoke'; readonly caller_address?: string }
    | { readonly kind: 'lifecycle'; readonly resource_address: string; readonly event: ActionTriggerEvent;
        readonly block_index: number; readonly action_index: number; readonly on_failure: ActionFailure;
        readonly condition?: Expression };
}

export interface PlanOptions {
  readonly validateVariable?: (name: string) => boolean;
  readonly testOverrides?: TestOverrides;
  readonly parallelism?: number;
  readonly targetSelection?: TargetSelection;
  readonly variables?: ReadonlyMap<string, TerraformValue>;
  readonly cliVariableNames?: ReadonlySet<string>;
  readonly destroy?: boolean;
  readonly refreshOnly?: boolean;
  readonly refresh?: boolean;
  readonly minimalRefresh?: boolean;
  readonly forceReplaceAddresses?: readonly string[];
  readonly moduleValues?: ReadonlyMap<string, TerraformValue>;
  readonly queryListValues?: TerraformValue;
  readonly moduleAddress?: string;
  readonly moduleDirectory?: string;
  readonly rootDirectory?: string;
  readonly rootModuleDirectory?: string;
  readonly providerResourceValues?: ReadonlyMap<string, TerraformValue>;
  readonly providerDataValues?: ReadonlyMap<string, TerraformValue>;
  readonly providerEphemeralValues?: ReadonlyMap<string, TerraformValue>;
  readonly providerStateMigrations?: readonly ProviderStateMigration[];
  readonly plannedResourceIds?: ReadonlyMap<string, string>;
  readonly triggerChanges?: ReadonlyMap<string, TriggerChange>;
  readonly triggerResources?: ReadonlySet<string>;
  readonly deferredTriggerResources?: ReadonlySet<string>;
  readonly deferUnknownExpansions?: boolean;
  readonly serializeState?: boolean;
  readonly includeExecutionScope?: boolean;
  readonly skipConditions?: boolean;
  readonly invokeAction?: string;
}

interface ResourceConfiguration {
  readonly block: Block;
  readonly name: string;
  readonly address: string;
  readonly instanceKey?: InstanceKey;
  readonly eachMode?: 'list' | 'map';
  readonly dependencies: readonly string[];
}

export type InstanceKey =
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'string'; readonly value: string };

export interface ExpandedBlockInstance {
  readonly key?: InstanceKey;
  readonly eachMode?: 'list' | 'map';
  readonly scope: Record<string, TerraformValue>;
}

interface TerraformDataResourceGroup {
  readonly eachMode?: 'list' | 'map';
  readonly instances: ReadonlyMap<string, ResourceResult | TerraformDataStateResult>;
}

interface ResourceResult {
  readonly id: string;
  readonly attributes: ReadonlyMap<string, TerraformValue>;
  readonly value: TerraformValue;
  readonly action: PlanOperationAction | 'no-op';
  readonly dependencies: readonly string[];
  readonly tainted?: boolean;
  readonly createBeforeDestroy?: boolean;
  readonly instanceKey?: InstanceKey;
  readonly eachMode?: 'list' | 'map';
  readonly replacePaths?: readonly (readonly string[])[];
  readonly idUnknown?: boolean;
  readonly storeOutputUnknown?: boolean;
}

export interface TerraformDataStateResult {
  readonly id: string;
  readonly attributes: ReadonlyMap<string, TerraformValue>;
  readonly value: TerraformValue;
  readonly action: PlanOperationAction | 'no-op';
  readonly dependencies: readonly string[];
  readonly tainted?: boolean;
  readonly createBeforeDestroy?: boolean;
  readonly instanceKey?: InstanceKey;
  readonly eachMode?: 'list' | 'map';
}

export interface OutputResult {
  readonly value: TerraformValue;
  readonly sensitive: boolean;
}

export function readStoredOutputs(state: StateFileV4): Map<string, OutputResult> {
  const outputs = new Map<string, OutputResult>();
  for (const { key, value } of state.outputs.properties) {
    if (value.kind !== 'object') continue;
    const fields = value.properties.filter((property) => property.key === 'value' || property.key === 'type');
    if (!fields.some((property) => property.key === 'value')) continue;
    const mark = value.properties.find((property) => property.key === 'sensitive')?.value;
    const sensitive = mark?.kind === 'boolean' && mark.value;
    outputs.set(key, { value: withSensitive(readDynamicAttribute({ ...value, properties: fields }), sensitive), sensitive });
  }
  return outputs;
}

export function parseVariableOverride(source: string): { readonly name: string; readonly value: TerraformValue } {
  const separator = source.indexOf('=');
  if (separator <= 0) throw new PlanningError(`Invalid variable assignment ${JSON.stringify(source)}; expected name=value.`);
  const name = source.slice(0, separator).trim();
  const valueSource = source.slice(separator + 1);
  if (name !== source.slice(0, separator)) {
    throw new PlanningError('Variable names cannot contain surrounding whitespace.');
  }
  if (!isHclIdentifier(name)) {
    throw new PlanningError(`Invalid variable name ${JSON.stringify(name)}.`);
  }
  return { name, value: parseVariableValue(valueSource) };
}

export function buildExecutionPlan(
  directory: string,
  workspace: string,
  stateFile: string,
  configuration: ConfigurationLoadResult,
  state: StateFileV4,
  options: PlanOptions = {},
): ExecutionPlan {
  return buildExecutionPlanWithOutputs(directory, workspace, stateFile, configuration, state, options).plan;
}

export interface ExecutionPlanWithOutputs {
  readonly plan: ExecutionPlan;
  readonly outputs: ReadonlyMap<string, OutputResult>;
  readonly resourceValues: ReadonlyMap<string, TerraformValue>;
  readonly triggerChanges: ReadonlyMap<string, TriggerChange>;
}

export function buildExecutionPlanWithOutputs(
  directory: string,
  workspace: string,
  stateFile: string,
  configuration: ConfigurationLoadResult,
  state: StateFileV4,
  options: PlanOptions = {},
): ExecutionPlanWithOutputs {
  if (options.refresh === false && options.refreshOnly) {
    throw new PlanningError('The -refresh=false and -refresh-only options cannot be used together.');
  }
  const hclFiles = configuration.files.filter((file): file is ConfigurationFile & { readonly parseResult: ParseResult } =>
    file.parseResult !== undefined);
  const conditionResults = new ConditionResults();
  const checkConditions = conditionResults.check;
  validateActionReferences(hclFiles.flatMap((file) => file.parseResult.body.items)
    .filter((item): item is Block => item.kind === 'block'));

  const variables = collectVariables(
    hclFiles.flatMap((file) => file.parseResult.body.items),
    options.variables ?? new Map(),
    options.destroy ?? false,
    options.cliVariableNames ?? new Set(),
    options.moduleAddress,
    undefined,
    (address, status) => conditionResults.record('var', address, status),
    options.validateVariable ?? (options.targetSelection ? (name) => options.targetSelection!.allowsVariable(options.moduleAddress, name) : undefined),
  );
  const ephemeralValuesPresent = [...variables.values()].some(containsEphemeralValue);
  const localExpressions = collectLocals(hclFiles.flatMap((file) => file.parseResult.body.items));
  const resourceBlocks: ResourceConfiguration[] = [];
  const outputBlocks: Block[] = [];

  for (const file of hclFiles) {
    for (const item of file.parseResult.body.items) {
      if (item.kind === 'attribute') continue;
      switch (item.type) {
        case 'resource': {
          const [type, name] = item.labels;
          if (!type || !name) throw new PlanningError('Each resource block requires a type and name label.', item);
          if (type !== 'terraform_data') {
            throw new PlanningError(`Resource type ${JSON.stringify(type)} requires a provider plugin; this plan runner currently supports terraform_data.`);
          }
          validateTerraformDataBlock(item);
          resourceBlocks.push({
            block: item,
            name,
            address: `${options.moduleAddress ? `${options.moduleAddress}.` : ''}${type}.${name}`,
            dependencies: [...new Set(referencedResourceNamesInBodyWithLocals(item.body, localExpressions))].sort(),
          });
          break;
        }
        case 'output':
          if (!item.labels[0]) throw new PlanningError('Each output block requires a name label.', item);
          outputBlocks.push(item);
          break;
        case 'module':
        case 'variable':
        case 'locals':
        case 'terraform':
        case 'provider':
        case 'moved':
        case 'import':
        case 'removed':
        case 'action':
          break;
        default:
          throw new PlanningError(`Block type ${JSON.stringify(item.type)} is not supported by the current planner.`, item);
      }
    }
  }

  const configuredNames = new Set<string>();
  for (const resource of resourceBlocks) {
    if (configuredNames.has(resource.name)) throw new PlanningError(`Resource ${JSON.stringify(resource.address)} is declared more than once.`, resource.block);
    configuredNames.add(resource.name);
  }
  const previous = readTerraformDataState(state, options.moduleAddress);
  const scopeResources = new Map<string, TerraformValue>();
  for (const [name, group] of previous) {
    if (options.refreshOnly || !configuredNames.has(name) || options.targetSelection
      && !options.targetSelection.allowsBlock(options.moduleAddress, 'resource', 'terraform_data', name)) {
      scopeResources.set(name, resourceGroupValue(group));
    }
  }
  for (const name of configuredNames) {
    if (!scopeResources.has(name)) scopeResources.set(name, unknownValue(dynamicType));
  }

  const moduleValues = options.moduleValues ?? new Map();
  const baseScope = makeScope(variables, new Map(), scopeResources, workspace, directory, moduleValues, options);
  if (!options.destroy) resolveLocals(localExpressions, baseScope, true);
  const orderedResources = orderResources(resourceBlocks);
  if (!options.destroy) {
    for (const resource of resourceBlocks) {
      const missingModule = resource.dependencies.find((dependency) => dependency.startsWith('module.')
        && !moduleValues.has(dependency.split('.')[1] ?? ''));
      if (missingModule) throw new PlanningError(`Resource ${JSON.stringify(resource.address)} depends on an undeclared module ${JSON.stringify(missingModule)}.`, resource.block);
    }
  }
  const resultByName = new Map<string, TerraformDataResourceGroup>();
  const changes: PlanChange[] = [];
  const noOpAddresses: string[] = [];
  const terraformDataOperations: TerraformDataOperation[] = [];
  const conditionOperations: ConditionOnlyOperation[] = [];
  const conditionDiagnostics: Diagnostic[] = [];
  const instanceAddressesByName = new Map<string, readonly string[]>();
  const triggerChanges = new Map(options.triggerChanges ?? []);
  const triggerResources = new Set([...(options.triggerResources ?? []), ...resourceBlocks.map((resource) => `terraform_data.${resource.name}`)]);

  if (options.refreshOnly) {
    for (const [name, group] of previous) {
      resultByName.set(name, group);
      scopeResources.set(name, resourceGroupValue(group));
      instanceAddressesByName.set(name, [...group.instances.values()].map((instance) =>
        instanceAddress(`terraform_data.${name}`, instance.instanceKey)));
    }
    if (!options.skipConditions && !options.destroy) {
      const scope = makeScope(variables, new Map(), scopeResources, workspace, directory, moduleValues, options);
      const locals = resolveLocals(localExpressions, scope, true);
      const refreshedScope = makeScope(variables, locals, scopeResources, workspace, directory, moduleValues, options);
      for (const resource of orderedResources) {
        const group = previous.get(resource.name);
        if (!group) continue;
        const conditions = lifecycleConditions(resource.block);
        for (const expanded of expandBlockInstances(resource.block, refreshedScope)) {
          const prior = group.instances.get(instanceKeyId(expanded.key));
          if (!prior) continue;
          checkConditions(conditions.preconditions, 'resource', 'precondition', expanded.scope, 'refresh', undefined, conditionDiagnostics);
          checkConditions(conditions.postconditions, 'resource', 'postcondition', expanded.scope, 'refresh', prior.value, conditionDiagnostics);
        }
      }
    }
  }

  for (const resource of orderedResources) {
    if (options.destroy || options.refreshOnly) continue;
    if (options.targetSelection && !options.targetSelection.allowsBlock(options.moduleAddress, 'resource', 'terraform_data', resource.name)) {
      const prior = previous.get(resource.name);
      if (prior) resultByName.set(resource.name, prior);
      continue;
    }
    const references = resourceScopeReferences(resource.block, localExpressions);
    const resourceValues = localExpressions.size ? scopeResources : selectTerraformDataValues(scopeResources, references);
    const locals = localExpressions.size
      ? resolveLocals(localExpressions, makeScope(variables, new Map(), resourceValues, workspace, directory, moduleValues, options), true)
      : new Map<string, TerraformValue>();
    const scope = makeScope(variables, locals, resourceValues, workspace, directory, moduleValues, options);
    const expansion = attribute(resource.block.body, 'count') ?? attribute(resource.block.body, 'for_each');
    if (options.deferUnknownExpansions && expansion) {
      const value = evaluate(expansion.value, scope);
      const unknownSet = value.state === 'known' && value.type.kind === 'set'
        && (value.value as readonly TerraformValue[]).some((item) => item.state === 'unknown');
      if (value.state === 'unknown' || unknownSet) {
        scopeResources.set(resource.name, unknownValue(dynamicType));
        continue;
      }
    }
    const expandedInstances = expandBlockInstances(resource.block, scope);
    if (!expandedInstances.length && !options.skipConditions) {
      const conditions = lifecycleConditions(resource.block);
      if (conditions.preconditions.length || conditions.postconditions.length) conditionResults.declare('resource', resource.address);
    }
    const eachMode = attribute(resource.block.body, 'count') ? 'list' : attribute(resource.block.body, 'for_each') ? 'map' : undefined;
    const instances = new Map<string, ResourceResult | TerraformDataStateResult>();
    const plannedInstances = new Map<string, ResourceResult | TerraformDataStateResult>();
    if (options.targetSelection) {
      for (const [key, prior] of previous.get(resource.name)?.instances ?? []) {
        if (!options.targetSelection.allows(options.moduleAddress, 'resource', 'terraform_data', resource.name, prior.instanceKey)) {
          instances.set(key, prior);
          plannedInstances.set(key, prior);
        }
      }
    }
    for (const expanded of expandedInstances) {
      if (options.targetSelection && !options.targetSelection.allows(options.moduleAddress, 'resource', 'terraform_data', resource.name, expanded.key)) continue;
      const instanceResource: ResourceConfiguration = {
        ...resource,
        address: instanceAddress(resource.address, expanded.key),
        ...(expanded.key ? { instanceKey: expanded.key } : {}),
        ...(expanded.eachMode ? { eachMode: expanded.eachMode } : {}),
      };
      const prior = previous.get(resource.name)?.instances.get(instanceKeyId(expanded.key));
      const address = instanceAddress(`terraform_data.${resource.name}`, expanded.key);
      const fullAddress = instanceResource.address;
      const conditions = lifecycleConditions(resource.block);
      checkConditions(conditions.preconditions, 'resource', 'precondition', expanded.scope, options.skipConditions ? 'skip' : 'plan', undefined, conditionDiagnostics, fullAddress);
      const trigger = replaceTriggeredBy(resource.block, `terraform_data.${resource.name}`, expanded.scope, triggerResources, triggerChanges, options.deferredTriggerResources);
      const requestedReplace = options.forceReplaceAddresses?.includes(fullAddress) ?? false;
      let result = planTerraformData(
        instanceResource,
        prior,
        expanded.scope,
        options.plannedResourceIds?.get(fullAddress) ?? options.plannedResourceIds?.get(address),
        requestedReplace || !!trigger,
      );
      const override = findTestOverride(options.testOverrides, 'resource', fullAddress);
      if (override) result = overrideTerraformData(result, prior, override.values);
      const instanceResult: ResourceResult = {
        ...result,
        ...(expanded.key ? { instanceKey: expanded.key } : {}),
        ...(expanded.eachMode ? { eachMode: expanded.eachMode } : {}),
      };
      instances.set(instanceKeyId(expanded.key), instanceResult);
      let plannedValue = plannedTerraformDataValue(instanceResult, prior);
      if (override && result.action !== 'no-op'
        && (override.during === 'plan' || result.action === 'update')) {
        const attributes = new Map(plannedValue.value as ReadonlyMap<string, TerraformValue>);
        for (const name of ['id', 'output']) {
          const value = result.attributes.get(name);
          if (value) attributes.set(name, value);
        }
        plannedValue = objectValue(attributes);
      }
      const scopeValue = plannedValue;
      triggerChanges.set(address, {
        action: result.action, before: prior?.value ?? nullValue(), after: scopeValue, attributes: TERRAFORM_DATA_ATTRIBUTES,
      });
      plannedInstances.set(instanceKeyId(expanded.key), { ...instanceResult, value: scopeValue });
      checkConditions(conditions.postconditions, 'resource', 'postcondition', expanded.scope, options.skipConditions ? 'skip' : 'plan', scopeValue, conditionDiagnostics, fullAddress);
      const prefix = options.moduleAddress ? `${options.moduleAddress}.` : '';
      const dependencies = resource.dependencies.flatMap((dependency) => {
        if (dependency.startsWith('module.')) return [`${prefix}${dependency}`];
        const addresses = instanceAddressesByName.get(dependency);
        return addresses?.length
          ? addresses.map((relativeAddress) => `${prefix}${relativeAddress}`)
          : [`${prefix}terraform_data.${dependency}`];
      });
      if (result.action === 'no-op') {
        noOpAddresses.push(fullAddress);
        if (conditions.preconditions.length || conditions.postconditions.length) {
          conditionOperations.push(makeConditionOnlyOperation(
            fullAddress, resource.block, expanded.scope, plannedValue, dependencies, options.moduleAddress, localExpressions,
          ));
        }
        continue;
      }
      if (result.action === 'replace') assertDestroyAllowed(resource.block, fullAddress);
      changes.push({
        address: fullAddress,
        action: result.action,
        ...(result.replacePaths?.length && !prior?.tainted ? { replace_paths: result.replacePaths } : {}),
        ...(trigger ? { reason: 'replace by triggers' }
          : result.action === 'replace' && prior?.tainted ? { reason: 'resource is tainted' }
            : result.action === 'replace' && requestedReplace
              ? { reason: 'replace by request' }
              : result.action === 'replace' && result.replacePaths?.length ? { reason: 'cannot update' } : {}),
      });
      const savedScope = selectResourceScope(expanded.scope, references);
      terraformDataOperations.push({
        resource_name: resource.name,
        ...(expanded.key ? { instance_key: expanded.key } : {}),
        ...(expanded.eachMode ? { each_mode: expanded.eachMode } : {}),
        ...(options.moduleAddress ? { module_address: options.moduleAddress } : {}),
        action: result.action,
        resource_block: resource.block,
        resource_scope: encodeSafeScope(savedScope),
        ...conditionScopeMetadata(savedScope),
        planned_id: result.id,
        planned_value: encodeSafeScope({ value: plannedValue }),
        sensitive_paths: serializedSensitiveAttributePaths(plannedValue),
        ...(override ? { test_override: encodeSafeScope({ values: objectValue(override.values) }) } : {}),
        dependencies: [...new Set(dependencies)],
      });
    }
    const group: TerraformDataResourceGroup = { ...(eachMode ? { eachMode } : {}), instances };
    resultByName.set(resource.name, group);
    instanceAddressesByName.set(resource.name, [...instances.values()].map((instance) =>
      instanceAddress(`terraform_data.${resource.name}`, instance.instanceKey)));
    scopeResources.set(resource.name, resourceGroupValue({ ...(eachMode ? { eachMode } : {}), instances: plannedInstances }));
  }

  for (const [name, previousGroup] of previous) {
    if (options.refreshOnly) continue;
    const desiredGroup = resultByName.get(name);
    const configuredResource = resourceBlocks.find((resource) => resource.name === name);
    const prefix = options.moduleAddress ? `${options.moduleAddress}.` : '';
    for (const [key, prior] of previousGroup.instances) {
      if (options.targetSelection && !options.targetSelection.allows(options.moduleAddress, 'resource', 'terraform_data', name, prior.instanceKey)) continue;
      if (!options.destroy && desiredGroup?.instances.has(key)) continue;
      const address = instanceAddress(`terraform_data.${name}`, prior.instanceKey);
      assertDestroyAllowed(configuredResource?.block, `${prefix}${address}`);
      changes.push({
        address: `${prefix}${address}`,
        action: 'delete',
        reason: options.destroy ? 'destroy mode' : configuredResource ? 'instance removed from configuration' : 'removed from configuration',
      });
      terraformDataOperations.push({
        resource_name: name,
        ...(prior.instanceKey ? { instance_key: prior.instanceKey } : {}),
        ...(prior.eachMode ?? previousGroup.eachMode ? { each_mode: prior.eachMode ?? previousGroup.eachMode } : {}),
        ...(options.moduleAddress ? { module_address: options.moduleAddress } : {}),
        action: 'delete',
        ...(configuredResource ? {
          resource_block: configuredResource.block,
          resource_scope: encodeDestroyResourceScope(
            selectResourceScope(baseScope, resourceScopeReferences(configuredResource.block, localExpressions)), prior.instanceKey,
          ),
        } : {}),
        dependencies: prior.dependencies,
      });
    }
    if (options.destroy || !configuredResource) {
      scopeResources.delete(name);
      resultByName.delete(name);
    }
  }

  if (!options.refreshOnly) {
    for (const resource of state.resources) {
      if (resource.module !== options.moduleAddress || resource.mode !== 'managed' || resource.type !== 'terraform_data') continue;
      for (const instance of resource.instances) {
        if (options.targetSelection && !options.targetSelection.allows(options.moduleAddress, 'resource', 'terraform_data', resource.name, instanceKeyFromState(instance.indexKey))) continue;
        if (!instance.deposed) continue;
        const instanceKey = instanceKeyFromState(instance.indexKey);
        const operation: TerraformDataOperation = {
          resource_name: resource.name,
          ...(instanceKey ? { instance_key: instanceKey } : {}),
          ...(resource.eachMode === 'list' || resource.eachMode === 'map' ? { each_mode: resource.eachMode } : {}),
          ...(resource.module ? { module_address: resource.module } : {}),
          action: 'delete',
          deposed_key: instance.deposed,
          dependencies: instance.dependencies,
        };
        terraformDataOperations.push(operation);
        changes.push({ address: terraformDataAddress(operation), action: 'delete', deposed_key: instance.deposed, reason: 'deposed object' });
      }
    }
  }

  const outputLocals = options.destroy
    ? new Map<string, TerraformValue>()
    : resolveLocals(
      localExpressions,
      makeScope(variables, new Map(), scopeResources, workspace, directory, moduleValues, options),
      true,
    );
  const selectedOutputs = options.targetSelection ? outputBlocks.filter((block) =>
    options.targetSelection!.allowsBlock(options.moduleAddress, 'output', block.labels[0] ?? '')) : outputBlocks;
  const outputValues = options.destroy
    ? new Map<string, OutputResult>()
    : evaluateOutputs(
      selectedOutputs,
      makeScope(variables, outputLocals, scopeResources, workspace, directory, moduleValues, options),
      options.moduleAddress !== undefined,
      options.skipConditions ? 'skip' : options.refreshOnly ? 'refresh' : 'plan',
      conditionDiagnostics,
      options.moduleAddress,
      undefined,
      conditionResults,
    );
  if (options.targetSelection && options.moduleAddress === undefined) {
    for (const [name, output] of readStoredOutputs(state)) if (!outputValues.has(name)) outputValues.set(name, output);
  }
  const executionScope = options.includeExecutionScope
    ? makeScope(variables, outputLocals, scopeResources, workspace, directory, moduleValues, options)
    : undefined;
  const outputsChanged = options.moduleAddress === undefined && !outputsEqual(state.outputs, outputValues);
  const changed = changes.length > 0 || outputsChanged;
  const resultingState = changed
    ? options.serializeState === false
      ? renderJson(state.document)
      : serializeUpdatedState(state, resultByName, outputValues, options.moduleAddress)
    : renderJson(state.document);

  return {
    plan: {
      format_version: 1,
      ...(options.targetSelection ? { targeted: true } : {}),
      terraform_version: TERRAFORM_VERSION,
      planning_mode: options.destroy ? 'destroy' : options.refreshOnly ? 'refresh-only' : 'normal',
      directory,
      workspace,
      state_file: stateFile,
      prior_serial: state.serial.toString(),
      prior_lineage: state.lineage,
      changes: changes.sort((left, right) => left.address.localeCompare(right.address)),
      ...(noOpAddresses.length ? { no_op_addresses: noOpAddresses.sort() } : {}),
      ...(options.moduleAddress === undefined ? { planned_outputs: snapshotPlanOutputs(options.targetSelection
        ? new Map([...outputValues].filter(([name]) => !options.destroy && selectedOutputs.some((block) => block.labels[0] === name))) : outputValues) } : {}),
      outputs_changed: outputsChanged,
      changed,
      resulting_state: resultingState,
      ...(ephemeralValuesPresent ? { ephemeral_values_present: true } : {}),
      ...(options.moduleAddress === undefined
        ? planVariableMetadata(
          hclFiles.flatMap((file) => file.parseResult.body.items),
          variables,
          options.variables ?? new Map(),
        )
        : {}),
      ephemeral_values_scrubbed: true,
      ...(options.moduleAddress === undefined ? { root_local_blocks: hclFiles.flatMap((file) => file.parseResult.body.items)
        .filter((item): item is Block => item.kind === 'block' && item.type === 'locals') } : {}),
      ...(executionScope ? { execution_scope: encodeSafeScope(executionScope) } : {}),
      ...(terraformDataOperations.length > 0 ? { terraform_data_operations: terraformDataOperations } : {}),
      ...(conditionOperations.length > 0 ? { condition_operations: conditionOperations } : {}),
      ...(conditionDiagnostics.length > 0 ? { condition_diagnostics: conditionDiagnostics } : {}),
      ...(conditionResults.results().length ? { planned_condition_results: conditionResults.results() } : {}),
      provider_outputs: {
        blocks: options.destroy ? [] : selectedOutputs,
        scope: encodeSafeScope(makeScope(variables, outputLocals, scopeResources, workspace, directory, moduleValues, options)),
        ...conditionScopeMetadata(makeScope(variables, outputLocals, scopeResources, workspace, directory, moduleValues, options)),
        local_blocks: hclFiles.flatMap((file) => file.parseResult.body.items)
          .filter((item): item is Block => item.kind === 'block' && item.type === 'locals'),
      },
    },
    outputs: outputValues,
    resourceValues: new Map([...scopeResources].map(([name, value]) => [`terraform_data.${name}`, value])),
    triggerChanges,
  };
}

export function renderPlan(
  plan: ExecutionPlan,
  additionalActions: readonly { readonly address: string; readonly resource?: string; readonly event?: string }[] = [],
  details?: HumanPlanDetails,
  compactWarnings = false,
): string {
  const lines = [
    `Terraform TypeScript plan for workspace ${JSON.stringify(plan.workspace)}`,
    '',
  ];
  const separate = (): void => { if (lines.at(-1) !== '') lines.push(''); };
  for (const moved of plan.planning_mode === 'destroy' ? [] : plan.moved_addresses ?? []) {
    lines.push(`  # ${moved.from} has moved to ${moved.to}`);
  }
  for (const change of plan.changes) {
    separate();
    if (change.generated_config) {
      lines.push(`  # ${change.address} will be imported`, '  # (config will be generated)',
        ...change.generated_config.split('\n').map((line) => `  ${line}`));
      continue;
    }
    const verb = change.action === 'forget' ? 'will no longer be managed and will not be destroyed'
      : change.imported ? change.action === 'update' ? 'will be imported and updated in-place'
      : change.action === 'replace' ? 'will be imported and replaced'
        : change.action === 'delete' ? 'will be imported and destroyed'
          : 'will be imported'
      : change.action === 'create' ? 'will be created'
      : change.action === 'update' ? 'will be updated in-place'
        : change.action === 'replace' ? 'must be replaced'
          : 'will be destroyed';
    const symbol = change.action === 'forget' ? '.'
      : change.imported ? '+'
      : change.action === 'create' ? '+'
      : change.action === 'update' ? '~'
        : change.action === 'replace' ? change.create_before_destroy ? '+/-' : '-/+'
          : '-';
    const key = change.deposed_key ? `${change.address}#${change.deposed_key}` : change.address;
    const header = details?.headers.get(key);
    if (header && !change.imported) {
      lines.push(`  # ${change.address} ${verb}`, `  ${symbol} ${header} {`, ...(details?.resources.get(key) ?? []), '    }');
    } else {
      lines.push(`  ${symbol} ${change.address} ${verb}`, ...(details?.resources.get(key) ?? []));
    }
  }
  for (const address of plan.data_reads ?? []) {
    separate();
    const header = details?.headers.get(address);
    if (header) {
      lines.push(`  # ${address} will be read during apply`, `  <= ${header} {`, ...(details?.resources.get(address) ?? []), '    }');
    } else lines.push(`  <= ${address} will be read during apply`, ...(details?.resources.get(address) ?? []));
  }
  for (const action of plan.action_invocations ?? []) {
    const address = actionInstanceAddress(action.type_name, action.action_name, action.instance_key, action.module_address);
    const trigger = action.trigger.kind === 'lifecycle' ? ` by ${action.trigger.resource_address} (${action.trigger.event})` : ' by CLI';
    lines.push(`  > ${address} will be invoked${trigger}`);
  }
  for (const action of additionalActions) {
    const trigger = action.resource ? ` by ${action.resource} (${action.event})` : ' by CLI';
    lines.push(`  > ${action.address} will be invoked${trigger}`);
  }
  for (const operation of plan.provider_operations ?? []) {
    if (!operation.refresh_only || operation.binding_only) continue;
    const address = instanceAddress(
      `${operation.module_address ? `${operation.module_address}.` : ''}${operation.type_name}.${operation.resource_name}`,
      operation.instance_key,
    );
    lines.push(operation.action === 'delete'
      ? `  - ${address} will be removed from state after provider refresh`
      : `  ~ ${address} state will be refreshed from the provider`);
  }
  if (plan.outputs_changed && !details?.outputs.length) lines.push('  ~ root module outputs will be updated');
  lines.push('');
  if (!plan.changed) {
    lines.push('No changes. Your infrastructure matches the configuration.');
  } else {
    const imported = plan.changes.filter((change) => change.imported).length;
    const moved = plan.moved_addresses?.length ?? 0;
    const added = plan.changes.filter((change) => change.action === 'create' || change.action === 'replace').length;
    const changed = plan.changes.filter((change) => change.action === 'update').length;
    const destroyed = plan.changes.filter((change) => change.action === 'delete' || change.action === 'replace').length;
    const forgotten = plan.changes.filter((change) => change.action === 'forget').length;
    const refreshed = plan.provider_operations?.filter((operation) => operation.refresh_only && !operation.binding_only).length ?? 0;
    if (refreshed > 0) lines.push(`  ~ ${refreshed} provider resource state${refreshed === 1 ? '' : 's'} will be refreshed`);
    const actionCount = (plan.action_invocations?.length ?? 0) + additionalActions.length;
    lines.push(`Plan: ${added} to add, ${changed} to change, ${destroyed} to destroy${forgotten > 0 ? `, ${forgotten} to forget` : ''}${imported > 0 ? `, ${imported} to import` : ''}${moved > 0 ? `, ${moved} moved` : ''}.${actionCount ? ` Actions: ${actionCount} to invoke.` : ''}`);
  }
  if (details?.outputs.length) lines.push('', 'Changes to Outputs:', ...details.outputs);
  const diagnostics = [...(plan.condition_diagnostics ?? []), ...(plan.check_diagnostics ?? [])];
  const compact = compactWarnings ? formatCompactWarnings(diagnostics) : undefined;
  if (compact) lines.push('', compact);
  else for (const diagnostic of diagnostics) lines.push('', formatDiagnostic(diagnostic));
  return `${lines.join('\n')}\n`;
}

export function parseSavedPlan(source: string): ExecutionPlan {
  let decoded: unknown;
  try {
    decoded = JSON.parse(source);
  } catch {
    throw new PlanningError('The saved plan is not a valid Terraform TypeScript plan file.');
  }
  if (!isExecutionPlan(decoded)) throw new PlanningError('The saved plan has an unsupported format.');
  return decoded;
}

export function applySavedPlan(plan: ExecutionPlan, currentState: StateFileV4, workspace: string): string {
  if (plan.workspace !== workspace) {
    throw new PlanningError(`Saved plan belongs to workspace ${JSON.stringify(plan.workspace)}, but ${JSON.stringify(workspace)} is selected.`);
  }
  if (plan.prior_serial !== currentState.serial.toString() || plan.prior_lineage !== currentState.lineage) {
    throw new PlanningError('Saved plan is stale because the state changed after the plan was created.');
  }
  return plan.resulting_state;
}

export function formatPlannedAttributes(attributes: ReadonlyMap<string, TerraformValue>): string {
  return [...attributes].map(([name, value]) => `    ${name} = ${formatValue(value, true)}`).join('\n');
}

export function collectVariables(
  items: readonly (Block | Attribute)[],
  overrides: ReadonlyMap<string, TerraformValue>,
  allowMissing = false,
  cliVariableNames: ReadonlySet<string> = new Set(),
  moduleAddress?: string,
  onValidation?: (address: string) => void,
  onValidationResult?: (address: string, status: 'pass' | 'unknown') => void,
  shouldValidate?: (name: string) => boolean,
): Map<string, TerraformValue> {
  const definitions = new Map<string, { block: Block; sensitive: boolean; ephemeral: boolean }>();
  for (const item of items) {
    if (item.kind !== 'block' || item.type !== 'variable') continue;
    const name = item.labels[0];
    if (!name) throw new PlanningError('Each variable block requires a name label.', item);
    if (definitions.has(name)) throw new PlanningError(`Variable ${JSON.stringify(name)} is declared more than once.`, item);
    definitions.set(name, {
      block: item,
      sensitive: literalBoolean(item.body, 'sensitive') ?? false,
      ephemeral: literalBoolean(item.body, 'ephemeral') ?? false,
    });
  }
  for (const name of overrides.keys()) {
    if (!definitions.has(name) && cliVariableNames.has(name)) throw new PlanningError(`Value assigned to undeclared variable ${JSON.stringify(name)}.`);
  }
  const result = new Map<string, TerraformValue>();
  for (const [name, definition] of definitions) {
    const override = overrides.get(name);
    const defaultExpression = attribute(definition.block.body, 'default')?.value;
    if (!override && !defaultExpression && !allowMissing) throw new PlanningError(`The input variable ${JSON.stringify(name)} is not set and has no default value.`);
    const typeExpression = attribute(definition.block.body, 'type')?.value;
    let value: TerraformValue;
    try {
      value = override ? resolveVariableInput(override, typeExpression, name) : defaultExpression
        ? evaluate(defaultExpression, makeScope(new Map(), new Map(), new Map(), 'default', process.cwd()))
        : nullValue();
      if (typeExpression) {
        value = convertValueToType(value, parseTypeConstraint(typeExpression));
      }
    } catch (error) {
      const detail = error instanceof TypeConstraintError ? error.message : error instanceof Error ? error.message : String(error);
      throw new PlanningError('Invalid value for variable ' + JSON.stringify(name) + ': ' + detail, typeExpression ?? definition.block);
    }
    if (containsEphemeralValue(value) && !definition.ephemeral) {
      throw new PlanningError(
        `Ephemeral value cannot be assigned to non-ephemeral variable ${JSON.stringify(name)}.`,
        definition.block,
      );
    }
    const nullable = literalBoolean(definition.block.body, 'nullable') ?? true;
    if (!nullable && value.state === 'null') {
      if (defaultExpression) {
        value = evaluate(defaultExpression, makeScope(new Map(), new Map(), new Map(), 'default', process.cwd()));
        if (typeExpression) value = convertValueToType(value, parseTypeConstraint(typeExpression));
      }
      if (value.state === 'null' && (!allowMissing || override !== undefined)) {
        throw new PlanningError(`The input variable ${JSON.stringify(name)} does not accept a null value.`, definition.block);
      }
    }
    result.set(name, withEphemeral(
      withSensitive(value, isSensitiveMark(value) || definition.sensitive),
      value.ephemeral || definition.ephemeral,
    ));
  }
  for (const [name, definition] of definitions) {
    if (shouldValidate && !shouldValidate(name)) continue;
    const validations = definition.block.body.items.filter((item): item is Block => item.kind === 'block' && item.type === 'validation');
    let complete = true;
    for (const validation of validations) {
      const condition = attribute(validation.body, 'condition')?.value;
      const errorMessage = attribute(validation.body, 'error_message')?.value;
      if (!condition || !errorMessage) throw new PlanningError(`Validation for variable ${JSON.stringify(name)} requires condition and error_message arguments.`, validation);
      const validationScope = makeScope(result, new Map(), new Map(), 'default', process.cwd());
      const rawCondition = evaluate(condition, validationScope);
      if (rawCondition.state === 'unknown') {
        complete = false;
        continue;
      }
      let conditionValue: TerraformValue;
      try {
        conditionValue = convertValueToType(rawCondition, { kind: 'bool' });
      } catch {
        throw new PlanningError(`Validation condition for variable ${JSON.stringify(name)} must evaluate to a known bool.`, condition);
      }
      if (conditionValue.state !== 'known' || conditionValue.type.kind !== 'bool') {
        throw new PlanningError(`Validation condition for variable ${JSON.stringify(name)} must evaluate to a known bool.`, condition);
      }
      if (conditionValue.value === false) {
        const messageValue = evaluate(errorMessage, validationScope);
        const detail = messageValue.sensitive || containsEphemeralValue(messageValue)
          ? `Validation for variable ${JSON.stringify(name)} failed.`
          : messageValue.type.kind === 'string' && messageValue.state === 'known'
            ? messageValue.value as string
            : formatValue(messageValue);
        throw new CustomConditionFailure(detail, condition, `${moduleAddress ? `${moduleAddress}.` : ''}var.${name}`, validationScope);
      }
    }
    if (validations.length) {
      const address = `${moduleAddress ? `${moduleAddress}.` : ''}var.${name}`;
      if (complete) onValidation?.(address);
      onValidationResult?.(address, complete ? 'pass' : 'unknown');
    }
  }
  return result;
}

export function planVariableMetadata(
  items: readonly (Block | Attribute)[],
  variables: ReadonlyMap<string, TerraformValue>,
  suppliedVariables: ReadonlyMap<string, TerraformValue>,
): Pick<ExecutionPlan, 'variable_values' | 'variable_blocks' | 'ephemeral_variables' | 'apply_time_variables'> {
  const variableBlocks = items.filter((item): item is Block => item.kind === 'block' && item.type === 'variable');
  const ephemeralVariables = variableBlocks.flatMap((block) => {
    const name = block.labels[0];
    return name && (literalBoolean(block.body, 'ephemeral') ?? false) ? [name] : [];
  });
  const ephemeralNames = new Set(ephemeralVariables);
  const persistedVariables = new Map([...variables]
    .filter(([name]) => !ephemeralNames.has(name))
    .map(([name, value]) => [name, stripEphemeralValues(value)]));
  const variableValues = Buffer.from(encodeDynamicValue(objectValue(persistedVariables), dynamicType).msgpack!)
    .toString('base64');
  const applyTimeVariables = ephemeralVariables.filter((name) => {
    const value = suppliedVariables.get(name);
    return value !== undefined && value.state !== 'null';
  });
  return {
    variable_values: variableValues,
    variable_blocks: variableBlocks,
    ...(ephemeralVariables.length > 0 ? { ephemeral_variables: ephemeralVariables } : {}),
    ...(applyTimeVariables.length > 0 ? { apply_time_variables: applyTimeVariables } : {}),
  };
}

export function collectLocals(items: readonly (Block | Attribute)[]): Map<string, Expression> {
  const result = new Map<string, Expression>();
  for (const item of items) {
    if (item.kind !== 'block' || item.type !== 'locals') continue;
    for (const member of item.body.items) {
      if (member.kind !== 'attribute') continue;
      if (result.has(member.name)) throw new PlanningError(`Local value ${JSON.stringify(member.name)} is declared more than once.`, member);
      result.set(member.name, member.value);
    }
  }
  return result;
}

export function resolveLocals(
  expressions: ReadonlyMap<string, Expression>,
  scope: Record<string, TerraformValue>,
  allowResourceReferences = false,
  initialLocals: ReadonlyMap<string, TerraformValue> = new Map(),
): Map<string, TerraformValue> {
  const pending = new Map(expressions);
  const resolved = new Map<string, TerraformValue>(initialLocals);
  for (const expression of pending.values()) {
    if (!allowResourceReferences && referencedResourceNames(expression).length > 0) {
      throw new PlanningError('Local values that reference resources are not supported by this planning slice.', expression);
    }
  }
  let lastError: unknown;
  while (pending.size > 0) {
    let progress = false;
    for (const [name, expression] of pending) {
      const needed = referencedLocalNames(expression);
      if (needed.some((item) => !resolved.has(item))) continue;
      try {
        const localScope = { ...scope, local: objectValue(resolved) };
        resolved.set(name, evaluate(expression, localScope));
        pending.delete(name);
        progress = true;
      } catch (error) {
        lastError = error;
      }
    }
    if (!progress) {
      const detail = lastError instanceof Error ? lastError.message : 'Local values contain an unresolved reference or cycle.';
      throw new PlanningError(detail, pending.values().next().value);
    }
  }
  return resolved;
}

function orderResources(resources: readonly ResourceConfiguration[]): ResourceConfiguration[] {
  const byName = new Map(resources.map((resource) => [resource.name, resource]));
  const pending = new Map(byName);
  const ordered: ResourceConfiguration[] = [];
  while (pending.size > 0) {
    let progress = false;
    for (const [name, resource] of pending) {
      const pendingDependencies = resource.dependencies.filter((dependency) => pending.has(dependency));
      if (pendingDependencies.length > 0) continue;
        const missing = resource.dependencies.filter((dependency) => !byName.has(dependency) && !dependency.startsWith('module.'));
      if (missing.length > 0) {
        throw new PlanningError(`Resource ${JSON.stringify(resource.address)} references undeclared terraform_data resource ${JSON.stringify(missing[0])}.`, resource.block);
      }
      ordered.push(resource);
      pending.delete(name);
      progress = true;
    }
    if (!progress) {
      const resource = pending.values().next().value as ResourceConfiguration | undefined;
      throw new PlanningError(`Resource dependency cycle includes ${JSON.stringify(resource?.address ?? 'unknown')}.`, resource?.block);
    }
  }
  return ordered;
}

function planTerraformData(
  resource: ResourceConfiguration,
  prior: { readonly id: string; readonly attributes: ReadonlyMap<string, TerraformValue>; readonly value: TerraformValue; readonly tainted?: boolean } | undefined,
  scope: Record<string, TerraformValue>,
  plannedId?: string,
  forceReplace = false,
  applyIgnores = true,
  applying = false,
): ResourceResult {
  const inputExpression = attribute(resource.block.body, 'input')?.value;
  const triggerExpression = attribute(resource.block.body, 'triggers_replace')?.value;
  const configuredInput = inputExpression ? evaluate(inputExpression, scope) : nullValue();
  const configuredTriggers = triggerExpression ? evaluate(triggerExpression, scope) : nullValue();
  const storeBlock = nestedBlock(resource.block.body, 'store');
  const storeInputExpression = storeBlock ? attribute(storeBlock.body, 'input')?.value : undefined;
  const configuredStoreInput = storeInputExpression ? evaluate(storeInputExpression, scope) : nullValue();
  const storeSensitive = storeBlock ? evaluateBooleanArgument(storeBlock.body, 'sensitive', scope, true) : undefined;
  const storeReplace = storeBlock ? evaluateBooleanArgument(storeBlock.body, 'replace', scope, true) : undefined;
  const storeVersionExpression = storeBlock ? attribute(storeBlock.body, 'version')?.value : undefined;
  const configuredStoreVersion = storeVersionExpression ? evaluate(storeVersionExpression, scope) : nullValue();
  const ephemeralFields = [
    [configuredInput, inputExpression],
    [configuredTriggers, triggerExpression],
    [configuredStoreVersion, storeVersionExpression],
  ] as const;
  const unsafeEphemeralField = ephemeralFields.find(([value]) => containsEphemeralValue(value));
  if (unsafeEphemeralField) {
    throw new PlanningError('Ephemeral values cannot be stored by terraform_data.', unsafeEphemeralField[1] ?? resource.block);
  }
  const oldInput = prior?.attributes.get('input') ?? nullValue();
  const oldTriggers = prior?.attributes.get('triggers_replace') ?? nullValue();
  const oldStore = prior?.attributes.get('store') ?? nullTerraformDataStore();
  const configuredStore = storeBlock ? objectValue(new Map<string, TerraformValue>([
    ['input', configuredStoreInput], ['output', nullValue()], ['sensitive_output', withSensitive(nullValue(), true)],
    ['version', configuredStoreVersion],
    ['sensitive', storeSensitive ?? { ...nullValue(), type: boolType }],
    ['replace', storeReplace ?? { ...nullValue(), type: boolType }],
  ])) : nullTerraformDataStore();
  const configured = objectValue(new Map([
    ['id', nullValue()], ['input', configuredInput], ['output', nullValue()],
    ['triggers_replace', configuredTriggers], ['store', configuredStore],
  ]));
  const effective = applyIgnores && prior && !prior.tainted
    ? applyIgnoreChanges(resource.block, prior.value, configured, TERRAFORM_DATA_ATTRIBUTES)
    : configured;
  const input = objectAttribute(effective, 'input') ?? nullValue();
  const triggersReplace = objectAttribute(effective, 'triggers_replace') ?? nullValue();
  const store = objectAttribute(effective, 'store') ?? nullValue();
  const storeInput = objectAttribute(store, 'input') ?? nullValue();
  const storeVersion = objectAttribute(store, 'version') ?? nullValue();
  const storeIsSensitive = objectAttribute(store, 'sensitive')?.value === true;
  const storeReplaces = objectAttribute(store, 'replace')?.value === true;
  const oldSensitiveOutput = objectAttribute(oldStore, 'sensitive_output');
  const oldStoreOutput = oldSensitiveOutput && oldSensitiveOutput.state !== 'null'
    ? oldSensitiveOutput : objectAttribute(oldStore, 'output') ?? nullValue();
  const oldStoreVersion = objectAttribute(oldStore, 'version') ?? nullValue();
  const rules = applyIgnores && prior && !prior.tainted ? ignoreChangesFor(resource.block) : undefined;
  const ignoreStore = rules?.all || rules?.paths.some((path) => path.length === 1
    && path[0]?.kind === 'attribute' && path[0].name === 'store');
  const storeOutputChanged = store.state !== 'null' && (storeVersion.state !== 'null'
    ? !terraformValuesEqual(storeVersion, oldStoreVersion)
    : !terraformValuesEqual(storeInput, oldStoreOutput));
  const storeOutputUnknown = storeOutputChanged && !(storeInput.state === 'null' && oldStoreOutput.state === 'null');
  const storedOutput = storeOutputChanged && containsEphemeralValue(storeInput) && !applying
    ? unknownValue(storeInput.type)
    : stripEphemeralMarks(stripSensitiveMarks(storeOutputChanged ? storeInput : oldStoreOutput));
  const nextStore = ignoreStore ? oldStore : store.state === 'null' ? nullTerraformDataStore() : objectValue(new Map<string, TerraformValue>([
    ['input', withSensitive(nullValue(), isSensitiveMark(storeInput))], ['output', storeIsSensitive ? nullValue() : storedOutput],
    ['sensitive_output', withSensitive(storeIsSensitive ? storedOutput : nullValue(), true)],
    ['version', storeVersion], ['sensitive', objectAttribute(store, 'sensitive') ?? { ...nullValue(), type: boolType }],
    ['replace', objectAttribute(store, 'replace') ?? { ...nullValue(), type: boolType }],
  ]));
  const triggerChanged = !!prior && !terraformValuesRawEqual(triggersReplace, oldTriggers);
  const nullTriggerTypeChange = triggerChanged && triggersReplace.state === 'null' && oldTriggers.state === 'null';
  const replaceFromTrigger = triggerChanged && !nullTriggerTypeChange;
  const replaceFromStore = !!prior && storeReplaces && storeOutputUnknown && !ignoreStore;
  const updateFromInput = !!prior && (!terraformValuesRawEqual(input, oldInput) || !sensitiveMarksEqual(input, oldInput));
  const updateFromTriggersSensitivity = !!prior && !sensitiveMarksEqual(triggersReplace, oldTriggers);
  const storeChanged = !!prior && !sameValueAndSensitivity(nextStore, oldStore);
  const action: ResourceResult['action'] = !prior ? 'create'
    : prior.tainted || forceReplace || replaceFromTrigger || replaceFromStore ? 'replace'
      : updateFromInput || nullTriggerTypeChange || updateFromTriggersSensitivity || storeChanged ? 'update'
        : 'no-op';
  if (action === 'replace') {
    const fresh = planTerraformData(resource, undefined, scope, plannedId, false, false, applying);
    return { ...fresh, action, ...(replaceFromTrigger || replaceFromStore ? {
      replacePaths: [
        ...(replaceFromTrigger ? [['triggers_replace']] : []),
        ...(replaceFromStore ? [['store', 'input']] : []),
      ],
    } : {}) };
  }
  const id = nullTriggerTypeChange ? plannedId ?? randomUUID() : prior?.id ?? plannedId ?? randomUUID();
  const output = prior && action === 'no-op' ? prior.attributes.get('output') ?? stripSensitiveMarks(input) : stripSensitiveMarks(input);
  const attributes = new Map<string, TerraformValue>([
    ['id', stringValue(id)],
    ['input', input],
    ['output', output],
    ['triggers_replace', triggersReplace],
    ['store', nextStore],
  ]);
  const value = objectValue(attributes);
  return {
    id,
    attributes,
    value,
    action,
    ...(nullTriggerTypeChange ? { idUnknown: true } : {}),
    ...(storeOutputUnknown && !ignoreStore ? { storeOutputUnknown: true } : {}),
    dependencies: resource.dependencies.map((name) => name.startsWith('module.') ? name : `terraform_data.${name}`),
  };
}

function plannedTerraformDataValue(
  result: ResourceResult,
  prior: TerraformDataStateResult | undefined,
): TerraformValue {
  if (result.action === 'no-op') return result.value;
  const attributes = new Map(result.attributes);
  if (result.action === 'create' || result.action === 'replace' || result.idUnknown) {
    const id = attributes.get('id')!;
    attributes.set('id', unknownValue(id.type, id.sensitive));
  }
  if (result.action === 'create' || result.action === 'replace'
    || !terraformValuesRawEqual(attributes.get('input') ?? nullValue(), prior?.attributes.get('input') ?? nullValue())) {
    const output = attributes.get('output')!;
    attributes.set('output', attributes.get('input')?.state === 'null' ? output : unknownValue(output.type));
  }
  if (result.storeOutputUnknown) {
    const store = attributes.get('store');
    if (store?.state === 'known' && store.type.kind === 'object') {
      const fields = new Map(store.value as ReadonlyMap<string, TerraformValue>);
      const name = fields.get('sensitive')?.value === true ? 'sensitive_output' : 'output';
      const output = fields.get(name) ?? nullValue();
      fields.set(name, unknownValue(output.type, name === 'sensitive_output'));
      attributes.set('store', objectValue(fields));
    }
  }
  return objectValue(attributes);
}

function overrideTerraformData(
  result: ResourceResult,
  prior: TerraformDataStateResult | undefined,
  values: ReadonlyMap<string, TerraformValue>,
): ResourceResult {
  if (result.action === 'no-op') return result;
  const attributes = new Map(result.attributes);
  if (prior && result.action !== 'replace') {
    const output = prior.attributes.get('output');
    if (output) attributes.set('output', output);
  } else {
    const id = values.get('id');
    if (id) attributes.set('id', convertValueToType(id, stringType));
    attributes.set('output', values.get('output') ?? nullValue());
  }
  const id = attributes.get('id');
  return {
    ...result,
    id: id?.state === 'known' && id.type.kind === 'string' ? id.value as string : result.id,
    attributes,
    value: objectValue(attributes),
  };
}

export function applyTerraformDataOperationToState(
  state: StateFileV4,
  operation: TerraformDataOperation,
  scope: Record<string, TerraformValue>,
): { readonly source: string; readonly value?: TerraformValue } {
  if (operation.deposed_key) {
    return { source: removeDeposedStateInstance(state, terraformDataAddress(operation), operation.deposed_key) };
  }
  const moduleAddress = operation.module_address;
  if (operation.action === 'delete') {
    return {
      source: serializeTerraformDataOperationState(
        state,
        operation.resource_name,
        undefined,
        moduleAddress,
        true,
        operation.instance_key,
        operation.each_mode,
      ),
    };
  }
  const prior = readTerraformDataState(state, moduleAddress)
    .get(operation.resource_name)?.instances.get(instanceKeyId(operation.instance_key));
  const result = evaluateTerraformDataOperation(operation, scope, prior);
  return {
    source: serializeTerraformDataOperationState(state, operation.resource_name, {
      ...result,
      ...(operation.create_before_destroy ? { createBeforeDestroy: true } : {}),
      dependencies: operation.dependencies,
      ...(operation.instance_key ? { instanceKey: operation.instance_key } : {}),
      ...(operation.each_mode ? { eachMode: operation.each_mode } : {}),
    }, moduleAddress, true, operation.instance_key, operation.each_mode),
    value: result.value,
  };
}

function evaluateTerraformDataOperation(
  operation: TerraformDataOperation, scope: Record<string, TerraformValue>,
  prior: TerraformDataStateResult | ResourceResult | undefined,
): ResourceResult {
  const moduleAddress = operation.module_address;
  const block = operation.resource_block;
  if (!block) throw new PlanningError(`Saved plan is missing the configuration for terraform_data.${operation.resource_name}.`);
  const [type, name] = block.labels;
  if (type !== 'terraform_data' || name !== operation.resource_name) {
    throw new PlanningError(`Saved plan has invalid configuration for terraform_data.${operation.resource_name}.`);
  }
  const resource: ResourceConfiguration = {
    block,
    name: operation.resource_name,
    address: instanceAddress(`${moduleAddress ? `${moduleAddress}.` : ''}terraform_data.${operation.resource_name}`, operation.instance_key),
    ...(operation.instance_key ? { instanceKey: operation.instance_key } : {}),
    ...(operation.each_mode ? { eachMode: operation.each_mode } : {}),
    dependencies: [...new Set(referencedResourceNamesInBody(block.body))],
  };
  let result = planTerraformData(resource, prior, scope, operation.planned_id, operation.action === 'replace', true, true);
  if (operation.test_override) {
    const decoded = decodeDynamicValue({ msgpack: Buffer.from(operation.test_override, 'base64') }, dynamicType);
    const values = decoded.state === 'known' && decoded.type.kind === 'object'
      ? (decoded.value as ReadonlyMap<string, TerraformValue>).get('values') : undefined;
    if (!values || values.state !== 'known' || values.type.kind !== 'object') {
      throw new PlanningError('The saved test override is invalid.');
    }
    result = overrideTerraformData(result, prior, values.value as ReadonlyMap<string, TerraformValue>);
  }
  if (containsUnknownValue(result.value)) {
    throw new PlanningError(`terraform_data.${operation.resource_name} still contains unknown values during apply.`, block);
  }
  if (operation.native_planned_value) {
    const expected = decodeDynamicValue({ msgpack: Buffer.from(operation.native_planned_value, 'base64') }, terraformDataType);
    if (!matchesPlannedValue(expected, result.value)) {
      throw new PlanningError(`terraform_data.${operation.resource_name} produced a value inconsistent with the saved plan.`, block);
    }
  }
  return result;
}

// Pure creates can share a state serialization and checkpoint. The caller excludes
// provisioners, lifecycle actions and dependencies between these operations.
export function applyTerraformDataCreatesToState(
  state: StateFileV4,
  entries: readonly { operation: TerraformDataOperation; scope: Record<string, TerraformValue> }[],
): { source: string; values: readonly TerraformValue[] } {
  if (!entries.length) throw new PlanningError('A terraform_data batch must contain a create.');
  const moduleAddress = entries[0]!.operation.module_address;
  const groups = readTerraformDataState(state, moduleAddress);
  const values: TerraformValue[] = [];
  for (const { operation, scope } of entries) {
    if (operation.action !== 'create' || operation.deposed_key || operation.module_address !== moduleAddress) {
      throw new PlanningError('Invalid terraform_data create batch.');
    }
    const current = groups.get(operation.resource_name);
    const mode = operation.each_mode ?? current?.eachMode;
    const instances = current?.instances instanceof Map ? current.instances : new Map(current?.instances ?? []);
    if (operation.each_mode && current?.eachMode && current.eachMode !== operation.each_mode) instances.clear();
    const key = instanceKeyId(operation.instance_key);
    const result = evaluateTerraformDataOperation(operation, scope, instances.get(key));
    instances.set(key, {
      ...result, dependencies: operation.dependencies,
      ...(operation.create_before_destroy ? { createBeforeDestroy: true } : {}),
      ...(operation.instance_key ? { instanceKey: operation.instance_key } : {}),
      ...(mode ? { eachMode: mode } : {}),
    });
    groups.set(operation.resource_name, { ...(mode ? { eachMode: mode } : {}), instances });
    values.push(result.value);
  }
  return { source: serializeUpdatedState(state, groups, undefined, moduleAddress, true), values };
}

export function terraformDataAddress(operation: TerraformDataOperation): string {
  return instanceAddress(
    `${operation.module_address ? `${operation.module_address}.` : ''}terraform_data.${operation.resource_name}`,
    operation.instance_key,
  );
}

export function providerEphemeralAddress(operation: ProviderEphemeralOperation): string {
  return instanceAddress(
    `${operation.module_address ? `${operation.module_address}.` : ''}ephemeral.${operation.type_name}.${operation.ephemeral_name}`,
    operation.instance_key,
  );
}

export function validateOperationDependencyGraph(
  providerResources: readonly ProviderChangeOperation[],
  providerData: readonly ProviderDataOperation[],
  terraformData: readonly TerraformDataOperation[],
  providerEphemeral: readonly ProviderEphemeralOperation[] = [],
): void {
  const addressForObject = (address: string, deposed?: string): string => deposed ? `${address} (deposed ${deposed})` : address;
  const steps = [
    ...providerResources.map((operation) => ({
      address: addressForObject(instanceAddress(`${operation.module_address ? `${operation.module_address}.` : ''}${operation.type_name}.${operation.resource_name}`, operation.instance_key), operation.deposed_key),
      dependencies: operation.dependencies,
    })),
    ...providerData.map((operation) => ({
      address: instanceAddress(`${operation.module_address ? `${operation.module_address}.` : ''}data.${operation.type_name}.${operation.data_name}`, operation.instance_key),
      dependencies: operation.dependencies,
    })),
    ...terraformData.map((operation) => ({ address: addressForObject(terraformDataAddress(operation), operation.deposed_key), dependencies: operation.dependencies })),
    ...providerEphemeral.map((operation) => ({ address: providerEphemeralAddress(operation), dependencies: operation.dependencies })),
  ];
  const pending = new Map(steps.map((step) => [step.address, step]));
  if (pending.size !== steps.length) throw new PlanningError('The execution graph contains duplicate operation addresses.');
  while (pending.size > 0) {
    const ready = [...pending].filter(([, step]) => step.dependencies.every((dependency) => !pending.has(dependency)));
    if (ready.length === 0) {
      throw new PlanningError(`Resource dependency cycle includes ${JSON.stringify(pending.keys().next().value)}.`);
    }
    for (const [address] of ready) pending.delete(address);
  }
}

function serializeTerraformDataOperationState(
  state: StateFileV4,
  name: string,
  resource: ResourceResult | undefined,
  moduleAddress?: string,
  dependenciesQualified = false,
  instanceKey?: InstanceKey,
  eachMode?: 'list' | 'map',
): string {
  const groups = readTerraformDataState(state, moduleAddress);
  const current = groups.get(name);
  const resolvedMode = eachMode ?? current?.eachMode;
  const instances = new Map(current?.instances ?? []);
  if (eachMode && current?.eachMode && current.eachMode !== eachMode) instances.clear();
  const key = instanceKeyId(instanceKey);
  if (resource) {
    instances.set(key, {
      ...resource,
      ...(instanceKey ? { instanceKey } : {}),
      ...(resolvedMode ? { eachMode: resolvedMode } : {}),
    });
  } else {
    instances.delete(key);
  }
  if (instances.size > 0) groups.set(name, { ...(resolvedMode ? { eachMode: resolvedMode } : {}), instances });
  else groups.delete(name);
  return serializeUpdatedState(state, groups, undefined, moduleAddress, dependenciesQualified);
}

export function importTerraformDataState(state: StateFileV4, operation: TerraformDataOperation, id: string): string {
  const attributes = new Map<string, TerraformValue>([
    ['id', stringValue(id)], ['input', nullValue()], ['output', nullValue()],
    ['triggers_replace', nullValue()], ['store', nullTerraformDataStore()],
  ]);
  return serializeTerraformDataOperationState(state, operation.resource_name, {
    id, attributes, value: objectValue(attributes), action: 'no-op', dependencies: [],
  }, operation.module_address, true, operation.instance_key, operation.each_mode);
}

function encodeDestroyResourceScope(
  baseScope: Readonly<Record<string, TerraformValue>>,
  instanceKey?: InstanceKey,
): string {
  const scope = new Map(Object.entries(baseScope));
  if (instanceKey?.kind === 'number') {
    scope.set('count', objectValue(new Map([['index', numberValue(BigInt(instanceKey.value))]])));
  }
  return encodeSafeScope(Object.fromEntries(scope));
}

function encodeSafeScope(scope: Readonly<Record<string, TerraformValue>>): string {
  const safe = new Map([...Object.entries(scope)].map(([name, value]) => [name, stripEphemeralValues(value)]));
  return Buffer.from(encodeDynamicValue(objectValue(safe), { kind: 'dynamic' }).msgpack!).toString('base64');
}

export function conditionScopeMetadata(
  scope: Readonly<Record<string, TerraformValue>>,
  self?: TerraformValue,
): { readonly condition_scope_paths?: string } {
  const paths = conditionSensitivePaths(scope, self);
  return paths ? { condition_scope_paths: paths } : {};
}

export function makeConditionOnlyOperation(
  address: string,
  block: Block,
  scope: Readonly<Record<string, TerraformValue>>,
  self: TerraformValue,
  dependencies: readonly string[],
  moduleAddress?: string,
  locals: ReadonlyMap<string, Expression> = new Map(),
): ConditionOnlyOperation {
  const savedScope = selectResourceScope(scope, resourceScopeReferences(block, locals));
  return {
    address,
    ...(moduleAddress ? { module_address: moduleAddress } : {}),
    resource_block: block,
    resource_scope: encodeSafeScope({ ...savedScope, self }),
    ...conditionScopeMetadata(savedScope, self),
    dependencies,
  };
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

export function evaluateOutputs(
  blocks: readonly Block[],
  scope: Record<string, TerraformValue>,
  allowEphemeral = false,
  conditionEvaluation: ConditionEvaluation = 'plan',
  conditionDiagnostics?: Diagnostic[],
  moduleAddress?: string,
  onCondition?: (address: string) => void,
  conditionResults?: ConditionResults,
): Map<string, OutputResult> {
  const result = new Map<string, OutputResult>();
  for (const block of blocks) {
    const name = block.labels[0]!;
    if (result.has(name)) throw new PlanningError(`Output ${JSON.stringify(name)} is declared more than once.`, block);
    const valueExpression = attribute(block.body, 'value')?.value;
    if (!valueExpression) throw new PlanningError(`Output ${JSON.stringify(name)} requires a value argument.`, block);
    const conditions = outputPreconditions(block);
    const address = `${moduleAddress ? `${moduleAddress}.` : ''}output.${name}`;
    (conditionResults?.check ?? checkConditions)(conditions, 'output', 'precondition', scope, conditionEvaluation, undefined, conditionDiagnostics, address);
    if (conditions.length && conditionEvaluation === 'apply') onCondition?.(address);
    let value = evaluate(valueExpression, scope);
    const typeExpression = attribute(block.body, 'type')?.value;
    if (typeExpression) {
      try {
        value = convertValueToType(value, parseTypeConstraint(typeExpression));
      } catch (error) {
        if (!(error instanceof TypeConstraintError)) throw error;
        throw new PlanningError(`Invalid value for output ${JSON.stringify(name)}: ${error.message}`, typeExpression);
      }
    }
    const ephemeral = literalBoolean(block.body, 'ephemeral') ?? false;
    if (ephemeral && !allowEphemeral) {
      throw new PlanningError('Root module outputs cannot be ephemeral.', block);
    }
    if (containsEphemeralValue(value) && !ephemeral) {
      throw new PlanningError('Ephemeral output values require the ephemeral argument.', block);
    }
    if (ephemeral && !containsEphemeralValue(value)) {
      throw new PlanningError('Ephemeral outputs must derive from an ephemeral value.', block);
    }
    const sensitive = evaluateOptionalBoolean(block.body, 'sensitive', scope, false);
    const outputValue = ephemeral ? withEphemeral(value, true) : value;
    result.set(name, { value: withSensitive(outputValue, value.sensitive || sensitive), sensitive: value.sensitive || sensitive });
  }
  return result;
}

export function validateTerraformDataBlock(block: Block): void {
  validateResourceProvisionerConfig(block);
  lifecycleConditions(block);
  applyIgnoreChanges(block, nullValue(), nullValue(), TERRAFORM_DATA_ATTRIBUTES);
  if (block.labels.length !== 2) throw new PlanningError('A terraform_data resource requires exactly two labels.', block);
  for (const item of block.body.items) {
    if (item.kind === 'attribute') {
      if (!['input', 'triggers_replace', 'provider', 'depends_on', 'count', 'for_each'].includes(item.name)) {
        throw new PlanningError(`Argument ${JSON.stringify(item.name)} is not supported for terraform_data.`, item);
      }
      continue;
    }
    if (item.type === 'provisioner' || item.type === 'connection' || item.type === 'lifecycle') continue;
    if (item.type !== 'store') throw new PlanningError(`Nested block ${JSON.stringify(item.type)} is not supported for terraform_data.`, item);
    if (block.body.items.filter((member) => member.kind === 'block' && member.type === 'store').length > 1) {
      throw new PlanningError('A terraform_data resource can have only one store block.', item);
    }
    for (const nested of item.body.items) {
      if (nested.kind === 'attribute' && !['input', 'replace', 'sensitive', 'version'].includes(nested.name)) {
        throw new PlanningError(`Argument ${JSON.stringify(nested.name)} is not supported in terraform_data.store.`, nested);
      }
      if (nested.kind === 'block') throw new PlanningError(`Nested block ${JSON.stringify(nested.type)} is not supported in terraform_data.store.`, nested);
    }
  }
}

export function expandBlockInstances(
  block: Block,
  scope: Record<string, TerraformValue>,
): readonly ExpandedBlockInstance[] {
  const count = attribute(block.body, 'count');
  const forEach = attribute(block.body, 'for_each');
  if (count && forEach) throw new PlanningError('A block cannot set both count and for_each.', block);
  if (!count && !forEach) return [{ scope }];

  if (count) {
    const raw = evaluate(count.value, scope);
    if (raw.sensitive) throw new PlanningError('The count value cannot be sensitive.', count);
    if (containsEphemeralValue(raw)) throw new PlanningError('The count value cannot be ephemeral.', count);
    let value: TerraformValue;
    try {
      value = convertValueToType(raw, { kind: 'number' });
    } catch {
      throw new PlanningError('The count value must be a known whole number.', count);
    }
    if (value.state !== 'known' || value.type.kind !== 'number') {
      throw new PlanningError('The count value must be a known whole number.', count);
    }
    let countValue: bigint;
    try {
      countValue = integerFromNumber(value.value as { readonly numerator: bigint; readonly denominator: bigint });
    } catch {
      throw new PlanningError('The count value must be a whole number.', count);
    }
    if (countValue < 0n) throw new PlanningError('The count value must not be negative.', count);
    if (countValue > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new PlanningError('The count value exceeds the supported instance index range.', count);
    }
    return Array.from({ length: Number(countValue) }, (_, index) => ({
      key: { kind: 'number', value: index },
      eachMode: 'list',
      scope: {
        ...scope,
        count: objectValue(new Map([['index', numberValue(BigInt(index))]])),
      },
    }));
  }

  const value = evaluate(forEach!.value, scope);
  if (value.sensitive) throw new PlanningError('The for_each value cannot be sensitive.', forEach);
  if (containsEphemeralValue(value)) throw new PlanningError('The for_each value cannot be ephemeral.', forEach);
  if (value.state !== 'known') throw new PlanningError('The for_each value must be known before planning resource instances.', forEach);
  const entries: Array<[string, TerraformValue]> = [];
  if (value.type.kind === 'map' || value.type.kind === 'object') {
    entries.push(...(value.value as ReadonlyMap<string, TerraformValue>));
  } else if (value.type.kind === 'set') {
    for (const item of value.value as readonly TerraformValue[]) {
      if (item.state !== 'known' || item.type.kind !== 'string') {
        throw new PlanningError('The for_each set must contain only known strings.', forEach);
      }
      entries.push([item.value as string, item]);
    }
  } else {
    throw new PlanningError('The for_each value must be a map or a set of strings.', forEach);
  }

  entries.sort(([left], [right]) => left.localeCompare(right));
  return entries.map(([key, item]) => ({
    key: { kind: 'string', value: key },
    eachMode: 'map',
    scope: {
      ...scope,
      each: objectValue(new Map([['key', stringValue(key)], ['value', item]])),
    },
  }));
}

function instanceKeyId(key?: InstanceKey): string {
  return key ? `${key.kind}:${key.value}` : 'singleton';
}

function instanceAddress(address: string, key?: InstanceKey): string {
  if (!key) return address;
  return key.kind === 'number' ? `${address}[${key.value}]` : `${address}[${JSON.stringify(key.value)}]`;
}

function resourceGroupValue(group: TerraformDataResourceGroup): TerraformValue {
  const instances = [...group.instances].sort(([left], [right]) => {
    if (left.startsWith('number:') && right.startsWith('number:')) return Number(left.slice(7)) - Number(right.slice(7));
    return left.localeCompare(right);
  });
  const values = instances.map(([, instance]) => instance.value);
  if (group.eachMode === 'list') return tupleValue(values);
  if (group.eachMode === 'map') {
    return objectValue(new Map(instances.map(([key, instance]) => [key.slice('string:'.length), instance.value])));
  }
  return values[0] ?? nullValue();
}

function readTerraformDataState(state: StateFileV4, moduleAddress?: string): Map<string, TerraformDataResourceGroup> {
  const result = new Map<string, { eachMode?: 'list' | 'map'; instances: Map<string, TerraformDataStateResult> }>();
  for (const resource of state.resources) {
    if (resource.module !== moduleAddress || resource.mode !== 'managed' || resource.type !== 'terraform_data') continue;
    const declaredMode = resource.eachMode === 'list' || resource.eachMode === 'map' ? resource.eachMode : undefined;
    const group = result.get(resource.name) ?? {
      ...(declaredMode ? { eachMode: declaredMode } : {}),
      instances: new Map<string, TerraformDataStateResult>(),
    };
    if (group.eachMode && declaredMode && group.eachMode !== declaredMode) {
      throw new PlanningError(`State for terraform_data.${resource.name} has conflicting instance modes.`);
    }
    for (const instance of resource.instances) {
      if (instance.deposed) continue;
      const instanceKey = instanceKeyFromState(instance.indexKey);
      const eachMode = group.eachMode ?? declaredMode ?? (instanceKey?.kind === 'number' ? 'list' : instanceKey ? 'map' : undefined);
      if ((eachMode === 'list' && instanceKey?.kind === 'string') || (eachMode === 'map' && instanceKey?.kind === 'number')) {
        throw new PlanningError(`State for terraform_data.${resource.name} has an instance key incompatible with its ${eachMode} mode.`);
      }
      const attributes = instance.attributes;
      if (!attributes || attributes.kind !== 'object') throw new PlanningError(`State for terraform_data.${resource.name} has no object attributes.`);
      const markedValue = readTerraformDataAttributes(attributes, instance.sensitiveAttributes);
      const values = markedValue.value as ReadonlyMap<string, TerraformValue>;
      const id = values.get('id');
      if (!id || id.type.kind !== 'string' || id.state !== 'known') throw new PlanningError(`State for terraform_data.${resource.name} has no string id.`);
      const key = instanceKeyId(instanceKey);
      if (group.instances.has(key)) throw new PlanningError(`State for terraform_data.${resource.name} contains a duplicate instance key.`);
      group.instances.set(key, {
        id: id.value as string,
        attributes: values,
        value: markedValue,
        action: 'no-op',
        dependencies: instance.dependencies,
        ...(instance.status === 'tainted' ? { tainted: true } : {}),
        ...(instance.createBeforeDestroy ? { createBeforeDestroy: true } : {}),
        ...(instanceKey ? { instanceKey } : {}),
        ...(eachMode ? { eachMode } : {}),
      });
      if (!group.eachMode && eachMode) group.eachMode = eachMode;
    }
    result.set(resource.name, group);
  }
  return result;
}

function instanceKeyFromState(value: import('../hcl/json.js').JsonValue | undefined): InstanceKey | undefined {
  if (value === undefined) return undefined;
  if (value.kind === 'string') return { kind: 'string', value: value.value };
  if (value.kind === 'number') {
    const index = Number(value.raw);
    if (!Number.isSafeInteger(index) || index < 0) throw new PlanningError('State contains an invalid numeric instance key.');
    return { kind: 'number', value: index };
  }
  throw new PlanningError('State contains an instance key that is neither a string nor a number.');
}

export function terraformDataResourceValues(
  state: StateFileV4,
  moduleAddress?: string,
): ReadonlyMap<string, TerraformValue> {
  return new Map([...readTerraformDataState(state, moduleAddress)].map(([name, group]) => [`terraform_data.${name}`, resourceGroupValue(group)]));
}

function serializeUpdatedState(
  state: StateFileV4,
  resources: ReadonlyMap<string, TerraformDataResourceGroup>,
  outputs: ReadonlyMap<string, OutputResult> | undefined,
  moduleAddress?: string,
  dependenciesQualified = false,
): string {
  const deposed = new Map<string, { readonly instances: readonly JsonObject[]; readonly eachMode?: 'list' | 'map' }>();
  for (const resource of state.resources) {
    if (resource.module !== moduleAddress || resource.mode !== 'managed' || resource.type !== 'terraform_data') continue;
    const instances = resource.instances.filter((instance) => instance.deposed).map((instance) => instance.raw);
    if (instances.length) deposed.set(resource.name, { instances,
      ...(resource.eachMode === 'list' || resource.eachMode === 'map' ? { eachMode: resource.eachMode } : {}) });
  }
  const namesToSerialize = new Set([...resources.keys(), ...deposed.keys()]);
  const all = [...namesToSerialize].sort().flatMap((name) => {
    const group = resources.get(name) ?? { ...(deposed.get(name)?.eachMode ? { eachMode: deposed.get(name)!.eachMode } : {}), instances: new Map() };
    return group.instances.size || deposed.has(name) ? [[name, group] as const] : [];
  });
  const preservedResources = state.resources
    .filter((resource) => !(resource.module === moduleAddress && resource.mode === 'managed' && resource.type === 'terraform_data'))
    .map((resource) => renderJson(resource.raw));
  const resourceJson = [
    ...preservedResources,
    ...all.map(([name, group]) => serializeResource(name, group, moduleAddress, dependenciesQualified, deposed.get(name)?.instances ?? [])),
  ].join(',');
  const outputsJson = moduleAddress === undefined && outputs
    ? `{${[...outputs].sort(([left], [right]) => left.localeCompare(right)).map(([name, output]) => {
      const sensitive = output.sensitive ? 'true' : 'false';
      return `${JSON.stringify(name)}:{"value":${toJsonText(valueWithUnknownsAsNull(output.value))},"type":${JSON.stringify(encodeType(output.value.type))},"sensitive":${sensitive}}`;
    }).join(',')}}`
    : renderJson(state.outputs);
  const nextSerial = state.serial + 1n;
  const lineage = state.lineage || randomUUID();
  const replacements = new Map<string, string>([
    ['serial', nextSerial.toString()],
    ['lineage', JSON.stringify(lineage)],
    ['outputs', outputsJson],
    ['resources', `[${resourceJson}]`],
  ]);
  const properties = new Map(state.document.properties.map((property) => [property.key, property.value]));
  const names = new Set([...properties.keys(), ...replacements.keys()]);
  return `{"version":4,${[...names].filter((name) => name !== 'version').map((name) => {
    const replacement = replacements.get(name);
    const value = replacement ?? (properties.has(name) ? renderJson(properties.get(name)!) : 'null');
    return `${JSON.stringify(name)}:${value}`;
  }).join(',')}}`;
}

function serializeResource(name: string, group: TerraformDataResourceGroup, moduleAddress?: string, dependenciesQualified = false, deposed: readonly JsonObject[] = []): string {
  const instances = [...group.instances.values()].sort((left, right) => {
    if (left.instanceKey?.kind === 'number' && right.instanceKey?.kind === 'number') {
      return left.instanceKey.value as number - (right.instanceKey.value as number);
    }
    if (left.instanceKey?.kind === 'string' && right.instanceKey?.kind === 'string') {
      return String(left.instanceKey.value).localeCompare(String(right.instanceKey.value));
    }
    return left.instanceKey ? 1 : right.instanceKey ? -1 : 0;
  }).map((resource) => serializeResourceInstance(resource, moduleAddress, dependenciesQualified));
  const each = group.eachMode ? `,"each":${JSON.stringify(group.eachMode)}` : '';
  return `{${moduleAddress ? `"module":${JSON.stringify(moduleAddress)},` : ''}"mode":"managed","type":"terraform_data","name":${JSON.stringify(name)},"provider":${JSON.stringify(BUILTIN_PROVIDER)}${each},"instances":[${[...instances, ...deposed.map((instance) => renderJson(instance))].join(',')}]}`;
}

function serializeResourceInstance(
  resource: ResourceResult | TerraformDataStateResult,
  moduleAddress?: string,
  dependenciesQualified = false,
): string {
  const attributesJson = writeTerraformDataAttributes(new Map([...resource.attributes]
    .map(([key, value]) => [key, valueWithUnknownsAsNull(value)])));
  const sensitiveJson = serializedSensitiveAttributePaths(objectValue(resource.attributes));
  const dependencies = stateDependencyAddresses(dependenciesQualified
    ? resource.dependencies
    : resource.dependencies.map((dependency) => `${moduleAddress ? `${moduleAddress}.` : ''}${dependency}`));
  const indexKey = resource.instanceKey
    ? `,"index_key":${resource.instanceKey.kind === 'number' ? resource.instanceKey.value : JSON.stringify(resource.instanceKey.value)}`
    : '';
  return `{"schema_version":0${indexKey}${resource.tainted ? ',"status":"tainted"' : ''}${resource.createBeforeDestroy ? ',"create_before_destroy":true' : ''},"attributes":${attributesJson},"sensitive_attributes":${sensitiveJson},"identity_schema_version":0${dependencies.length ? `,"dependencies":${JSON.stringify(dependencies)}` : ''}}`;
}

export function outputsEqual(previous: JsonObject, desired: ReadonlyMap<string, OutputResult>): boolean {
  if (previous.properties.length !== desired.size) return false;
  for (const [name, output] of desired) {
    const old = previous.properties.find((property) => property.key === name)?.value;
    if (old?.kind !== 'object') return false;
    const oldValue = old.properties.find((property) => property.key === 'value')?.value;
    const oldType = old.properties.find((property) => property.key === 'type')?.value;
    const oldSensitive = old.properties.find((property) => property.key === 'sensitive')?.value;
    if (!oldValue || oldType && !isDeepStrictEqual(JSON.parse(renderJson(oldType)), encodeType(output.value.type))) return false;
    try {
      if (!terraformValuesEqual(convertValueToType(terraformValueFromJson(oldValue), output.value.type), output.value)) return false;
    } catch {
      return false;
    }
    if ((oldSensitive?.kind === 'boolean' && oldSensitive.value) !== output.sensitive) return false;
  }
  return true;
}

export function valueWithUnknownsAsNull(value: TerraformValue): TerraformValue {
  if (value.state === 'unknown') {
    const { value: _value, ...nullValue } = value;
    return { ...nullValue, state: 'null' };
  }
  if (value.state !== 'known') return value;
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    return {
      ...value,
      value: new Map([...value.value as ReadonlyMap<string, TerraformValue>]
        .map(([name, child]) => [name, valueWithUnknownsAsNull(child)])),
    };
  }
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    return {
      ...value,
      value: (value.value as readonly TerraformValue[]).map(valueWithUnknownsAsNull),
    };
  }
  return value;
}

function sameValueAndSensitivity(left: TerraformValue, right: TerraformValue): boolean {
  return sensitiveMarksEqual(left, right) && terraformValuesEqual(left, right);
}

function makeScope(
  variables: ReadonlyMap<string, TerraformValue>,
  locals: ReadonlyMap<string, TerraformValue>,
  resources: ReadonlyMap<string, TerraformValue>,
  workspace: string,
  directory: string,
  moduleValues: ReadonlyMap<string, TerraformValue> = new Map(),
  options: PlanOptions = {},
): Record<string, TerraformValue> {
  const scope: Record<string, TerraformValue> = {
    var: objectValue(variables),
    local: objectValue(locals),
    module: objectValue(moduleValues),
    terraform_data: objectValue(resources),
    terraform: objectValue(new Map([['workspace', stringValue(workspace)]])),
    path: objectValue(new Map([
      ['module', stringValue(terraformModulePath(options.rootDirectory ?? directory, options.moduleDirectory ?? directory))],
      ['root', stringValue(terraformModulePath(options.rootDirectory ?? directory, options.rootModuleDirectory ?? options.rootDirectory ?? directory))],
      ['cwd', stringValue(terraformLaunchDirectory())],
    ])),
    ...(options.queryListValues ? { list: options.queryListValues } : {}),
  };
  const resourcesByType = new Map<string, Map<string, TerraformValue>>();
  for (const [address, value] of options.providerResourceValues ?? []) {
    const separator = address.indexOf('.');
    if (separator < 1) continue;
    const type = address.slice(0, separator);
    const name = address.slice(separator + 1);
    const values = resourcesByType.get(type) ?? new Map<string, TerraformValue>();
    values.set(name, value);
    resourcesByType.set(type, values);
  }
  for (const [type, values] of resourcesByType) {
    if (type === 'terraform_data') {
      const existing = scope.terraform_data;
      if (existing?.state === 'known' && existing.type.kind === 'object') {
        const merged = new Map(values);
        for (const [name, value] of existing.value as ReadonlyMap<string, TerraformValue>) merged.set(name, value);
        scope[type] = objectValue(merged);
        continue;
      }
    }
    scope[type] = objectValue(values);
  }
  scope.resource = objectValue(new Map([
    ...[...resourcesByType].map(([type]) => [type, scope[type]!] as const),
    ['terraform_data', scope.terraform_data!] as const,
  ]));
  const dataByType = new Map<string, Map<string, TerraformValue>>();
  for (const [address, value] of options.providerDataValues ?? []) {
    const parts = address.split('.');
    if (parts.length !== 3 || parts[0] !== 'data') continue;
    const values = dataByType.get(parts[1]!) ?? new Map<string, TerraformValue>();
    values.set(parts[2]!, value);
    dataByType.set(parts[1]!, values);
  }
  scope.data = objectValue(new Map([...dataByType].map(([type, values]) => [type, objectValue(values)])));
  const ephemeralByType = new Map<string, Map<string, TerraformValue>>();
  for (const [address, value] of options.providerEphemeralValues ?? []) {
    const parts = address.split('.');
    if (parts.length !== 3 || parts[0] !== 'ephemeral') continue;
    const values = ephemeralByType.get(parts[1]!) ?? new Map<string, TerraformValue>();
    values.set(parts[2]!, value);
    ephemeralByType.set(parts[1]!, values);
  }
  scope.ephemeral = objectValue(new Map([...ephemeralByType].map(([type, values]) => [type, objectValue(values)])));
  return scope;
}

function evaluate(expression: Expression, scope: Record<string, TerraformValue>): TerraformValue {
  try {
    return evaluateExpression(expression, { scope });
  } catch (error) {
    if (error instanceof EvaluationError) throw new PlanningError(error.message, expression);
    throw error;
  }
}

function attribute(body: Body, name: string): Attribute | undefined {
  return body.items.find((item): item is Attribute => item.kind === 'attribute' && item.name === name);
}

function nestedBlock(body: Body, type: string): Block | undefined {
  return body.items.find((item): item is Block => item.kind === 'block' && item.type === type);
}

function literalBoolean(body: Body, name: string): boolean | undefined {
  const expression = attribute(body, name)?.value;
  if (!expression) return undefined;
  try {
    return staticBoolean(expression);
  } catch {
    return undefined;
  }
}

function evaluateOptionalBoolean(body: Body, name: string, scope: Record<string, TerraformValue>, defaultValue: boolean): boolean {
  const value = evaluateBooleanArgument(body, name, scope);
  return value ? value.value as boolean : defaultValue;
}

function evaluateBooleanArgument(
  body: Body,
  name: string,
  scope: Record<string, TerraformValue>,
  nullable = false,
): TerraformValue | undefined {
  const expression = attribute(body, name)?.value;
  if (!expression) return undefined;
  const raw = evaluate(expression, scope);
  if (containsEphemeralValue(raw)) throw new PlanningError(`Argument ${JSON.stringify(name)} cannot be ephemeral.`, expression);
  let value: TerraformValue;
  try {
    value = convertValueToType(raw, { kind: 'bool' });
  } catch {
    throw new PlanningError(`Argument ${JSON.stringify(name)} must evaluate to a known bool.`, expression);
  }
  if (nullable && value.state === 'null') return { ...value, type: boolType };
  if (value.state !== 'known' || value.type.kind !== 'bool') {
    throw new PlanningError(`Argument ${JSON.stringify(name)} must evaluate to a known bool.`, expression);
  }
  return value;
}

function referencedLocalNames(expression: Expression): string[] {
  return references(expression).filter((reference) => reference.root === 'local')
    .map((reference) => firstAttribute(reference))
    .filter((name): name is string => !!name);
}

function referencedResourceNames(expression: Expression): string[] {
  return referencedResourceNamesInExpressions([expression]);
}

function referencedResourceNamesInBody(body: Body): string[] {
  return referencedResourceNamesInExpressions(bodyExpressions(body));
}

function referencedResourceNamesInBodyWithLocals(
  body: Body,
  locals: ReadonlyMap<string, Expression>,
): string[] {
  const expressions = bodyExpressions(body);
  const expandedExpressions: Expression[] = [];
  const visitedLocals = new Set<string>();
  const collect = (expression: Expression): void => {
    expandedExpressions.push(expression);
    for (const reference of references(expression)) {
      if (reference.root !== 'local') continue;
      const name = firstAttribute(reference);
      if (!name || visitedLocals.has(name)) continue;
      visitedLocals.add(name);
      const localExpression = locals.get(name);
      if (localExpression) collect(localExpression);
    }
  };
  for (const expression of expressions) collect(expression);
  return referencedResourceNamesInExpressions(expandedExpressions);
}

function referencedResourceNamesInExpressions(expressions: readonly Expression[]): string[] {
  const result = new Set<string>();
  for (const expression of expressions) {
    for (const reference of references(expression)) {
      const name = firstAttribute(reference);
      if (reference.root === 'terraform_data' && name) result.add(name);
      else if (reference.root === 'module' && name) result.add(`module.${name}`);
    }
  }
  return [...result];
}

function bodyExpressions(body: Body): Expression[] {
  const result: Expression[] = [];
  for (const item of body.items) {
    if (item.kind === 'attribute') result.push(item.value);
    else result.push(...bodyExpressions(item.body));
  }
  return result;
}

function references(expression: Expression): Array<{ root: string; steps: readonly import('../hcl/ast.js').TraversalStep[] }> {
  return collectReferences(expression);
}

function firstAttribute(reference: { steps: readonly import('../hcl/ast.js').TraversalStep[] }): string | undefined {
  const first = reference.steps[0];
  return first?.kind === 'attribute' ? first.name : undefined;
}

function encodeType(type: TerraformType): unknown {
  switch (type.kind) {
    case 'tuple': return ['tuple', type.elements.map(encodeType)];
    case 'object': return ['object', Object.fromEntries([...type.attributes].map(([name, item]) => [name, encodeType(item)]))];
    case 'list':
    case 'set':
    case 'map': return [type.kind, encodeType(type.elementType)];
    case 'dynamic':
    case 'null': return 'dynamic';
    default: return type.kind;
  }
}

function snapshotPlanOutputs(outputs: ReadonlyMap<string, OutputResult>): readonly PlanOutputSnapshot[] {
  return [...outputs].sort(([left], [right]) => left.localeCompare(right)).map(([name, output]) => {
    const encoded = encodeDynamicValue(output.value, output.value.type);
    return { name, type: JSON.stringify(encodeType(output.value.type)), value: Buffer.from(encoded.msgpack).toString('base64'), sensitive: output.sensitive };
  });
}

function objectAttribute(value: TerraformValue | undefined, name: string): TerraformValue | undefined {
  if (!value || value.state !== 'known' || (value.type.kind !== 'object' && value.type.kind !== 'map')) return undefined;
  const child = (value.value as ReadonlyMap<string, TerraformValue>).get(name);
  return child ? withSensitive(child, isSensitiveMark(value) || isSensitiveMark(child)) : undefined;
}

function isExecutionPlan(value: unknown): value is ExecutionPlan {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ExecutionPlan>;
  return candidate.format_version === 1
    && (candidate.targeted === undefined || typeof candidate.targeted === 'boolean')
    && (candidate.target_addresses === undefined || Array.isArray(candidate.target_addresses)
      && candidate.target_addresses.every((address) => typeof address === 'string'))
    && typeof candidate.terraform_version === 'string'
    && (candidate.planning_mode === undefined || candidate.planning_mode === 'normal'
      || candidate.planning_mode === 'destroy' || candidate.planning_mode === 'refresh-only')
    && (candidate.refresh === undefined || typeof candidate.refresh === 'boolean')
    && (candidate.lifecycle_state_updates === undefined || Array.isArray(candidate.lifecycle_state_updates)
      && candidate.lifecycle_state_updates.every((update) => !!update && typeof update.address === 'string'
        && typeof update.create_before_destroy === 'boolean'))
    && (candidate.dependency_state_updates === undefined || Array.isArray(candidate.dependency_state_updates)
      && candidate.dependency_state_updates.every((update) => !!update && typeof update.address === 'string'
        && Array.isArray(update.dependencies) && update.dependencies.every((address: unknown) => typeof address === 'string')))
    && typeof candidate.directory === 'string'
    && typeof candidate.workspace === 'string'
    && typeof candidate.state_file === 'string'
    && (candidate.legacy_state_path === undefined || candidate.legacy_state_path === true)
    && typeof candidate.prior_serial === 'string'
    && typeof candidate.prior_lineage === 'string'
    && (candidate.prior_state_snapshot === undefined || typeof candidate.prior_state_snapshot === 'string')
    && (candidate.native_refreshed_state === undefined || candidate.native_refreshed_state === true)
    && (candidate.native_condition_results === undefined || (Array.isArray(candidate.native_condition_results)
      && candidate.native_condition_results.every(isNativeConditionResult)))
    && (candidate.planned_condition_results === undefined || (Array.isArray(candidate.planned_condition_results)
      && candidate.planned_condition_results.every(isNativeConditionResult)))
    && (candidate.plan_timestamp === undefined || typeof candidate.plan_timestamp === 'string')
    && (candidate.configuration_snapshot === undefined || isPlanConfigurationModuleSnapshot(candidate.configuration_snapshot))
    && Array.isArray(candidate.changes)
    && (candidate.planned_outputs === undefined || (Array.isArray(candidate.planned_outputs)
      && candidate.planned_outputs.every(isPlanOutputSnapshot)
      && new Set(candidate.planned_outputs.map((output) => output.name)).size === candidate.planned_outputs.length))
    && (candidate.native_planned_outputs === undefined || (Array.isArray(candidate.native_planned_outputs)
      && candidate.native_planned_outputs.every((output) => !!output && typeof output.name === 'string'
        && (output.value === undefined || typeof output.value === 'string'))))
    && (candidate.data_reads === undefined || (Array.isArray(candidate.data_reads) && candidate.data_reads.every((address) => typeof address === 'string')))
    && typeof candidate.outputs_changed === 'boolean'
    && typeof candidate.changed === 'boolean'
    && typeof candidate.resulting_state === 'string'
    && (candidate.ephemeral_values_present === undefined || typeof candidate.ephemeral_values_present === 'boolean')
    && (candidate.ephemeral_values_scrubbed === undefined || typeof candidate.ephemeral_values_scrubbed === 'boolean')
    && (candidate.variable_values === undefined || typeof candidate.variable_values === 'string')
    && (candidate.variable_blocks === undefined || (Array.isArray(candidate.variable_blocks)
      && candidate.variable_blocks.every(isBlock)))
    && (candidate.ephemeral_variables === undefined || (Array.isArray(candidate.ephemeral_variables)
      && candidate.ephemeral_variables.every((name) => typeof name === 'string')))
    && (candidate.apply_time_variables === undefined || (Array.isArray(candidate.apply_time_variables)
      && candidate.apply_time_variables.every((name) => typeof name === 'string'
        && (candidate.ephemeral_variables ?? []).includes(name))))
    && (candidate.imported_state === undefined || typeof candidate.imported_state === 'string')
    && (candidate.imported_addresses === undefined || (Array.isArray(candidate.imported_addresses)
      && candidate.imported_addresses.every((address) => typeof address === 'string')))
    && (candidate.moved_state === undefined || typeof candidate.moved_state === 'string')
    && (candidate.moved_addresses === undefined || (Array.isArray(candidate.moved_addresses)
      && candidate.moved_addresses.every(isMovedAddress)))
    && (candidate.forgotten_state === undefined || typeof candidate.forgotten_state === 'string')
    && (candidate.forgotten_addresses === undefined || (Array.isArray(candidate.forgotten_addresses)
      && candidate.forgotten_addresses.every((address) => typeof address === 'string')))
    && (candidate.execution_scope === undefined || typeof candidate.execution_scope === 'string')
    && (candidate.invoke_action === undefined || typeof candidate.invoke_action === 'string')
    && (candidate.action_invocations === undefined || (Array.isArray(candidate.action_invocations)
      && candidate.action_invocations.every(isProviderActionInvocation)))
    && (candidate.removed_provisioners === undefined || (Array.isArray(candidate.removed_provisioners)
      && candidate.removed_provisioners.every(isRemovedProvisionerPlan)))
    && candidate.changes.every((change) => isPlanChange(change))
    && (candidate.provider_operations === undefined || (Array.isArray(candidate.provider_operations)
      && candidate.provider_operations.every(isProviderChangeOperation)))
    && (candidate.provider_data_operations === undefined || (Array.isArray(candidate.provider_data_operations)
      && candidate.provider_data_operations.every(isProviderDataOperation)))
    && (candidate.provider_ephemeral_operations === undefined || (Array.isArray(candidate.provider_ephemeral_operations)
      && candidate.provider_ephemeral_operations.every(isProviderEphemeralOperation)))
    && (candidate.condition_operations === undefined || (Array.isArray(candidate.condition_operations)
      && candidate.condition_operations.every(isConditionOnlyOperation)))
    && (candidate.condition_diagnostics === undefined || (Array.isArray(candidate.condition_diagnostics)
      && candidate.condition_diagnostics.every(isConditionDiagnostic)))
    && (candidate.check_diagnostics === undefined || (Array.isArray(candidate.check_diagnostics)
      && candidate.check_diagnostics.every(isConditionDiagnostic)))
    && (candidate.check_results === undefined || (Array.isArray(candidate.check_results)
      && candidate.check_results.every(isCheckResult)))
    && (candidate.provider_data_removals === undefined || (Array.isArray(candidate.provider_data_removals)
      && candidate.provider_data_removals.every(isProviderDataRemovalOperation)))
    && (candidate.provider_outputs === undefined || isProviderOutputPlan(candidate.provider_outputs))
    && (candidate.root_local_blocks === undefined || (Array.isArray(candidate.root_local_blocks)
      && candidate.root_local_blocks.every(isBlock)))
    && (candidate.provider_module_outputs === undefined || (Array.isArray(candidate.provider_module_outputs)
      && candidate.provider_module_outputs.every(isProviderModuleOutputPlan)))
    && (candidate.provider_module_inputs === undefined || (Array.isArray(candidate.provider_module_inputs)
      && candidate.provider_module_inputs.every(isProviderModuleInputPlan)))
    && (candidate.provider_module_groups === undefined || isProviderModuleGroupPlans(candidate.provider_module_groups))
    && (candidate.terraform_data_operations === undefined || (Array.isArray(candidate.terraform_data_operations)
      && candidate.terraform_data_operations.every(isTerraformDataOperation)))
    && (candidate.no_op_addresses === undefined || (Array.isArray(candidate.no_op_addresses)
      && candidate.no_op_addresses.every((address) => typeof address === 'string')));
}

function isProviderActionInvocation(value: unknown): value is ProviderActionInvocation {
  if (!value || typeof value !== 'object') return false;
  const action = value as Partial<ProviderActionInvocation>;
  const trigger = action.trigger;
  return typeof action.source === 'string' && typeof action.provider_version === 'string'
    && (action.protocol_version === 5 || action.protocol_version === 6)
    && typeof action.provider_local_name === 'string'
    && (action.provider_alias === undefined || typeof action.provider_alias === 'string')
    && (action.provider_config_explicit === undefined || typeof action.provider_config_explicit === 'boolean')
    && (action.provider_module_address === undefined || typeof action.provider_module_address === 'string')
    && typeof action.provider_config === 'string'
    && (action.provider_config_block === undefined || isBlock(action.provider_config_block))
    && (action.provider_config_scope === undefined || typeof action.provider_config_scope === 'string')
    && typeof action.type_name === 'string' && typeof action.action_name === 'string'
    && (action.instance_key === undefined || isInstanceKey(action.instance_key))
    && (action.module_address === undefined || typeof action.module_address === 'string')
    && isBlock(action.action_block) && action.action_block.type === 'action'
    && Number.isSafeInteger(action.schema_version) && typeof action.action_scope === 'string'
    && typeof action.config_value === 'string'
    && (action.condition_scope_paths === undefined || typeof action.condition_scope_paths === 'string')
    && (action.sensitive_paths === undefined || typeof action.sensitive_paths === 'string')
    && !!trigger && (trigger.kind === 'invoke'
      ? trigger.caller_address === undefined || typeof trigger.caller_address === 'string'
      : trigger.kind === 'lifecycle' && typeof trigger.resource_address === 'string'
        && ['before_create', 'after_create', 'before_update', 'after_update', 'before_destroy', 'after_destroy'].includes(trigger.event)
        && Number.isSafeInteger(trigger.block_index) && trigger.block_index >= 0
        && Number.isSafeInteger(trigger.action_index) && trigger.action_index >= 0
        && ['halt', 'continue', 'taint'].includes(trigger.on_failure));
}

function isPlanOutputSnapshot(value: unknown): value is PlanOutputSnapshot {
  if (!value || typeof value !== 'object') return false;
  const snapshot = value as Partial<PlanOutputSnapshot>;
  if (typeof snapshot.name !== 'string'
    || typeof snapshot.type !== 'string'
    || typeof snapshot.value !== 'string'
    || typeof snapshot.sensitive !== 'boolean') return false;
  try {
    JSON.parse(snapshot.type);
    return Buffer.from(snapshot.value, 'base64').length > 0;
  } catch {
    return false;
  }
}

function isPlanConfigurationModuleSnapshot(value: unknown): value is PlanConfigurationModuleSnapshot {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<PlanConfigurationModuleSnapshot>;
  return typeof candidate.address === 'string'
    && typeof candidate.name === 'string'
    && typeof candidate.source === 'string'
    && (candidate.directory === undefined || typeof candidate.directory === 'string')
    && (candidate.version === undefined || typeof candidate.version === 'string')
    && (candidate.call_block === undefined || isBlock(candidate.call_block))
    && Array.isArray(candidate.blocks)
    && candidate.blocks.every(isBlock)
    && Array.isArray(candidate.children)
    && candidate.children.every(isPlanConfigurationModuleSnapshot);
}

function isMovedAddress(value: unknown): value is { readonly from: string; readonly to: string } {
  if (!value || typeof value !== 'object') return false;
  const address = value as { readonly from?: unknown; readonly to?: unknown };
  return typeof address.from === 'string' && typeof address.to === 'string';
}

function isRemovedProvisionerPlan(value: unknown): value is RemovedProvisionerPlan {
  if (!value || typeof value !== 'object') return false;
  const plan = value as Partial<RemovedProvisionerPlan>;
  return typeof plan.address === 'string'
    && Array.isArray(plan.provisioners)
    && plan.provisioners.every(isBlock)
    && (plan.connection === undefined || isBlock(plan.connection))
    && typeof plan.scope === 'string';
}

function isPlanChange(value: unknown): value is PlanChange {
  if (!value || typeof value !== 'object') return false;
  const change = value as Partial<PlanChange>;
  return typeof change.address === 'string'
    && ['create', 'update', 'replace', 'delete', 'forget', 'no-op'].includes(change.action ?? '')
    && (change.imported === undefined || typeof change.imported === 'boolean')
    && (change.import_id === undefined || typeof change.import_id === 'string')
    && (change.import_identity === undefined || typeof change.import_identity === 'string')
    && (change.generated_config === undefined || typeof change.generated_config === 'string')
    && (change.create_before_destroy === undefined || typeof change.create_before_destroy === 'boolean')
    && (change.deposed_key === undefined || typeof change.deposed_key === 'string')
    && (change.reason === undefined || typeof change.reason === 'string')
    && (change.replace_paths === undefined || (Array.isArray(change.replace_paths)
      && change.replace_paths.every((path) => Array.isArray(path) && path.every((step) => typeof step === 'string' || Number.isSafeInteger(step)))));
}

function isTerraformDataOperation(value: unknown): value is TerraformDataOperation {
  if (!value || typeof value !== 'object') return false;
  const operation = value as Partial<TerraformDataOperation>;
  const validBase = typeof operation.resource_name === 'string'
    && (operation.instance_key === undefined || isInstanceKey(operation.instance_key))
    && (operation.each_mode === undefined || operation.each_mode === 'list' || operation.each_mode === 'map')
    && (operation.instance_key === undefined || operation.each_mode !== undefined)
    && (operation.module_address === undefined || typeof operation.module_address === 'string')
    && ['create', 'update', 'replace', 'delete'].includes(operation.action ?? '')
    && (operation.create_before_destroy === undefined || typeof operation.create_before_destroy === 'boolean')
    && (operation.deposed_key === undefined || typeof operation.deposed_key === 'string')
    && (operation.resource_block === undefined || isBlock(operation.resource_block))
    && (operation.resource_scope === undefined || typeof operation.resource_scope === 'string')
    && (operation.condition_scope_paths === undefined || typeof operation.condition_scope_paths === 'string')
    && (operation.planned_id === undefined || typeof operation.planned_id === 'string')
    && (operation.planned_value === undefined || typeof operation.planned_value === 'string')
    && (operation.native_planned_value === undefined || typeof operation.native_planned_value === 'string')
    && (operation.sensitive_paths === undefined || typeof operation.sensitive_paths === 'string')
    && (operation.test_override === undefined || typeof operation.test_override === 'string')
    && Array.isArray(operation.dependencies)
    && operation.dependencies.every((dependency) => typeof dependency === 'string');
  if (!validBase) return false;
  if (operation.action === 'delete') return true;
  return isBlock(operation.resource_block)
    && typeof operation.resource_scope === 'string'
    && typeof operation.planned_id === 'string';
}

function isConditionOnlyOperation(value: unknown): value is ConditionOnlyOperation {
  if (!value || typeof value !== 'object') return false;
  const operation = value as Partial<ConditionOnlyOperation>;
  return typeof operation.address === 'string'
    && (operation.module_address === undefined || typeof operation.module_address === 'string')
    && isBlock(operation.resource_block) && operation.resource_block.type === 'resource'
    && typeof operation.resource_scope === 'string'
    && (operation.condition_scope_paths === undefined || typeof operation.condition_scope_paths === 'string')
    && Array.isArray(operation.dependencies) && operation.dependencies.every((dependency) => typeof dependency === 'string');
}

function isConditionDiagnostic(value: unknown): value is Diagnostic {
  if (!value || typeof value !== 'object') return false;
  const diagnostic = value as Partial<Diagnostic>;
  if (diagnostic.severity !== 'warning' || typeof diagnostic.summary !== 'string'
    || (diagnostic.detail !== undefined && typeof diagnostic.detail !== 'string')) return false;
  if (diagnostic.range === undefined) return true;
  const range = diagnostic.range;
  const position = (item: unknown): boolean => !!item && typeof item === 'object'
    && ['offset', 'line', 'column'].every((key) => typeof (item as Record<string, unknown>)[key] === 'number');
  return !!range && typeof range.filename === 'string' && position(range.start) && position(range.end);
}

function isInstanceKey(value: unknown): value is InstanceKey {
  if (!value || typeof value !== 'object') return false;
  const key = value as Partial<InstanceKey>;
  return key.kind === 'number' && typeof key.value === 'number' && Number.isSafeInteger(key.value) && key.value >= 0
    || key.kind === 'string' && typeof key.value === 'string';
}

function isProviderModuleOutputPlan(value: unknown): value is ProviderModuleOutputPlan {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ProviderModuleOutputPlan>;
  return typeof candidate.module_address === 'string'
    && (candidate.parent_module_address === undefined || typeof candidate.parent_module_address === 'string')
    && typeof candidate.module_name === 'string'
    && isModuleInstanceMetadata(candidate.instance_key, candidate.each_mode)
    && Array.isArray(candidate.blocks)
    && candidate.blocks.every(isBlock)
    && (candidate.destroy_scope === undefined || candidate.destroy_scope === true)
    && (candidate.unselected_output_names === undefined || (Array.isArray(candidate.unselected_output_names)
      && candidate.unselected_output_names.every((name) => typeof name === 'string')))
    && (candidate.check_blocks === undefined || (Array.isArray(candidate.check_blocks)
      && candidate.check_blocks.every((block) => isBlock(block) && block.type === 'check')))
    && (candidate.local_blocks === undefined || (Array.isArray(candidate.local_blocks) && candidate.local_blocks.every(isBlock)))
    && (candidate.condition_scope_paths === undefined || typeof candidate.condition_scope_paths === 'string')
    && (candidate.test_override === undefined || typeof candidate.test_override === 'string')
    && typeof candidate.scope === 'string';
}

function isProviderModuleInputPlan(value: unknown): value is ProviderModuleInputPlan {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ProviderModuleInputPlan>;
  return typeof candidate.module_address === 'string'
    && (candidate.parent_module_address === undefined || typeof candidate.parent_module_address === 'string')
    && typeof candidate.module_name === 'string'
    && isModuleInstanceMetadata(candidate.instance_key, candidate.each_mode)
    && isBlock(candidate.call_block)
    && Array.isArray(candidate.variable_blocks)
    && candidate.variable_blocks.every(isBlock);
}

function isProviderModuleGroupPlan(value: unknown): value is ProviderModuleGroupPlan {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ProviderModuleGroupPlan>;
  return (candidate.parent_module_address === undefined || typeof candidate.parent_module_address === 'string')
    && typeof candidate.module_name === 'string'
    && (candidate.each_mode === 'list' || candidate.each_mode === 'map')
    && Array.isArray(candidate.instance_keys)
    && candidate.instance_keys.every(isInstanceKey)
    && (candidate.each_mode !== 'list' || candidate.instance_keys.every((key, index) => key.kind === 'number' && key.value === index))
    && (candidate.each_mode !== 'map' || candidate.instance_keys.every((key) => key.kind === 'string'))
    && new Set(candidate.instance_keys.map(instanceKeyId)).size === candidate.instance_keys.length;
}

function isProviderModuleGroupPlans(value: unknown): value is readonly ProviderModuleGroupPlan[] {
  if (!Array.isArray(value) || !value.every(isProviderModuleGroupPlan)) return false;
  const names = value.map((group) => `${group.parent_module_address ?? ''}\u0000${group.module_name}`);
  return new Set(names).size === names.length;
}

function isModuleInstanceMetadata(
  key: unknown,
  mode: unknown,
): key is InstanceKey | undefined {
  if (key === undefined) return mode === undefined;
  if (!isInstanceKey(key)) return false;
  return mode === (key.kind === 'number' ? 'list' : 'map');
}

function isProviderDataOperation(value: unknown): value is ProviderDataOperation {
  if (!value || typeof value !== 'object') return false;
  const operation = value as Partial<ProviderDataOperation>;
  return typeof operation.source === 'string'
    && (operation.builtin === undefined || operation.builtin === 'terraform_remote_state')
    && (operation.check_name === undefined || typeof operation.check_name === 'string')
    && (operation.check_read_failed === undefined || typeof operation.check_read_failed === 'boolean')
    && typeof operation.provider_version === 'string'
    && (operation.protocol_version === 5 || operation.protocol_version === 6)
    && typeof operation.provider_local_name === 'string'
    && (operation.provider_alias === undefined || typeof operation.provider_alias === 'string')
    && (operation.provider_config_explicit === undefined || typeof operation.provider_config_explicit === 'boolean')
    && (operation.provider_module_address === undefined || typeof operation.provider_module_address === 'string')
    && (operation.provider_config_block === undefined || isBlock(operation.provider_config_block))
    && (operation.provider_config_scope === undefined || typeof operation.provider_config_scope === 'string')
    && typeof operation.type_name === 'string'
    && typeof operation.data_name === 'string'
    && (operation.instance_key === undefined || isInstanceKey(operation.instance_key))
    && (operation.each_mode === undefined || operation.each_mode === 'list' || operation.each_mode === 'map')
    && (operation.instance_key === undefined || operation.each_mode !== undefined)
    && (operation.module_address === undefined || typeof operation.module_address === 'string')
    && (operation.schema_version === undefined || typeof operation.schema_version === 'number')
    && typeof operation.provider_config === 'string'
    && isBlock(operation.data_block)
    && typeof operation.data_scope === 'string'
    && (operation.condition_scope_paths === undefined || typeof operation.condition_scope_paths === 'string')
    && (operation.planned_value === undefined || typeof operation.planned_value === 'string')
    && (operation.planned_partial_value === undefined || typeof operation.planned_partial_value === 'string')
    && (operation.sensitive_paths === undefined || typeof operation.sensitive_paths === 'string')
    && Array.isArray(operation.dependencies)
    && operation.dependencies.every((dependency) => typeof dependency === 'string');
}

function isProviderEphemeralOperation(value: unknown): value is ProviderEphemeralOperation {
  if (!value || typeof value !== 'object') return false;
  const operation = value as Partial<ProviderEphemeralOperation>;
  return typeof operation.source === 'string'
    && typeof operation.provider_version === 'string'
    && (operation.protocol_version === 5 || operation.protocol_version === 6)
    && typeof operation.provider_local_name === 'string'
    && (operation.provider_alias === undefined || typeof operation.provider_alias === 'string')
    && (operation.provider_config_explicit === undefined || typeof operation.provider_config_explicit === 'boolean')
    && (operation.provider_module_address === undefined || typeof operation.provider_module_address === 'string')
    && (operation.provider_config_block === undefined || isBlock(operation.provider_config_block))
    && (operation.provider_config_scope === undefined || typeof operation.provider_config_scope === 'string')
    && typeof operation.type_name === 'string'
    && typeof operation.ephemeral_name === 'string'
    && (operation.instance_key === undefined || isInstanceKey(operation.instance_key))
    && (operation.each_mode === undefined || operation.each_mode === 'list' || operation.each_mode === 'map')
    && (operation.instance_key === undefined || operation.each_mode !== undefined)
    && (operation.module_address === undefined || typeof operation.module_address === 'string')
    && typeof operation.schema_version === 'number'
    && typeof operation.provider_config === 'string'
    && isBlock(operation.ephemeral_block)
    && typeof operation.ephemeral_scope === 'string'
    && (operation.condition_scope_paths === undefined || typeof operation.condition_scope_paths === 'string')
    && Array.isArray(operation.dependencies)
    && operation.dependencies.every((dependency) => typeof dependency === 'string');
}

function isProviderDataRemovalOperation(value: unknown): value is ProviderDataRemovalOperation {
  if (!value || typeof value !== 'object') return false;
  const operation = value as Partial<ProviderDataRemovalOperation>;
  return typeof operation.type_name === 'string'
    && typeof operation.data_name === 'string'
    && (operation.instance_key === undefined || isInstanceKey(operation.instance_key))
    && (operation.each_mode === undefined || operation.each_mode === 'list' || operation.each_mode === 'map')
    && (operation.instance_key === undefined || operation.each_mode !== undefined)
    && (operation.module_address === undefined || typeof operation.module_address === 'string');
}

function isProviderOutputPlan(value: unknown): value is ProviderOutputPlan {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ProviderOutputPlan>;
  return Array.isArray(candidate.blocks)
    && candidate.blocks.every((block) => isBlock(block))
    && (candidate.check_blocks === undefined || (Array.isArray(candidate.check_blocks)
      && candidate.check_blocks.every((block) => isBlock(block) && block.type === 'check')))
    && (candidate.local_blocks === undefined || (Array.isArray(candidate.local_blocks) && candidate.local_blocks.every(isBlock)))
    && (candidate.condition_scope_paths === undefined || typeof candidate.condition_scope_paths === 'string')
    && typeof candidate.scope === 'string';
}

function isNativeConditionResult(value: unknown): value is NativeConditionResult {
  if (!value || typeof value !== 'object') return false;
  const group = value as Partial<NativeConditionResult>;
  return (group.kind === 'resource' || group.kind === 'output' || group.kind === 'var') && typeof group.config_address === 'string'
    && ['unknown', 'pass', 'fail', 'error'].includes(group.status ?? '') && Array.isArray(group.objects)
    && group.objects.every((object: unknown) => {
      if (!object || typeof object !== 'object') return false;
      const result = object as Partial<NativeConditionResult['objects'][number]>;
      return typeof result.address === 'string' && ['unknown', 'pass', 'fail', 'error'].includes(result.status ?? '')
        && Array.isArray(result.problems) && result.problems.every((problem: unknown) => typeof problem === 'string');
    });
}

function isCheckResult(value: unknown): value is CheckResult {
  if (!value || typeof value !== 'object') return false;
  const result = value as Partial<CheckResult>;
  return typeof result.address === 'string' && typeof result.config_address === 'string'
    && ['pass', 'fail', 'unknown', 'error'].includes(result.status ?? '')
    && (result.instance === undefined || result.instance === false)
    && Array.isArray(result.problems) && result.problems.every((problem) => typeof problem === 'string');
}

function isBlock(value: unknown): value is Block {
  if (!value || typeof value !== 'object') return false;
  const block = value as Partial<Block>;
  return block.kind === 'block'
    && typeof block.type === 'string'
    && Array.isArray(block.labels)
    && block.labels.every((label) => typeof label === 'string')
    && !!block.body && typeof block.body === 'object' && Array.isArray(block.body.items);
}

function isProviderChangeOperation(value: unknown): value is ProviderChangeOperation {
  if (!value || typeof value !== 'object') return false;
  const operation = value as Partial<ProviderChangeOperation>;
  return typeof operation.source === 'string'
    && typeof operation.provider_version === 'string'
    && (operation.protocol_version === 5 || operation.protocol_version === 6)
    && typeof operation.provider_local_name === 'string'
    && (operation.provider_alias === undefined || typeof operation.provider_alias === 'string')
    && (operation.provider_config_explicit === undefined || typeof operation.provider_config_explicit === 'boolean')
    && (operation.provider_module_address === undefined || typeof operation.provider_module_address === 'string')
    && (operation.provider_config_block === undefined || isBlock(operation.provider_config_block))
    && (operation.provider_config_scope === undefined || typeof operation.provider_config_scope === 'string')
    && typeof operation.type_name === 'string'
    && typeof operation.resource_name === 'string'
    && (operation.instance_key === undefined || isInstanceKey(operation.instance_key))
    && (operation.each_mode === undefined || operation.each_mode === 'list' || operation.each_mode === 'map')
    && (operation.instance_key === undefined || operation.each_mode !== undefined)
    && (operation.module_address === undefined || typeof operation.module_address === 'string')
    && ['create', 'update', 'replace', 'delete'].includes(operation.action ?? '')
    && (operation.refresh_only === undefined || typeof operation.refresh_only === 'boolean')
    && (operation.binding_only === undefined || typeof operation.binding_only === 'boolean' && operation.refresh_only === true)
    && (operation.prior_tainted === undefined || typeof operation.prior_tainted === 'boolean')
    && (operation.force_replace === undefined || typeof operation.force_replace === 'boolean')
    && (operation.create_before_destroy === undefined || typeof operation.create_before_destroy === 'boolean')
    && (operation.deposed_key === undefined || typeof operation.deposed_key === 'string')
    && (operation.resource_block === undefined || isBlock(operation.resource_block))
    && (operation.resource_scope === undefined || typeof operation.resource_scope === 'string')
    && (operation.condition_scope_paths === undefined || typeof operation.condition_scope_paths === 'string')
    && (operation.sensitive_paths === undefined || typeof operation.sensitive_paths === 'string')
    && typeof operation.schema_version === 'number'
    && typeof operation.provider_config === 'string'
    && typeof operation.resource_config === 'string'
    && typeof operation.prior_state === 'string'
    && typeof operation.planned_state === 'string'
    && typeof operation.prior_private === 'string'
    && typeof operation.planned_private === 'string'
    && (operation.identity_schema_version === undefined || Number.isSafeInteger(operation.identity_schema_version) && operation.identity_schema_version >= 0)
    && (operation.prior_identity === undefined || typeof operation.prior_identity === 'string')
    && (operation.planned_identity === undefined || typeof operation.planned_identity === 'string')
    && Array.isArray(operation.dependencies)
    && operation.dependencies.every((dependency) => typeof dependency === 'string');
}
