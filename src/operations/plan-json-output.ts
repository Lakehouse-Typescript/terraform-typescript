import { parseHclJson, type JsonObject, type JsonValue } from '../hcl/json.js';
import { isDeepStrictEqual } from 'node:util';
import { applySensitiveAttributePaths } from '../state/sensitive-attributes.js';
import {
  dynamicType,
  toJsonText,
  unknownValue,
  terraformValuesEqual,
  type TerraformValue,
} from '../runtime/value.js';
import { terraformValueFromJson } from '../runtime/json-value.js';
import { decodeDynamicValue, encodeDynamicValue, terraformTypeFromConstraintJson } from '../providers/dynamic-value.js';
import { findInstalledProvider, findVerifiedInstalledProvider, readLockedProviderVersions } from '../providers/schema.js';
import { startProviderPlugin } from '../providers/process.js';
import { markProviderSensitiveValues, normalizeProviderStateValue, parseProviderProtocolSchema, type ProviderProtocolSchema } from '../providers/schema-model.js';
import { parseTerraformProviderAddress } from '../modules/address.js';
import { compareStateResourceAddresses } from '../state/move.js';
import { parseStateFile, renderJson, stateInstances, stateResourceAddress, type StateFileV4, type StateInstanceV4, type StateResourceV4 } from '../state/statefile.js';
import { readTerraformDataAttributes } from '../state/terraform-data.js';
import { readTerraformRemoteStateAttributes } from '../state/terraform-remote-state.js';
import { REMOTE_STATE_SCHEMA } from './remote-state.js';
import {
  renderSensitiveValuesJson,
  renderStateRepresentation,
  renderStateValues,
  renderTerraformDataSensitiveValuesJson,
  renderTerraformDataUnknownValuesJson,
  renderTerraformSensitiveValuesJson,
  renderTerraformUnknownValuesJson,
  renderTerraformValueJson,
  type PlannedResourceValue,
} from '../state/json-output.js';
import { renderConfigurationJson } from './config-json-output.js';
import { relevantAttributes } from './relevant-attributes.js';
import { planChecksJson } from './condition-results.js';
import { deferredDataPlan } from './provider-data-plan.js';
import { formatHumanPlanDetails, type HumanPlanDetails } from './plan-human-output.js';
import { stateIdentityJson, stateIdentityValue } from './provider-identity.js';
import { valueWithUnknownsAsNull } from './planning.js';
import type { ExecutionPlan, InstanceKey, PlanChange, PlanChangeAction, ProviderChangeOperation } from './planning.js';

interface ResourceAddressParts {
  readonly address: string;
  readonly moduleAddress?: string;
  readonly mode: string;
  readonly type: string;
  readonly name: string;
  readonly index?: JsonValue;
}

export async function renderPlanJsonOutput(plan: ExecutionPlan): Promise<string> {
  if (!plan.prior_state_snapshot) {
    throw new Error('This saved plan does not include the state snapshot required for JSON output. Create a new plan.');
  }
  const prior = parseRequiredState(plan.moved_state ?? plan.prior_state_snapshot, 'saved plan prior state');
  const planned = parseRequiredState(plan.resulting_state, 'saved plan result state');
  const imported = plan.imported_state ? parseRequiredState(plan.imported_state, 'saved plan imported state') : undefined;
  const providerSchemas = await loadPlanProviderSchemas(plan, [prior, planned]);
  const stateValues = planStateValues([prior, planned, ...(imported ? [imported] : [])], providerSchemas);
  const { plannedResourceValues, refreshedDataStates } = planResourceValues(plan, providerSchemas);
  const hasRefreshedResources = [...stateInstances(prior)].some(({ address }) =>
    !refreshedDataStates.has(address) || refreshedDataStates.get(address) !== null)
    || [...refreshedDataStates.values()].some((value) => value !== null);
  const plannedOutputs = decodePlannedOutputValues(plan);
  const resourceChanges = renderResourceChanges(plan, prior, planned, imported, plannedResourceValues, stateValues, providerSchemas);
  const outputChanges = plannedOutputs
    ? renderOutputChangesFromSnapshot(prior, plannedOutputs, plan.targeted)
    : !hasProviderWork(plan) ? renderOutputChanges(prior, planned) : '{}';
  const changedOutputs = Object.entries(JSON.parse(outputChanges) as Record<string, { actions: string[] }>)
    .filter(([, change]) => !change.actions.includes('no-op')).map(([name]) => name);
  const relevant = relevantAttributes(plan, changedOutputs, providerSchemas);
  const plannedView = new Map(plannedResourceValues);
  if (plan.targeted || plan.planning_mode === 'refresh-only' || plan.planning_mode === 'destroy') {
    const selected = new Set([
      ...(plan.no_op_addresses ?? []), ...plan.changes.map((change) => change.address), ...(plan.data_reads ?? []),
      ...(plan.moved_addresses ?? []).map((move) => move.to),
    ]);
    for (const { address } of stateInstances(planned)) {
      if (plan.planning_mode === 'refresh-only' || plan.planning_mode === 'destroy' || !selected.has(address)) plannedView.set(address, null);
    }
  }
  const drift = renderResourceDrift(plan, prior, plannedResourceValues, stateValues);
  const checks = planChecksJson(plan);
  const entries: Array<readonly [string, string]> = [
    ['format_version', '"1.2"'],
    ['terraform_version', JSON.stringify(plan.terraform_version)],
    ...(plan.plan_timestamp ? [['timestamp', JSON.stringify(plan.plan_timestamp)] as const] : []),
    ['applyable', String(plan.changed)],
    ['complete', String(!plan.targeted)],
    ['errored', 'false'],
    ...(hasRefreshedResources || prior.outputs.properties.length
      ? [['prior_state', renderStateRepresentation(
      prior,
      refreshedDataStates.size ? refreshedDataStates : undefined,
      undefined,
      stateValues,
    )] as const] : []),
    ['planned_values', renderStateValues(
      planned,
      plannedView,
      plannedOutputs
        ? renderPlannedOutputValuesJson(plannedOutputs)
        : hasProviderWork(plan) ? null : undefined,
      true,
      stateValues,
    )],
    ...(drift !== '[]' ? [['resource_drift', drift] as const] : []),
    ...(plan.configuration_snapshot ? [['configuration', renderConfigurationJson(plan.configuration_snapshot, plan, new Map(), providerSchemas)] as const] : []),
    ...(resourceChanges !== '[]' ? [['resource_changes', resourceChanges] as const] : []),
    ...(relevant.length ? [['relevant_attributes', JSON.stringify(relevant)] as const] : []),
    ...((plan.action_invocations?.length ?? 0) ? [['action_invocations', renderActionInvocations(plan, providerSchemas)] as const] : []),
    ...(checks.length ? [['checks', JSON.stringify(checks)] as const] : []),
    ...(outputChanges !== '{}' ? [['output_changes', outputChanges] as const] : []),
    ...(plan.variable_values ? [['variables', renderVariables(plan.variable_values)] as const] : []),
  ];
  return objectJson(entries);
}

