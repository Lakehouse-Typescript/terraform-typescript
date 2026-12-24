import { parseHclJson } from '../hcl/json.js';
import { parseTerraformProviderAddress } from '../modules/address.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { convertValueToType, parseTypeConstraint } from '../runtime/type-constraints.js';
import { decodeDynamicValue, terraformTypeToConstraintJson } from '../providers/dynamic-value.js';
import { findInstalledProvider } from '../providers/schema.js';
import { markProviderSensitiveValues, type ProviderBlockSchema, type ProviderProtocolSchema } from '../providers/schema-model.js';
import { dynamicType, stringType, withSensitivePath, type TerraformType, type TerraformValue } from '../runtime/value.js';
import { compareStateResourceAddresses, stateAddressDetails } from '../state/move.js';
import { parseStateFile, stateInstances } from '../state/statefile.js';
import { terraformDataStoreType } from '../state/terraform-data.js';
import {
  renderStateRepresentation, renderStateValues, renderTerraformDataSensitiveValuesJson,
  renderTerraformDataUnknownValuesJson, renderTerraformSensitiveValuesJson,
  renderTerraformUnknownValuesJson, renderTerraformValueJson, type PlannedResourceValue,
} from '../state/json-output.js';
import { renderConfigurationJson } from './config-json-output.js';
import { REMOTE_STATE_SCHEMA } from './remote-state.js';
import { decodeStateProviderValues, loadProviderSchemas } from './plan-json-output.js';
import { planProviderVersions, readPlanConfiguration } from './terraform-plan-config.js';
import {
  planBytes, planInteger, planMessages, planString,
  type PlanMessage, type TerraformPlanArchive,
} from './terraform-plan-archive.js';
import type { ExecutionPlan } from './planning.js';
import { planPathValues, planValuePath } from './terraform-plan-path.js';

const dataType: TerraformType = {
  kind: 'object',
  attributes: new Map([
    ['id', stringType], ['input', dynamicType], ['output', dynamicType],
    ['triggers_replace', dynamicType], ['store', terraformDataStoreType],
  ]),
};

const actions: Readonly<Record<number, readonly string[]>> = {
  0: ['no-op'], 1: ['create'], 2: ['read'], 3: ['update'], 5: ['delete'],
  6: ['delete', 'create'], 7: ['create', 'delete'], 8: ['forget'],
  9: ['create', 'forget'], 10: ['forget', 'create'],
};

const reasons: Readonly<Record<number, string>> = {
  1: 'replace_because_tainted', 2: 'replace_by_request', 3: 'replace_because_cannot_update',
  4: 'delete_because_no_resource_config', 5: 'delete_because_wrong_repetition',
  6: 'delete_because_count_index', 7: 'delete_because_each_key', 8: 'delete_because_no_module',
  9: 'replace_by_triggers', 10: 'read_because_config_unknown',
  11: 'read_because_dependency_pending', 12: 'delete_because_no_move_target', 13: 'read_because_check_nested',
};

export interface InspectedTerraformPlan {
  readonly json: string;
  readonly changes: readonly { readonly address: string; readonly actions: readonly string[]; readonly deposedKey?: string }[];
  readonly resourceChanges: string;
  readonly outputChanges: string;
  readonly schemas: ReadonlyMap<string, ProviderProtocolSchema>;
  readonly actions: readonly { readonly address: string; readonly resource?: string; readonly event?: string }[];
  readonly outputsChanged: boolean;
  readonly workspace: string;
  readonly applyable: boolean;
}

