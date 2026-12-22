import { proposeProviderState } from '../providers/proposed-state.js';
import { TERRAFORM_CORE_VERSION as TERRAFORM_VERSION } from '../version.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Block } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import { referencesInBody } from '../hcl/references.js';
import { parseHclJson, type JsonObject, type JsonValue } from '../hcl/json.js';
import { applyTerraformDataOperationToState, collectLocals, collectVariables, evaluateOutputs, expandBlockInstances, providerEphemeralAddress, readStoredOutputs, resolveLocals, terraformDataAddress, valueWithUnknownsAsNull, type ActionTriggerEvent, type ConditionOnlyOperation, type ExecutionPlan, type InstanceKey, type OutputResult, type ProviderActionInvocation, type ProviderChangeOperation, type ProviderDataOperation, type ProviderDataRemovalOperation, type ProviderEphemeralOperation, type ProviderModuleGroupPlan, type ProviderModuleInputPlan, type ProviderModuleOutputPlan, type TerraformDataOperation } from './planning.js';
import { checkConditions, lifecycleConditions, restoreConditionScope } from './conditions.js';
import { checkDataFailure, checkResultsFromState, checkResultsState, evaluateChecks, type CheckResult, type CheckStatus, type NativeConditionResult } from './checks.js';
import { CustomConditionFailure } from './planning-error.js';
import { applyIgnoreChanges, requiredReplacements } from './ignore-changes.js';
import { decodeDynamicValue, encodeDynamicValue, terraformTypeToConstraintJson, type ProtocolDynamicValue } from '../providers/dynamic-value.js';
import { findVerifiedInstalledProvider } from '../providers/schema.js';
import { markProviderSensitiveValues, normalizeProviderStateValue, parseProviderProtocolSchema, type ProviderBlockSchema, type ProviderIdentitySchema } from '../providers/schema-model.js';
import { stripWriteOnlyValues } from '../providers/write-only.js';
import {
  configureProvider,
  prepareProviderConfiguration,
  startProviderPlugin,
  validateProviderDataConfiguration,
  validateProviderEphemeralConfiguration,
  validateProviderResourceConfiguration,
  openProviderEphemeralResource,
  type ProviderPluginConnection,
} from '../providers/process.js';
import { ProviderEphemeralLease } from '../providers/ephemeral.js';
import { evaluateProviderBlock } from '../providers/configuration.js';
import { dynamicType, isSensitiveMark, listValue, mapValue, nullValue, objectValue, sensitiveMarksEqual, toJsonText, terraformValuesEqual, tupleValue, unknownValue, withEphemeral, withSensitive, type TerraformValue } from '../runtime/value.js';
import { terraformValueFromJson } from '../runtime/json-value.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { withProviderFunctionModule, withProviderFunctionPlan, withProviderFunctionRuntime } from '../runtime/provider-functions.js';
import { parseStateFile, renderJson, stateInstances, updateStateInstanceStatus, updateStateResourceProvider, type StateFileV4 } from '../state/statefile.js';
import { dependencyMatchesAddress, stateDependencyAddresses } from '../state/dependencies.js';
import { deposeStateInstance, removeDeposedStateInstance, updateStateInstanceDependencies, updateStateInstanceLifecycles } from '../state/instance-lifecycle.js';
import { applySensitiveAttributePaths, serializedSensitiveAttributePaths } from '../state/sensitive-attributes.js';
import { terraformModuleDepth } from '../modules/address.js';
import { runRemovedProvisioners, runResourceProvisioners, terraformDataSelfValue } from './provisioners.js';
import { applyProviderMockValues } from './provider-mocks.js';
import { readRemoteState, remoteStateValuesEqual, REMOTE_STATE_SCHEMA } from './remote-state.js';
import { readTerraformRemoteStateAttributes, writeTerraformRemoteStateAttributes } from '../state/terraform-remote-state.js';
import { actionConfiguration, actionInstanceAddress } from './action-triggers.js';
import { convertValueToType } from '../runtime/type-constraints.js';
import { boolType } from '../runtime/value.js';
import { runDependencyTasks } from './dependency-execution.js';
import { matchesPlannedValue } from './planned-value.js';
import { identityBytes, identityEnvelope, readIdentityEnvelope } from './provider-identity.js';


interface ApplyRuntime {
  readonly connection: ProviderPluginConnection;
  readonly schema: ReturnType<typeof parseProviderProtocolSchema>;
  readonly planDestroy: boolean;
}

export interface ActionApplyEvent {
  readonly phase: 'start' | 'progress' | 'complete' | 'failed';
  readonly address: string;
  readonly trigger: ProviderActionInvocation['trigger'];
  readonly message?: string;
}

export async function applyProviderExecutionPlan(
  plan: ExecutionPlan,
  initialState: StateFileV4,
  persist: (source: string) => Promise<void>,
  rootVariables?: ReadonlyMap<string, TerraformValue>,
  onDiagnostic?: (diagnostic: Diagnostic) => void,
  onActionEvent?: (event: ActionApplyEvent) => void,
  parallelism = 10,
): Promise<string> {
  return withProviderFunctionRuntime(() => withProviderFunctionPlan(plan.directory, plan.configuration_snapshot,
    () => applyProviderExecutionPlanInRuntime(plan, initialState, persist, rootVariables, onDiagnostic, onActionEvent, parallelism)));
}