export async function renderPlanHumanDetails(plan: ExecutionPlan): Promise<HumanPlanDetails | undefined> {
  if (!plan.changed || !plan.prior_state_snapshot) return undefined;
  const prior = parseRequiredState(plan.moved_state ?? plan.prior_state_snapshot, 'saved plan prior state');
  const planned = parseRequiredState(plan.resulting_state, 'saved plan result state');
  const imported = plan.imported_state ? parseRequiredState(plan.imported_state, 'saved plan imported state') : undefined;
  const schemas = await loadPlanProviderSchemas(plan, [prior, planned]);
  const stateValues = planStateValues([prior, planned, ...(imported ? [imported] : [])], schemas);
  const { plannedResourceValues } = planResourceValues(plan, schemas);
  const resources = renderResourceChanges(plan, prior, planned, imported, plannedResourceValues, stateValues, schemas);
  const plannedOutputs = decodePlannedOutputValues(plan);
  const outputs = plannedOutputs
    ? renderOutputChangesFromSnapshot(prior, plannedOutputs, plan.targeted)
    : !hasProviderWork(plan) ? renderOutputChanges(prior, planned) : '{}';
  return formatHumanPlanDetails(resources, outputs, schemas);
}

function planStateValues(
  states: readonly StateFileV4[], schemas: ReadonlyMap<string, ProviderProtocolSchema>,
): ReadonlyMap<StateInstanceV4, TerraformValue> {
  const values = new Map<StateInstanceV4, TerraformValue>();
  for (const state of states) {
    for (const [instance, value] of decodeStateProviderValues(state, schemas)) values.set(instance, value);
  }
  return values;
}

function planResourceValues(plan: ExecutionPlan, schemas: ReadonlyMap<string, ProviderProtocolSchema>): {
  plannedResourceValues: Map<string, PlannedResourceValue | null>;
  refreshedDataStates: Map<string, PlannedResourceValue | null>;
} {
  const plannedResourceValues = decodePlannedResourceValues(plan, schemas);
  const refreshedDataStates = new Map<string, PlannedResourceValue | null>();
  for (const operation of plan.provider_data_operations ?? []) {
    const address = planResourceAddress(operation.module_address, 'data', operation.type_name, operation.data_name, operation.instance_key);
    if (!operation.planned_value) {
      const value = plannedResourceValues.get(address);
      if (operation.check_read_failed && value) {
        refreshedDataStates.set(address, { ...value, value: valueWithUnknownsAsNull(value.value) });
      } else if (plan.data_reads?.includes(address)) refreshedDataStates.set(address, null);
      continue;
    }
    const value = plannedResourceValues.get(address);
    if (value) refreshedDataStates.set(address, value);
    if (!operation.check_name) plannedResourceValues.set(address, null);
  }
  for (const operation of plan.provider_data_removals ?? []) {
    const address = planResourceAddress(operation.module_address, 'data', operation.type_name, operation.data_name, operation.instance_key);
    plannedResourceValues.set(address, null);
    refreshedDataStates.set(address, null);
  }
  return { plannedResourceValues, refreshedDataStates };
}

function renderActionInvocations(plan: ExecutionPlan, schemas: ReadonlyMap<string, ProviderProtocolSchema>): string {
  return arrayJson((plan.action_invocations ?? []).map((action) => {
    const schema = schemas.get(action.source)?.actions.get(action.type_name);
    if (!schema) throw new Error(`Provider schema for action ${action.type_name} is unavailable.`);
    let value = markProviderSensitiveValues(decodeDynamicValue(
      { msgpack: Buffer.from(action.config_value, 'base64') }, schema.valueType,
    ), schema);
    const paths = parseHclJson(action.sensitive_paths ?? '[]', '<saved action sensitive paths>');
    if (paths.value && !paths.diagnostics.length) value = applySensitiveAttributePaths(value, paths.value);
    const key = action.instance_key;
    const base = `${action.module_address ? `${action.module_address}.` : ''}action.${action.type_name}.${action.action_name}`;
    const address = key ? `${base}[${key.kind === 'number' ? key.value : JSON.stringify(key.value)}]` : base;
    const trigger = action.trigger;
    const triggerJson = trigger.kind === 'invoke'
      ? ['invoke_action_trigger', objectJson(trigger.caller_address ? [['calling_resource_address', JSON.stringify(trigger.caller_address)]] : [])] as const
      : ['lifecycle_action_trigger', objectJson([
        ['triggering_resource_address', JSON.stringify(trigger.resource_address)],
        ['action_trigger_event', JSON.stringify(trigger.event.split('_').map((part) => part[0]!.toUpperCase() + part.slice(1)).join(''))],
        ['action_trigger_block_index', String(trigger.block_index)], ['actions_list_index', String(trigger.action_index)],
        ['on_failure', JSON.stringify(`ActionOnFailure${trigger.on_failure[0]!.toUpperCase()}${trigger.on_failure.slice(1)}`)],
      ])] as const;
    return objectJson([
      ['address', JSON.stringify(address)], ['type', JSON.stringify(action.type_name)], ['name', JSON.stringify(action.action_name)],
      ['config_values', renderTerraformValueJson(value) ?? '{}'],
      ['config_sensitive', renderTerraformSensitiveValuesJson(value) ?? '{}'],
      ['config_unknown', renderTerraformUnknownValuesJson(value)], ['provider_name', JSON.stringify(action.source)], triggerJson,
    ]);
  }));
}