export async function inspectTerraformPlan(archive: TerraformPlanArchive, directory: string): Promise<InspectedTerraformPlan> {
  const plan = archive.message;
  const state = parseStateFile(archive.state, 'tfstate').state;
  if (!state) throw new Error('The Terraform plan contains an invalid state snapshot.');
  const config = readPlanConfiguration(archive.files);
  const versions = planProviderVersions(archive.files);
  const needed = new Map<string, string>();
  const resourceMessages = [
    ...planMessages(plan, 3), ...planMessages(plan, 18),
    ...planMessages(plan, 27).flatMap((item) => planMessages(item, 2)),
  ];
  for (const resource of resourceMessages) {
    const source = parseTerraformProviderAddress(planString(resource, 8))?.source;
    if (!source) throw new Error('The Terraform plan contains an invalid provider address.');
    if (source === 'terraform.io/builtin/terraform') continue;
    const version = versions.get(source) ?? (await findInstalledProvider(directory, source))?.version;
    if (!version) throw new Error('The Terraform plan has no installed or locked version for provider ' + source + '.');
    needed.set(source, version);
  }
  const actionMessages = planMessages(plan, 30);
  const deferredActionMessages = planMessages(plan, 31);
  for (const action of [...actionMessages, ...deferredActionMessages.flatMap((item) => planMessages(item, 2))]) {
    const source = parseTerraformProviderAddress(planString(action, 2))?.source;
    if (!source) throw new Error('The Terraform plan contains an invalid action provider address.');
    if (needed.has(source)) continue;
    const version = versions.get(source) ?? (await findInstalledProvider(directory, source))?.version;
    if (!version) throw new Error('The Terraform plan has no installed or locked version for provider ' + source + '.');
    needed.set(source, version);
  }
  for (const [source, version] of versions) needed.set(source, version);
  const schemas = await loadProviderSchemas(directory, needed);
  const planned = new Map<string, PlannedResourceValue | null>(
    [...stateInstances(state)].map(({ address }) => [address, null]),
  );
  const schemaVersions = new Map<string, number>();
  const changes: Array<{ address: string; actions: readonly string[]; json: string; deposedKey?: string }> = [];
  for (const resource of planMessages(plan, 3)) {
    const rendered = resourceChange(resource, schemas, schemaVersions);
    if (rendered.mode === 'data' && rendered.actions.length === 1 && rendered.actions[0] === 'delete') continue;
    if (!rendered.deposed) planned.set(rendered.address, rendered.actions.length === 1
      && ['delete', 'forget'].includes(rendered.actions[0]!) ? null : rendered.planned);
    changes.push(rendered);
  }
  changes.sort((left, right) => compareStateResourceAddresses(left.address, right.address)
    || (left.deposedKey ?? '').localeCompare(right.deposedKey ?? ''));
  const drift = planMessages(plan, 18)
    .filter((item) => planInteger(plan, 17) === 2 || planInteger(planMessages(item, 9)[0] ?? new Map(), 1) !== 0)
    .map((item) => resourceChange(item, schemas, schemaVersions).json);
  const deferred = planMessages(plan, 27).map((item) => {
    const reason = deferredReason(planInteger(planMessages(item, 1)[0] ?? new Map(), 1));
    const resource = planMessages(item, 2)[0];
    if (!resource) throw new Error('The Terraform plan contains an invalid deferred change.');
    return object([['reason', quote(reason)], ['resource_change', resourceChange(resource, schemas, schemaVersions).json]]);
  });

  const outputs: Array<readonly [string, string]> = [];
  const plannedOutputs: Array<readonly [string, string]> = [];
  let outputsChanged = false;
  for (const output of planMessages(plan, 4)) {
    const name = planString(output, 1);
    const change = planMessages(output, 2)[0];
    if (!name || !change) throw new Error('The Terraform plan contains an invalid output change.');
    const decoded = decodeChange(change, dynamicType);
    outputsChanged ||= !decoded.actions.includes('no-op');
    const sensitive = planInteger(output, 3) !== 0;
    outputs.push([name, object([
      ['actions', quote(decoded.actions)], ['before', decoded.before ? renderTerraformValueJson(decoded.before) ?? 'null' : 'null'],
      ...optional('after', decoded.after ? renderTerraformValueJson(decoded.after) : 'null'),
      ['after_unknown', decoded.after && hasUnknown(decoded.after) ? outputUnknownMask(decoded.after) : 'false'],
      ['before_sensitive', String(sensitive)], ['after_sensitive', String(sensitive)],
    ])]);
    if (decoded.after && !decoded.actions.includes('delete')) {
      const known = !hasUnknown(decoded.after);
      plannedOutputs.push([name, object([
        ['sensitive', String(sensitive)],
        ...known ? [
          ['type', quote(terraformTypeToConstraintJson(decoded.after.type))] as const,
          ...optional('value', renderTerraformValueJson(decoded.after)),
        ] : [],
      ])]);
    }
  }

  const variables = new Map<string, string>();
  for (const entry of planMessages(plan, 2)) {
    const name = planString(entry, 1);
    const value = planMessages(entry, 2)[0];
    if (!name || !value) throw new Error('The Terraform plan contains an invalid variable.');
    variables.set(name, object([['value', renderTerraformValueJson(decodeValue(value, dynamicType)) ?? 'null']]));
  }
  for (const block of config.blocks) {
    const name = block.type === 'variable' ? block.labels[0] : undefined;
    if (!name || variables.has(name)) continue;
    const fallback = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'default');
    const constraint = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'type');
    if (fallback?.kind !== 'attribute') continue;
    let value = evaluateExpression(fallback.value, { functionsDisabled: true });
    if (constraint?.kind === 'attribute') value = convertValueToType(value, parseTypeConstraint(constraint.value));
    variables.set(name, object([['value', renderTerraformValueJson(value) ?? 'null']]));
  }
  const relevant = planMessages(plan, 15).map((item) => object([
    ['resource', quote(planString(item, 1))],
    ['attribute', quote(planPathValues(planMessages(item, 2)[0] ?? new Map()))],
  ]));
  const checks = planMessages(plan, 19).sort((a, b) => planString(a, 2).localeCompare(planString(b, 2))).map(renderCheck);
  const invoked = actionMessages.map((item) => actionInvocation(item, schemas)).sort(compareActions);
  const deferredActions = deferredActionMessages.map((item) => {
    const action = planMessages(item, 2)[0];
    if (!action) throw new Error('The Terraform plan contains an invalid deferred action.');
    const reason = deferredReason(planInteger(planMessages(item, 1)[0] ?? new Map(), 1));
    return object([['reason', quote(reason)], ['action_invocation', actionInvocation(action, schemas).json]]);
  });
  const nativePlan: ExecutionPlan = {
    format_version: 1, terraform_version: planString(plan, 14), directory, workspace: 'default',
    state_file: '', prior_serial: state.serial.toString(), prior_lineage: state.lineage,
    prior_state_snapshot: archive.state, resulting_state: archive.state, configuration_snapshot: config,
    changes: [], outputs_changed: false, changed: planInteger(plan, 25) !== 0,
  };
  const resourceChanges = array(changes.map((change) => change.json));
  const outputChanges = object(outputs);
  const entries: Array<readonly [string, string]> = [
    ['format_version', quote('1.2')], ['terraform_version', quote(planString(plan, 14))],
    ...variables.size ? [['variables', object([...variables])] as const] : [],
    ['planned_values', renderStateValues(state, planned, object(plannedOutputs), true)],
    ...drift.length ? [['resource_drift', array(drift)] as const] : [],
    ...changes.length ? [['resource_changes', resourceChanges] as const] : [],
    ...deferred.length ? [['deferred_changes', array(deferred)] as const] : [],
    ...invoked.length ? [['action_invocations', array(invoked.map((action) => action.json))] as const] : [],
    ...deferredActions.length ? [['deferred_action_invocations', array(deferredActions)] as const] : [],
    ...outputs.length ? [['output_changes', outputChanges] as const] : [],
    ...state.resources.length || state.outputs.properties.length
      ? [['prior_state', renderStateRepresentation(state, undefined, undefined, decodeStateProviderValues(state, schemas))] as const] : [],
    ['configuration', renderConfigurationJson(config, nativePlan, schemaVersions, schemas)],
    ...relevant.length ? [['relevant_attributes', array(relevant)] as const] : [],
    ...checks.length ? [['checks', array(checks)] as const] : [],
    ...planString(plan, 21) ? [['timestamp', quote(planString(plan, 21))] as const] : [],
    ['applyable', String(planInteger(plan, 25) !== 0)],
    ['complete', String(planInteger(plan, 26) !== 0)],
    ['errored', String(planInteger(plan, 20) !== 0)],
  ];
  return {
    json: object(entries),
    changes,
    resourceChanges,
    outputChanges,
    schemas,
    actions: invoked,
    outputsChanged,
    workspace: planString(planMessages(plan, 13)[0] ?? new Map(), 3) || 'default',
    applyable: planInteger(plan, 25) !== 0,
  };
}