async function applyProviderExecutionPlanInRuntime(
  plan: ExecutionPlan,
  initialState: StateFileV4,
  persist: (source: string) => Promise<void>,
  rootVariables?: ReadonlyMap<string, TerraformValue>,
  onDiagnostic?: (diagnostic: Diagnostic) => void,
  onActionEvent?: (event: ActionApplyEvent) => void,
  parallelism = 10,
): Promise<string> {
  const runtimes = new Map<string, Promise<ApplyRuntime>>();
  let state = initialState;
  const nativeConditions = plan.native_condition_results?.map((group) => ({
    ...group, objects: group.objects.map((object) => ({ ...object, problems: [...object.problems] })),
  }));
  const markCondition = (address: string, status: CheckStatus = 'pass', problems: string[] = []): void => {
    for (const group of nativeConditions ?? []) {
      const object = group.objects.find((item) => item.address === address);
      if (!object) continue;
      object.status = status;
      object.problems = problems;
      group.status = (['error', 'fail', 'unknown'] as const).find((value) =>
        group.objects.some((item) => item.status === value)) ?? 'pass';
      return;
    }
  };
  const persistNativeConditions = async (): Promise<void> => {
    if (!nativeConditions) return;
    const source = updateNativeConditionsState(state, nativeConditions);
    if (!source) return;
    const parsed = parseStateFile(source, plan.state_file);
    if (!parsed.state || parsed.diagnostics.length) throw new Error('Condition results cannot be saved.');
    await persist(source);
    state = parsed.state;
  };
  let stateWrites = Promise.resolve();
  const commitState = <T>(description: string, change: (current: StateFileV4) => { readonly source: string; readonly result: T }): Promise<T> => {
    const write = stateWrites.then(async () => {
      const { source, result } = change(state);
      const parsed = parseStateFile(source, plan.state_file);
      if (!parsed.state || parsed.diagnostics.length) {
        throw new Error(`${description} cannot be saved: ${parsed.diagnostics.map((item) => item.summary).join('; ')}`);
      }
      await persist(source);
      state = parsed.state;
      return result;
    });
    stateWrites = write.then(() => undefined, () => undefined);
    return write;
  };
  const appliedValues = new Map<string, TerraformValue | null>();
  const appliedData = new Map<string, TerraformValue>();
  const appliedEphemerals = new Map<string, TerraformValue>();
  const ephemeralLeases = new Map<string, ProviderEphemeralLease>();
  const appliedModuleOutputs = new Map<string, TerraformValue>();
  const appliedModuleVariables = new Map<string, TerraformValue>();
  const checkDataFailures = new Map<string, Map<string, Diagnostic>>();
  if (rootVariables) appliedModuleVariables.set('', objectValue(new Map(rootVariables)));
  const operations = plan.provider_operations ?? [];
  const finalizationUsesEphemeral = (address: string): boolean => {
    const operation = (plan.provider_ephemeral_operations ?? []).find((item) => providerEphemeralAddress(item) === address);
    if (!operation) return false;
    const blocks = operation.module_address
      ? (plan.provider_module_outputs ?? []).filter((item) => item.module_address === operation.module_address)
        .flatMap((item) => [...item.blocks, ...(item.check_blocks ?? []), ...(item.local_blocks ?? [])])
      : [...(plan.provider_outputs?.blocks ?? []), ...(plan.provider_outputs?.check_blocks ?? []), ...(plan.provider_outputs?.local_blocks ?? [])];
    blocks.push(...(plan.provider_module_inputs ?? [])
      .filter((item) => item.parent_module_address === operation.module_address).map((item) => item.call_block));
    blocks.push(...(plan.action_invocations ?? []).filter((item) => item.module_address === operation.module_address)
      .map((item) => item.action_block));
    blocks.push(...(plan.action_invocations ?? []).filter((item) => item.provider_module_address === operation.module_address && item.provider_config_block)
      .map((item) => item.provider_config_block!));
    return blocks.some((block) => referencesInBody(block).some((reference) =>
      reference.root === 'ephemeral'
      && reference.steps[0]?.kind === 'attribute' && reference.steps[0].name === operation.type_name
      && reference.steps[1]?.kind === 'attribute' && reference.steps[1].name === operation.ephemeral_name));
  };
  const conditionScope = (encoded: string, moduleAddress?: string, paths?: string): Map<string, TerraformValue> => restoreConditionScope(
    restoreExecutionScope(encoded, moduleAddress, appliedValues, appliedData, plan.provider_module_outputs ?? [],
      plan.provider_module_groups ?? [], plan.provider_outputs, appliedModuleOutputs, appliedModuleVariables,
      plan.provider_ephemeral_operations ?? [], appliedEphemerals), paths,
  );
  const runtimePlan: ExecutionPlan = plan.removed_provisioners?.length
    ? {
      ...plan,
      removed_provisioners: plan.removed_provisioners.map((removed) => ({
        ...removed,
        scope: encodeRuntimeScope(restoreExecutionScope(
          removed.scope,
          undefined,
          appliedValues,
          appliedData,
          plan.provider_module_outputs ?? [],
          plan.provider_module_groups ?? [],
          plan.provider_outputs,
          appliedModuleOutputs,
          appliedModuleVariables,
        )),
      })),
    }
    : plan;

  const getRuntime = async (operation: ProviderChangeOperation | ProviderDataOperation | ProviderEphemeralOperation | ProviderActionInvocation): Promise<ApplyRuntime> => {
    const key = `${operation.source}|${operation.provider_local_name}|${operation.provider_alias ?? ''}|${operation.provider_module_address ?? ''}`;
    const current = runtimes.get(key);
    if (current) return current;
    const loading = (async (): Promise<ApplyRuntime> => {
      const installed = await findVerifiedInstalledProvider(plan.directory, operation.source, operation.provider_version);
      if (!installed) throw new Error(`Provider ${JSON.stringify(operation.source)} version ${operation.provider_version} is not installed for this platform.`);
      const connection = await startProviderPlugin(installed.executable);
      try {
        if (connection.protocolVersion !== operation.protocol_version) {
          throw new Error(`Provider ${JSON.stringify(operation.source)} started protocol ${connection.protocolVersion}, but the saved plan requires ${operation.protocol_version}.`);
        }
        const response = await connection.getProviderSchema();
        throwProviderDiagnostics(response.diagnostics, operation.source);
        let identityResponse: Record<string, unknown> = {};
        try {
          identityResponse = await connection.getResourceIdentitySchemas();
          throwProviderDiagnostics(identityResponse.diagnostics, operation.source);
        } catch (error) {
          if (!isUnimplementedRpc(error)) throw error;
        }
        const schema = parseProviderProtocolSchema(response, identityResponse);
        if ('action_name' in operation) {
          const actionSchema = schema.actions.get(operation.type_name);
          if (!actionSchema || actionSchema.version !== operation.schema_version) {
            throw new Error(`Provider schema for action ${operation.type_name} is unavailable or has changed.`);
          }
        } else if ('data_name' in operation) {
          const dataSchema = schema.dataSources.get(operation.type_name);
          if (!dataSchema) {
            throw new Error(`Provider ${JSON.stringify(operation.source)} no longer defines data source ${JSON.stringify(operation.type_name)}.`);
          }
          if (operation.schema_version !== undefined && dataSchema.version !== operation.schema_version) {
            throw new Error(`Provider data source schema for ${operation.type_name} is version ${dataSchema.version}, but the saved plan requires ${operation.schema_version}.`);
          }
        } else if ('ephemeral_name' in operation) {
          const ephemeralSchema = schema.ephemeralResources.get(operation.type_name);
          if (!ephemeralSchema) throw new Error(`Provider ${JSON.stringify(operation.source)} no longer defines ephemeral resource ${JSON.stringify(operation.type_name)}.`);
          if (ephemeralSchema.version !== operation.schema_version) {
            throw new Error(`Provider ephemeral resource schema for ${operation.type_name} is version ${ephemeralSchema.version}, but the saved plan requires ${operation.schema_version}.`);
          }
        } else {
          const resourceSchema = schema.resources.get(operation.type_name);
          if (!resourceSchema) throw new Error(`Provider ${JSON.stringify(operation.source)} no longer defines resource ${JSON.stringify(operation.type_name)}.`);
          if (resourceSchema.version !== operation.schema_version) {
            throw new Error(`Provider schema for ${operation.type_name} is version ${resourceSchema.version}, but the saved plan requires ${operation.schema_version}.`);
          }
          if (operation.identity_schema_version !== undefined
            && schema.resourceIdentities.get(operation.type_name)?.version !== operation.identity_schema_version) {
            throw new Error(`Provider identity schema for ${operation.type_name} has changed since planning.`);
          }
        }
        const isMockedProvider = 'test_mock' in operation && operation.test_mock !== undefined
          && !operation.test_mock.configureProvider;
        const providerConfig = isMockedProvider
          ? readDynamic(operation.provider_config, `Saved provider configuration for ${operation.source} is invalid.`)
          : operation.provider_config_scope
          ? encodeDynamicValue(withProviderFunctionModule(operation.provider_module_address, () => evaluateProviderBlock(
            operation.provider_config_block,
            schema.provider,
            Object.fromEntries(restoreExecutionScope(
              operation.provider_config_scope!,
              operation.provider_module_address,
              appliedValues,
              appliedData,
              plan.provider_module_outputs ?? [],
              plan.provider_module_groups ?? [],
              plan.provider_outputs,
              appliedModuleOutputs,
              appliedModuleVariables,
              plan.provider_ephemeral_operations ?? [],
              appliedEphemerals,
            )),
            { role: 'provider' },
          )), schema.provider.valueType)
          : readDynamic(operation.provider_config, `Saved provider configuration for ${operation.source} is invalid.`);
        if (!isMockedProvider && operation.provider_config_explicit !== false) {
          const preparation = await prepareProviderConfiguration(connection, providerConfig);
          throwProviderDiagnostics(preparation.diagnostics, operation.source);
        }
        if (!isMockedProvider) {
          const configured = await configureProvider(connection, TERRAFORM_VERSION, providerConfig);
          throwProviderDiagnostics(configured.diagnostics, operation.source);
        }
        const capabilities = response.server_capabilities;
        const runtime = { connection, schema, planDestroy: typeof capabilities === 'object' && capabilities !== null
          && 'plan_destroy' in capabilities && capabilities.plan_destroy === true };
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

  const saveResource = async (
    operation: ProviderChangeOperation,
    runtime: ApplyRuntime,
    stateValue: TerraformValue | null,
    privateState: Buffer,
    deposedCurrent = false,
    deferScopeRefresh = false,
    identity?: TerraformValue,
  ): Promise<string | undefined> => {
    const resourceSchema = runtime.schema.resources.get(operation.type_name);
    if (!resourceSchema) throw new Error(`Provider schema for ${operation.type_name} is unavailable.`);
    const deposedKey = await commitState('Provider resource state', (current) => {
      let base = current;
      let key: string | undefined;
      if (deposedCurrent) {
        const deposed = deposeStateInstance(base, providerResourceAddress(operation));
        const parsed = parseStateFile(deposed.source, plan.state_file);
        if (!parsed.state || parsed.diagnostics.length) throw new Error('Deposed resource state cannot be saved.');
        base = parsed.state;
        key = deposed.key;
      }
      const source = operation.binding_only
        ? updateStateResourceProvider(base, operation.module_address, operation.type_name, operation.resource_name, providerAddress(operation))
        : operation.deposed_key
        ? removeDeposedStateInstance(base, providerResourceAddress(operation), operation.deposed_key)
        : updateProviderResourceState(base, operation, stateValue, privateState, resourceSchema,
          identity && runtime.schema.resourceIdentities.get(operation.type_name)
            ? { schema: runtime.schema.resourceIdentities.get(operation.type_name)!, value: identity }
            : operation.refresh_only && operation.planned_identity && runtime.schema.resourceIdentities.get(operation.type_name)
              ? { schema: runtime.schema.resourceIdentities.get(operation.type_name)!, value: readIdentityEnvelope(
                { identity_data: { msgpack: Buffer.from(operation.planned_identity, 'base64') } },
                runtime.schema.resourceIdentities.get(operation.type_name), providerResourceAddress(operation),
              )! } : undefined);
      return { source, result: key };
    });
    if (deferScopeRefresh) return deposedKey;
    if (!operation.deposed_key) appliedValues.set(providerResourceAddress(operation), stateValue);
    refreshProviderModuleRuntime(
      plan.provider_module_inputs ?? [],
      plan.provider_module_outputs ?? [],
      plan.provider_module_groups ?? [],
      plan.provider_outputs,
      appliedValues,
      appliedData,
      appliedModuleOutputs,
      appliedModuleVariables,
      plan.provider_ephemeral_operations ?? [],
      appliedEphemerals,
      markCondition,
    );
    return deposedKey;
  };

  const taintInstance = async (address: string): Promise<void> => {
    await commitState(`Tainted state for ${address}`, (current) => ({
      source: updateStateInstanceStatus(current, address, 'tainted'), result: undefined,
    }));
  };

  const invokeAction = async (
    operation: ProviderActionInvocation,
    caller?: TerraformValue,
    resourceScope?: ReadonlyMap<string, TerraformValue>,
  ): Promise<void> => withProviderFunctionModule(operation.module_address, async () => {
    const address = actionInstanceAddress(operation.type_name, operation.action_name, operation.instance_key, operation.module_address);
    const trigger = operation.trigger;
    if (trigger.kind === 'lifecycle' && trigger.condition && !trigger.event.endsWith('_destroy')) {
      try {
        const condition = convertValueToType(evaluateExpression(trigger.condition, { scope: Object.fromEntries(resourceScope ?? []) }), boolType);
        if (condition.state !== 'known') throw new Error(`The condition for action ${address} is unknown during apply.`);
        if (condition.value !== true) return;
      } catch (error) {
        if (trigger.on_failure === 'taint' && trigger.event === 'after_create') await taintInstance(trigger.resource_address);
        throw error;
      }
    }
    let started = false;
    try {
      const runtime = await getRuntime(operation);
      const schema = runtime.schema.actions.get(operation.type_name);
      if (!schema || schema.version !== operation.schema_version) throw new Error(`Provider schema for action ${address} has changed.`);
      let config: ProtocolDynamicValue;
      if (trigger.kind === 'lifecycle' && trigger.event.endsWith('_destroy')) {
        config = readDynamic(operation.config_value, `Saved action configuration for ${address} is invalid.`);
        assertWhollyKnown(decodeDynamicValue(config, schema.valueType), address);
      } else {
        const scope = conditionScope(operation.action_scope, operation.module_address, operation.condition_scope_paths);
        if (caller) scope.set('caller', caller);
        const value = evaluateProviderBlock(actionConfiguration(operation.action_block), schema, Object.fromEntries(scope), { role: 'action' });
        assertWhollyKnown(value, address);
        config = encodeDynamicValue(value, schema.valueType);
      }
      onActionEvent?.({ phase: 'start', address, trigger });
      started = true;
      const diagnostics = await runtime.connection.invokeAction(operation.type_name, config, (message) => {
        onActionEvent?.({ phase: 'progress', address, trigger, message });
      });
      throwProviderDiagnostics(diagnostics, operation.source, address);
      onActionEvent?.({ phase: 'complete', address, trigger });
    } catch (error) {
      if (started) onActionEvent?.({ phase: 'failed', address, trigger });
      if (trigger.kind === 'lifecycle') {
        const ignore = trigger.on_failure === 'continue' || plan.planning_mode === 'destroy';
        if (ignore) {
          onDiagnostic?.({ severity: 'warning', summary: `Action ${address} failed`, detail: error instanceof Error ? error.message : String(error) });
          return;
        }
        if (trigger.on_failure === 'taint' && trigger.event === 'after_create') await taintInstance(trigger.resource_address);
      }
      throw error;
    }
  });

  const runLifecycleActions = async (
    address: string, event: ActionTriggerEvent, scope?: ReadonlyMap<string, TerraformValue>, caller?: TerraformValue,
  ): Promise<void> => {
    const actions = (plan.action_invocations ?? []).filter((action) => action.trigger.kind === 'lifecycle'
      && action.trigger.resource_address === address && action.trigger.event === event);
    for (const action of actions) await invokeAction(action, caller, scope);
  };

  const applyOne = async (operation: ProviderChangeOperation, overrides: {
    readonly priorState?: Buffer;
    readonly plannedState?: Buffer;
    readonly config?: Buffer;
    readonly plannedPrivate?: Buffer;
  } = {}): Promise<{ value: TerraformValue; privateState: Buffer; runtime: ApplyRuntime; identity?: TerraformValue }> => {
    const runtime = await getRuntime(operation);
    const resourceSchema = runtime.schema.resources.get(operation.type_name)!;
    const plannedState = overrides.plannedState ?? Buffer.from(operation.planned_state, 'base64');
    const plannedValue = applySavedSensitivePaths(
      markSchemaSensitive(decodeDynamicValue({ msgpack: plannedState }, resourceSchema.valueType), resourceSchema),
      operation.sensitive_paths,
    );
    assertNoWriteOnlyValues(plannedValue, resourceSchema, providerResourceAddress(operation));
    if (operation.test_mock) {
      if (plannedValue.state !== 'null') assertWhollyKnown(plannedValue, providerResourceAddress(operation));
      return { value: plannedValue, privateState: Buffer.alloc(0), runtime };
    }
    const response = await runtime.connection.call('applyResourceChange', {
      type_name: operation.type_name,
      prior_state: { msgpack: overrides.priorState ?? Buffer.from(operation.prior_state, 'base64') },
      planned_state: { msgpack: plannedState },
      config: { msgpack: overrides.config ?? Buffer.from(operation.resource_config, 'base64') },
      planned_private: overrides.plannedPrivate ?? Buffer.from(operation.planned_private, 'base64'),
      ...(plannedValue.state === 'null' ? operation.prior_identity : operation.planned_identity)
        ? { planned_identity: { identity_data: { msgpack: Buffer.from(
          (plannedValue.state === 'null' ? operation.prior_identity : operation.planned_identity)!, 'base64',
        ) } } } : {},
    });
    throwProviderDiagnostics(response.diagnostics, operation.source, `${operation.type_name}.${operation.resource_name}`);
    const wire = dynamicMessage(response.new_state, `Provider returned no new state for ${operation.type_name}.${operation.resource_name}.`);
    const value = applySavedSensitivePaths(
      markSchemaSensitive(decodeDynamicValue(wire, resourceSchema.valueType), resourceSchema),
      operation.sensitive_paths,
    );
    assertNoWriteOnlyValues(value, resourceSchema, providerResourceAddress(operation));
    if (plannedValue.state !== 'null') {
      assertFinalPlanConsistency(plannedValue, value, `${operation.type_name}.${operation.resource_name}`);
    }
    assertWhollyKnown(value, `${operation.type_name}.${operation.resource_name}`);
    const privateState = bytes(response.private);
    const identitySchema = runtime.schema.resourceIdentities.get(operation.type_name);
    const identity = readIdentityEnvelope(response.new_identity, identitySchema, providerResourceAddress(operation));
    if (identity && operation.planned_identity && plannedValue.state !== 'null' && identitySchema) {
      const plannedIdentity = decodeDynamicValue({ msgpack: Buffer.from(operation.planned_identity, 'base64') }, identitySchema.valueType);
      if (!matchesPlannedValue(plannedIdentity, identity)) throw new Error(`Provider returned an inconsistent identity for ${providerResourceAddress(operation)}.`);
    }
    return { value, privateState, runtime, ...(identity ? { identity } : {}) };
  };

  const planDestruction = async (operation: ProviderChangeOperation, runtime: ApplyRuntime): Promise<Buffer> => {
    if (operation.test_mock) return Buffer.alloc(0);
    const priorPrivate = Buffer.from(operation.prior_private, 'base64');
    if (!runtime.planDestroy) return priorPrivate;
    const schema = runtime.schema.resources.get(operation.type_name)!;
    const nullWire = encodeDynamicValue({ ...nullValue(), type: schema.valueType }, schema.valueType);
    const address = providerResourceAddress(operation);
    const response = await runtime.connection.call('planResourceChange', {
      type_name: operation.type_name,
      prior_state: { msgpack: Buffer.from(operation.prior_state, 'base64') },
      proposed_new_state: nullWire, config: nullWire, prior_private: priorPrivate,
      ...(operation.prior_identity ? { prior_identity: { identity_data: { msgpack: Buffer.from(operation.prior_identity, 'base64') } } } : {}),
      client_capabilities: { write_only_attributes_allowed: true },
    });
    throwProviderDiagnostics(response.diagnostics, operation.source, address);
    if (hasDeferredResult(response.deferred)) throw new Error(`Provider ${operation.source} deferred destroying ${address}.`);
    const planned = dynamicMessage(response.planned_state, `Provider returned no destruction plan for ${address}.`);
    if (decodeDynamicValue(planned, schema.valueType).state !== 'null') throw new Error(`Provider planned a non-null state while destroying ${address}.`);
    return bytes(response.planned_private);
  };

  try {
    const migratedState = plan.forgotten_state ?? plan.imported_state ?? plan.moved_state;
    if (migratedState && !plan.invoke_action) {
      const parsed = parseStateFile(migratedState, plan.state_file);
      if (parsed.diagnostics.length > 0 || !parsed.state) {
        throw new Error(`Saved migrated state is invalid: ${parsed.diagnostics.map((item) => item.summary).join('; ')}`);
      }
      await persist(migratedState);
      state = parsed.state;
    }
    refreshProviderModuleRuntime(
      plan.provider_module_inputs ?? [],
      plan.provider_module_outputs ?? [],
      plan.provider_module_groups ?? [],
      plan.provider_outputs,
      appliedValues,
      appliedData,
      appliedModuleOutputs,
      appliedModuleVariables,
      plan.provider_ephemeral_operations ?? [],
      appliedEphemerals,
      markCondition,
    );
    const terraformDataOperations = plan.terraform_data_operations ?? [];
    const regularWithBuiltins = orderApplySteps(
      operations.filter((operation) => operation.action !== 'delete'),
      (plan.provider_data_operations ?? []).filter((operation) => !operation.check_name),
      terraformDataOperations.filter((operation) => operation.action !== 'delete'),
      plan.provider_ephemeral_operations ?? [],
      plan.condition_operations ?? [],
    );
    const priorDependencies = new Map(stateInstances(state).filter((entry) => !entry.instance.deposed)
      .map((entry) => [entry.address, entry.instance.dependencies]));
    const deletions = orderDeleteApplySteps(
      operations.filter((operation) => operation.action === 'delete' || operation.action === 'replace' && operation.create_before_destroy)
        .map((operation) => operation.action === 'replace'
          ? { ...operation, dependencies: priorDependencies.get(providerResourceAddress(operation)) ?? operation.dependencies } : operation),
      terraformDataOperations.filter((operation) => operation.action === 'delete' || operation.action === 'replace' && operation.create_before_destroy)
        .map((operation) => operation.action === 'replace'
          ? { ...operation, dependencies: priorDependencies.get(terraformDataAddress(operation)) ?? operation.dependencies } : operation),
    ).map((step) => (step.kind === 'resource' || step.kind === 'terraform_data') && step.operation.action === 'replace'
      ? { ...step, address: `${step.address} (deposed)` } : step);
    const pendingDeposed = new Map<string, { readonly key: string; readonly operation?: ProviderChangeOperation }>();
    const checkDataSteps = orderApplySteps([], (plan.provider_data_operations ?? []).filter((operation) => !!operation.check_name));
    const orderedSteps = [...regularWithBuiltins, ...deletions, ...checkDataSteps];
    const pendingApplySteps = new Map(orderedSteps.map((step) => [step.address, step]));
    const stepByAddress = new Map(orderedSteps.map((step) => [step.address, step]));
    const dependsOn = (step: ApplyStep, address: string, visited = new Set<string>()): boolean => {
      for (const dependency of step.dependencies) {
        if (dependency === address) return true;
        if (visited.has(dependency)) continue;
        visited.add(dependency);
        const upstream = stepByAddress.get(dependency);
        if (upstream && dependsOn(upstream, address, visited)) return true;
      }
      return false;
    };
    const executeStep = async (step: ApplyStep): Promise<void> => withProviderFunctionModule(step.operation.module_address, async () => {
      for (const lease of ephemeralLeases.values()) await lease.ensureHealthy();
      try {
        if ((step.kind === 'resource' || step.kind === 'terraform_data') && step.operation.action === 'replace'
          && step.address.endsWith(' (deposed)')) {
          const address = step.kind === 'resource' ? providerResourceAddress(step.operation) : terraformDataAddress(step.operation);
          const pending = pendingDeposed.get(address);
          if (!pending) throw new Error(`Deposed state for ${address} is unavailable.`);
          await runLifecycleActions(address, 'before_destroy');
          if (pending.operation) {
            const operation = pending.operation;
            const runtime = await getRuntime(operation);
            const schema = runtime.schema.resources.get(operation.type_name)!;
            const nullWire = encodeDynamicValue({ ...nullValue(), type: schema.valueType }, schema.valueType);
            const nullBytes = Buffer.from(nullWire.msgpack ?? []);
            const plannedPrivate = await planDestruction(operation, runtime);
            const destroyed = await applyOne(operation, { plannedState: nullBytes, config: nullBytes, plannedPrivate });
            if (destroyed.value.state !== 'null') throw new Error(`Provider returned a non-null state while destroying ${address}.`);
          }
          await commitState(`Deposed state for ${address}`, (current) => ({
            source: removeDeposedStateInstance(current, address, pending.key), result: undefined,
          }));
          pendingDeposed.delete(address);
          await runLifecycleActions(address, 'after_destroy');
          return;
        }
        if (step.kind === 'condition') {
          const operation = step.operation;
          const scope = conditionScope(operation.resource_scope, operation.module_address, operation.condition_scope_paths);
          const conditions = lifecycleConditions(operation.resource_block);
          checkConditions(conditions.preconditions, 'resource', 'precondition', Object.fromEntries(scope), 'apply', undefined, undefined, step.address);
          checkConditions(conditions.postconditions, 'resource', 'postcondition', Object.fromEntries(scope), 'apply', scope.get('self'), undefined, step.address);
          markCondition(step.address);
          return;
        }
        if (step.kind === 'ephemeral') {
          const operation = step.operation;
          const runtime = await getRuntime(operation);
          const schema = runtime.schema.ephemeralResources.get(operation.type_name);
          if (!schema) throw new Error(`Provider schema for ephemeral resource ${operation.type_name} is unavailable.`);
          const scope = conditionScope(operation.ephemeral_scope, operation.module_address, operation.condition_scope_paths);
          const conditions = lifecycleConditions(operation.ephemeral_block);
          checkConditions(conditions.preconditions, 'ephemeral', 'precondition', Object.fromEntries(scope), 'apply');
          const config = evaluateProviderBlock(operation.ephemeral_block, schema, Object.fromEntries(scope), { role: 'ephemeral' });
          if (containsUnknownValue(config)) {
            throw new Error(`Ephemeral resource ${operation.type_name}.${operation.ephemeral_name} still has unknown configuration during apply.`);
          }
          const configWire = encodeDynamicValue(config, schema.valueType);
          const validation = await validateProviderEphemeralConfiguration(runtime.connection, operation.type_name, configWire);
          throwProviderDiagnostics(validation.diagnostics, operation.source, providerEphemeralAddress(operation));
          const response = await openProviderEphemeralResource(runtime.connection, operation.type_name, configWire);
          throwProviderDiagnostics(response.diagnostics, operation.source, providerEphemeralAddress(operation));
          if (hasDeferredResult(response.deferred)) {
            throw new Error(`Provider ${operation.source} deferred opening ${providerEphemeralAddress(operation)} during apply.`);
          }
          const resultWire = dynamicMessage(response.result, `Provider returned no result for ${providerEphemeralAddress(operation)}.`);
          const value = withEphemeral(markSchemaSensitive(decodeDynamicValue(resultWire, schema.valueType), schema), true);
          assertWhollyKnown(value, providerEphemeralAddress(operation));
          appliedEphemerals.set(providerEphemeralAddress(operation), value);
          ephemeralLeases.set(providerEphemeralAddress(operation), new ProviderEphemeralLease(
            runtime.connection,
            operation.type_name,
            (diagnostics) => throwProviderDiagnostics(diagnostics, operation.source, providerEphemeralAddress(operation)),
            bytes(response.private),
            response.renew_at,
          ));
          checkConditions(conditions.postconditions, 'ephemeral', 'postcondition', Object.fromEntries(scope), 'apply', value);
          refreshProviderModuleRuntime(
            plan.provider_module_inputs ?? [],
            plan.provider_module_outputs ?? [],
            plan.provider_module_groups ?? [],
            plan.provider_outputs,
            appliedValues,
            appliedData,
            appliedModuleOutputs,
            appliedModuleVariables,
            plan.provider_ephemeral_operations ?? [],
            appliedEphemerals,
            markCondition,
          );
          return;
        }
        if (step.kind === 'data') {
          const scope = conditionScope(step.operation.data_scope, step.operation.module_address, step.operation.condition_scope_paths);
          const conditions = lifecycleConditions(step.operation.data_block);
          checkConditions(conditions.preconditions, 'data', 'precondition', Object.fromEntries(scope), 'apply', undefined, undefined, providerDataAddress(step.operation));
          const runtime = step.operation.builtin ? undefined : await getRuntime(step.operation);
          const schema = step.operation.builtin ? REMOTE_STATE_SCHEMA : runtime?.schema.dataSources.get(step.operation.type_name);
          if (!schema) throw new Error(`Provider schema for data source ${step.operation.type_name} is unavailable.`);
          if (step.operation.schema_version !== undefined && schema.version !== step.operation.schema_version) {
            throw new Error(`Provider data source schema for ${step.operation.type_name} is version ${schema.version}, but the saved plan requires ${step.operation.schema_version}.`);
          }
          let value: TerraformValue;
          try {
            value = step.operation.planned_value && !step.operation.check_name
              ? applySavedSensitivePaths(
                markSchemaSensitive(decodeDynamicValue(readDynamic(step.operation.planned_value, 'Saved planned data source value is invalid.'), schema.valueType), schema),
                step.operation.sensitive_paths,
              )
              : step.operation.builtin
                ? await readRemoteState(
                  evaluateProviderBlock(step.operation.data_block, schema, Object.fromEntries(scope), { role: 'data' }),
                  plan.directory,
                )
              : await applyProviderDataOperation(
                step.operation,
                runtime!,
                appliedValues,
                appliedData,
                plan.provider_module_outputs ?? [],
                plan.provider_module_groups ?? [],
                plan.provider_outputs,
                appliedModuleOutputs,
                appliedModuleVariables,
                plan.provider_ephemeral_operations ?? [],
                appliedEphemerals,
              );
          } catch (error) {
            if (!step.operation.check_name || !(error instanceof Error) || !error.message.startsWith('Provider ')) throw error;
            const module = step.operation.module_address ?? '';
            const failures = checkDataFailures.get(module) ?? new Map<string, Diagnostic>();
            failures.set(step.operation.check_name, checkDataFailure(error, step.operation.data_block));
            checkDataFailures.set(module, failures);
            return;
          }
          assertWhollyKnown(value, `data.${step.operation.type_name}.${step.operation.data_name}`);
          if (step.operation.planned_partial_value && !matchesPlannedValue(
            decodeDynamicValue(readDynamic(step.operation.planned_partial_value, 'Saved partial data source value is invalid.'), schema.valueType), value,
          )) {
            throw new Error(`Data source ${providerDataAddress(step.operation)} returned a value inconsistent with the saved plan.`);
          }
          const previous = stateInstances(state).find((entry) =>
            entry.address === providerDataAddress(step.operation) && !entry.instance.deposed);
          const attributes = previous?.instance.attributes;
          const previousValue = attributes?.kind !== 'object' ? undefined : step.operation.builtin
            ? readTerraformRemoteStateAttributes(attributes, previous?.instance.sensitiveAttributes)
            : applySensitiveAttributePaths(
              normalizeProviderStateValue(terraformValueFromJson(attributes), schema.valueType), previous?.instance.sensitiveAttributes,
            );
          const unchanged = !!previousValue && previous?.instance.schemaVersion === BigInt(schema.version)
            && (step.operation.builtin ? remoteStateValuesEqual(previousValue, value)
              : terraformValuesEqual(previousValue, value) && sensitiveMarksEqual(previousValue, value))
            && JSON.stringify(previous.instance.dependencies) === JSON.stringify(stateDependencyAddresses(step.operation.dependencies))
            && previous.resource.provider === providerDataProviderAddress(step.operation);
          if (!unchanged) {
            await commitState('Provider data source state', (current) => ({
              source: updateProviderDataState(current, step.operation, value, schema), result: undefined,
            }));
          }
          appliedData.set(providerDataAddress(step.operation), value);
          checkConditions(conditions.postconditions, 'data', 'postcondition', Object.fromEntries(scope), 'apply', value, undefined, providerDataAddress(step.operation));
          markCondition(providerDataAddress(step.operation));
          refreshProviderModuleRuntime(
            plan.provider_module_inputs ?? [],
            plan.provider_module_outputs ?? [],
            plan.provider_module_groups ?? [],
            plan.provider_outputs,
            appliedValues,
            appliedData,
            appliedModuleOutputs,
            appliedModuleVariables,
            plan.provider_ephemeral_operations ?? [],
            appliedEphemerals,
            markCondition,
          );
          return;
        }
        if (step.kind === 'terraform_data') {
          const operation = step.operation;
          const address = terraformDataAddress(operation);
          if (operation.deposed_key) {
            await commitState('Deposed terraform_data state', (current) => ({
              source: removeDeposedStateInstance(current, terraformDataAddress(operation), operation.deposed_key!), result: undefined,
            }));
            return;
          }
          const priorTainted = stateInstances(state).find((entry) => entry.address === terraformDataAddress(operation) && !entry.instance.deposed)?.instance.status === 'tainted';
          const scope = operation.resource_scope
            ? conditionScope(operation.resource_scope, operation.module_address, operation.condition_scope_paths)
            : new Map<string, TerraformValue>();
          const conditions = operation.resource_block ? lifecycleConditions(operation.resource_block) : undefined;
          if (operation.action !== 'delete' && conditions) checkConditions(conditions.preconditions, 'resource', 'precondition', Object.fromEntries(scope), 'apply', undefined, undefined, terraformDataAddress(operation));
          if (operation.action === 'delete' && !priorTainted) {
            await runRemovedProvisioners(
              runtimePlan,
              terraformDataAddress(operation),
              terraformDataSelfValue(state, terraformDataAddress(operation)),
            );
          }
          if ((operation.action === 'delete' || operation.action === 'replace' && !operation.create_before_destroy) && !priorTainted) {
            await runResourceProvisioners(
              runtimePlan,
              operation.resource_block,
              encodeRuntimeScope(scope),
              terraformDataAddress(operation),
              terraformDataSelfValue(state, terraformDataAddress(operation)),
              'destroy',
            );
          }
          if (operation.action === 'delete' || operation.action === 'replace' && !operation.create_before_destroy) {
            await runLifecycleActions(address, 'before_destroy');
          }
          if (operation.action === 'replace' && !operation.create_before_destroy
            && (plan.action_invocations ?? []).some((action) => action.trigger.kind === 'lifecycle'
              && action.trigger.resource_address === address && action.trigger.event.endsWith('_destroy'))) {
            await commitState('terraform_data state', (current) => ({
              source: applyTerraformDataOperationToState(current, { ...operation, action: 'delete' }, Object.fromEntries(scope)).source,
              result: undefined,
            }));
            await runLifecycleActions(address, 'after_destroy');
          }
          if (operation.action === 'create' || operation.action === 'replace') await runLifecycleActions(address, 'before_create', scope);
          if (operation.action === 'update') await runLifecycleActions(address, 'before_update', scope);
          const { result, deposedKey } = await commitState('terraform_data state', (current) => {
            let base = current;
            let key: string | undefined;
            if (operation.action === 'replace' && operation.create_before_destroy) {
              const deposed = deposeStateInstance(current, terraformDataAddress(operation));
              const parsed = parseStateFile(deposed.source, plan.state_file);
              if (!parsed.state || parsed.diagnostics.length) throw new Error('Deposed terraform_data state is invalid.');
              base = parsed.state;
              key = deposed.key;
            }
            const applied = applyTerraformDataOperationToState(base, operation, Object.fromEntries(scope));
            return { source: applied.source, result: { result: applied, deposedKey: key } };
          });
          if (deposedKey) pendingDeposed.set(terraformDataAddress(operation), { key: deposedKey });
          appliedValues.set(terraformDataAddress(operation), result.value ?? null);
          refreshProviderModuleRuntime(
            plan.provider_module_inputs ?? [],
            plan.provider_module_outputs ?? [],
            plan.provider_module_groups ?? [],
            plan.provider_outputs,
            appliedValues,
            appliedData,
            appliedModuleOutputs,
            appliedModuleVariables,
            plan.provider_ephemeral_operations ?? [],
            appliedEphemerals,
            markCondition,
          );
          if ((operation.action === 'create' || operation.action === 'replace') && result.value) {
            try {
              await runResourceProvisioners(
                runtimePlan,
                operation.resource_block,
                encodeRuntimeScope(scope),
                terraformDataAddress(operation),
                result.value,
                'create',
              );
            } catch (error) {
              await taintInstance(terraformDataAddress(operation));
              throw error;
            }
          }
          if (operation.action === 'delete') await runLifecycleActions(address, 'after_destroy');
          if (operation.action === 'create' || operation.action === 'replace') await runLifecycleActions(address, 'after_create', scope, result.value);
          if (operation.action === 'update') await runLifecycleActions(address, 'after_update', scope, result.value);
          if (operation.action !== 'delete' && conditions && result.value) {
            checkConditions(conditions.postconditions, 'resource', 'postcondition', Object.fromEntries(scope), 'apply', result.value, undefined, terraformDataAddress(operation));
            markCondition(terraformDataAddress(operation));
          }
          return;
        }
        const operation = step.operation;
        const runtime = await getRuntime(operation);
        const schema = runtime.schema.resources.get(operation.type_name)!;
        const nullState = encodeDynamicValue({ ...nullValue(), type: schema.valueType }, schema.valueType);
        const nullBytes = Buffer.from(nullState.msgpack ?? []);

        if (operation.refresh_only) {
          const refreshed = decodeDynamicValue(readDynamic(operation.planned_state, 'Saved refreshed state is invalid.'), schema.valueType);
          if (refreshed.state === 'unknown') throw new Error(`Saved refreshed state for ${operation.type_name}.${operation.resource_name} contains unknown values.`);
          await saveResource(operation, runtime, refreshed.state === 'null' ? null : applySavedSensitivePaths(
            markSchemaSensitive(refreshed, schema),
            operation.sensitive_paths,
          ), Buffer.from(operation.planned_private, 'base64'));
          return;
        }

        if (operation.deposed_key) {
          const destroyed = await applyOne(operation);
          if (destroyed.value.state !== 'null') throw new Error(`Provider ${operation.source} returned a non-null state while destroying a deposed object.`);
          await saveResource(operation, destroyed.runtime, null, destroyed.privateState);
          return;
        }

        const conditions = operation.resource_block ? lifecycleConditions(operation.resource_block) : undefined;
        const scope = operation.resource_scope
          ? conditionScope(operation.resource_scope, operation.module_address, operation.condition_scope_paths)
          : new Map<string, TerraformValue>();
        if (operation.action !== 'delete' && conditions) {
          checkConditions(conditions.preconditions, 'resource', 'precondition', Object.fromEntries(scope), 'apply', undefined, undefined, providerResourceAddress(operation));
        }

        const finalOperation = operation.action === 'delete'
          ? restoreProviderOperationScope(
            operation,
            appliedValues,
            appliedData,
            plan.provider_module_outputs ?? [],
            plan.provider_module_groups ?? [],
            plan.provider_outputs,
            appliedModuleOutputs,
            appliedModuleVariables,
            plan.provider_ephemeral_operations ?? [],
            appliedEphemerals,
          )
          : await finalizeProviderOperation(
            operation,
            runtime,
            appliedValues,
            appliedData,
            plan.provider_module_outputs ?? [],
            plan.provider_module_groups ?? [],
            plan.provider_outputs,
            appliedModuleOutputs,
            appliedModuleVariables,
            plan.provider_ephemeral_operations ?? [],
            appliedEphemerals,
          );

        const priorTainted = operation.prior_tainted
          ?? stateInstances(state).find((entry) => entry.address === providerResourceAddress(operation) && !entry.instance.deposed)?.instance.status === 'tainted';
        if (operation.action === 'delete' && !priorTainted) {
          const priorValue = decodeDynamicValue(
            { msgpack: Buffer.from(operation.prior_state, 'base64') },
            schema.valueType,
          );
          if (priorValue.state !== 'known') {
            throw new Error(`Prior state for ${providerResourceAddress(operation)} is not available to its removed-block provisioners.`);
          }
          await runRemovedProvisioners(
            runtimePlan,
            providerResourceAddress(operation),
            markSchemaSensitive(priorValue, schema),
          );
        }

        if ((operation.action === 'delete' || operation.action === 'replace' && !operation.create_before_destroy) && !priorTainted) {
          const priorValue = decodeDynamicValue(
            { msgpack: Buffer.from(operation.prior_state, 'base64') },
            schema.valueType,
          );
          if (priorValue.state === 'known') {
            await runResourceProvisioners(
              runtimePlan,
              operation.resource_block,
              finalOperation.resource_scope,
              providerResourceAddress(operation),
              markSchemaSensitive(priorValue, schema),
              'destroy',
            );
          }
        }
        const actionAddress = providerResourceAddress(operation);
        if (operation.action === 'delete' || operation.action === 'replace' && !operation.create_before_destroy) {
          await runLifecycleActions(actionAddress, 'before_destroy');
        }

        if (operation.action === 'replace') {
          if (!operation.create_before_destroy) {
            const plannedPrivate = await planDestruction(operation, runtime);
            const destroyed = await applyOne(finalOperation, {
              plannedState: nullBytes,
              config: nullBytes,
              plannedPrivate,
            });
            if (destroyed.value.state !== 'null') {
              throw new Error(`Provider ${operation.source} returned a non-null state while replacing ${operation.type_name}.${operation.resource_name}.`);
            }
            await saveResource(operation, runtime, null, destroyed.privateState, false, true);
            await runLifecycleActions(actionAddress, 'after_destroy');
          }
          await runLifecycleActions(actionAddress, 'before_create', scope);
          const created = await applyOne(finalOperation, {
            priorState: nullBytes,
            plannedState: Buffer.from(finalOperation.planned_state, 'base64'),
            config: Buffer.from(finalOperation.resource_config, 'base64'),
            plannedPrivate: Buffer.from(finalOperation.planned_private, 'base64'),
          });
          if (created.value.state === 'null' || created.value.state === 'unknown') {
            throw new Error(`Provider ${operation.source} returned no known resource state for ${operation.type_name}.${operation.resource_name}.`);
          }
          const deposedKey = await saveResource(operation, created.runtime, created.value, created.privateState,
            operation.create_before_destroy === true, false, created.identity);
          if (deposedKey) pendingDeposed.set(providerResourceAddress(operation), { key: deposedKey, operation: finalOperation });
          try {
            await runResourceProvisioners(
              runtimePlan,
              finalOperation.resource_block,
              finalOperation.resource_scope,
              providerResourceAddress(operation),
              created.value,
              'create',
            );
          } catch (error) {
            await taintInstance(providerResourceAddress(operation));
            throw error;
          }
          await runLifecycleActions(actionAddress, 'after_create', scope, created.value);
          if (conditions) checkConditions(conditions.postconditions, 'resource', 'postcondition', Object.fromEntries(scope), 'apply', created.value, undefined, providerResourceAddress(operation));
          markCondition(providerResourceAddress(operation));
          return;
        }

        if (operation.action === 'create') await runLifecycleActions(actionAddress, 'before_create', scope);
        if (operation.action === 'update') await runLifecycleActions(actionAddress, 'before_update', scope);
        const applied = await applyOne(finalOperation);
        if (operation.action === 'delete') {
          if (applied.value.state !== 'null') {
            throw new Error(`Provider ${operation.source} returned a non-null state while deleting ${operation.type_name}.${operation.resource_name}.`);
          }
          await saveResource(operation, applied.runtime, null, applied.privateState);
          await runLifecycleActions(actionAddress, 'after_destroy');
        } else {
          if (applied.value.state === 'null' || applied.value.state === 'unknown') {
            throw new Error(`Provider ${operation.source} returned no known resource state for ${operation.type_name}.${operation.resource_name}.`);
          }
          await saveResource(operation, applied.runtime, applied.value, applied.privateState, false, false, applied.identity);
          if (operation.action === 'create') {
            try {
              await runResourceProvisioners(
                runtimePlan,
                finalOperation.resource_block,
                finalOperation.resource_scope,
                providerResourceAddress(operation),
                applied.value,
                'create',
              );
            } catch (error) {
              await taintInstance(providerResourceAddress(operation));
              throw error;
            }
          }
          if (operation.action === 'create') await runLifecycleActions(actionAddress, 'after_create', scope, applied.value);
          if (operation.action === 'update') await runLifecycleActions(actionAddress, 'after_update', scope, applied.value);
          if (conditions) checkConditions(conditions.postconditions, 'resource', 'postcondition', Object.fromEntries(scope), 'apply', applied.value, undefined, providerResourceAddress(operation));
          markCondition(providerResourceAddress(operation));
        }
      } finally {
        pendingApplySteps.delete(step.address);
        for (const [address, lease] of [...ephemeralLeases]) {
          if (ephemeralLeases.get(address) !== lease) continue;
          const hasPendingConsumer = [...pendingApplySteps.values()].some((candidate) => dependsOn(candidate, address));
          if (hasPendingConsumer || finalizationUsesEphemeral(address)) continue;
          ephemeralLeases.delete(address);
          appliedEphemerals.delete(address);
          await lease.close();
        }
      }
    });
    const executePhase = (steps: readonly ApplyStep[], reverse = false): Promise<void> => {
      const reversed = new Map<string, string[]>();
      if (reverse) {
        for (const step of steps) for (const dependency of step.dependencies) {
          if (dependency === deleteStepLogicalAddress(step)) continue;
          for (const upstream of steps.filter((candidate) => dependencyMatchesAddress(dependency, deleteStepLogicalAddress(candidate)))) {
            const required = reversed.get(upstream.address) ?? [];
            required.push(step.address);
            reversed.set(upstream.address, required);
          }
        }
      }
      return runDependencyTasks({ tasks: steps, key: (step) => step.address,
        dependencies: (step) => reverse ? reversed.get(step.address) ?? [] : step.dependencies,
        parallelism, execute: executeStep });
    };
    await executePhase(regularWithBuiltins);
    await executePhase(deletions, true);
    await executePhase(checkDataSteps);

    if (plan.invoke_action) {
      for (const action of plan.action_invocations ?? []) await invokeAction(action);
      return renderJson(state.document);
    }

    for (const removal of plan.provider_data_removals ?? []) {
      const source = removeProviderDataState(state, removal);
      const parsed = parseStateFile(source, plan.state_file);
      if (parsed.diagnostics.length > 0 || !parsed.state) {
        throw new Error(`Removed provider data source state cannot be saved: ${parsed.diagnostics.map((item) => item.summary).join('; ')}`);
      }
      await persist(source);
      state = parsed.state;
    }

    const lifecycleState = updateStateInstanceLifecycles(state, plan.lifecycle_state_updates ?? []);
    if (lifecycleState) {
      const parsed = parseStateFile(lifecycleState, plan.state_file);
      if (!parsed.state || parsed.diagnostics.length) throw new Error('Resource lifecycle state cannot be saved.');
      await persist(lifecycleState);
      state = parsed.state;
    }
    const dependencyState = updateStateInstanceDependencies(state, plan.dependency_state_updates ?? []);
    if (dependencyState) {
      const parsed = parseStateFile(dependencyState, plan.state_file);
      if (!parsed.state || parsed.diagnostics.length) throw new Error('Resource dependency state cannot be saved.');
      await persist(dependencyState);
      state = parsed.state;
    }

    refreshProviderModuleOutputs(
      plan.provider_module_outputs ?? [], plan.provider_module_groups ?? [], appliedValues, appliedData,
      appliedModuleOutputs, appliedModuleVariables, plan.provider_ephemeral_operations ?? [], appliedEphemerals, 'apply',
      (address) => markCondition(address),
    );
    if (plan.provider_outputs) {
      const scope = conditionScope(plan.provider_outputs.scope, undefined, plan.provider_outputs.condition_scope_paths);
      const outputs = evaluateOutputs(plan.provider_outputs.blocks as readonly Block[], Object.fromEntries(scope), false, 'apply',
        undefined, undefined, (address) => markCondition(address));
      if (plan.targeted) {
        for (const [name, output] of readStoredOutputs(state)) if (!outputs.has(name)) outputs.set(name, output);
      }
      for (const expected of plan.native_planned_outputs ?? []) {
        const actual = outputs.get(expected.name);
        if (expected.value === undefined ? actual !== undefined : !actual
          || !matchesPlannedValue(decodeDynamicValue({ msgpack: Buffer.from(expected.value, 'base64') }, dynamicType), actual.value)) {
          throw new Error(`Output ${JSON.stringify(expected.name)} produced a value inconsistent with the saved plan.`);
        }
      }
      if (plan.outputs_changed) {
        const source = updateOutputState(state, outputs);
        const parsed = parseStateFile(source, plan.state_file);
        if (parsed.diagnostics.length > 0 || !parsed.state) {
          throw new Error(`Provider output state cannot be saved: ${parsed.diagnostics.map((item) => item.summary).join('; ')}`);
        }
        await persist(source);
        state = parsed.state;
      }
    }
    const checkResults: CheckResult[] = [];
    const evaluateScopeChecks = (blocks: readonly Block[], encoded: string, moduleAddress?: string, paths?: string): void => {
      const scope = conditionScope(encoded, moduleAddress, paths);
      const evaluated = withProviderFunctionModule(moduleAddress,
        () => evaluateChecks(blocks, Object.fromEntries(scope), moduleAddress, 'apply', checkDataFailures.get(moduleAddress ?? '')));
      checkResults.push(...evaluated.results);
      for (const diagnostic of evaluated.diagnostics) onDiagnostic?.(diagnostic);
    };
    if (plan.provider_outputs?.check_blocks?.length) {
      evaluateScopeChecks(plan.provider_outputs.check_blocks, plan.provider_outputs.scope, undefined, plan.provider_outputs.condition_scope_paths);
    }
    for (const module of plan.provider_module_outputs ?? []) {
      if (module.check_blocks?.length) evaluateScopeChecks(module.check_blocks, module.scope, module.module_address, module.condition_scope_paths);
    }
    const checkState = updateCheckResultsState(state, checkResults);
    if (checkState) {
      const parsed = parseStateFile(checkState, plan.state_file);
      if (!parsed.state || parsed.diagnostics.length) throw new Error('Check results cannot be saved.');
      await persist(checkState);
      state = parsed.state;
    }
    await persistNativeConditions();
    return renderJson(state.document);
  } catch (error) {
    if (error instanceof CustomConditionFailure) {
      const detail = error.message.replace(/^(?:Resource|Module output value) (?:precondition|postcondition) failed: /, '');
      markCondition(error.address, 'fail', [detail]);
    }
    await persistNativeConditions();
    throw error;
  } finally {
    const leaseErrors: unknown[] = [];
    for (const lease of [...ephemeralLeases.values()].reverse()) {
      try {
        await lease.close();
      } catch (error) {
        leaseErrors.push(error);
      }
    }
    await Promise.all([...runtimes.values()].map(async (runtime) => (await runtime).connection.close()));
    if (leaseErrors.length > 0) throw new AggregateError(leaseErrors, 'One or more ephemeral resources could not be closed after apply.');
  }
}

export async function importProviderResourceState(
  directory: string,
  operation: ProviderChangeOperation,
  identifier: string | { readonly identity: TerraformValue },
  initialState: StateFileV4,
  generateConfig = false,
): Promise<{ readonly source: string; readonly addresses: readonly string[]; readonly generatedConfig?: TerraformValue; readonly importIdentity?: TerraformValue }> {
  const installed = await findVerifiedInstalledProvider(directory, operation.source, operation.provider_version);
  if (!installed) throw new Error(`Provider ${JSON.stringify(operation.source)} version ${operation.provider_version} is not installed for this platform.`);
  const connection = await startProviderPlugin(installed.executable);
  try {
    if (connection.protocolVersion !== operation.protocol_version) {
      throw new Error(`Provider ${JSON.stringify(operation.source)} started protocol ${connection.protocolVersion}, but import requires ${operation.protocol_version}.`);
    }
    const response = await connection.getProviderSchema();
    throwProviderDiagnostics(response.diagnostics, operation.source);
    let identityResponse: Record<string, unknown> = {};
    try {
      identityResponse = await connection.getResourceIdentitySchemas();
      throwProviderDiagnostics(identityResponse.diagnostics, operation.source);
    } catch (error) {
      if (!isUnimplementedRpc(error)) throw error;
    }
    const providerSchema = parseProviderProtocolSchema(response, identityResponse);
    const resourceSchema = providerSchema.resources.get(operation.type_name);
    if (!resourceSchema) throw new Error(`Provider ${JSON.stringify(operation.source)} does not define resource ${JSON.stringify(operation.type_name)}.`);
    if (resourceSchema.version !== operation.schema_version) {
      throw new Error(`Provider schema for ${operation.type_name} is version ${resourceSchema.version}, but the resolved configuration requires ${operation.schema_version}.`);
    }
    const providerConfig = readDynamic(operation.provider_config, `Provider configuration for ${operation.source} is invalid.`);
    if (operation.provider_config_explicit !== false) {
      const preparation = await prepareProviderConfiguration(connection, providerConfig);
      throwProviderDiagnostics(preparation.diagnostics, operation.source);
    }
    const configured = await configureProvider(connection, TERRAFORM_VERSION, providerConfig);
    throwProviderDiagnostics(configured.diagnostics, operation.source);

    let importIdentity: TerraformValue | undefined;
    const importRequest = typeof identifier === 'string'
      ? { type_name: operation.type_name, id: identifier }
      : (() => {
        if (connection.protocolVersion !== 6) {
          throw new Error(`Provider ${operation.source} uses protocol ${connection.protocolVersion}; identity imports require protocol 6.`);
        }
        const identitySchema = providerSchema.resourceIdentities.get(operation.type_name);
        if (!identitySchema) {
          throw new Error(`Provider ${operation.source} does not define an identity schema for ${operation.type_name}.`);
        }
        assertWhollyKnown(identifier.identity, `${operation.type_name} import identity`);
        importIdentity = convertValueToType(identifier.identity, identitySchema.importType);
        return {
          type_name: operation.type_name,
          id: '',
          identity: { identity_data: encodeDynamicValue(importIdentity, identitySchema.valueType) },
        };
      })();
    const imported = await connection.call('importResourceState', importRequest);
    throwProviderDiagnostics(imported.diagnostics, operation.source, providerResourceAddress(operation));
    if (hasDeferredResult(imported.deferred)) {
      throw new Error(`Provider ${operation.source} deferred importing ${providerResourceAddress(operation)}; deferred imports are not supported by the CLI workflow.`);
    }
    if (!Array.isArray(imported.imported_resources) || imported.imported_resources.length === 0) {
      throw new Error(`Provider ${operation.source} returned no imported resources for ${providerResourceAddress(operation)}.`);
    }

    let state = initialState;
    let generatedConfig: TerraformValue | undefined;
    const namesByType = new Map<string, number>();
    const addresses: string[] = [];
    for (const [index, rawImported] of imported.imported_resources.entries()) {
      if (typeof rawImported !== 'object' || rawImported === null || Array.isArray(rawImported)) {
        throw new Error(`Provider ${operation.source} returned an invalid imported resource at index ${index}.`);
      }
      const importedResource = rawImported as Record<string, unknown>;
      const typeName = typeof importedResource.type_name === 'string' ? importedResource.type_name : '';
      if (!typeName) throw new Error(`Provider ${operation.source} returned an imported resource with no type name.`);
      const schema = providerSchema.resources.get(typeName);
      if (!schema) throw new Error(`Provider ${operation.source} returned imported resource type ${JSON.stringify(typeName)}, which it does not define.`);
      const schemaVersion = schema.version;
      const typeCount = namesByType.get(typeName) ?? 0;
      namesByType.set(typeName, typeCount + 1);
      const resourceName = typeCount === 0 ? operation.resource_name : `${operation.resource_name}-${typeCount}`;
      const importedOperation: ProviderChangeOperation = {
        ...operation,
        type_name: typeName,
        resource_name: resourceName,
        schema_version: schemaVersion,
      };
      const address = providerResourceAddress(importedOperation);
      addresses.push(address);
      if (stateInstances(state).some((entry) => entry.address === address)) {
        throw new Error(`Resource already managed by Terraform: ${address}. Remove it from state before importing it.`);
      }
      const importedState = dynamicMessage(importedResource.state, `Provider returned no state while importing ${address}.`);
      const value = markSchemaSensitive(decodeDynamicValue(importedState, schema.valueType), schema);
      if (value.state === 'null' || value.state === 'unknown') {
        throw new Error(`Provider ${operation.source} returned no usable state while importing ${address}.`);
      }
      assertNoWriteOnlyValues(value, schema, address);
      const privateState = bytes(importedResource.private);
      const identitySchema = providerSchema.resourceIdentities.get(typeName);
      const importedIdentity = decodeImportedIdentity(importedResource.identity, identitySchema, address);
      if (typeof identifier !== 'string' && !importedIdentity) {
        throw new Error(`Provider ${operation.source} returned no identity while importing ${address}.`);
      }
      const refreshed = await connection.call('readResource', {
        type_name: typeName,
        current_state: encodeDynamicValue(value, schema.valueType),
        private: privateState,
        ...(hasDynamicPayload(identityEnvelopeData(importedResource.identity))
          ? { current_identity: importedResource.identity }
          : {}),
      });
      throwProviderDiagnostics(refreshed.diagnostics, operation.source, address);
      if (hasDeferredResult(refreshed.deferred)) {
        throw new Error(`Provider ${operation.source} deferred reading ${address} during import. The CLI import workflow requires the provider to finish the read immediately.`);
      }
      const refreshedWire = dynamicMessage(refreshed.new_state, `Provider returned no refreshed state for ${address}.`);
      const refreshedValue = markSchemaSensitive(decodeDynamicValue(refreshedWire, schema.valueType), schema);
      if (refreshedValue.state === 'null') {
        throw new Error(`Cannot import non-existent remote object: provider ${operation.source} found no object for ${address} with the given ID.`);
      }
      if (refreshedValue.state === 'unknown') throw new Error(`Provider ${operation.source} returned unknown state while refreshing ${address} after import.`);
      assertWhollyKnown(refreshedValue, address);
      assertNoWriteOnlyValues(refreshedValue, schema, address);
      const capabilities = response.server_capabilities;
      if (generateConfig && index === 0 && typeof capabilities === 'object' && capabilities !== null
        && (capabilities as Record<string, unknown>).generate_resource_config === true) {
        const generated = await connection.call('generateResourceConfig', {
          type_name: typeName, state: encodeDynamicValue(refreshedValue, schema.valueType),
        });
        throwProviderDiagnostics(generated.diagnostics, operation.source, address);
        generatedConfig = decodeDynamicValue(dynamicMessage(generated.config,
          `Provider returned no generated configuration for ${address}.`), schema.valueType);
        assertWhollyKnown(generatedConfig, `${address} generated configuration`);
      }
      const refreshedIdentity = decodeImportedIdentity(refreshed.new_identity, identitySchema, address);
      const nextSource = updateProviderResourceState(
        state,
        importedOperation,
        refreshedValue,
        bytes(refreshed.private),
        schema,
        refreshedIdentity,
        false,
      );
      const parsed = parseStateFile(nextSource);
      if (parsed.diagnostics.length > 0 || !parsed.state) {
        throw new Error(`Imported state for ${address} cannot be saved: ${parsed.diagnostics.map((item) => item.summary).join('; ')}`);
      }
      state = parsed.state;
    }
    return { source: incrementStateSnapshot(state), addresses, ...(generatedConfig ? { generatedConfig } : {}),
      ...(importIdentity ? { importIdentity } : {}) };
  } finally {
    await connection.close();
  }
}

function restoreExecutionScope(
  encoded: string,
  moduleAddress: string | undefined,
  appliedResources: ReadonlyMap<string, TerraformValue | null>,
  appliedData: ReadonlyMap<string, TerraformValue>,
  outputPlans: readonly ProviderModuleOutputPlan[],
  moduleGroups: readonly ProviderModuleGroupPlan[],
  rootOutputPlan: ExecutionPlan['provider_outputs'],
  outputsByAddress: ReadonlyMap<string, TerraformValue>,
  variablesByAddress: ReadonlyMap<string, TerraformValue>,
  providerEphemeralOperations: readonly ProviderEphemeralOperation[] = [],
  appliedEphemerals: ReadonlyMap<string, TerraformValue> = new Map(),
): Map<string, TerraformValue> {
  const decoded = decodeDynamicValue(readDynamic(encoded, 'Saved expression scope is invalid.'), { kind: 'dynamic' });
  if (decoded.state !== 'known' || decoded.type.kind !== 'object') {
    throw new Error('Saved expression scope is not a known object.');
  }
  const scope = new Map(decoded.value as ReadonlyMap<string, TerraformValue>);
  setModuleOutputsInScope(scope, moduleAddress, outputPlans, moduleGroups, outputsByAddress);
  for (const [address, value] of appliedResources) setResourceInScope(scope, address, value, moduleAddress);
  for (const [address, value] of appliedData) setDataInScope(scope, address, value, moduleAddress);
  setEphemeralValuesInScope(scope, moduleAddress, providerEphemeralOperations, appliedEphemerals);
  withProviderFunctionModule(moduleAddress,
    () => setModuleRuntimeValuesInScope(scope, moduleAddress, outputPlans, rootOutputPlan, variablesByAddress));
  return scope;
}

function setEphemeralValuesInScope(
  scope: Map<string, TerraformValue>,
  moduleAddress: string | undefined,
  operations: readonly ProviderEphemeralOperation[],
  applied: ReadonlyMap<string, TerraformValue>,
): void {
  const current = scope.get('ephemeral');
  const byType = new Map<string, Map<string, TerraformValue>>();
  if (current?.state === 'known' && (current.type.kind === 'object' || current.type.kind === 'map')) {
    for (const [type, value] of current.value as ReadonlyMap<string, TerraformValue>) {
      if (value.state === 'known' && (value.type.kind === 'object' || value.type.kind === 'map')) {
        byType.set(type, new Map(value.value as ReadonlyMap<string, TerraformValue>));
      }
    }
  }
  const groups = new Map<string, ProviderEphemeralOperation[]>();
  for (const operation of operations) {
    if (operation.module_address !== moduleAddress) continue;
    const key = `${operation.type_name}.${operation.ephemeral_name}`;
    const group = groups.get(key) ?? [];
    group.push(operation);
    groups.set(key, group);
  }
  for (const [key, group] of groups) {
    const separator = key.indexOf('.');
    const type = key.slice(0, separator);
    const name = key.slice(separator + 1);
    const entries = group.flatMap((operation) => {
      const value = applied.get(providerEphemeralAddress(operation));
      return value ? [{ operation, value }] : [];
    });
    const eachMode = group[0]!.each_mode;
    let value: TerraformValue;
    if (eachMode === 'list') {
      const indexes = group.flatMap((operation) => operation.instance_key?.kind === 'number' ? [operation.instance_key.value] : []);
      const values = Array.from({ length: Math.max(-1, ...indexes) + 1 }, () => withEphemeral(unknownValue(dynamicType), true));
      for (const entry of entries) {
        if (entry.operation.instance_key?.kind === 'number') values[entry.operation.instance_key.value] = entry.value;
      }
      value = tupleValue(values);
    } else if (eachMode === 'map') {
      const values = new Map<string, TerraformValue>();
      for (const operation of group) {
        if (operation.instance_key?.kind === 'string') values.set(operation.instance_key.value, withEphemeral(unknownValue(dynamicType), true));
      }
      for (const entry of entries) {
        if (entry.operation.instance_key?.kind === 'string') values.set(entry.operation.instance_key.value, entry.value);
      }
      value = objectValue(values);
    } else {
      value = entries[0]?.value ?? withEphemeral(unknownValue(dynamicType), true);
    }
    const resources = byType.get(type) ?? new Map<string, TerraformValue>();
    resources.set(name, value);
    byType.set(type, resources);
  }
  scope.set('ephemeral', objectValue(new Map([...byType].map(([type, values]) => [type, objectValue(values)]))));
}

function restoreProviderOperationScope(
  operation: ProviderChangeOperation,
  appliedResources: ReadonlyMap<string, TerraformValue | null>,
  appliedData: ReadonlyMap<string, TerraformValue>,
  outputPlans: readonly ProviderModuleOutputPlan[],
  moduleGroups: readonly ProviderModuleGroupPlan[],
  rootOutputPlan: ExecutionPlan['provider_outputs'],
  outputsByAddress: ReadonlyMap<string, TerraformValue>,
  variablesByAddress: ReadonlyMap<string, TerraformValue>,
  providerEphemeralOperations: readonly ProviderEphemeralOperation[],
  appliedEphemerals: ReadonlyMap<string, TerraformValue>,
): ProviderChangeOperation {
  if (!operation.resource_scope) return operation;
  const scope = restoreExecutionScope(
    operation.resource_scope,
    operation.module_address,
    appliedResources,
    appliedData,
    outputPlans,
    moduleGroups,
    rootOutputPlan,
    outputsByAddress,
    variablesByAddress,
    providerEphemeralOperations,
    appliedEphemerals,
  );
  return { ...operation, resource_scope: encodeRuntimeScope(scope) };
}

function encodeRuntimeScope(scope: ReadonlyMap<string, TerraformValue>): string {
  return Buffer.from(encodeDynamicValue(objectValue(new Map(scope)), { kind: 'dynamic' }).msgpack ?? []).toString('base64');
}

async function finalizeProviderOperation(
  operation: ProviderChangeOperation,
  runtime: ApplyRuntime,
  appliedValues: ReadonlyMap<string, TerraformValue | null>,
  appliedData: ReadonlyMap<string, TerraformValue>,
  moduleOutputPlans: readonly ProviderModuleOutputPlan[],
  moduleGroupPlans: readonly ProviderModuleGroupPlan[],
  rootOutputPlan: ExecutionPlan['provider_outputs'],
  appliedModuleOutputs: ReadonlyMap<string, TerraformValue>,
  appliedModuleVariables: ReadonlyMap<string, TerraformValue>,
  providerEphemeralOperations: readonly ProviderEphemeralOperation[],
  appliedEphemerals: ReadonlyMap<string, TerraformValue>,
): Promise<ProviderChangeOperation> {
  if (!operation.resource_block || !operation.resource_scope) return operation;
  const schema = runtime.schema.resources.get(operation.type_name);
  if (!schema) throw new Error(`Provider schema for ${operation.type_name} is unavailable.`);
  const scope = restoreExecutionScope(
    operation.resource_scope,
    operation.module_address,
    appliedValues,
    appliedData,
    moduleOutputPlans,
    moduleGroupPlans,
    rootOutputPlan,
    appliedModuleOutputs,
    appliedModuleVariables,
    providerEphemeralOperations,
    appliedEphemerals,
  );
  const evaluationScope = Object.fromEntries(scope);
  const originalConfig = evaluateProviderBlock(operation.resource_block, schema, evaluationScope, { role: 'resource' });
  if (containsUnknownValue(originalConfig)) {
    throw new Error(`Resource ${operation.type_name}.${operation.resource_name} still has unknown configuration values during apply.`);
  }
  const priorWire = readDynamic(operation.prior_state, `Saved prior state for ${operation.type_name}.${operation.resource_name} is invalid.`);
  const prior = decodeDynamicValue(priorWire, schema.valueType);
  const ignorePrior = operation.prior_tainted ? nullValue() : prior;
  let config = applyIgnoreChanges(operation.resource_block, ignorePrior, originalConfig, schema);
  let proposed = stripWriteOnlyValues(proposeProviderState(schema, prior, config), schema);
  if (operation.test_mock) {
    if (operation.action === 'replace') {
      config = originalConfig;
      proposed = stripWriteOnlyValues(proposeProviderState(schema, nullValue(), originalConfig), schema);
    }
    const initialPlanned = decodeDynamicValue(readDynamic(operation.planned_state, 'Saved initial planned state is invalid.'), schema.valueType);
    const finalPlanned = operation.test_mock.overrideDuring === 'plan'
      ? initialPlanned
      : applyProviderMockValues(proposed, schema, operation.test_mock.defaults, true);
    assertNoWriteOnlyValues(finalPlanned, schema, `${operation.type_name}.${operation.resource_name}`);
    assertFinalPlanConsistency(initialPlanned, finalPlanned, `${operation.type_name}.${operation.resource_name}`);
    return {
      ...operation,
      resource_scope: encodeRuntimeScope(scope),
      resource_config: Buffer.from(encodeDynamicValue(config, schema.valueType).msgpack ?? []).toString('base64'),
      planned_state: Buffer.from(encodeDynamicValue(finalPlanned, schema.valueType).msgpack ?? []).toString('base64'),
      planned_private: '',
    };
  }
  let configWire = encodeDynamicValue(config, schema.valueType);
  const validation = await validateProviderResourceConfiguration(runtime.connection, operation.type_name, encodeDynamicValue(originalConfig, schema.valueType));
  throwProviderDiagnostics(validation.diagnostics, operation.source, `${operation.type_name}.${operation.resource_name}`);
  const request: Record<string, unknown> = {
    type_name: operation.type_name,
    prior_state: priorWire,
    proposed_new_state: encodeDynamicValue(proposed, schema.valueType),
    config: configWire,
    prior_private: Buffer.from(operation.prior_private, 'base64'),
    ...(operation.prior_identity ? { prior_identity: { identity_data: { msgpack: Buffer.from(operation.prior_identity, 'base64') } } } : {}),
    client_capabilities: { write_only_attributes_allowed: true },
  };
  if (operation.protocol_version === 6) request.planned_private = Buffer.from(operation.planned_private, 'base64');
  const response = await runtime.connection.call('planResourceChange', request);
  throwProviderDiagnostics(response.diagnostics, operation.source, `${operation.type_name}.${operation.resource_name}`);
  if (hasDeferredResult(response.deferred)) {
    throw new Error(`Provider ${operation.source} deferred planning ${operation.type_name}.${operation.resource_name} during apply.`);
  }
  let plannedWire: ProtocolDynamicValue = dynamicMessage(response.planned_state, `Provider returned no final planned state for ${operation.type_name}.${operation.resource_name}.`);
  let plannedPrivate = bytes(response.planned_private);
  const identitySchema = runtime.schema.resourceIdentities.get(operation.type_name);
  let plannedIdentity = readIdentityEnvelope(response.planned_identity, identitySchema, providerResourceAddress(operation), true);
  let plannedValue = decodeDynamicValue(plannedWire, schema.valueType);
  if (response.legacy_type_system === true) {
    plannedValue = applyIgnoreChanges(operation.resource_block, ignorePrior, plannedValue, schema, true);
    plannedWire = encodeDynamicValue(plannedValue, schema.valueType);
  }
  const requiresReplace = requiredReplacements(response.requires_replace, prior, plannedValue, schema).length > 0;
  if (requiresReplace && operation.action !== 'replace') {
    throw new Error(`Provider ${operation.source} requires replacing ${operation.type_name}.${operation.resource_name} during apply planning, but the saved plan did not include replacement.`);
  }
  // A planned replacement still applies when an unknown resolves to the prior value.
  if (operation.action === 'replace') {
    config = originalConfig;
    configWire = encodeDynamicValue(config, schema.valueType);
    proposed = stripWriteOnlyValues(proposeProviderState(schema, nullValue(), originalConfig), schema);
    const creation = await runtime.connection.call('planResourceChange', {
      type_name: operation.type_name,
      prior_state: encodeDynamicValue(nullValue(), schema.valueType),
      proposed_new_state: encodeDynamicValue(proposed, schema.valueType),
      config: configWire,
      prior_private: plannedPrivate,
      ...(plannedIdentity && identitySchema ? { prior_identity: identityEnvelope(plannedIdentity, identitySchema) } : {}),
      client_capabilities: { write_only_attributes_allowed: true },
    });
    throwProviderDiagnostics(creation.diagnostics, operation.source, `${operation.type_name}.${operation.resource_name}`);
    if (hasDeferredResult(creation.deferred)) throw new Error(`Provider ${operation.source} deferred replacement planning during apply.`);
    plannedWire = dynamicMessage(creation.planned_state, 'Provider returned no final replacement state.');
    plannedPrivate = bytes(creation.planned_private);
    plannedIdentity = readIdentityEnvelope(creation.planned_identity, identitySchema, providerResourceAddress(operation), true);
  }
  const finalPlanned = markSchemaSensitive(decodeDynamicValue(plannedWire, schema.valueType), schema);
  assertNoWriteOnlyValues(finalPlanned, schema, `${operation.type_name}.${operation.resource_name}`);
  const initialPlanned = decodeDynamicValue(readDynamic(operation.planned_state, 'Saved initial planned state is invalid.'), schema.valueType);
  assertFinalPlanConsistency(initialPlanned, finalPlanned, `${operation.type_name}.${operation.resource_name}`);
  if (operation.planned_identity && identitySchema) {
    const initialIdentity = decodeDynamicValue({ msgpack: Buffer.from(operation.planned_identity, 'base64') }, identitySchema.valueType);
    if (!plannedIdentity || !matchesPlannedValue(initialIdentity, plannedIdentity)) {
      throw new Error(`Provider returned an inconsistent planned identity for ${providerResourceAddress(operation)}.`);
    }
  }
  return {
    ...operation,
    resource_scope: encodeRuntimeScope(scope),
    resource_config: Buffer.from(configWire.msgpack ?? []).toString('base64'),
    planned_state: Buffer.from(plannedWire.msgpack ?? []).toString('base64'),
    planned_private: plannedPrivate.toString('base64'),
    ...(plannedIdentity && identitySchema ? { planned_identity: identityBytes(plannedIdentity, identitySchema) } : {}),
  };
}

async function applyProviderDataOperation(
  operation: ProviderDataOperation,
  runtime: ApplyRuntime,
  appliedResources: ReadonlyMap<string, TerraformValue | null>,
  appliedData: ReadonlyMap<string, TerraformValue>,
  moduleOutputPlans: readonly ProviderModuleOutputPlan[],
  moduleGroupPlans: readonly ProviderModuleGroupPlan[],
  rootOutputPlan: ExecutionPlan['provider_outputs'],
  appliedModuleOutputs: ReadonlyMap<string, TerraformValue>,
  appliedModuleVariables: ReadonlyMap<string, TerraformValue>,
  providerEphemeralOperations: readonly ProviderEphemeralOperation[],
  appliedEphemerals: ReadonlyMap<string, TerraformValue>,
): Promise<TerraformValue> {
  const schema = runtime.schema.dataSources.get(operation.type_name);
  if (!schema) throw new Error(`Provider schema for data source ${operation.type_name} is unavailable.`);
  const scope = restoreExecutionScope(
    operation.data_scope,
    operation.module_address,
    appliedResources,
    appliedData,
    moduleOutputPlans,
    moduleGroupPlans,
    rootOutputPlan,
    appliedModuleOutputs,
    appliedModuleVariables,
    providerEphemeralOperations,
    appliedEphemerals,
  );
  const config = evaluateProviderBlock(operation.data_block, schema, Object.fromEntries(scope), { role: 'data' });
  if (containsUnknownValue(config)) throw new Error(`Data source ${operation.type_name}.${operation.data_name} still has unknown configuration during apply.`);
  if (operation.test_mock) {
    const value = applyProviderMockValues(config, schema, operation.test_mock.defaults, true);
    assertWhollyKnown(value, `data.${operation.type_name}.${operation.data_name}`);
    return value;
  }
  const configWire = encodeDynamicValue(config, schema.valueType);
  const validation = await validateProviderDataConfiguration(runtime.connection, operation.type_name, configWire);
  throwProviderDiagnostics(validation.diagnostics, operation.source, `data.${operation.type_name}.${operation.data_name}`);
  const response = await runtime.connection.call('readDataSource', {
    type_name: operation.type_name,
    config: configWire,
  });
  throwProviderDiagnostics(response.diagnostics, operation.source, `data.${operation.type_name}.${operation.data_name}`);
  if (hasDeferredResult(response.deferred)) {
    throw new Error(`Provider ${operation.source} deferred data source data.${operation.type_name}.${operation.data_name} during apply.`);
  }
  const wire = dynamicMessage(response.state, `Provider returned no state for data.${operation.type_name}.${operation.data_name}.`);
  const value = markSchemaSensitive(decodeDynamicValue(wire, schema.valueType), schema);
  assertWhollyKnown(value, `data.${operation.type_name}.${operation.data_name}`);
  if (value.state !== 'known') throw new Error(`Provider returned no known value for data.${operation.type_name}.${operation.data_name}.`);
  return value;
}

function refreshProviderModuleRuntime(
  inputPlans: readonly ProviderModuleInputPlan[],
  outputPlans: readonly ProviderModuleOutputPlan[],
  moduleGroups: readonly ProviderModuleGroupPlan[],
  rootOutputPlan: ExecutionPlan['provider_outputs'],
  appliedResources: ReadonlyMap<string, TerraformValue | null>,
  appliedData: ReadonlyMap<string, TerraformValue>,
  outputsByAddress: Map<string, TerraformValue>,
  variablesByAddress: Map<string, TerraformValue>,
  providerEphemeralOperations: readonly ProviderEphemeralOperation[],
  appliedEphemerals: ReadonlyMap<string, TerraformValue>,
  onValidation?: (address: string) => void,
): void {
  const passes = Math.max(1, inputPlans.length + 1);
  for (let pass = 0; pass < passes; pass += 1) {
    refreshProviderModuleInputs(
      inputPlans,
      outputPlans,
      moduleGroups,
      rootOutputPlan,
      appliedResources,
      appliedData,
      outputsByAddress,
      variablesByAddress,
      providerEphemeralOperations,
      appliedEphemerals,
      onValidation,
    );
    refreshProviderModuleOutputs(
      outputPlans,
      moduleGroups,
      appliedResources,
      appliedData,
      outputsByAddress,
      variablesByAddress,
      providerEphemeralOperations,
      appliedEphemerals,
    );
  }
}

function refreshProviderModuleInputs(
  plans: readonly ProviderModuleInputPlan[],
  outputPlans: readonly ProviderModuleOutputPlan[],
  moduleGroups: readonly ProviderModuleGroupPlan[],
  rootOutputPlan: ExecutionPlan['provider_outputs'],
  appliedResources: ReadonlyMap<string, TerraformValue | null>,
  appliedData: ReadonlyMap<string, TerraformValue>,
  outputsByAddress: ReadonlyMap<string, TerraformValue>,
  variablesByAddress: Map<string, TerraformValue>,
  providerEphemeralOperations: readonly ProviderEphemeralOperation[],
  appliedEphemerals: ReadonlyMap<string, TerraformValue>,
  onValidation?: (address: string) => void,
): void {
  const ordered = [...plans].sort((left, right) => moduleDepth(left.module_address) - moduleDepth(right.module_address));
  for (const plan of ordered) {
    withProviderFunctionModule(plan.parent_module_address, () => {
      const parentScopePlan = plan.parent_module_address
        ? outputPlans.find((candidate) => candidate.module_address === plan.parent_module_address)
        : undefined;
      const parentScopeSource = parentScopePlan?.scope ?? rootOutputPlan?.scope;
      if (!parentScopeSource) throw new Error(`Parent scope for ${plan.module_address} is unavailable in the saved plan.`);
      const decodedScope = decodeDynamicValue(readDynamic(parentScopeSource, `Saved parent scope for ${plan.module_address} is invalid.`), { kind: 'dynamic' });
      if (decodedScope.state !== 'known' || decodedScope.type.kind !== 'object') {
        throw new Error(`Saved parent scope for ${plan.module_address} is not a known object.`);
      }
      const scope = new Map(decodedScope.value as ReadonlyMap<string, TerraformValue>);
      setModuleOutputsInScope(scope, plan.parent_module_address, outputPlans, moduleGroups, outputsByAddress);
      setEphemeralValuesInScope(scope, plan.parent_module_address, providerEphemeralOperations, appliedEphemerals);
      if (!outputPlans.find((output) => output.module_address === plan.module_address)?.destroy_scope) {
        for (const [address, value] of appliedResources) setResourceInScope(scope, address, value, plan.parent_module_address);
        for (const [address, value] of appliedData) setDataInScope(scope, address, value, plan.parent_module_address);
      }
      setModuleRuntimeValuesInScope(
        scope,
        plan.parent_module_address,
        outputPlans,
        rootOutputPlan,
        variablesByAddress,
      );
      const parentScope = Object.fromEntries(scope);
      const expanded = expandBlockInstances(plan.call_block, parentScope);
      const instance = plan.instance_key
        ? expanded.find((entry) => instanceKeysEqual(entry.key, plan.instance_key))
        : expanded[0];
      if (!instance) throw new Error(`Module instance keys for ${plan.module_name} changed after the saved plan was created.`);
      const inputs = evaluateProviderModuleInputs(plan.call_block, instance.scope);
      const variables = collectVariables(plan.variable_blocks, inputs, false, new Set(inputs.keys()), plan.module_address, onValidation);
      variablesByAddress.set(plan.module_address, objectValue(variables));
    });
  }
}

function evaluateProviderModuleInputs(block: Block, scope: Readonly<Record<string, TerraformValue>>): Map<string, TerraformValue> {
  const ignored = new Set(['source', 'version', 'providers', 'count', 'for_each', 'depends_on']);
  const inputs = new Map<string, TerraformValue>();
  for (const item of block.body.items) {
    if (item.kind !== 'attribute' || ignored.has(item.name)) continue;
    if (inputs.has(item.name)) throw new Error(`Module input ${JSON.stringify(item.name)} is specified more than once.`);
    inputs.set(item.name, evaluateExpression(item.value, { scope }));
  }
  return inputs;
}

function refreshProviderModuleOutputs(
  plans: readonly ProviderModuleOutputPlan[],
  moduleGroups: readonly ProviderModuleGroupPlan[],
  appliedResources: ReadonlyMap<string, TerraformValue | null>,
  appliedData: ReadonlyMap<string, TerraformValue>,
  outputsByAddress: Map<string, TerraformValue>,
  variablesByAddress: ReadonlyMap<string, TerraformValue>,
  providerEphemeralOperations: readonly ProviderEphemeralOperation[],
  appliedEphemerals: ReadonlyMap<string, TerraformValue>,
  evaluation: 'plan' | 'apply' = 'plan',
  onCondition?: (address: string) => void,
): void {
  const ordered = [...plans].sort((left, right) => moduleDepth(left.module_address) - moduleDepth(right.module_address));
  for (const plan of ordered) {
    if (plan.test_override) {
      const value = decodeDynamicValue(readDynamic(plan.test_override, `Saved override for ${plan.module_address} is invalid.`), { kind: 'dynamic' });
      if (value.state !== 'known' || value.type.kind !== 'object') throw new Error(`Saved override for ${plan.module_address} is invalid.`);
      outputsByAddress.set(plan.module_address, value);
      continue;
    }
    withProviderFunctionModule(plan.module_address, () => {
      const decodedScope = decodeDynamicValue(readDynamic(plan.scope, `Saved output scope for ${plan.module_address} is invalid.`), { kind: 'dynamic' });
      if (decodedScope.state !== 'known' || decodedScope.type.kind !== 'object') {
        throw new Error(`Saved output scope for ${plan.module_address} is not a known object.`);
      }
      const scope = restoreConditionScope(new Map(decodedScope.value as ReadonlyMap<string, TerraformValue>), plan.condition_scope_paths);
      setModuleOutputsInScope(scope, plan.module_address, plans, moduleGroups, outputsByAddress);
      setEphemeralValuesInScope(scope, plan.module_address, providerEphemeralOperations, appliedEphemerals);
      if (!plan.destroy_scope) {
        for (const [address, value] of appliedResources) setResourceInScope(scope, address, value, plan.module_address);
        for (const [address, value] of appliedData) setDataInScope(scope, address, value, plan.module_address);
      }
      const variables = variablesByAddress.get(plan.module_address);
      if (variables) scope.set('var', variables);
      setLocalsInScope(scope, plan.local_blocks ?? []);
      const values = new Map<string, TerraformValue>();
      if (plan.destroy_scope) {
        for (const block of plan.blocks) {
          const name = block.labels[0];
          if (!name) continue;
          try {
            const output = evaluateOutputs([block], Object.fromEntries(scope), true, evaluation, undefined, plan.module_address, onCondition).get(name);
            values.set(name, output?.value ?? unknownValue(dynamicType));
          } catch {
            values.set(name, unknownValue(dynamicType));
          }
        }
      } else {
        const evaluated = evaluateOutputs(plan.blocks, Object.fromEntries(scope), true, evaluation, undefined, plan.module_address, onCondition);
        for (const [name, output] of evaluated) values.set(name, output.value);
      }
      for (const name of plan.unselected_output_names ?? []) values.set(name, unknownValue(dynamicType));
      outputsByAddress.set(plan.module_address, objectValue(values));
    });
  }
}

function setModuleRuntimeValuesInScope(
  scope: Map<string, TerraformValue>,
  moduleAddress: string | undefined,
  outputPlans: readonly ProviderModuleOutputPlan[],
  rootOutputPlan: ExecutionPlan['provider_outputs'],
  variablesByAddress: ReadonlyMap<string, TerraformValue>,
): void {
  const variables = moduleAddress ? variablesByAddress.get(moduleAddress) : variablesByAddress.get('');
  if (variables) scope.set('var', variables);
  const outputPlan = moduleAddress
    ? outputPlans.find((plan) => plan.module_address === moduleAddress)
    : undefined;
  setLocalsInScope(scope, outputPlan?.local_blocks ?? rootOutputPlan?.local_blocks ?? []);
}

function setLocalsInScope(scope: Map<string, TerraformValue>, blocks: readonly Block[]): void {
  const locals = resolveLocals(collectLocals(blocks), Object.fromEntries(scope), true);
  scope.set('local', objectValue(locals));
}

function setModuleOutputsInScope(
  scope: Map<string, TerraformValue>,
  parentModuleAddress: string | undefined,
  plans: readonly ProviderModuleOutputPlan[],
  groups: readonly ProviderModuleGroupPlan[],
  outputsByAddress: ReadonlyMap<string, TerraformValue>,
): void {
  const current = scope.get('module');
  const modules = new Map<string, TerraformValue>();
  if (current?.state === 'known' && (current.type.kind === 'object' || current.type.kind === 'map')) {
    for (const [name, value] of current.value as ReadonlyMap<string, TerraformValue>) modules.set(name, value);
  }
  const groupedNames = new Set<string>();
  for (const group of groups) {
    if (group.parent_module_address !== parentModuleAddress) continue;
    groupedNames.add(group.module_name);
    const previous = modules.get(group.module_name);
    const previousValues = previous?.state === 'known' && (previous.type.kind === 'object' || previous.type.kind === 'map')
      ? previous.value as ReadonlyMap<string, TerraformValue> : undefined;
    const previousList = previous?.state === 'known' && (previous.type.kind === 'tuple' || previous.type.kind === 'list')
      ? previous.value as readonly TerraformValue[] : undefined;
    const instances = group.instance_keys.map((key) => {
      const plan = plans.find((candidate) => candidate.parent_module_address === parentModuleAddress
        && candidate.module_name === group.module_name && candidate.each_mode === group.each_mode
        && candidate.instance_key && instanceKeysEqual(candidate.instance_key, key));
      const output = (plan ? outputsByAddress.get(plan.module_address) : undefined)
        ?? (key.kind === 'string' ? previousValues?.get(key.value) : previousList?.[key.value]);
      return output ? { key, value: output } : undefined;
    });
    if (instances.some((instance) => !instance)) continue;
    const completeInstances = instances.flatMap((instance) => instance ? [instance] : []);
    if (group.each_mode === 'list') {
      const values = completeInstances.map((instance) => instance.value);
      modules.set(group.module_name, previous?.type.kind === 'list'
        ? { ...listValue(values), type: previous.type } : tupleValue(values));
    } else {
      const values = new Map(completeInstances.flatMap((instance) => instance.key.kind === 'string'
        ? [[instance.key.value, instance.value] as const] : []));
      modules.set(group.module_name, previous?.type.kind === 'map'
        ? { ...mapValue(values), type: previous.type } : objectValue(values));
    }
  }
  for (const plan of plans) {
    if (plan.parent_module_address !== parentModuleAddress || groupedNames.has(plan.module_name)) continue;
    const output = outputsByAddress.get(plan.module_address);
    if (output) modules.set(plan.module_name, output);
  }
  scope.set('module', objectValue(modules));
}

function moduleDepth(address: string): number {
  return terraformModuleDepth(address);
}

function instanceKeysEqual(left: InstanceKey | undefined, right: InstanceKey | undefined): boolean {
  return left?.kind === right?.kind && left?.value === right?.value;
}

function orderApplySteps(
  resources: readonly ProviderChangeOperation[],
  dataSources: readonly ProviderDataOperation[],
  terraformData: readonly TerraformDataOperation[] = [],
  ephemeral: readonly ProviderEphemeralOperation[] = [],
  conditions: readonly ConditionOnlyOperation[] = [],
): ApplyStep[] {
  const steps = [
    ...resources.map((operation) => ({ kind: 'resource' as const, operation, address: providerResourceAddress(operation), dependencies: operation.dependencies })),
    ...dataSources.map((operation) => ({ kind: 'data' as const, operation, address: providerDataAddress(operation), dependencies: operation.dependencies })),
    ...terraformData.map((operation) => ({ kind: 'terraform_data' as const, operation, address: terraformDataAddress(operation), dependencies: operation.dependencies })),
    ...ephemeral.map((operation) => ({ kind: 'ephemeral' as const, operation, address: providerEphemeralAddress(operation), dependencies: operation.dependencies })),
    ...conditions.map((operation) => ({ kind: 'condition' as const, operation, address: operation.address, dependencies: operation.dependencies })),
  ];
  const pending = new Map(steps.map((step, index) => [step.address, { step, index }]));
  const ordered: typeof steps = [];
  while (pending.size > 0) {
    const ready = [...pending].filter(([, candidate]) => candidate.step.dependencies.every((dependency) => !pending.has(dependency)))
      .sort((left, right) => left[1].index - right[1].index);
    if (ready.length === 0) throw new Error(`Resource and data source dependency cycle includes ${JSON.stringify(pending.keys().next().value)}.`);
    for (const [address, candidate] of ready) {
      pending.delete(address);
      ordered.push(candidate.step);
    }
  }
  return ordered;
}

type ApplyStep =
  | { readonly kind: 'resource'; readonly operation: ProviderChangeOperation; readonly address: string; readonly dependencies: readonly string[] }
  | { readonly kind: 'data'; readonly operation: ProviderDataOperation; readonly address: string; readonly dependencies: readonly string[] }
  | { readonly kind: 'terraform_data'; readonly operation: TerraformDataOperation; readonly address: string; readonly dependencies: readonly string[] }
  | { readonly kind: 'ephemeral'; readonly operation: ProviderEphemeralOperation; readonly address: string; readonly dependencies: readonly string[] }
  | { readonly kind: 'condition'; readonly operation: ConditionOnlyOperation; readonly address: string; readonly dependencies: readonly string[] };

function orderDeleteApplySteps(
  resources: readonly ProviderChangeOperation[],
  terraformData: readonly TerraformDataOperation[],
): ApplyStep[] {
  const steps: ApplyStep[] = [
    ...resources.map((operation) => ({ kind: 'resource' as const, operation,
      address: deleteStepAddress(providerResourceAddress(operation), operation.deposed_key), dependencies: operation.dependencies })),
    ...terraformData.map((operation) => ({ kind: 'terraform_data' as const, operation,
      address: deleteStepAddress(terraformDataAddress(operation), operation.deposed_key), dependencies: operation.dependencies })),
  ];
  const pending = new Map(steps.map((step, index) => [step.address, { step, index }]));
  const ordered: ApplyStep[] = [];
  while (pending.size > 0) {
    const ready = [...pending].filter(([address, candidate]) => ![...pending.values()].some(({ step }) =>
      step.address !== address && deleteStepLogicalAddress(step) !== deleteStepLogicalAddress(candidate.step)
      && step.dependencies.some((dependency) => dependencyMatchesAddress(dependency, deleteStepLogicalAddress(candidate.step)))))
      .sort((left, right) => left[1].index - right[1].index);
    if (ready.length === 0) throw new Error(`Resource dependency cycle includes ${JSON.stringify(pending.keys().next().value)}.`);
    for (const [address, candidate] of ready) {
      pending.delete(address);
      ordered.push(candidate.step);
    }
  }
  return ordered;
}

function deleteStepAddress(address: string, deposedKey?: string): string {
  return deposedKey ? `${address} (deposed ${deposedKey})` : address;
}

function deleteStepLogicalAddress(step: ApplyStep): string {
  if (step.kind === 'resource') return providerResourceAddress(step.operation);
  if (step.kind === 'terraform_data') return terraformDataAddress(step.operation);
  return step.address;
}

function assertFinalPlanConsistency(initial: TerraformValue, final: TerraformValue, address: string, path = address): void {
  if (initial.state === 'unknown') {
    if (initial.type.kind !== 'dynamic' && initial.type.kind !== final.type.kind) {
      throw new Error(`Provider ${address} returned a value of the wrong type at ${path}.`);
    }
    return;
  }
  if (initial.state !== final.state || initial.type.kind !== final.type.kind) {
    throw new Error(`Provider ${address} changed a known planned value at ${path} during apply planning.`);
  }
  if (initial.state === 'null') return;
  if (initial.type.kind === 'object' || initial.type.kind === 'map') {
    if (final.type.kind !== 'object' && final.type.kind !== 'map') {
      throw new Error(`Provider ${address} changed a known planned value at ${path} during apply planning.`);
    }
    const initialValues = initial.value as ReadonlyMap<string, TerraformValue>;
    const finalValues = final.value as ReadonlyMap<string, TerraformValue>;
    if (initialValues.size !== finalValues.size) throw new Error(`Provider ${address} changed known planned attributes at ${path} during apply planning.`);
    for (const [name, value] of initialValues) {
      const finalValue = finalValues.get(name);
      if (!finalValue) throw new Error(`Provider ${address} removed the planned attribute ${path}.${name} during apply planning.`);
      assertFinalPlanConsistency(value, finalValue, address, `${path}.${name}`);
    }
    return;
  }
  if (initial.type.kind === 'tuple' || initial.type.kind === 'list') {
    if (final.type.kind !== 'tuple' && final.type.kind !== 'list') {
      throw new Error(`Provider ${address} changed a known planned collection at ${path} during apply planning.`);
    }
    const initialValues = initial.value as readonly TerraformValue[];
    const finalValues = final.value as readonly TerraformValue[];
    if (initialValues.length !== finalValues.length) throw new Error(`Provider ${address} changed the planned collection length at ${path} during apply planning.`);
    for (const [index, value] of initialValues.entries()) {
      assertFinalPlanConsistency(value, finalValues[index]!, address, `${path}[${index}]`);
    }
    return;
  }
  if (initial.type.kind === 'set') {
    if (!matchesPlannedValue(initial, final)) {
      throw new Error(`Provider ${address} changed a known planned set at ${path} during apply planning.`);
    }
    return;
  }
  if (!terraformValuesEqual(initial, final)) {
    throw new Error(`Provider ${address} changed a known planned value at ${path} during apply planning.`);
  }
}

function assertWhollyKnown(value: TerraformValue, path: string): void {
  if (value.state === 'unknown') throw new Error(`Provider returned unknown value at ${path} after apply.`);
  if (value.state !== 'known') return;
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    for (const [name, child] of value.value as ReadonlyMap<string, TerraformValue>) assertWhollyKnown(child, `${path}.${name}`);
  } else if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    for (const [index, child] of (value.value as readonly TerraformValue[]).entries()) assertWhollyKnown(child, `${path}[${index}]`);
  }
}

export function updateProviderResourceState(
  state: StateFileV4,
  operation: ProviderChangeOperation,
  value: TerraformValue | null,
  privateState: Buffer,
  schema: ProviderBlockSchema,
  identity?: ProviderImportedIdentity,
  incrementSerial = true,
): string {
  const range = state.document.range;
  const resourcesValue = property(state.document, 'resources');
  if (!resourcesValue || resourcesValue.kind !== 'array') throw new Error('State resources must be an array.');
  const isTarget = (entry: JsonValue): boolean => {
    if (entry.kind !== 'object') return false;
    const mode = property(entry, 'mode');
    const type = property(entry, 'type');
    const name = property(entry, 'name');
    const module = property(entry, 'module');
    const moduleMatches = operation.module_address === undefined
      ? module === undefined
      : module?.kind === 'string' && module.value === operation.module_address;
    return mode?.kind === 'string' && mode.value === 'managed'
      && moduleMatches
      && type?.kind === 'string' && type.value === operation.type_name
      && name?.kind === 'string' && name.value === operation.resource_name;
  };
  const existing = resourcesValue.items.find(isTarget);
  let nextResources = [...resourcesValue.items].filter((entry) => !isTarget(entry));

  const nextInstances = stateResourceInstances(existing).filter((instance) => !stateInstanceMatches(instance, operation.instance_key));
  if (value && value.state !== 'null') {
    if (value.state === 'unknown') throw new Error(`Provider returned unknown state for ${operation.type_name}.${operation.resource_name}.`);
    const attributes = toJsonText(value);
    const sensitive = serializedSensitiveAttributePaths(markProviderSensitiveValues(value, schema));
    const privateProperty = privateState.length > 0 ? `,"private":${JSON.stringify(privateState.toString('base64'))}` : '';
    const stateDependencies = stateDependencyAddresses(operation.dependencies);
    const dependencies = stateDependencies.length > 0 ? `,"dependencies":${JSON.stringify(stateDependencies)}` : '';
    const identityProperties = identity
      ? `,"identity_schema_version":${identity.schema.version},"identity":${toJsonText(identity.value)}`
      : '';
    const instanceText = `{"schema_version":${operation.schema_version}${operation.create_before_destroy ? ',"create_before_destroy":true' : ''},"attributes":${attributes},"sensitive_attributes":${sensitive}${privateProperty}${dependencies}${identityProperties}}`;
    nextInstances.push(addIndexKey(parseValue(instanceText, range), operation.instance_key, range));
  }
  if (nextInstances.length > 0) {
    const provider = providerAddress(operation);
    const eachMode = operation.each_mode ?? stateResourceEachMode(existing);
    const resourceText = existing?.kind === 'object'
      ? renderResourceWithInstances(existing, provider, nextInstances, eachMode, range)
      : `{${operation.module_address ? `"module":${JSON.stringify(operation.module_address)},` : ''}"mode":"managed","type":${JSON.stringify(operation.type_name)},"name":${JSON.stringify(operation.resource_name)},"provider":${JSON.stringify(provider)}${eachMode ? `,"each":${JSON.stringify(eachMode)}` : ''},"instances":[${nextInstances.map((instance) => renderJson(instance)).join(',')}]}`;
    nextResources.push(parseValue(resourceText, range));
  }

  const nextRoot = replaceProperty(state.document, 'resources', { kind: 'array', items: nextResources, range }, range);
  if (!incrementSerial) return renderJson(nextRoot);
  const withSerial = replaceProperty(nextRoot, 'serial', parseValue(`${state.serial + 1n}`, range), range);
  const withLineage = state.lineage
    ? withSerial
    : replaceProperty(withSerial, 'lineage', parseValue(JSON.stringify(randomUUID()), range), range);
  return renderJson(withLineage);
}

interface ProviderImportedIdentity {
  readonly schema: ProviderIdentitySchema;
  readonly value: TerraformValue;
}

function decodeImportedIdentity(
  envelope: unknown,
  schema: ProviderIdentitySchema | undefined,
  address: string,
): ProviderImportedIdentity | undefined {
  const data = identityEnvelopeData(envelope);
  if (!hasDynamicPayload(data)) return undefined;
  if (!schema) throw new Error(`Provider returned identity data for ${address} without defining its identity schema.`);
  const value = decodeDynamicValue(dynamicMessage(data, `Provider returned invalid identity data for ${address}.`), schema.valueType);
  if (value.state === 'unknown' || value.state === 'null') {
    throw new Error(`Provider returned incomplete identity data for ${address}.`);
  }
  assertWhollyKnown(value, `${address} identity`);
  return { schema, value };
}

function identityEnvelopeData(envelope: unknown): unknown {
  if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) return undefined;
  return (envelope as Record<string, unknown>).identity_data;
}

function hasDynamicPayload(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return bytes(record.msgpack).length > 0 || bytes(record.json).length > 0;
}

function assertNoWriteOnlyValues(value: TerraformValue, schema: ProviderBlockSchema, address: string): void {
  if (value.state !== 'known' || value.type.kind !== 'object') return;
  const values = value.value as ReadonlyMap<string, TerraformValue>;
  for (const [name, attribute] of schema.attributes) {
    const child = values.get(name);
    if (child) assertNoWriteOnlyAttribute(child, attribute, `${address}.${name}`);
  }
  for (const [name, block] of schema.nestedBlocks) {
    const child = values.get(name);
    if (child) assertNoWriteOnlyNestedBlock(child, block, `${address}.${name}`);
  }
}

function assertNoWriteOnlyAttribute(
  value: TerraformValue,
  attribute: import('../providers/schema-model.js').ProviderAttributeSchema,
  path: string,
): void {
  if (value.state === 'null') return;
  if (attribute.writeOnly) throw new Error(`Provider returned a value for write-only attribute ${path} in resource state.`);
  if (!attribute.nestedAttributes || value.state !== 'known') return;
  const visit = (child: TerraformValue, itemPath: string): void => {
    if (child.state !== 'known') return;
    if (child.type.kind === 'map' && attribute.nestedMode === 'map') {
      for (const [name, item] of child.value as ReadonlyMap<string, TerraformValue>) {
        visit(item, itemPath + '.' + name);
      }
    } else if (child.type.kind === 'object' || child.type.kind === 'map') {
      const values = child.value as ReadonlyMap<string, TerraformValue>;
      for (const [name, nestedAttribute] of attribute.nestedAttributes!) {
        const nestedValue = values.get(name);
        if (nestedValue) assertNoWriteOnlyAttribute(nestedValue, nestedAttribute, `${itemPath}.${name}`);
      }
    } else if (child.type.kind === 'list' || child.type.kind === 'set' || child.type.kind === 'tuple') {
      for (const [index, item] of (child.value as readonly TerraformValue[]).entries()) visit(item, `${itemPath}[${index}]`);
    }
  };
  visit(value, path);
}

function assertNoWriteOnlyNestedBlock(
  value: TerraformValue,
  block: import('../providers/schema-model.js').ProviderNestedBlockSchema,
  path: string,
): void {
  if (value.state !== 'known') return;
  if (block.mode === 'list' || block.mode === 'set') {
    if (value.type.kind !== 'list' && value.type.kind !== 'set' && value.type.kind !== 'tuple') return;
    for (const [index, item] of (value.value as readonly TerraformValue[]).entries()) {
      assertNoWriteOnlyValues(item, block.schema, `${path}[${index}]`);
    }
  } else if (block.mode === 'map') {
    if (value.type.kind !== 'map' && value.type.kind !== 'object') return;
    for (const [name, item] of value.value as ReadonlyMap<string, TerraformValue>) {
      assertNoWriteOnlyValues(item, block.schema, `${path}.${name}`);
    }
  } else {
    assertNoWriteOnlyValues(value, block.schema, path);
  }
}

function incrementStateSnapshot(state: StateFileV4): string {
  const range = state.document.range;
  const withSerial = replaceProperty(state.document, 'serial', parseValue(`${state.serial + 1n}`, range), range);
  const withLineage = state.lineage
    ? withSerial
    : replaceProperty(withSerial, 'lineage', parseValue(JSON.stringify(randomUUID()), range), range);
  return renderJson(withLineage);
}

export function updateProviderDataState(
  state: StateFileV4,
  operation: ProviderDataOperation,
  value: TerraformValue,
  schema: ProviderBlockSchema,
  incrementSerial = true,
): string {
  const range = state.document.range;
  const resourcesValue = property(state.document, 'resources');
  if (!resourcesValue || resourcesValue.kind !== 'array') throw new Error('State resources must be an array.');
  const isTarget = (entry: JsonValue): boolean => {
    if (entry.kind !== 'object') return false;
    const mode = property(entry, 'mode');
    const type = property(entry, 'type');
    const name = property(entry, 'name');
    const module = property(entry, 'module');
    const moduleMatches = operation.module_address === undefined
      ? module === undefined
      : module?.kind === 'string' && module.value === operation.module_address;
    return mode?.kind === 'string' && mode.value === 'data' && moduleMatches
      && type?.kind === 'string' && type.value === operation.type_name
      && name?.kind === 'string' && name.value === operation.data_name;
  };
  const existing = resourcesValue.items.find(isTarget);
  const nextResources = [...resourcesValue.items].filter((entry) => !isTarget(entry));
  const nextInstances = stateResourceInstances(existing).filter((instance) => !stateInstanceMatches(instance, operation.instance_key));
  if (value.state !== 'known') throw new Error(`Provider returned an incomplete value for data.${operation.type_name}.${operation.data_name}.`);
  const attributes = operation.builtin ? writeTerraformRemoteStateAttributes(value) : toJsonText(value);
  const sensitive = serializedSensitiveAttributePaths(markProviderSensitiveValues(value, schema));
  const stateDependencies = stateDependencyAddresses(operation.dependencies);
  const dependencies = stateDependencies.length > 0 ? `,"dependencies":${JSON.stringify(stateDependencies)}` : '';
  const instanceText = `{"schema_version":${operation.schema_version ?? schema.version}${operation.builtin ? ',"identity_schema_version":0' : ''},"attributes":${attributes},"sensitive_attributes":${sensitive}${dependencies}}`;
  nextInstances.push(addIndexKey(parseValue(instanceText, range), operation.instance_key, range));
  const provider = providerDataProviderAddress(operation);
  const eachMode = operation.each_mode ?? stateResourceEachMode(existing);
  const resourceText = existing?.kind === 'object'
    ? renderResourceWithInstances(existing, provider, nextInstances, eachMode, range)
    : `{${operation.module_address ? `"module":${JSON.stringify(operation.module_address)},` : ''}"mode":"data","type":${JSON.stringify(operation.type_name)},"name":${JSON.stringify(operation.data_name)},"provider":${JSON.stringify(provider)}${eachMode ? `,"each":${JSON.stringify(eachMode)}` : ''},"instances":[${nextInstances.map((instance) => renderJson(instance)).join(',')}]}`;
  nextResources.push(parseValue(resourceText, range));
  const nextRoot = replaceProperty(state.document, 'resources', { kind: 'array', items: nextResources, range }, range);
  if (!incrementSerial) return renderJson(nextRoot);
  const withSerial = replaceProperty(nextRoot, 'serial', parseValue(`${state.serial + 1n}`, range), range);
  const withLineage = state.lineage
    ? withSerial
    : replaceProperty(withSerial, 'lineage', parseValue(JSON.stringify(randomUUID()), range), range);
  return renderJson(withLineage);
}

export function removeProviderDataState(state: StateFileV4, operation: ProviderDataRemovalOperation, incrementSerial = true): string {
  const range = state.document.range;
  const resourcesValue = property(state.document, 'resources');
  if (!resourcesValue || resourcesValue.kind !== 'array') throw new Error('State resources must be an array.');
  const matches = (entry: JsonValue): boolean => {
    if (entry.kind !== 'object') return false;
    const mode = property(entry, 'mode');
    const type = property(entry, 'type');
    const name = property(entry, 'name');
    const module = property(entry, 'module');
    const moduleMatches = operation.module_address === undefined
      ? module === undefined
      : module?.kind === 'string' && module.value === operation.module_address;
    return mode?.kind === 'string' && mode.value === 'data' && moduleMatches
      && type?.kind === 'string' && type.value === operation.type_name
      && name?.kind === 'string' && name.value === operation.data_name;
  };
  const existing = resourcesValue.items.find(matches);
  if (!existing || existing.kind !== 'object') return renderJson(state.document);
  const nextInstances = stateResourceInstances(existing).filter((instance) => !stateInstanceMatches(instance, operation.instance_key));
  const remaining = resourcesValue.items.filter((entry) => !matches(entry));
  if (nextInstances.length > 0) {
    const provider = property(existing, 'provider');
    const providerAddress = provider?.kind === 'string' ? provider.value : '';
    remaining.push(parseValue(
      renderResourceWithInstances(existing, providerAddress, nextInstances, stateResourceEachMode(existing), range),
      range,
    ));
  }
  const nextRoot = replaceProperty(state.document, 'resources', { kind: 'array', items: remaining, range }, range);
  if (!incrementSerial) return renderJson(nextRoot);
  const withSerial = replaceProperty(nextRoot, 'serial', parseValue(`${state.serial + 1n}`, range), range);
  const withLineage = state.lineage
    ? withSerial
    : replaceProperty(withSerial, 'lineage', parseValue(JSON.stringify(randomUUID()), range), range);
  return renderJson(withLineage);
}

function providerDataProviderAddress(operation: ProviderDataOperation): string {
  return `${operation.provider_module_address ? `${operation.provider_module_address}.` : ''}provider[${JSON.stringify(operation.source)}]${operation.provider_alias ? `.${operation.provider_alias}` : ''}`;
}

function renderResourceWithInstances(
  resource: JsonObject,
  provider: string,
  instances: readonly JsonValue[],
  eachMode: 'list' | 'map' | undefined,
  range: JsonObject['range'],
): string {
  const properties = new Map(resource.properties.map((entry) => [entry.key, entry.value]));
  properties.set('provider', parseValue(JSON.stringify(provider), range));
  properties.set('instances', { kind: 'array', items: [...instances], range });
  if (eachMode) properties.set('each', parseValue(JSON.stringify(eachMode), range));
  else properties.delete('each');
  const ordered = [...resource.properties.map((entry) => entry.key), 'provider', 'each', 'instances']
    .filter((name, index, all) => all.indexOf(name) === index && properties.has(name));
  return `{${ordered.map((name) => `${JSON.stringify(name)}:${renderJson(properties.get(name)!)}`).join(',')}}`;
}

function stateInstanceMatches(instance: JsonValue, key?: InstanceKey): boolean {
  if (instance.kind !== 'object') return false;
  if (property(instance, 'deposed') !== undefined) return false;
  const indexKey = property(instance, 'index_key');
  if (!key) return indexKey === undefined;
  if (key.kind === 'string') return indexKey?.kind === 'string' && indexKey.value === key.value;
  return indexKey?.kind === 'number' && Number(indexKey.raw) === key.value;
}

function addIndexKey(instance: JsonValue, key: InstanceKey | undefined, range: JsonObject['range']): JsonValue {
  if (!key || instance.kind !== 'object') return instance;
  const indexKey: JsonValue = key.kind === 'number'
    ? { kind: 'number', raw: String(key.value), range }
    : { kind: 'string', value: key.value, range };
  return {
    ...instance,
    properties: [
      ...instance.properties.filter((entry) => entry.key !== 'index_key'),
      { key: 'index_key', value: indexKey, range },
    ],
  };
}

function stateResourceInstances(resource: JsonValue | undefined): JsonValue[] {
  if (resource?.kind !== 'object') return [];
  const instances = property(resource, 'instances');
  return instances?.kind === 'array' ? [...instances.items] : [];
}

function stateResourceEachMode(resource: JsonValue | undefined): 'list' | 'map' | undefined {
  if (resource?.kind !== 'object') return undefined;
  const each = property(resource, 'each');
  return each?.kind === 'string' && (each.value === 'list' || each.value === 'map') ? each.value : undefined;
}

function updateOutputState(state: StateFileV4, outputs: ReadonlyMap<string, OutputResult>): string {
  const range = state.document.range;
  const outputText = `{${[...outputs].sort(([left], [right]) => left.localeCompare(right)).map(([name, output]) => {
    const sensitive = output.sensitive || output.value.sensitive;
    const value = toJsonText(valueWithUnknownsAsNull(output.value));
    const type = JSON.stringify(terraformTypeToConstraintJson(output.value.type));
    return `${JSON.stringify(name)}:{"value":${value},"type":${type},"sensitive":${sensitive}}`;
  }).join(',')}}`;
  const root = replaceProperty(state.document, 'outputs', parseValue(outputText, range), range);
  const withSerial = replaceProperty(root, 'serial', parseValue(`${state.serial + 1n}`, range), range);
  const withLineage = state.lineage
    ? withSerial
    : replaceProperty(withSerial, 'lineage', parseValue(JSON.stringify(randomUUID()), range), range);
  return renderJson(withLineage);
}

function updateCheckResultsState(state: StateFileV4, results: readonly CheckResult[]): string | undefined {
  return replaceCheckResultsState(state, ['check'], checkResultsState(results));
}

function updateNativeConditionsState(state: StateFileV4, results: readonly NativeConditionResult[]): string | undefined {
  return replaceCheckResultsState(state, ['resource', 'output', 'var'], results.map((group) => ({
    object_kind: group.kind, config_addr: group.config_address, status: group.status,
    objects: group.objects.length ? group.objects.map((object) => ({
      object_addr: object.address, status: object.status,
      ...(object.problems.length ? { failure_messages: object.problems } : {}),
    })) : null,
  })));
}

function replaceCheckResultsState(state: StateFileV4, kinds: readonly string[], results: readonly unknown[]): string | undefined {
  const range = state.document.range;
  const raw = property(state.document, 'check_results');
  let existing: Array<{ object_kind?: string }> = [];
  if (raw?.kind === 'array') {
    try { existing = JSON.parse(renderJson(raw)) as Array<{ object_kind?: string }>; } catch { return undefined; }
  }
  if (!results.length && !existing.some((entry) => kinds.includes(entry.object_kind ?? ''))) return undefined;
  const next = [...existing.filter((entry) => !kinds.includes(entry.object_kind ?? '')), ...results];
  if (isDeepStrictEqual(existing, next)) return undefined;
  let root = next.length
    ? replaceProperty(state.document, 'check_results', parseValue(JSON.stringify(next), range), range)
    : { ...state.document, properties: state.document.properties.filter((entry) => entry.key !== 'check_results') };
  root = replaceProperty(root, 'serial', parseValue((state.serial + 1n).toString(), range), range);
  if (!state.lineage) root = replaceProperty(root, 'lineage', parseValue(JSON.stringify(randomUUID()), range), range);
  return renderJson(root);
}

function providerAddress(operation: ProviderChangeOperation): string {
  return `${operation.provider_module_address ? `${operation.provider_module_address}.` : ''}provider[${JSON.stringify(operation.source)}]${operation.provider_alias ? `.${operation.provider_alias}` : ''}`;
}

function setResourceInScope(
  scope: Map<string, TerraformValue>,
  address: string,
  value: TerraformValue | null,
  moduleAddress?: string,
): void {
  const parsed = parseScopedAddress(address, false);
  if (!parsed || parsed.moduleAddress !== moduleAddress) return;
  const { type, name, key } = parsed;
  const current = scope.get(type);
  const resources = new Map<string, TerraformValue>();
  if (current?.state === 'known' && current.type.kind === 'object') {
    for (const [key, item] of current.value as ReadonlyMap<string, TerraformValue>) resources.set(key, item);
  }
  if (key) {
    const updated = updateIndexedValue(resources.get(name), key, value);
    if (updated) resources.set(name, updated);
  } else if (value === null) {
    resources.delete(name);
  } else {
    resources.set(name, value);
  }
  if (resources.size === 0) scope.delete(type);
  else scope.set(type, objectValue(resources));
  const namespace = scope.get('resource');
  const byType = namespace?.state === 'known' && namespace.type.kind === 'object'
    ? new Map(namespace.value as ReadonlyMap<string, TerraformValue>) : new Map<string, TerraformValue>();
  if (resources.size === 0) byType.delete(type);
  else byType.set(type, objectValue(resources));
  scope.set('resource', objectValue(byType));
}

function setDataInScope(scope: Map<string, TerraformValue>, address: string, value: TerraformValue, moduleAddress?: string): void {
  const parsed = parseScopedAddress(address, true);
  if (!parsed || parsed.moduleAddress !== moduleAddress) return;
  const { type, name, key } = parsed;
  const currentRoot = scope.get('data');
  const byType = new Map<string, TerraformValue>();
  if (currentRoot?.state === 'known' && currentRoot.type.kind === 'object') {
    for (const [type, group] of currentRoot.value as ReadonlyMap<string, TerraformValue>) byType.set(type, group);
  }
  const currentType = byType.get(type);
  const byName = new Map<string, TerraformValue>();
  if (currentType?.state === 'known' && currentType.type.kind === 'object') {
    for (const [name, item] of currentType.value as ReadonlyMap<string, TerraformValue>) byName.set(name, item);
  }
  if (key) {
    const updated = updateIndexedValue(byName.get(name), key, value);
    if (updated) byName.set(name, updated);
  } else {
    byName.set(name, value);
  }
  byType.set(type, objectValue(byName));
  scope.set('data', objectValue(byType));
}

function parseScopedAddress(address: string, data: boolean): { moduleAddress?: string; type: string; name: string; key?: InstanceKey } | undefined {
  const parts = addressSegments(address);
  let index = 0;
  while (parts[index] === 'module' && parts[index + 1]) index += 2;
  const moduleAddress = index > 0 ? parts.slice(0, index).join('.') : undefined;
  if (data) {
    if (parts[index] !== 'data' || !parts[index + 1] || !parts[index + 2] || index + 3 !== parts.length) return undefined;
    const instance = parseInstanceSegment(parts[index + 2]!);
    if (!instance) return undefined;
    return { ...(moduleAddress ? { moduleAddress } : {}), type: parts[index + 1]!, ...instance };
  }
  if (!parts[index] || !parts[index + 1] || index + 2 !== parts.length) return undefined;
  const instance = parseInstanceSegment(parts[index + 1]!);
  if (!instance) return undefined;
  return { ...(moduleAddress ? { moduleAddress } : {}), type: parts[index]!, ...instance };
}

function addressSegments(address: string): string[] {
  const parts: string[] = [];
  let current = '';
  let bracketDepth = 0;
  let inString = false;
  let escaped = false;
  for (const character of address) {
    if (inString) {
      current += character;
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"' && bracketDepth > 0) inString = true;
    if (character === '[') bracketDepth += 1;
    else if (character === ']') bracketDepth -= 1;
    if (character === '.' && bracketDepth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += character;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function parseInstanceSegment(segment: string): { name: string; key?: InstanceKey } | undefined {
  const opening = segment.lastIndexOf('[');
  if (opening < 0) return segment ? { name: segment } : undefined;
  if (!segment.endsWith(']')) return undefined;
  const name = segment.slice(0, opening);
  const rawKey = segment.slice(opening + 1, -1);
  if (!name || !rawKey) return undefined;
  if (/^\d+$/.test(rawKey)) {
    const value = Number(rawKey);
    if (!Number.isSafeInteger(value)) return undefined;
    return { name, key: { kind: 'number', value } };
  }
  try {
    const value: unknown = JSON.parse(rawKey);
    return typeof value === 'string' ? { name, key: { kind: 'string', value } } : undefined;
  } catch {
    return undefined;
  }
}

function updateIndexedValue(current: TerraformValue | undefined, key: InstanceKey, value: TerraformValue | null): TerraformValue | undefined {
  if (key.kind === 'number' && current?.state === 'known' && current.type.kind === 'object') {
    const entries = new Map(current.value as ReadonlyMap<string, TerraformValue>);
    const index = String(key.value);
    if (!entries.has(index)) return current;
    if (value === null) entries.delete(index);
    else entries.set(index, value);
    return withEphemeral(objectValue(entries, isSensitiveMark(current)), current.ephemeral === true);
  }
  if (key.kind === 'string') {
    const entries = current?.state === 'known' && (current.type.kind === 'map' || current.type.kind === 'object')
      ? new Map(current.value as ReadonlyMap<string, TerraformValue>)
      : new Map<string, TerraformValue>();
    if (value === null) entries.delete(key.value);
    else entries.set(key.value, value);
    return objectValue(entries);
  }
  const items = current?.state === 'known' && (current.type.kind === 'list' || current.type.kind === 'tuple')
    ? [...current.value as readonly TerraformValue[]]
    : [];
  const index = key.value as number;
  if (value === null) {
    if (index < items.length) items[index] = nullValue();
  } else {
    while (items.length <= index) items.push(nullValue());
    items[index] = value;
  }
  return tupleValue(items);
}

function providerResourceAddress(operation: ProviderChangeOperation): string {
  return operationInstanceAddress(
    `${operation.module_address ? `${operation.module_address}.` : ''}${operation.type_name}.${operation.resource_name}`,
    operation.instance_key,
  );
}

function providerDataAddress(operation: ProviderDataOperation): string {
  return operationInstanceAddress(
    `${operation.module_address ? `${operation.module_address}.` : ''}data.${operation.type_name}.${operation.data_name}`,
    operation.instance_key,
  );
}

function operationInstanceAddress(address: string, key?: InstanceKey): string {
  if (!key) return address;
  return key.kind === 'number' ? `${address}[${key.value}]` : `${address}[${JSON.stringify(key.value)}]`;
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

function markSchemaSensitive(value: TerraformValue, schema: ProviderBlockSchema): TerraformValue {
  return markProviderSensitiveValues(value, schema);
}

function applySavedSensitivePaths(value: TerraformValue, paths?: string): TerraformValue {
  if (!paths) return value;
  const parsed = parseHclJson(paths, '<saved plan sensitive paths>');
  if (!parsed.value || parsed.diagnostics.length > 0) {
    throw new Error(`Saved plan sensitive paths are invalid: ${parsed.diagnostics.map((item) => item.summary).join('; ')}`);
  }
  return applySensitiveAttributePaths(value, parsed.value);
}

function readDynamic(encoded: string, message: string): { readonly msgpack: Buffer } {
  const msgpack = Buffer.from(encoded, 'base64');
  if (msgpack.length === 0) throw new Error(message);
  return { msgpack };
}

function dynamicMessage(value: unknown, message: string): { readonly msgpack?: Buffer; readonly json?: Buffer } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(message);
  const record = value as Record<string, unknown>;
  const msgpack = bytes(record.msgpack);
  const json = bytes(record.json);
  if (msgpack.length > 0) return { msgpack };
  if (json.length > 0) return { json };
  throw new Error(message);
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

function bytes(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  return Buffer.alloc(0);
}

export function throwProviderDiagnostics(value: unknown, source: string, address?: string): void {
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

function property(value: JsonObject, name: string): JsonValue | undefined {
  return value.properties.find((entry) => entry.key === name)?.value;
}

function replaceProperty(object: JsonObject, name: string, value: JsonValue, range: JsonObject['range']): JsonObject {
  const properties = object.properties.filter((entry) => entry.key !== name);
  properties.push({ key: name, value, range });
  return { ...object, properties, range };
}

function parseValue(source: string, range: JsonObject['range']): JsonValue {
  const parsed = parseHclJson(source, '<provider-state>');
  if (parsed.diagnostics.length > 0 || !parsed.value) throw new Error(`Unable to encode provider state: ${parsed.diagnostics.map((item) => item.summary).join('; ')}`);
  return { ...parsed.value, range };
}