interface PlannedOutputValue {
  readonly value: TerraformValue;
  readonly sensitive: boolean;
  readonly type: string;
}

function decodePlannedOutputValues(plan: ExecutionPlan): ReadonlyMap<string, PlannedOutputValue> | undefined {
  if (plan.planned_outputs === undefined) return undefined;
  const outputs = new Map<string, PlannedOutputValue>();
  for (const snapshot of plan.planned_outputs) {
    let encodedType: unknown;
    try {
      encodedType = JSON.parse(snapshot.type) as unknown;
    } catch (error) {
      throw new Error(`Saved plan output ${JSON.stringify(snapshot.name)} has an invalid type.`, { cause: error });
    }
    const type = terraformTypeFromConstraintJson(encodedType);
    const value = decodeDynamicValue({ msgpack: Buffer.from(snapshot.value, 'base64') }, type);
    outputs.set(snapshot.name, { value, sensitive: snapshot.sensitive, type: snapshot.type });
  }
  return outputs;
}

function renderPlannedOutputValuesJson(outputs: ReadonlyMap<string, PlannedOutputValue>): string {
  return objectJson([...outputs].sort(([left], [right]) => left.localeCompare(right)).map(([name, output]) => {
    const unknown = containsUnknownValue(output.value);
    const value = unknown ? undefined : renderTerraformValueJson(output.value);
    return [name, objectJson([
      ['sensitive', String(output.sensitive)],
      ...(value ? [['value', value] as const] : []),
      ...(!unknown ? [['type', output.type] as const] : []),
    ])] as const;
  }));
}

function renderOutputChangesFromSnapshot(
  prior: StateFileV4,
  planned: ReadonlyMap<string, PlannedOutputValue>,
  targeted = false,
): string {
  const beforeOutputs = objectProperties(prior.outputs);
  const names = [...new Set([...beforeOutputs.keys(), ...planned.keys()])].sort();
  const changes: Array<readonly [string, string]> = [];
  for (const name of names) {
    if (targeted && !planned.has(name)) continue;
    const before = beforeOutputs.get(name);
    const after = planned.get(name);
    if (!before && !after) continue;
    const beforeValue = outputField(before, 'value');
    const afterValue = after ? renderTerraformValueJson(after.value) : undefined;
    const beforeSensitive = outputField(before, 'sensitive');
    const wasSensitive = beforeSensitive?.kind === 'boolean' && beforeSensitive.value;
    let unchanged = false;
    if (before && after && beforeValue && wasSensitive === after.sensitive) {
      const beforeType = outputField(before, 'type');
      try {
        const type = after.value.type;
        const previous = decodeDynamicValue(encodeDynamicValue(terraformValueFromJson(beforeValue), type), type);
        unchanged = (!beforeType || isDeepStrictEqual(JSON.parse(rawJson(beforeType)), JSON.parse(after.type)))
          && terraformValuesEqual(previous, after.value);
      } catch {
        unchanged = false;
      }
    }
    const action = before ? after ? unchanged ? 'no-op' : 'update' : 'delete' : 'create';
    const outputSensitive = wasSensitive || (after?.sensitive ?? false);
    changes.push([name, objectJson([
      ['actions', JSON.stringify([action])],
      ['before', beforeValue ? rawJson(beforeValue) : 'null'],
      ...(afterValue !== undefined ? [['after', afterValue] as const] : !after ? [['after', 'null'] as const] : []),
      ['before_sensitive', String(outputSensitive)],
      ['after_unknown', after ? outputUnknownMaskJson(after.value) : 'false'],
      ['after_sensitive', String(outputSensitive)],
    ])]);
  }
  return objectJson(changes);
}