function deferredReason(reason: number): string {
  return ({ 1: 'instance_count_unknown', 2: 'resource_config_unknown', 3: 'provider_config_unknown',
    4: 'absent_prereq', 5: 'deferred_prereq' } as Record<number, string>)[reason] ?? 'unknown';
}

type InspectedAction = {
  readonly address: string;
  readonly json: string;
} & (
  | { readonly resource?: never; readonly event?: never; readonly blockIndex?: never; readonly actionIndex?: never; readonly eventIndex?: never }
  | {
  readonly address: string;
  readonly resource: string;
  readonly event: string;
  readonly blockIndex: number;
  readonly actionIndex: number;
  readonly eventIndex: number;
  }
);

function actionInvocation(action: PlanMessage, schemas: ReadonlyMap<string, ProviderProtocolSchema>): InspectedAction {
  const address = planString(action, 1);
  const match = /(?:^|\.)action\.([A-Za-z_][\w-]*)\.([A-Za-z_][\w-]*)(?:\[.*\])?$/.exec(address);
  const source = parseTerraformProviderAddress(planString(action, 2))?.source;
  const schema = match && source ? schemas.get(source)?.actions.get(match[1]!) : undefined;
  const config = planMessages(action, 4)[0];
  if (!match || !source || !schema || !config) throw new Error('The Terraform plan contains an invalid action invocation: ' + address + '.');
  let value = markProviderSensitiveValues(decodeValue(config, schema.valueType), schema);
  for (const path of planMessages(action, 5)) value = withSensitivePath(value, planValuePath(value, planPathValues(path)));
  const lifecycle = planMessages(action, 6)[0];
  const invoke = planMessages(action, 7)[0];
  const entries: Array<readonly [string, string]> = [
    ['address', quote(address)], ['type', quote(match[1])], ['name', quote(match[2])],
    ['config_values', renderTerraformValueJson(value) ?? '{}'],
    ['config_sensitive', renderTerraformSensitiveValuesJson(value, true) ?? '{}'],
    ['config_unknown', renderTerraformUnknownValuesJson(value)], ['provider_name', quote(source)],
  ];
  if (lifecycle) {
    const resource = planString(lifecycle, 1);
    const eventIndex = planInteger(lifecycle, 2);
    const event = ['EventUnknown', 'BeforeCreate', 'AfterCreate', 'BeforeUpdate', 'AfterUpdate', 'BeforeDestroy', 'AfterDestroy'][eventIndex];
    const failure = ['ActionOnFailureHalt', 'ActionOnFailureTaint', 'ActionOnFailureContinue'][planInteger(lifecycle, 5)];
    if (!resource || !event || !failure) throw new Error('The Terraform plan contains an invalid action trigger.');
    const blockIndex = planInteger(lifecycle, 3);
    const actionIndex = planInteger(lifecycle, 4);
    entries.push(['lifecycle_action_trigger', object([
      ['triggering_resource_address', quote(resource)], ['action_trigger_event', quote(event)],
      ['action_trigger_block_index', String(blockIndex)], ['actions_list_index', String(actionIndex)], ['on_failure', quote(failure)],
    ])]);
    return { address, resource, event, eventIndex, blockIndex, actionIndex, json: object(entries) };
  }
  if (!invoke) throw new Error('The Terraform plan contains an action without a trigger.');
  const caller = planString(invoke, 1);
  entries.push(['invoke_action_trigger', object(caller ? [['calling_resource_address', quote(caller)]] : [])]);
  return { address, json: object(entries) };
}

