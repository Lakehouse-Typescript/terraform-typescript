import type { Diagnostic } from '../hcl/diagnostic.js';
import { decodeDynamicValue, terraformTypeFromConstraintJson } from '../providers/dynamic-value.js';
import { terraformValueFromJson } from '../runtime/json-value.js';
import { isSensitiveMark, terraformValuesEqual, type TerraformType, type TerraformValue } from '../runtime/value.js';
import { stateAddressDetails } from '../state/move.js';
import { parseStateFile, renderJson, type StateFileV4 } from '../state/statefile.js';
import type { ExecutionPlan, PlanChange, ProviderActionInvocation } from './planning.js';
import type { ActionApplyEvent } from './provider-apply.js';
import type { PlannedDataReadEvent } from './provider-planning.js';
import { actionInstanceAddress } from './action-triggers.js';

const UI_FORMAT_VERSION = '1.3';

export function renderTerraformUiVersion(terraformVersion: string): string {
  return `${renderTerraformUiMessage('version', {
    terraform: terraformVersion,
    ui: UI_FORMAT_VERSION,
  }, `Terraform ${terraformVersion}`)}\n`;
}

export interface ExternalPlanAction {
  readonly address: string;
  readonly resource?: string;
  readonly event?: string;
  readonly blockIndex?: number;
  readonly actionsIndex?: number;
  readonly onFailure?: string;
}