function outputUnknownMaskJson(value: TerraformValue): string {
  return containsUnknownValue(value) ? renderTerraformUnknownValuesJson(value) : 'false';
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

function parseRequiredState(source: string, filename: string): StateFileV4 {
  const result = parseStateFile(source, filename);
  if (!result.state || result.diagnostics.length > 0) {
    const detail = result.diagnostics.map((item) => item.summary).join('; ');
    throw new Error(`Unable to produce plan JSON from ${filename}${detail ? `: ${detail}` : '.'}`);
  }
  return result.state;
}

function hasProviderWork(plan: ExecutionPlan): boolean {
  return plan.provider_operations !== undefined
    || plan.provider_data_operations !== undefined
    || plan.provider_ephemeral_operations !== undefined
    || (plan.data_reads?.length ?? 0) > 0;
}

async function loadPlanProviderSchemas(
  plan: ExecutionPlan,
  states: readonly StateFileV4[],
): Promise<ReadonlyMap<string, ProviderProtocolSchema>> {
  const operations = [
    ...(plan.provider_operations ?? []),
    ...(plan.provider_data_operations ?? []).filter((operation) => !operation.builtin),
    ...(plan.action_invocations ?? []),
  ];
  const selections = new Map<string, string>();
  for (const operation of operations) {
    const previousVersion = selections.get(operation.source);
    if (previousVersion && previousVersion !== operation.provider_version) {
      throw new Error(`Saved plan refers to multiple versions of provider ${JSON.stringify(operation.source)}.`);
    }
    selections.set(operation.source, operation.provider_version);
  }

  // Unchanged resources can still contribute paths to relevant attributes.
  const stateSources = new Set(states.flatMap((state) => state.resources.flatMap((resource) => {
    const source = parseTerraformProviderAddress(resource.provider)?.source;
    return source && !source.startsWith('terraform.io/builtin/') && !selections.has(source) ? [source] : [];
  })));
  if (plan.configuration_snapshot && stateSources.size) {
    const locked = await readLockedProviderVersions(plan.directory);
    for (const source of stateSources) {
      const version = locked.get(source) ?? (await findInstalledProvider(plan.directory, source))?.version;
      if (version) selections.set(source, version);
    }
  }

  return loadProviderSchemas(plan.directory, selections);
}

export async function loadProviderSchemas(
  directory: string,
  selections: ReadonlyMap<string, string>,
): Promise<ReadonlyMap<string, ProviderProtocolSchema>> {
  const schemas = new Map<string, ProviderProtocolSchema>();
  for (const [source, version] of [...selections].sort(([left], [right]) => left.localeCompare(right))) {
    const installed = await findVerifiedInstalledProvider(directory, source, version);
    if (!installed) {
      throw new Error(`Provider ${JSON.stringify(source)} ${version} must be installed to display this plan as JSON.`);
    }
    const plugin = await startProviderPlugin(installed.executable);
    try {
      const response = await plugin.getProviderSchema();
      throwProviderSchemaDiagnostics(response.diagnostics, source);
      let identities: Record<string, unknown> = {};
      try {
        identities = await plugin.getResourceIdentitySchemas();
        throwProviderSchemaDiagnostics(identities.diagnostics, source);
      } catch (error) {
        let current: unknown = error;
        while (current instanceof Error && (current as Error & { code?: unknown }).code !== 12
          && (current as Error & { code?: unknown }).code !== 'UNIMPLEMENTED'
          && !current.message.includes('does not support the getResourceIdentitySchemas RPC')) {
          current = current.cause;
        }
        if (!(current instanceof Error)) throw error;
      }
      schemas.set(source, parseProviderProtocolSchema(response, identities));
    } finally {
      await plugin.close();
    }
  }
  return schemas;
}

export async function loadStateProviderSchemas(
  directory: string,
  state: StateFileV4,
): Promise<ReadonlyMap<string, ProviderProtocolSchema>> {
  const sources = new Set<string>();
  for (const resource of state.resources) {
    const source = parseTerraformProviderAddress(resource.provider)?.source;
    if (!source) throw new Error(`State resource ${resource.type}.${resource.name} has an invalid provider address.`);
    if (!source.startsWith('terraform.io/builtin/')) sources.add(source);
  }
  if (!sources.size) return new Map();
  const locked = await readLockedProviderVersions(directory);
  const selections = new Map<string, string>();
  for (const source of sources) {
    const version = locked.get(source) ?? (await findInstalledProvider(directory, source))?.version;
    if (!version) throw new Error(`Provider ${JSON.stringify(source)} must be installed to display this state.`);
    selections.set(source, version);
  }
  const schemas = await loadProviderSchemas(directory, selections);
  for (const resource of state.resources) {
    const source = parseTerraformProviderAddress(resource.provider)?.source;
    if (!source || source.startsWith('terraform.io/builtin/')) continue;
    const protocol = schemas.get(source);
    const schema = (resource.mode === 'data' ? protocol?.dataSources : protocol?.resources)?.get(resource.type);
    if (!schema) throw new Error(`Provider ${JSON.stringify(source)} has no schema for ${resource.type}.`);
    for (const instance of resource.instances) {
      if (instance.schemaVersion !== BigInt(schema.version)) {
        throw new Error(`State for ${resource.type}.${resource.name} uses schema version ${instance.schemaVersion}, but the installed provider uses ${schema.version}.`);
      }
    }
  }
  return schemas;
}

export function decodeStateProviderValues(
  state: StateFileV4,
  schemas: ReadonlyMap<string, ProviderProtocolSchema>,
): ReadonlyMap<StateInstanceV4, TerraformValue> {
  const values = new Map<StateInstanceV4, TerraformValue>();
  for (const resource of state.resources) {
    const source = parseTerraformProviderAddress(resource.provider)?.source;
    const protocol = source ? schemas.get(source) : undefined;
    const schema = (resource.mode === 'data' ? protocol?.dataSources : protocol?.resources)?.get(resource.type);
    if (!schema) continue;
    for (const instance of resource.instances) {
      if (instance.attributes?.kind !== 'object') continue;
      const value = normalizeProviderStateValue(terraformValueFromJson(instance.attributes), schema.valueType);
      values.set(instance, applySensitiveAttributePaths(markProviderSensitiveValues(value, schema), instance.sensitiveAttributes));
    }
  }
  return values;
}

function decodePlannedResourceValues(
  plan: ExecutionPlan,
  schemas: ReadonlyMap<string, ProviderProtocolSchema>,
): Map<string, PlannedResourceValue | null> {
  const result = new Map<string, PlannedResourceValue | null>();
  for (const operation of plan.provider_operations ?? []) {
    if (operation.deposed_key) continue;
    const providerSchema = schemas.get(operation.source);
    const resourceSchema = providerSchema?.resources.get(operation.type_name);
    if (!resourceSchema) {
      throw new Error(`Provider ${JSON.stringify(operation.source)} has no schema for resource ${JSON.stringify(operation.type_name)}.`);
    }
    const decoded = decodeDynamicValue(
      { msgpack: Buffer.from(operation.planned_state, 'base64') },
      resourceSchema.valueType,
    );
    const withSchemaMarks = markProviderSensitiveValues(decoded, resourceSchema);
    const paths = parseHclJson(operation.sensitive_paths ?? '[]', '<saved plan sensitive paths>');
    const value = paths.value && paths.diagnostics.length === 0
      ? applySensitiveAttributePaths(withSchemaMarks, paths.value)
      : withSchemaMarks;
    const address = planResourceAddress(
      operation.module_address,
      'managed',
      operation.type_name,
      operation.resource_name,
      operation.instance_key,
    );
    const index = instanceIndexJson(operation.instance_key);
    if (value.state === 'null') {
      result.set(address, null);
      continue;
    }
    result.set(address, {
      address,
      ...(operation.module_address ? { moduleAddress: operation.module_address } : {}),
      mode: 'managed',
      type: operation.type_name,
      name: operation.resource_name,
      ...(index ? { index } : {}),
      providerName: operation.source,
      schemaVersion: resourceSchema.version,
      dependencies: operation.dependencies,
      value,
    });
  }
  for (const operation of plan.provider_data_operations ?? []) {
    const providerSchema = schemas.get(operation.source);
    const dataSchema = operation.builtin ? REMOTE_STATE_SCHEMA : providerSchema?.dataSources.get(operation.type_name);
    if (!dataSchema) {
      throw new Error(`Provider ${JSON.stringify(operation.source)} has no schema for data source ${JSON.stringify(operation.type_name)}.`);
    }
    const address = planResourceAddress(
      operation.module_address,
      'data',
      operation.type_name,
      operation.data_name,
      operation.instance_key,
    );
    if (!operation.planned_value && !(plan.data_reads ?? []).includes(address)) continue;
    const encoded = operation.planned_value ?? operation.planned_partial_value;
    const decoded = encoded
      ? decodeDynamicValue(
        { msgpack: Buffer.from(encoded, 'base64') },
        dataSchema.valueType,
      )
      : deferredDataPlan(operation, dataSchema, plan)?.value ?? unknownValue(dataSchema.valueType);
    const paths = parseHclJson(operation.sensitive_paths ?? '[]', '<saved plan sensitive paths>');
    const marked = markProviderSensitiveValues(decoded, dataSchema);
    const value = paths.value && paths.diagnostics.length === 0 ? applySensitiveAttributePaths(marked, paths.value) : marked;
    const index = instanceIndexJson(operation.instance_key);
    result.set(address, {
      address,
      ...(operation.module_address ? { moduleAddress: operation.module_address } : {}),
      mode: 'data',
      type: operation.type_name,
      name: operation.data_name,
      ...(index ? { index } : {}),
      providerName: operation.source,
      schemaVersion: operation.schema_version ?? dataSchema.version,
      dependencies: operation.dependencies,
      value,
    });
  }
  for (const operation of plan.terraform_data_operations ?? []) {
    if (operation.deposed_key) continue;
    const address = planResourceAddress(operation.module_address, 'managed', 'terraform_data', operation.resource_name, operation.instance_key);
    if (operation.action === 'delete') {
      result.set(address, null);
      continue;
    }
    if (!operation.planned_value) continue;
    const scope = decodeDynamicValue({ msgpack: Buffer.from(operation.planned_value, 'base64') }, dynamicType);
    if (scope.state !== 'known' || scope.type.kind !== 'object') throw new Error(`Saved planned value for ${address} is invalid.`);
    const value = (scope.value as ReadonlyMap<string, TerraformValue>).get('value');
    if (!value) throw new Error(`Saved planned value for ${address} is missing.`);
    const paths = parseHclJson(operation.sensitive_paths ?? '[]', '<saved plan sensitive paths>');
    if (!paths.value || paths.diagnostics.length) throw new Error(`Saved sensitivity paths for ${address} are invalid.`);
    const index = instanceIndexJson(operation.instance_key);
    result.set(address, {
      address,
      ...(operation.module_address ? { moduleAddress: operation.module_address } : {}),
      mode: 'managed', type: 'terraform_data', name: operation.resource_name,
      ...(index ? { index } : {}), providerName: 'terraform.io/builtin/terraform', schemaVersion: 0,
      dependencies: operation.dependencies, value: applySensitiveAttributePaths(value, paths.value),
    });
  }
  return result;
}

function planResourceAddress(
  moduleAddress: string | undefined,
  mode: 'managed' | 'data',
  type: string,
  name: string,
  key: InstanceKey | undefined,
): string {
  const base = `${moduleAddress ? `${moduleAddress}.` : ''}${mode === 'data' ? 'data.' : ''}${type}.${name}`;
  if (!key) return base;
  return `${base}[${key.kind === 'number' ? key.value : JSON.stringify(key.value)}]`;
}

function instanceIndexJson(key: InstanceKey | undefined): JsonValue | undefined {
  if (!key) return undefined;
  return key.kind === 'number'
    ? { kind: 'number', raw: String(key.value), range: syntheticRange() }
    : { kind: 'string', value: key.value, range: syntheticRange() };
}

function throwProviderSchemaDiagnostics(value: unknown, source: string): void {
  if (!Array.isArray(value)) return;
  const errors: string[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) throw new Error(`Provider ${source} returned an invalid schema diagnostic.`);
    const diagnostic = item as Record<string, unknown>;
    const severity = typeof diagnostic.severity === 'string' ? diagnostic.severity.toLowerCase() : 'error';
    const summary = typeof diagnostic.summary === 'string' ? diagnostic.summary : 'Provider schema error';
    const detail = typeof diagnostic.detail === 'string' ? diagnostic.detail : '';
    const message = `${summary}${detail ? `: ${detail}` : ''}`;
    if (severity === 'warning') process.stderr.write(`Warning from provider ${source}: ${message}\n`);
    else errors.push(message);
  }
  if (errors.length) throw new Error(`Provider ${source}: ${errors.join('\n')}`);
}