function compareActions(left: InspectedAction, right: InspectedAction): number {
  if (!left.resource && !right.resource) return left.address.localeCompare(right.address);
  if (!left.resource) return -1;
  if (!right.resource) return 1;
  return left.resource.localeCompare(right.resource) || left.blockIndex - right.blockIndex
    || left.actionIndex - right.actionIndex || left.eventIndex - right.eventIndex;
}

function resourceChange(
  resource: PlanMessage,
  schemas: ReadonlyMap<string, ProviderProtocolSchema>,
  schemaVersions: Map<string, number>,
): {
  address: string; mode: 'managed' | 'data'; actions: readonly string[]; json: string;
  planned: PlannedResourceValue | null; deposed: boolean; deposedKey?: string;
} {
  const address = planString(resource, 13);
  const details = stateAddressDetails(address);
  const source = parseTerraformProviderAddress(planString(resource, 8))?.source;
  const change = planMessages(resource, 9)[0];
  if (!source || !change) throw new Error('The Terraform plan contains an invalid resource change.');
  const schema = details.type === 'terraform_data' && source === 'terraform.io/builtin/terraform' ? undefined
    : details.type === 'terraform_remote_state' && source === 'terraform.io/builtin/terraform' ? REMOTE_STATE_SCHEMA
    : (details.mode === 'data' ? schemas.get(source)?.dataSources : schemas.get(source)?.resources)?.get(details.type);
  const type = details.type === 'terraform_data' && source === 'terraform.io/builtin/terraform' ? dataType : schema?.valueType;
  if (!type) throw new Error('No schema is available for ' + address + ' from ' + source + '.');
  const version = schema?.version ?? 0;
  const staticModule = details.module?.replace(/\[(?:"(?:[^"\\]|\\.)*"|\d+)\]/g, '');
  schemaVersions.set((staticModule ? staticModule + '.' : '') + (details.mode === 'data' ? 'data.' : '') + details.type + '.' + details.name, version);
  const decoded = decodeChange(change, type, schema);
  const previous = planString(resource, 14);
  const deposed = planString(resource, 7);
  const reason = reasons[planInteger(resource, 12)];
  const before = decoded.before;
  const after = decoded.after;
  const sensitive = (value: TerraformValue | undefined): string => {
    if (!value || value.state === 'null') return 'false';
    const rendered = details.type === 'terraform_data'
      ? renderTerraformDataSensitiveValuesJson(value)
      : renderTerraformSensitiveValuesJson(value, true);
    return rendered ?? '{}';
  };
  const unknown = !after || !hasUnknown(after) ? '{}'
    : details.type === 'terraform_data' ? renderTerraformDataUnknownValuesJson(after) : renderTerraformUnknownValuesJson(after);
  const paths = planMessages(change, 11);
  const replacePaths = planMessages(resource, 11).map(planPathValues);
  const importing = planMessages(change, 5)[0];
  const identitySchema = schemas.get(source)?.resourceIdentities.get(details.type);
  const importIdentity = importing && planMessages(importing, 3)[0];
  const importId = importing && planString(importing, 1);
  let importValue: string | undefined;
  if (importing) {
    if (planInteger(importing, 2)) importValue = quote({ unknown: true });
    else if (importId) importValue = quote({ id: importId });
    else if (importIdentity && identitySchema) {
      importValue = object([['identity', renderTerraformValueJson(decodeValue(importIdentity, identitySchema.valueType)) ?? 'null']]);
    } else throw new Error('The Terraform plan contains an invalid import identity for ' + address + '.');
  }
  const generated = planString(change, 6);
  const changeJson = object([
    ['actions', quote(decoded.actions)],
    ['before', before ? renderTerraformValueJson(before) ?? 'null' : 'null'],
    ...optional('after', after ? renderTerraformValueJson(after) : 'null'),
    ['after_unknown', unknown], ['before_sensitive', sensitive(before)], ['after_sensitive', sensitive(after)],
    ...replacePaths.length ? [['replace_paths', quote(replacePaths)] as const] : [],
    ...importValue ? [['importing', importValue] as const] : [],
    ...generated ? [['generated_config', quote(generated)] as const] : [],
    ...identityFields(change, identitySchema),
  ]);
  const index = details.indexKey ? parseHclJson(quote(details.indexKey.value)).value : undefined;
  const planned: PlannedResourceValue | null = after && after.state !== 'null' ? {
    address, ...(details.module ? { moduleAddress: details.module } : {}), mode: details.mode,
    type: details.type, name: details.name, ...(index ? { index } : {}),
    providerName: source, schemaVersion: version, dependencies: [], value: after,
  } : null;
  return {
    address, mode: details.mode, actions: decoded.actions, planned, deposed: !!deposed,
    ...(deposed ? { deposedKey: deposed } : {}),
    json: object([
      ['address', quote(address)], ...deposed ? [['deposed', quote(deposed)] as const] : [],
      ...previous && previous !== address ? [['previous_address', quote(previous)] as const] : [],
      ...details.module ? [['module_address', quote(details.module)] as const] : [],
      ['mode', quote(details.mode)], ['type', quote(details.type)], ['name', quote(details.name)],
      ...details.indexKey ? [['index', quote(details.indexKey.value)] as const] : [],
      ['provider_name', quote(source)], ['change', changeJson],
      ...reason ? [['action_reason', quote(reason)] as const] : [],
    ]),
  };
}

function decodeChange(change: PlanMessage, type: TerraformType, schema?: ProviderBlockSchema): {
  actions: readonly string[]; before?: TerraformValue; after?: TerraformValue;
} {
  const action = planInteger(change, 1);
  const selected = actions[action];
  if (!selected) throw new Error('The Terraform plan contains an unsupported change action.');
  const values = planMessages(change, 2);
  const beforeIndex = action === 1 ? -1 : 0;
  const afterIndex = action === 5 || action === 8 ? -1 : action === 1 || action === 0 ? 0 : 1;
  const read = (index: number, paths: number): TerraformValue | undefined => {
    if (index < 0) return undefined;
    const encoded = values[index];
    if (!encoded) throw new Error('The Terraform plan contains a change without its value.');
    let value = decodeValue(encoded, type);
    if (schema) value = markProviderSensitiveValues(value, schema);
    for (const path of planMessages(change, paths)) {
      value = withSensitivePath(value, planValuePath(value, planPathValues(path)));
    }
    return value;
  };
  const before = read(beforeIndex, 3);
  const after = read(afterIndex, 4);
  return { actions: selected, ...(before ? { before } : {}), ...(after ? { after } : {}) };
}

function decodeValue(message: PlanMessage, type: TerraformType): TerraformValue {
  const bytes = planBytes(message, 1).at(-1);
  if (!bytes?.length) throw new Error('The Terraform plan contains an unsupported value encoding.');
  return decodeDynamicValue({ msgpack: bytes }, type);
}

function identityFields(change: PlanMessage, schema: { readonly valueType: TerraformType } | undefined): Array<readonly [string, string]> {
  if (!schema) return [];
  const result: Array<readonly [string, string]> = [];
  for (const [field, name] of [[7, 'before_identity'], [8, 'after_identity']] as const) {
    const encoded = planMessages(change, field)[0];
    if (!encoded) continue;
    const value = decodeValue(encoded, schema.valueType);
    if (value.state !== 'null') result.push([name, renderTerraformValueJson(value) ?? 'null']);
  }
  return result;
}

function hasUnknown(value: TerraformValue): boolean {
  if (value.state === 'unknown') return true;
  if (value.state !== 'known') return false;
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    return [...(value.value as ReadonlyMap<string, TerraformValue>).values()].some(hasUnknown);
  }
  return (value.type.kind === 'list' || value.type.kind === 'tuple' || value.type.kind === 'set')
    && (value.value as readonly TerraformValue[]).some(hasUnknown);
}