export function renderPlanTerraformUiOutput(plan: ExecutionPlan, external?: {
  readonly actions?: readonly ExternalPlanAction[];
  readonly outputs?: Readonly<Record<string, { readonly action: string; readonly sensitive: boolean }>>;
  readonly drift?: readonly PlanChange[];
}): string {
  const messages: string[] = [];
  for (const change of external?.drift ?? []) {
    messages.push(renderTerraformUiMessage('resource_drift', {
      change: { resource: terraformUiResourceAddress(change.address), action: change.action },
    }, `${change.address}: Drift detected (${change.action})`));
  }
  const movedFrom = new Map((plan.planning_mode === 'destroy' ? [] : plan.moved_addresses ?? []).map((move) => [move.to, move.from]));
  const renderedMoves = new Set<string>();

  for (const change of plan.changes) {
    const previousAddress = movedFrom.get(change.address);
    messages.push(renderPlanChangeMessage(change, previousAddress));
    if (previousAddress) renderedMoves.add(change.address);
  }
  for (const move of plan.planning_mode === 'destroy' ? [] : plan.moved_addresses ?? []) {
    if (renderedMoves.has(move.to)) continue;
    messages.push(renderTerraformUiMessage(plan.planning_mode === 'refresh-only' ? 'resource_drift' : 'planned_change', {
      change: {
        resource: terraformUiResourceAddress(move.to),
        previous_resource: terraformUiResourceAddress(move.from),
        action: 'move',
      },
    }, `${move.to}: Plan to move`));
  }
  for (const action of plan.action_invocations ?? []) {
    const address = actionInstanceAddress(action.type_name, action.action_name, action.instance_key, action.module_address);
    messages.push(renderTerraformUiMessage('planned_action_invocation', {
      invocation: {
        action_addr: terraformUiActionAddress(action),
        ...(action.trigger.kind === 'invoke' ? { action_trigger: {} } : { lifecycle_trigger: {
          triggering_resource: terraformUiResourceAddress(action.trigger.resource_address),
          triggering_event: actionEventName(action.trigger.event),
          action_trigger_block_index: action.trigger.block_index, actions_list_index: action.trigger.action_index,
          on_failure: actionFailureName(action.trigger.on_failure),
        } }),
      },
    }, `planned action invocation: ${address}`));
  }
  for (const action of external?.actions ?? []) {
    const match = /^(?:(.*)\.)?action\.([^.]+)\.([^\[]+)(\[.*\])?$/u.exec(action.address);
    if (!match) throw new Error('Invalid planned action address: ' + action.address);
    const module = match[1] ?? '';
    const type = match[2]!;
    const name = match[3]!;
    const suffix = match[4] ?? '';
    let key: unknown = null;
    try { if (suffix) key = JSON.parse(suffix.slice(1, -1)); } catch {}
    const address = { addr: action.address, module, action: `action.${type}.${name}${suffix}`,
      implied_provider: type.split('_', 1)[0], action_type: type, action_name: name, action_key: key };
    const trigger = action.resource ? { lifecycle_trigger: {
      triggering_resource: terraformUiResourceAddress(action.resource), triggering_event: action.event ?? '',
      action_trigger_block_index: action.blockIndex ?? 0, actions_list_index: action.actionsIndex ?? 0,
      on_failure: action.onFailure ?? 'halt',
    } } : { action_trigger: {} };
    messages.push(renderTerraformUiMessage('planned_action_invocation', { invocation: { action_addr: address, ...trigger } },
      `planned action invocation: ${action.address}`));
  }

  const counts = planChangeCounts(plan.changes);
  const importPrefix = counts.import > 0 ? `${counts.import} to import, ` : '';
  messages.push(renderTerraformUiMessage('change_summary', {
    changes: { ...counts, action_invocation: (plan.action_invocations?.length ?? 0) + (external?.actions?.length ?? 0), action_fail: 0, operation: 'plan' },
  }, `Plan: ${importPrefix}${counts.add} to add, ${counts.change} to change, ${counts.remove} to destroy.${(plan.action_invocations?.length ?? 0) + (external?.actions?.length ?? 0) ? ` Actions: ${(plan.action_invocations?.length ?? 0) + (external?.actions?.length ?? 0)} to invoke.` : ''}`));

  const outputs = external?.outputs ?? renderPlannedOutputActions(plan);
  if (Object.keys(outputs).length > 0) {
    messages.push(renderTerraformUiMessage('outputs', { outputs }, `Outputs: ${Object.keys(outputs).length}`));
  }
  for (const diagnostic of [...(plan.condition_diagnostics ?? []), ...(plan.check_diagnostics ?? [])]) {
    messages.push(renderTerraformUiDiagnostic(diagnostic).trimEnd());
  }

  return `${messages.join('\n')}\n`;
}

export function renderApplyTerraformUiOutput(plan: ExecutionPlan, state: StateFileV4): string {
  const counts = planChangeCounts(plan.changes);
  const changes = { ...counts, action_invocation: plan.action_invocations?.length ?? 0, action_fail: 0, operation: 'apply' };
  const importPrefix = counts.import > 0 ? `${counts.import} imported, ` : '';
  const summary = renderTerraformUiRawMessage(
    'change_summary',
    `"changes":${JSON.stringify(changes)}`,
    `Apply complete! Resources: ${importPrefix}${counts.add} added, ${counts.change} changed, ${counts.remove} destroyed.${plan.action_invocations?.length ? ` Actions: ${plan.action_invocations.length} invoked.` : ''}`,
  );
  const outputs = renderAppliedOutputValues(state);
  const outputMessage = renderTerraformUiRawMessage(
    'outputs',
    `"outputs":${outputs}`,
    `Outputs: ${state.outputs.properties.length}`,
  );
  return `${summary}\n${outputMessage}\n`;
}

export function renderActionApplyEvent(event: ActionApplyEvent, json: boolean): string {
  const trigger = event.trigger;
  const subject = trigger.kind === 'invoke' ? 'triggered by CLI' : `triggered by ${trigger.resource_address}`;
  const message = event.phase === 'start' ? `Action started: ${event.address} (${subject})`
    : event.phase === 'progress' ? `Action ${event.address} (${subject}): ${event.message ?? ''}`
      : `Action ${event.phase}: ${event.address} (${subject})`;
  if (!json) return `${message}\n`;
  const match = /(?:^|\.)(action)\.([^.]+)\.([^\[]+)(?:\[(.*)\])?$/.exec(event.address);
  const type = match?.[2] ?? '';
  const name = match?.[3] ?? '';
  const module = event.address.slice(0, Math.max(0, event.address.length - (match?.[0].length ?? 0)));
  let key: string | number | null = null;
  try { if (match?.[4]) key = JSON.parse(match[4]) as string | number; } catch { /* Keep the unkeyed address. */ }
  const action = { addr: event.address, module, action: event.address.slice(module.length + (module ? 1 : 0)),
    implied_provider: type.split('_', 1)[0], action_type: type, action_name: name, action_key: key };
  const hook = trigger.kind === 'invoke' ? { action, invoke: {} } : {
    action, lifecycle: { resource: terraformUiResourceAddress(trigger.resource_address), trigger_index: trigger.block_index,
      actions_index: trigger.action_index, trigger_event: actionEventName(trigger.event), on_failure: actionFailureName(trigger.on_failure) },
  };
  if (event.message !== undefined) Object.assign(hook, { message: event.message });
  const typeName = event.phase === 'failed' ? 'action_errored' : `action_${event.phase}`;
  return `${renderTerraformUiMessage(typeName, { hook }, message, event.phase === 'failed' ? 'error' : 'info')}\n`;
}

function terraformUiActionAddress(action: ProviderActionInvocation): Record<string, unknown> {
  const address = actionInstanceAddress(action.type_name, action.action_name, action.instance_key, action.module_address);
  const relative = actionInstanceAddress(action.type_name, action.action_name, action.instance_key);
  return { addr: address, module: action.module_address ?? '', action: relative, implied_provider: action.type_name.split('_', 1)[0],
    action_type: action.type_name, action_name: action.action_name, action_key: action.instance_key?.value ?? null };
}

function actionEventName(event: string): string {
  return event.split('_').map((part) => part[0]!.toUpperCase() + part.slice(1)).join('');
}

function actionFailureName(failure: string): string {
  return `ActionOnFailure${failure[0]!.toUpperCase()}${failure.slice(1)}`;
}

export function renderTerraformUiDiagnostic(diagnostic: Diagnostic): string {
  const severity = diagnostic.severity;
  const label = severity === 'warning' ? 'Warning' : 'Error';
  const message = diagnostic.detail
    ? `${label}: ${diagnostic.summary}\n\n${diagnostic.detail}`
    : `${label}: ${diagnostic.summary}`;
  return `${renderTerraformUiMessage('diagnostic', {
    diagnostic: {
      severity,
      summary: diagnostic.summary,
      detail: diagnostic.detail ?? '',
      ...(diagnostic.range ? { range: terraformUiRange(diagnostic.range) } : {}),
    },
  }, message, severity === 'warning' ? 'warn' : 'error')}\n`;
}

export function renderTerraformUiLog(message: string): string {
  return `${renderTerraformUiMessage('log', {}, message)}\n`;
}

export function renderTargetingWarning(json: boolean): string {
  const diagnostic: Diagnostic = {
    severity: 'warning',
    summary: 'Resource targeting is in effect',
    detail: 'You are creating a plan with the -target option, which means that the result of this plan may not represent all of the changes requested by the current configuration.\n\nThe -target option is intended for exceptional situations such as recovering from errors or when Terraform specifically recommends it.',
  };
  return json ? renderTerraformUiDiagnostic(diagnostic) : `\nWarning: ${diagnostic.summary}\n\n${diagnostic.detail}\n`;
}

export function renderConfigGenerationWarning(json: boolean): string {
  const diagnostic: Diagnostic = {
    severity: 'warning',
    summary: 'Config generation is experimental',
    detail: 'Generating configuration during import is currently experimental, and the generated configuration format may change in future versions.',
  };
  return json ? renderTerraformUiDiagnostic(diagnostic) : `\nWarning: ${diagnostic.summary}\n\n${diagnostic.detail}\n`;
}

function renderPlanChangeMessage(change: PlanChange, previousAddress?: string): string {
  const action = change.action === 'forget'
    ? 'remove'
    : change.imported && (change.action === 'create' || change.action === 'no-op')
      ? 'import'
      : change.action;
  const displayAction = change.action === 'forget' ? 'forget' : action;
  const payload: Record<string, unknown> = {
    change: {
      resource: terraformUiResourceAddress(change.address),
      ...(previousAddress ? { previous_resource: terraformUiResourceAddress(previousAddress) } : {}),
      action,
      ...(change.imported && change.import_id !== undefined ? { importing: { id: change.import_id } } : {}),
      ...(change.imported && change.import_identity !== undefined ? { importing: { identity: JSON.parse(change.import_identity) as unknown } } : {}),
      ...(change.reason ? { reason: terraformUiReason(change.reason, change.action) } : {}),
    },
  };
  if (!payload.change || typeof payload.change !== 'object') throw new Error('Plan change could not be rendered.');
  return renderTerraformUiMessage(
    'planned_change',
    payload,
    `${change.address}: Plan to ${displayAction}`,
  );
}

export function renderPlannedDataReadEvent(event: PlannedDataReadEvent, json: boolean): string {
  const seconds = event.elapsedSeconds ?? 0;
  const value = event.value;
  let id: { key: string; value: string } | undefined;
  if (value?.state === 'known' && value.type.kind === 'object' && !isSensitiveMark(value)) {
    const attributes = value.value as ReadonlyMap<string, TerraformValue>;
    for (const key of ['id', 'name']) {
      const attribute = attributes.get(key);
      if (attribute?.state === 'known' && attribute.type.kind === 'string' && !isSensitiveMark(attribute) && !attribute.ephemeral) {
        id = { key, value: attribute.value as string };
        break;
      }
    }
  }
  const suffix = id?.value ? ` [${id.key}=${id.value}]` : '';
  if (!json) {
    if (event.phase === 'errored') return '';
    return `${event.address}: ${event.phase === 'start' ? 'Reading...' : `Read complete after ${seconds}s${suffix}`}\n`;
  }
  const message = `${event.address}: ${event.phase === 'start' ? 'Refreshing...'
    : event.phase === 'complete' ? `Refresh complete after ${seconds}s${suffix}` : `Refresh errored after ${seconds}s`}`;
  const hook = {
    resource: terraformUiResourceAddress(event.address), action: 'read',
    ...(event.phase !== 'start' ? { elapsed_seconds: seconds } : {}),
    ...(id?.value && event.phase === 'complete' ? { id_key: id.key, id_value: id.value } : {}),
  };
  return `${renderTerraformUiMessage(`apply_${event.phase}`, { hook }, message, event.phase === 'errored' ? 'error' : 'info')}\n`;
}

function terraformUiResourceAddress(address: string): Record<string, unknown> {
  const details = stateAddressDetails(address);
  const key = details.indexKey?.kind === 'string'
    ? details.indexKey.value
    : details.indexKey?.kind === 'number'
      ? details.indexKey.value
      : null;
  const base = `${details.mode === 'data' ? 'data.' : ''}${details.type}.${details.name}`;
  const keySuffix = key === null ? '' : typeof key === 'number' ? `[${key}]` : `[${JSON.stringify(key)}]`;
  const module = details.module ?? '';
  const resource = `${base}${keySuffix}`;
  return {
    addr: address,
    module,
    resource,
    implied_provider: details.type.split('_', 1)[0] ?? details.type,
    resource_type: details.type,
    resource_name: details.name,
    resource_key: key,
  };
}

function terraformUiReason(reason: string, action: PlanChange['action']): string | undefined {
  if (action === 'replace' && reason === 'replace by request') return 'requested';
  if (action === 'replace' && reason === 'replace by triggers') return 'replace_triggered_by';
  if (action === 'replace' && reason === 'resource is tainted') return 'tainted';
  if (action === 'replace' && reason === 'cannot update') return 'cannot_update';
  if (action === 'delete' && ['removed from configuration', 'instance removed from configuration'].includes(reason)) {
    return 'delete_because_no_resource_config';
  }
  return undefined;
}

function planChangeCounts(changes: readonly PlanChange[]): { readonly add: number; readonly change: number; readonly import: number; readonly remove: number } {
  return {
    add: changes.filter((change) => change.action === 'create' || change.action === 'replace').length,
    change: changes.filter((change) => change.action === 'update').length,
    import: changes.filter((change) => change.imported).length,
    remove: changes.filter((change) => change.action === 'delete' || change.action === 'replace' || change.action === 'forget').length,
  };
}

function renderPlannedOutputActions(plan: ExecutionPlan): Record<string, { readonly action: string; readonly sensitive: boolean }> {
  let before = new Map<string, StateOutputValue>();
  if (plan.prior_state_snapshot !== undefined) {
    const prior = parseStateFile(plan.prior_state_snapshot, 'saved plan prior state');
    if (!prior.state || prior.diagnostics.length > 0) return {};
    before = stateOutputValues(prior.state);
  }

  let after: Map<string, StateOutputValue>;
  if (plan.planned_outputs !== undefined) {
    after = plannedOutputValues(plan.planned_outputs);
  } else {
    const planned = parseStateFile(plan.resulting_state, 'saved plan result state');
    if (!planned.state || planned.diagnostics.length > 0) return {};
    after = stateOutputValues(planned.state);
  }

  const result: Record<string, { action: string; sensitive: boolean }> = {};
  for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    if (plan.targeted && !after.has(name)) continue;
    const oldValue = before.get(name);
    const newValue = after.get(name);
    const action = !oldValue ? 'create'
      : !newValue ? 'delete'
        : sameOutput(oldValue, newValue) ? 'noop' : 'update';
    if (action !== 'noop') result[name] = { action, sensitive: newValue?.sensitive ?? oldValue?.sensitive ?? false };
  }
  return result;
}

interface StateOutputValue {
  readonly value?: TerraformValue;
  readonly type?: TerraformType;
  readonly sensitive: boolean;
}

function plannedOutputValues(outputs: NonNullable<ExecutionPlan['planned_outputs']>): Map<string, StateOutputValue> {
  const result = new Map<string, StateOutputValue>();
  for (const output of outputs) {
    let encodedType: unknown;
    try {
      encodedType = JSON.parse(output.type) as unknown;
    } catch (error) {
      throw new Error(`Saved plan output ${JSON.stringify(output.name)} has an invalid type.`, { cause: error });
    }
    const type = terraformTypeFromConstraintJson(encodedType);
    const value = decodeDynamicValue({ msgpack: Buffer.from(output.value, 'base64') }, type);
    result.set(output.name, { value, type, sensitive: output.sensitive });
  }
  return result;
}

function stateOutputValues(state: StateFileV4): Map<string, StateOutputValue> {
  const result = new Map<string, StateOutputValue>();
  for (const output of state.outputs.properties) {
    if (output.value.kind !== 'object') continue;
    const fields = new Map(output.value.properties.map((property) => [property.key, property.value]));
    const sensitive = fields.get('sensitive');
    const value = fields.get('value');
    const type = fields.get('type');
    const decodedType = type
      ? terraformTypeFromConstraintJson(JSON.parse(renderJson(type)) as unknown)
      : undefined;
    const decodedValue = value
      ? decodedType
        ? decodeDynamicValue({ json: Buffer.from(renderJson(value)) }, decodedType)
        : terraformValueFromJson(value)
      : undefined;
    result.set(output.key, {
      ...(decodedValue ? { value: decodedValue } : {}),
      ...(decodedType ? { type: decodedType } : {}),
      sensitive: sensitive?.kind === 'boolean' && sensitive.value,
    });
  }
  return result;
}

function sameOutput(left: StateOutputValue, right: StateOutputValue): boolean {
  return left.sensitive === right.sensitive
    && (!left.type || !right.type || terraformTypesEqual(left.type, right.type))
    && ((!left.value && !right.value) || (!!left.value && !!right.value && terraformValuesEqual(left.value, right.value)));
}

function terraformTypesEqual(left: TerraformType, right: TerraformType): boolean {
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case 'list':
    case 'set':
    case 'map':
      return right.kind === left.kind && terraformTypesEqual(left.elementType, right.elementType);
    case 'tuple':
      return right.kind === 'tuple' && left.elements.length === right.elements.length
        && left.elements.every((type, index) => terraformTypesEqual(type, right.elements[index]!));
    case 'object':
      return right.kind === 'object' && left.attributes.size === right.attributes.size
        && [...left.attributes].every(([name, type]) => {
          const other = right.attributes.get(name);
          return other !== undefined && terraformTypesEqual(type, other);
        });
    case 'string':
    case 'number':
    case 'bool':
    case 'dynamic':
    case 'null':
      return true;
  }
}