function renderResourceChanges(
  plan: ExecutionPlan,
  prior: StateFileV4,
  planned: StateFileV4,
  imported: StateFileV4 | undefined,
  plannedValues: ReadonlyMap<string, PlannedResourceValue | null>,
  stateValues: ReadonlyMap<StateInstanceV4, TerraformValue>,
  schemas: ReadonlyMap<string, ProviderProtocolSchema>,
): string {
  if (plan.planning_mode === 'refresh-only') return '[]';
  const changesByAddress = new Map<string, { readonly address: string; readonly action: PlanChangeAction | 'read' | 'no-op'; readonly planChange?: PlanChange; readonly readReason?: string }>();
  for (const change of plan.changes) {
    changesByAddress.set(change.deposed_key ? `${change.address}#${change.deposed_key}` : change.address,
      { address: change.address, action: change.action, planChange: change });
  }
  for (const address of plan.no_op_addresses ?? []) {
    if (!changesByAddress.has(address)) changesByAddress.set(address, { address, action: 'no-op' });
  }
  for (const operation of plan.provider_data_operations ?? []) {
    if (operation.builtin && operation.planned_value && !operation.check_name) continue;
    const address = planResourceAddress(operation.module_address, 'data', operation.type_name, operation.data_name, operation.instance_key);
    if (!operation.check_name && !plan.data_reads?.includes(address)) continue;
    const schema = operation.builtin ? REMOTE_STATE_SCHEMA : schemas.get(operation.source)?.dataSources.get(operation.type_name);
    const reason = !operation.planned_value && schema ? deferredDataPlan(operation, schema, plan)?.reason : undefined;
    const readReason = reason === 'config_unknown' ? 'read_because_config_unknown'
      : reason === 'dependency_pending' ? 'read_because_dependency_pending'
      : operation.check_name ? 'read_because_check_nested' : undefined;
    if (!changesByAddress.has(address)) changesByAddress.set(address, { address, action: 'read', ...(readReason ? { readReason } : {}) });
  }
  for (const address of plan.data_reads ?? []) {
    if (!changesByAddress.has(address)) changesByAddress.set(address, { address, action: 'read' });
  }
  for (const move of plan.planning_mode === 'destroy' ? [] : plan.moved_addresses ?? []) {
    if (!changesByAddress.has(move.to)) changesByAddress.set(move.to, { address: move.to, action: 'no-op' });
  }
  const changes = [...changesByAddress.values()].sort((left, right) => compareStateResourceAddresses(left.address, right.address));
  const previousAddresses = new Map((plan.planning_mode === 'destroy' ? [] : plan.moved_addresses ?? []).map((address) => [address.to, address.from]));
  const operations = new Map((plan.provider_operations ?? []).filter((operation) => !operation.refresh_only && !operation.deposed_key)
    .map((operation) => [planResourceAddress(operation.module_address, 'managed', operation.type_name, operation.resource_name, operation.instance_key), operation]));
  return arrayJson(changes.map(({ address, action, planChange, readReason }) => renderResourceChange(
    address,
    action,
    planChange,
    action === 'read' ? undefined : findResourceInstance(prior, address, planChange?.deposed_key)
      ?? findResourceInstance(prior, previousAddresses.get(address) ?? address, planChange?.deposed_key),
    planChange?.deposed_key || plannedValues.has(address) ? undefined : findResourceInstance(planned, address),
    planChange?.imported && imported ? findResourceInstance(imported, address) : undefined,
    planChange?.deposed_key ? null : plannedValues.get(address),
    previousAddresses.get(address),
    stateValues,
    readReason,
    resourceIdentityFields(operations.get(address), action === 'create' || action === 'read' ? undefined
      : findResourceInstance(imported ?? prior, address) ?? findResourceInstance(prior, previousAddresses.get(address) ?? address), schemas, action),
  )));
}