function outputUnknownMask(value: TerraformValue): string {
  if (value.state === 'unknown') return 'true';
  if (value.state !== 'known') return 'false';
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    const entries: Array<readonly [string, string]> = [];
    for (const [name, child] of value.value as ReadonlyMap<string, TerraformValue>) {
      const mask = outputUnknownMask(child);
      if (mask !== 'false') entries.push([name, mask]);
    }
    return object(entries);
  }
  if (value.type.kind === 'list' || value.type.kind === 'tuple' || value.type.kind === 'set') {
    return array((value.value as readonly TerraformValue[]).map(outputUnknownMask));
  }
  return 'false';
}

function renderCheck(check: PlanMessage): string {
  const kind = planInteger(check, 1);
  const address = planString(check, 2);
  const status = (value: number): string => ['unknown', 'pass', 'fail', 'error'][value] ?? 'unknown';
  let staticAddress: Record<string, unknown>;
  if (kind === 1) {
    const details = stateAddressDetails(address);
    staticAddress = { kind: 'resource', mode: details.mode, type: details.type, name: details.name,
      ...(details.module ? { module: details.module } : {}), to_display: address };
  } else {
    const match = /^(?:(.*)\.)?(?:output|check|var)\.([^.]+)$/.exec(address);
    if (!match || ![2, 3, 4].includes(kind)) throw new Error('The Terraform plan contains an invalid check address.');
    staticAddress = { kind: kind === 2 ? 'output_value' : kind === 3 ? 'check' : 'var',
      name: match[2], ...(match[1] ? { module: match[1] } : {}), to_display: address };
  }
  const instances = planMessages(check, 4).sort((a, b) => planString(a, 1).localeCompare(planString(b, 1))).map((item) => {
    const display = planString(item, 1);
    const module = display.match(/^(.*)\.(?:data\.|[A-Za-z_][\w-]*\.)/);
    let moduleAddress: string | undefined;
    let key: string | number | undefined;
    if (kind === 1) {
      const details = stateAddressDetails(display);
      moduleAddress = details.module;
      key = details.indexKey?.value;
    } else if (module) {
      moduleAddress = display.slice(0, display.lastIndexOf(kind === 2 ? '.output.' : kind === 3 ? '.check.' : '.var.')) || undefined;
    }
    const problems = planBytes(item, 3).map((bytes) => ({ message: bytes.toString('utf8') }));
    return { address: { ...(moduleAddress ? { module: moduleAddress } : {}), ...(key !== undefined ? { instance_key: key } : {}), to_display: display },
      status: status(planInteger(item, 2)), ...(problems.length ? { problems } : {}) };
  });
  return quote({ address: staticAddress, status: status(planInteger(check, 3)), ...(instances.length ? { instances } : {}) });
}

function quote(value: unknown): string { return JSON.stringify(value); }
function object(entries: readonly (readonly [string, string])[]): string {
  return '{' + entries.map(([key, value]) => quote(key) + ':' + value).join(',') + '}';
}
function array(values: readonly string[]): string { return '[' + values.join(',') + ']'; }
function optional(key: string, value: string | undefined): Array<readonly [string, string]> {
  return value === undefined ? [] : [[key, value]];
}