function renderTerraformUiMessage(
  type: string,
  additional: Record<string, unknown>,
  message: string,
  level = 'info',
): string {
  return JSON.stringify({
    '@level': level,
    '@message': message,
    '@module': 'terraform.ui',
    '@timestamp': new Date().toISOString(),
    ...additional,
    type,
  });
}

function renderTerraformUiRawMessage(type: string, additionalJson: string, message: string, level = 'info'): string {
  return `{"@level":${JSON.stringify(level)},"@message":${JSON.stringify(message)},"@module":"terraform.ui",`
    + `"@timestamp":${JSON.stringify(new Date().toISOString())},${additionalJson},"type":${JSON.stringify(type)}}`;
}

function renderAppliedOutputValues(state: StateFileV4): string {
  const outputs = [...state.outputs.properties].sort((left, right) => left.key.localeCompare(right.key));
  return `{${outputs.map(({ key, value }) => {
    if (value.kind !== 'object') return `${JSON.stringify(key)}:{"sensitive":false}`;
    const fields = new Map(value.properties.map((property) => [property.key, property.value]));
    const sensitivity = fields.get('sensitive');
    const sensitive = sensitivity?.kind === 'boolean' && sensitivity.value;
    const type = fields.get('type');
    const outputValue = fields.get('value');
    const entries = [
      `"sensitive":${sensitive}`,
      ...(type ? [`"type":${renderJson(type)}`] : []),
      ...(!sensitive && outputValue ? [`"value":${renderJson(outputValue)}`] : []),
    ];
    return `${JSON.stringify(key)}:{${entries.join(',')}}`;
  }).join(',')}}`;
}

function terraformUiRange(range: NonNullable<Diagnostic['range']>): Record<string, unknown> {
  return {
    filename: range.filename,
    start: { line: range.start.line, column: range.start.column, byte: range.start.offset },
    end: { line: range.end.line, column: range.end.column, byte: range.end.offset },
  };
}