function resourceIdentityFields(
  operation: ProviderChangeOperation | undefined,
  before: { readonly resource: StateResourceV4; readonly instance: StateInstanceV4 } | undefined,
  schemas: ReadonlyMap<string, ProviderProtocolSchema>,
  action: PlanChangeAction | 'read' | 'no-op',
): Array<readonly [string, string]> {
  const source = operation?.source ?? (before && parseTerraformProviderAddress(before.resource.provider)?.source);
  const type = operation?.type_name ?? before?.resource.type;
  const schema = source && type ? schemas.get(source)?.resourceIdentities.get(type) : undefined;
  if (!schema) return [];
  const stored = before && stateIdentityJson(before.instance);
  const prior = operation?.prior_identity
    ? decodeDynamicValue({ msgpack: Buffer.from(operation.prior_identity, 'base64') }, schema.valueType)
    : stored ? stateIdentityValue(stored.json, schema) : undefined;
  const planned = operation?.planned_identity
    ? decodeDynamicValue({ msgpack: Buffer.from(operation.planned_identity, 'base64') }, schema.valueType)
    : action === 'no-op' ? prior : undefined;
  return [
    ...prior && action !== 'create' ? [['before_identity', renderTerraformValueJson(prior) ?? 'null'] as const] : [],
    ...planned && action !== 'delete' ? [['after_identity', renderTerraformValueJson(planned) ?? 'null'] as const] : [],
  ];
}

function renderResourceDrift(
  plan: ExecutionPlan,
  prior: StateFileV4,
  plannedValues: ReadonlyMap<string, PlannedResourceValue | null>,
  stateValues: ReadonlyMap<StateInstanceV4, TerraformValue>,
): string {
  const operations = (plan.provider_operations ?? []).filter((operation) => operation.refresh_only && !operation.binding_only);
  const previousAddresses = new Map((plan.moved_addresses ?? []).map((move) => [move.to, move.from]));
  const rendered = new Map<string, string>();
  for (const operation of operations) {
    const address = planResourceAddress(
      operation.module_address,
      'managed',
      operation.type_name,
      operation.resource_name,
      operation.instance_key,
    );
    rendered.set(address, renderResourceChange(
      address,
      operation.action === 'delete' ? 'delete' : 'update',
      undefined,
      findResourceInstance(prior, address),
      undefined,
      undefined,
      plannedValues.get(address),
      previousAddresses.get(address),
      stateValues,
    ));
  }
  if (plan.planning_mode === 'refresh-only') {
    for (const [address, previous] of previousAddresses) {
      if (rendered.has(address)) continue;
      const instance = findResourceInstance(prior, address);
      if (instance) rendered.set(address, renderResourceChange(address, 'no-op', undefined, instance, instance, undefined, undefined, previous, stateValues));
    }
  }
  return arrayJson([...rendered].sort(([left], [right]) => left.localeCompare(right)).map(([, value]) => value));
}

function renderResourceChange(
  address: string,
  action: PlanChangeAction | 'read' | 'no-op',
  planChange: PlanChange | undefined,
  before: { readonly resource: StateResourceV4; readonly instance: StateInstanceV4 } | undefined,
  after: { readonly resource: StateResourceV4; readonly instance: StateInstanceV4 } | undefined,
  imported: { readonly resource: StateResourceV4; readonly instance: StateInstanceV4 } | undefined,
  plannedAfter: PlannedResourceValue | null | undefined,
  previousAddress: string | undefined,
  stateValues: ReadonlyMap<StateInstanceV4, TerraformValue>,
  readReason?: string,
  identityFields: readonly (readonly [string, string])[] = [],
): string {
  before ??= imported;
  const parsed = parseResourceAddress(address, before?.instance.indexKey ?? after?.instance.indexKey);
  const actions = action === 'replace' ? planChange?.create_before_destroy ? ['create', 'delete'] : ['delete', 'create']
    : [action === 'forget' ? 'forget' : action];
  const beforeAttributes = before ? property(before.instance.raw, 'attributes') : undefined;
  const afterRawAttributes = after ? property(after.instance.raw, 'attributes') : undefined;
  const beforeValue = before && beforeAttributes?.kind === 'object'
    ? before.resource.type === 'terraform_data' ? readTerraformDataAttributes(beforeAttributes, before.instance.sensitiveAttributes)
      : before.resource.mode === 'data' && before.resource.type === 'terraform_remote_state'
        ? readTerraformRemoteStateAttributes(beforeAttributes, before.instance.sensitiveAttributes) : stateValues.get(before.instance)
    : undefined;
  const afterValue = after && afterRawAttributes?.kind === 'object'
    ? after.resource.type === 'terraform_data' ? readTerraformDataAttributes(afterRawAttributes, after.instance.sensitiveAttributes)
      : after.resource.mode === 'data' && after.resource.type === 'terraform_remote_state'
        ? readTerraformRemoteStateAttributes(afterRawAttributes, after.instance.sensitiveAttributes) : stateValues.get(after.instance)
    : undefined;
  const afterAttributes = plannedAfter !== undefined
    ? plannedAfter ? renderTerraformValueJson(plannedAfter.value) : undefined
    : afterValue ? renderTerraformValueJson(afterValue) : afterRawAttributes ? rawJson(afterRawAttributes) : undefined;
  const importedIdValue = planChange?.import_id;
  const providerAddress = plannedAfter?.providerName
    ? undefined
    : before?.resource.provider ?? after?.resource.provider ?? imported?.resource.provider;
  const providerName = plannedAfter?.providerName
    ?? (providerAddress ? parseTerraformProviderAddress(providerAddress)?.source : undefined)
    ?? (parsed.type === 'terraform_data' || parsed.type === 'terraform_remote_state' ? 'terraform.io/builtin/terraform' : undefined);
  const change = objectJson([
    ['actions', JSON.stringify(actions)],
    ...(beforeAttributes ? [['before', beforeValue ? renderTerraformValueJson(beforeValue) ?? 'null' : rawJson(beforeAttributes)] as const]
      : action === 'read' || action === 'create' ? [['before', 'null'] as const] : []),
    ...(afterAttributes ? [['after', afterAttributes] as const]
      : action === 'delete' || action === 'forget' ? [['after', 'null'] as const] : []),
    ...(beforeAttributes ? [['before_sensitive', beforeValue
      ? (parsed.type === 'terraform_data' ? renderTerraformDataSensitiveValuesJson(beforeValue) : renderTerraformSensitiveValuesJson(beforeValue, true)) ?? '{}'
      : renderSensitiveValuesJson(beforeAttributes, before!.instance.sensitiveAttributes) ?? '{}'] as const] : []),
    ...(!beforeAttributes && (action === 'read' || action === 'create') ? [['before_sensitive', 'false'] as const] : []),
    ...(plannedAfter && plannedAfter.value.state !== 'null'
      ? [['after_unknown', parsed.type === 'terraform_data' ? renderTerraformDataUnknownValuesJson(plannedAfter.value)
        : renderTerraformUnknownValuesJson(plannedAfter.value)] as const]
      : afterAttributes || action === 'delete' || action === 'forget' ? [['after_unknown', '{}'] as const] : []),
    ...(plannedAfter && plannedAfter.value.state !== 'null'
      ? [['after_sensitive', (parsed.type === 'terraform_data' ? renderTerraformDataSensitiveValuesJson(plannedAfter.value)
        : renderTerraformSensitiveValuesJson(plannedAfter.value, true)) ?? '{}'] as const]
      : !plannedAfter && afterAttributes
        ? [['after_sensitive', afterValue ? (parsed.type === 'terraform_data' ? renderTerraformDataSensitiveValuesJson(afterValue)
          : renderTerraformSensitiveValuesJson(afterValue, true)) ?? '{}'
          : renderSensitiveValuesJson(afterRawAttributes, after!.instance.sensitiveAttributes) ?? '{}'] as const]
        : action === 'delete' || action === 'forget' ? [['after_sensitive', 'false'] as const] : []),
    ...(planChange?.replace_paths?.length ? [['replace_paths', JSON.stringify(planChange.replace_paths)] as const] : []),
    ...identityFields,
    ...(importedIdValue !== undefined ? [['importing', objectJson([['id', JSON.stringify(importedIdValue)]])] as const] : []),
    ...(planChange?.import_identity !== undefined ? [['importing', objectJson([['identity', planChange.import_identity]])] as const] : []),
    ...(planChange?.generated_config ? [['generated_config', JSON.stringify(planChange.generated_config)] as const] : []),
  ]);
  return objectJson([
    ['address', JSON.stringify(address)],
    ...(planChange?.deposed_key ? [['deposed', JSON.stringify(planChange.deposed_key)] as const] : []),
    ...(previousAddress ? [['previous_address', JSON.stringify(previousAddress)] as const] : []),
    ...(parsed.moduleAddress ? [['module_address', JSON.stringify(parsed.moduleAddress)] as const] : []),
    ['mode', JSON.stringify(parsed.mode)],
    ['type', JSON.stringify(parsed.type)],
    ['name', JSON.stringify(parsed.name)],
    ...(parsed.index ? [['index', rawJson(parsed.index)] as const] : []),
    ...(providerName ? [['provider_name', JSON.stringify(providerName)] as const] : []),
    ['change', change],
    ...(readReason ? [['action_reason', JSON.stringify(readReason)] as const]
      : planChange?.reason === 'resource is tainted'
      ? [['action_reason', JSON.stringify('replace_because_tainted')] as const]
      : planChange?.reason === 'replace by request'
      ? [['action_reason', JSON.stringify('replace_by_request')] as const]
      : planChange?.reason === 'replace by triggers'
        ? [['action_reason', JSON.stringify('replace_by_triggers')] as const]
        : planChange?.reason === 'cannot update'
          ? [['action_reason', JSON.stringify('replace_because_cannot_update')] as const]
        : planChange?.reason === 'removed block'
          ? [['action_reason', JSON.stringify('delete_because_no_resource_config')] as const] : []),
  ]);
}

function renderOutputChanges(prior: StateFileV4, planned: StateFileV4): string {
  const beforeOutputs = objectProperties(prior.outputs);
  const afterOutputs = objectProperties(planned.outputs);
  const names = [...new Set([...beforeOutputs.keys(), ...afterOutputs.keys()])].sort();
  const changes: Array<readonly [string, string]> = [];
  for (const name of names) {
    const before = beforeOutputs.get(name);
    const after = afterOutputs.get(name);
    if (before && after && rawJson(before) === rawJson(after)) continue;
    const beforeValue = outputField(before, 'value');
    const afterValue = outputField(after, 'value');
    const sensitiveBefore = outputField(before, 'sensitive');
    const sensitiveAfter = outputField(after, 'sensitive');
    const action = before ? after ? 'update' : 'delete' : 'create';
    changes.push([name, objectJson([['actions', JSON.stringify([action])],
      ...(beforeValue ? [['before', rawJson(beforeValue)] as const] : []),
      ...(afterValue ? [['after', rawJson(afterValue)] as const] : []),
      ...(sensitiveBefore ? [['before_sensitive', rawJson(sensitiveBefore)] as const] : []),
      ...(sensitiveAfter ? [['after_sensitive', rawJson(sensitiveAfter)] as const] : []),
    ])]);
  }
  return objectJson(changes);
}

function renderVariables(source: string): string {
  try {
    const values = decodeDynamicValue({ msgpack: Buffer.from(source, 'base64') }, dynamicType);
    if (values.state !== 'known' || values.type.kind !== 'object') return '{}';
    return objectJson([...(values.value as ReadonlyMap<string, TerraformValue>)].map(([name, value]) => {
      try {
        return [name, objectJson([['value', toJsonText(value)]])] as const;
      } catch {
        return [name, objectJson([['value', 'null']])] as const;
      }
    }));
  } catch {
    return '{}';
  }
}

function findResourceInstance(state: StateFileV4, address: string, deposedKey?: string): { resource: StateResourceV4; instance: StateInstanceV4 } | undefined {
  for (const resource of state.resources) {
    for (const instance of resource.instances) {
      if (stateResourceAddress(resource, instance) === address && instance.deposed === deposedKey) return { resource, instance };
    }
  }
  return undefined;
}

function parseResourceAddress(address: string, stateIndex: JsonValue | undefined): ResourceAddressParts {
  const segments = addressSegments(address);
  const last = segments.at(-1) ?? '';
  const indexStart = last.lastIndexOf('[');
  const indexSource = indexStart >= 0 && last.endsWith(']') ? last.slice(indexStart + 1, -1) : undefined;
  const name = indexSource === undefined ? last : last.slice(0, indexStart);
  const resourceType = segments.at(-2) ?? '';
  const mode = segments.at(-3) === 'data' ? 'data' : 'managed';
  const resourceStart = segments.length - (mode === 'data' ? 3 : 2);
  const moduleSegments = segments.slice(0, resourceStart);
  let index = stateIndex;
  if (!index && indexSource !== undefined) {
    if (indexSource.startsWith('"')) {
      try { index = { kind: 'string', value: JSON.parse(indexSource) as string, range: syntheticRange() }; } catch { /* keep index absent */ }
    } else if (/^\d+$/.test(indexSource)) {
      index = { kind: 'number', raw: indexSource, range: syntheticRange() };
    }
  }
  return {
    address,
    ...(moduleSegments.length ? { moduleAddress: moduleSegments.join('.') } : {}),
    mode,
    type: resourceType,
    name,
    ...(index ? { index } : {}),
  };
}

function addressSegments(address: string): string[] {
  const result: string[] = [];
  let current = '';
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (const character of address) {
    if (quoted) {
      current += character;
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quoted = false;
      continue;
    }
    if (character === '"' && depth > 0) quoted = true;
    if (character === '[') depth += 1;
    else if (character === ']') depth -= 1;
    if (character === '.' && depth === 0) {
      result.push(current);
      current = '';
    } else {
      current += character;
    }
  }
  if (current) result.push(current);
  return result;
}

function outputField(output: JsonValue | undefined, name: string): JsonValue | undefined {
  return output?.kind === 'object' ? property(output, name) : undefined;
}

function objectProperties(value: JsonObject): Map<string, JsonValue> {
  return new Map(value.properties.map(({ key, value: item }) => [key, item]));
}

function property(value: JsonObject, name: string): JsonValue | undefined {
  return value.properties.find((entry) => entry.key === name)?.value;
}

function rawJson(value: JsonValue): string {
  return renderJson(value, 0);
}

function objectJson(properties: readonly (readonly [string, string])[]): string {
  return `{${properties.map(([key, value]) => `${JSON.stringify(key)}:${value}`).join(',')}}`;
}

function arrayJson(values: readonly string[]): string {
  return `[${values.join(',')}]`;
}

function syntheticRange(): JsonValue['range'] {
  return {
    filename: '<saved plan>',
    start: { offset: 0, line: 1, column: 1 },
    end: { offset: 0, line: 1, column: 1 },
  };
}
