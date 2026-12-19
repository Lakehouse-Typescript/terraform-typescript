import { setTimeout as delay } from 'node:timers/promises';
import { parseHclJson } from '../hcl/json.js';
import {
  hcpApiRequest, hcpExecutionWorkspace, readHcpApiResource, readHcpDownload, readHcpRunLog,
  uploadHcpConfiguration, type HcpApiResource, type HcpStateLocation,
} from '../state/hcp-backend.js';
import { renderJson } from '../state/statefile.js';
import { TERRAFORM_CORE_VERSION } from '../version.js';
import { hcpConfigurationRoot, withHcpConfigurationArchive } from './hcp-configuration.js';
import { formatHumanPlanDetails } from './plan-human-output.js';
import { renderPlan, type ExecutionPlan, type PlanChange } from './planning.js';
import { renderPlanTerraformUiOutput, renderTerraformUiLog, type ExternalPlanAction } from './plan-ui-output.js';

export interface HcpRemoteWorkspace {
  readonly location: HcpStateLocation;
  readonly workspace: HcpApiResource;
}

export interface HcpRemoteRunOptions {
  readonly directory: string;
  readonly operation: 'plan' | 'apply';
  readonly mode: 'normal' | 'destroy' | 'refresh-only';
  readonly savedPlan: boolean;
  readonly refresh: boolean;
  readonly minimalRefresh?: boolean;
  readonly targets: readonly string[];
  readonly replacements: readonly string[];
  readonly variables: readonly { readonly key: string; readonly value: string }[];
  readonly invokeAction?: string;
  readonly generateConfig?: boolean;
}

export interface HcpRemoteRun {
  readonly id: string;
  readonly status: string;
  readonly mode: 'normal' | 'destroy' | 'refresh-only';
  readonly changed: boolean;
  readonly confirmable: boolean;
  readonly discardable: boolean;
  readonly cancelable: boolean;
  readonly planId?: string;
  readonly applyId?: string;
}

export interface HcpPlanBookmark {
  readonly remote_plan_format: 1;
  readonly run_id: string;
  readonly hostname: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function relation(resource: HcpApiResource, name: string): string | undefined {
  const relationship = resource.relationships[name];
  return record(relationship) && record(relationship.data) ? text(relationship.data.id) : undefined;
}

function runId(value: string): string {
  if (!/^run-[A-Za-z0-9]+$/u.test(value)) throw new Error('The HCP Terraform run ID is invalid.');
  return value;
}

export function parseHcpPlanBookmark(source: string): HcpPlanBookmark | undefined {
  let value: unknown;
  try { value = JSON.parse(source); } catch { return undefined; }
  if (!record(value) || !('remote_plan_format' in value)) return undefined;
  if (value.remote_plan_format !== 1 || !text(value.run_id) || !text(value.hostname)) {
    throw new Error('The HCP Terraform saved plan bookmark is invalid.');
  }
  return { remote_plan_format: 1, run_id: runId(value.run_id as string), hostname: value.hostname as string };
}

export async function hcpRemoteWorkspace(location: HcpStateLocation): Promise<HcpRemoteWorkspace | undefined> {
  const workspace = await hcpExecutionWorkspace(location);
  const mode = workspace.attributes['execution-mode'];
  if (mode === 'local') return undefined;
  if (mode !== 'remote' && mode !== 'agent') throw new Error('HCP Terraform returned an unknown workspace execution mode.');
  return { location, workspace };
}

export function hcpRunUrl(context: HcpRemoteWorkspace, id: string): string {
  const { hostname, organization } = context.location.client.settings;
  return 'https://' + hostname + '/app/' + encodeURIComponent(organization) + '/workspaces/'
    + encodeURIComponent(context.location.remoteName) + '/runs/' + runId(id);
}

export function hcpPlanBookmark(context: HcpRemoteWorkspace, run: HcpRemoteRun): HcpPlanBookmark {
  return { remote_plan_format: 1, run_id: run.id, hostname: context.location.client.settings.hostname };
}

export async function startHcpRun(context: HcpRemoteWorkspace, options: HcpRemoteRunOptions): Promise<HcpRemoteRun> {
  const { location, workspace } = context;
  const permissions = record(workspace.attributes.permissions) ? workspace.attributes.permissions : {};
  const vcs = workspace.attributes['vcs-repo'] || relation(workspace, 'vcs-repo');
  if (permissions['can-queue-run'] === false) throw new Error('HCP Terraform plan permission is required.');
  if (options.operation === 'apply' && permissions['can-queue-apply'] === false && permissions['can-update'] !== true) {
    throw new Error('HCP Terraform apply permission is required.');
  }
  if (vcs && (options.operation === 'apply' || options.savedPlan)) {
    throw new Error('Use the VCS workflow to apply changes to this HCP Terraform workspace.');
  }
  if (options.minimalRefresh) {
    const ping = await hcpApiRequest(location, 'ping');
    const version = ping.headers.get('TFP-API-Version')?.match(/^(\d+)\.(\d+)(?:\.\d+)?(?:[-+].*)?$/);
    await ping.text();
    if (!version || Number(version[1]) < 2 || Number(version[1]) === 2 && Number(version[2]) < 7) {
      throw new Error('The host ' + location.client.settings.hostname + ' does not support -minimal-refresh. Use a version supporting minimal refresh or run without this option.');
    }
  }
  const workingDirectory = text(workspace.attributes['working-directory']) ?? '';
  const root = hcpConfigurationRoot(options.directory, workingDirectory);
  let configurationId = '';
  await withHcpConfigurationArchive(root, async (archive) => {
    const version = await readHcpApiResource(await hcpApiRequest(location,
      'workspaces/' + encodeURIComponent(workspace.id) + '/configuration-versions', {
        method: 'POST', body: { data: { type: 'configuration-versions', attributes: {
          'auto-queue-runs': false, speculative: options.operation === 'plan' && !options.savedPlan,
          provisional: options.savedPlan,
        } } },
      }));
    configurationId = version.id;
    const uploadUrl = text(version.attributes['upload-url']);
    if (!uploadUrl) throw new Error('HCP Terraform did not provide a configuration upload URL.');
    await uploadHcpConfiguration(location, uploadUrl, archive);
  });
  let uploaded = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const version = await readHcpApiResource(await hcpApiRequest(location,
      'configuration-versions/' + encodeURIComponent(configurationId)));
    const status = version.attributes.status;
    if (status === 'uploaded') { uploaded = true; break; }
    if (status === 'errored') throw new Error('HCP Terraform could not process the configuration.');
    await delay(1000);
  }
  if (!uploaded) throw new Error('Timed out waiting for HCP Terraform to process the configuration.');
  const attributes = {
    'auto-apply': false, 'plan-only': options.operation === 'plan' && !options.savedPlan,
    'save-plan': options.savedPlan, refresh: options.refresh,
    'is-destroy': options.mode === 'destroy', 'refresh-only': options.mode === 'refresh-only',
    ...(options.minimalRefresh ? { 'minimal-refresh': true } : {}),
    ...(options.targets.length ? { 'target-addrs': options.targets } : {}),
    ...(options.replacements.length ? { 'replace-addrs': options.replacements } : {}),
    ...(options.variables.length ? { variables: options.variables } : {}),
    ...(options.invokeAction ? { 'invoke-action-addrs': [options.invokeAction] } : {}),
    ...(options.generateConfig ? { 'allow-config-generation': true } : {}),
  };
  const created = await readHcpApiResource(await hcpApiRequest(location, 'runs', { method: 'POST',
    body: { data: { type: 'runs', attributes, relationships: {
      workspace: { data: { type: 'workspaces', id: workspace.id } },
      'configuration-version': { data: { type: 'configuration-versions', id: configurationId } },
    } } },
  }));
  return readHcpRun(context, runId(created.id));
}

export async function readHcpRun(context: HcpRemoteWorkspace, id: string): Promise<HcpRemoteRun> {
  const resource = await readHcpApiResource(await hcpApiRequest(context.location, 'runs/' + runId(id), {
    query: new URLSearchParams({ include: 'workspace,plan,apply' }),
  }));
  if (resource.id !== id || relation(resource, 'workspace') !== context.workspace.id) {
    throw new Error('The HCP Terraform saved plan belongs to a different workspace.');
  }
  const status = text(resource.attributes.status);
  if (!status) throw new Error('HCP Terraform returned a run without a status.');
  const actions = record(resource.attributes.actions) ? resource.attributes.actions : {};
  const planId = relation(resource, 'plan');
  const applyId = relation(resource, 'apply');
  return { id, status, mode: resource.attributes['is-destroy'] === true ? 'destroy'
    : resource.attributes['refresh-only'] === true ? 'refresh-only' : 'normal', changed: resource.attributes['has-changes'] === true,
    confirmable: actions['is-confirmable'] === true, discardable: actions['is-discardable'] === true,
    cancelable: actions['is-cancelable'] === true,
    ...(planId ? { planId } : {}), ...(applyId ? { applyId } : {}) };
}

export async function waitHcpRun(
  context: HcpRemoteWorkspace, initial: HcpRemoteRun, phase: 'plan' | 'apply', lockTimeoutMs = 0,
): Promise<HcpRemoteRun> {
  let run = initial;
  const deadline = Date.now() + lockTimeoutMs;
  while (true) {
    if (['errored', 'canceled', 'force_canceled', 'discarded', 'policy_override', 'policy_soft_failed',
      'post_plan_awaiting_decision'].includes(run.status)) return run;
    if (phase === 'plan' && (run.confirmable || ['planned_and_finished', 'planned_and_saved', 'applied'].includes(run.status))) return run;
    if (phase === 'apply' && ['applied', 'planned_and_finished'].includes(run.status)) return run;
    if (phase === 'plan' && lockTimeoutMs > 0 && run.status === 'pending' && Date.now() >= deadline && run.cancelable) {
      const response = await hcpApiRequest(context.location, 'runs/' + run.id + '/actions/cancel', { method: 'POST', body: {} });
      await response.body?.cancel();
      throw new Error('Timed out waiting for the HCP Terraform workspace lock. Run ' + run.id + ' was canceled.');
    }
    const active = ['pending', 'fetching', 'fetching_completed', 'pre_plan_running', 'pre_plan_completed', 'queuing',
      'plan_queued', 'planning', 'planned', 'cost_estimating', 'cost_estimated', 'policy_checking', 'policy_checked',
      'post_plan_running', 'post_plan_completed', 'confirmed', 'pre_apply_running', 'pre_apply_completed',
      'queuing_apply', 'apply_queued', 'applying', 'post_apply_running', 'post_apply_completed', 'planned_and_saved'];
    if (!active.includes(run.status)) throw new Error('HCP Terraform returned an unrecognized run status: ' + run.status + '.');
    const remaining = deadline - Date.now();
    await delay(phase === 'plan' && lockTimeoutMs > 0 && run.status === 'pending' && remaining > 0
      ? Math.min(1000, Math.max(1, remaining)) : 1000);
    run = await readHcpRun(context, run.id);
  }
}

export async function approveHcpRun(context: HcpRemoteWorkspace, run: HcpRemoteRun): Promise<HcpRemoteRun> {
  const permissions = record(context.workspace.attributes.permissions) ? context.workspace.attributes.permissions : {};
  if (context.workspace.attributes['vcs-repo'] || relation(context.workspace, 'vcs-repo')) {
    throw new Error('Use the VCS workflow to apply changes to this HCP Terraform workspace.');
  }
  if (permissions['can-queue-apply'] === false && permissions['can-update'] !== true) {
    throw new Error('HCP Terraform apply permission is required.');
  }
  const current = await readHcpRun(context, run.id);
  if (!current.confirmable) throw new Error('The HCP Terraform run is no longer available for approval.');
  const response = await hcpApiRequest(context.location, 'runs/' + current.id + '/actions/apply', { method: 'POST', body: {} });
  await response.body?.cancel();
  return readHcpRun(context, current.id);
}

export async function discardHcpRun(context: HcpRemoteWorkspace, run: HcpRemoteRun): Promise<void> {
  const current = await readHcpRun(context, run.id);
  if (!current.discardable) return;
  const response = await hcpApiRequest(context.location, 'runs/' + current.id + '/actions/discard', { method: 'POST', body: {} });
  await response.body?.cancel();
}

export function assertHcpRunSucceeded(run: HcpRemoteRun): void {
  if (['errored', 'canceled', 'force_canceled', 'discarded', 'policy_override', 'policy_soft_failed',
    'post_plan_awaiting_decision'].includes(run.status)) {
    throw new Error('HCP Terraform run ' + run.id + ' ended or requires attention with status ' + run.status + '.');
  }
}

export async function hcpRunLogs(
  context: HcpRemoteWorkspace, run: HcpRemoteRun, phase: 'plan' | 'apply', json: boolean, structuredPlan = false,
): Promise<string> {
  const id = phase === 'plan' ? run.planId : run.applyId;
  if (!id) return '';
  const resource = await readHcpApiResource(await hcpApiRequest(context.location,
    (phase === 'plan' ? 'plans/' : 'applies/') + encodeURIComponent(id)));
  const url = text(resource.attributes['log-read-url']);
  if (!url) return '';
  let logs = await readHcpRunLog(context.location, url);
  if (phase === 'plan' && structuredPlan) {
    const rendered = new Set(['version', 'planned_change', 'change_summary', 'outputs', 'resource_drift', 'planned_action_invocation']);
    logs = logs.split('\n').filter((line) => {
      try { const entry: unknown = JSON.parse(line); return !record(entry) || !rendered.has(text(entry.type) ?? ''); }
      catch { return true; }
    }).join('\n');
  }
  if (!json) {
    return logs.split('\n').map((line) => {
      try { const entry: unknown = JSON.parse(line); return record(entry) ? text(entry['@message']) ?? line : line; }
      catch { return line; }
    }).join('\n') + (logs && !logs.endsWith('\n') ? '\n' : '');
  }
  return logs.split('\n').filter(Boolean).map((line) => {
    try {
      const entry: unknown = JSON.parse(line);
      if (record(entry) && text(entry.type) && text(entry['@message'])) return line + '\n';
    } catch {}
    return renderTerraformUiLog(line);
  }).join('');
}

export async function hcpPlanJson(context: HcpRemoteWorkspace, run: HcpRemoteRun, redacted: boolean): Promise<string> {
  if (!run.planId) throw new Error('The HCP Terraform run has no plan.');
  return readHcpDownload(context.location, 'plans/' + encodeURIComponent(run.planId)
    + (redacted ? '/json-output-redacted' : '/json-output'));
}

function planChanges(items: unknown): { changes: PlanChange[]; reads: string[]; moves: { from: string; to: string }[] } {
  const changes: PlanChange[] = [];
  const reads: string[] = [];
  const moves: { from: string; to: string }[] = [];
  if (!Array.isArray(items)) return { changes, reads, moves };
  for (const item of items) {
    if (!record(item) || !text(item.address) || !record(item.change) || !Array.isArray(item.change.actions)) {
      throw new Error('HCP Terraform returned an invalid resource change.');
    }
    const actions = item.change.actions;
    const address = item.address as string;
    if (text(item.previous_address) && item.previous_address !== address) moves.push({ from: item.previous_address as string, to: address });
    if (actions.length === 1 && actions[0] === 'read') { reads.push(address); continue; }
    const imported = !!item.change.importing;
    if (actions.length === 1 && actions[0] === 'no-op' && !imported) continue;
    const replacement = actions.length === 2 && actions.includes('create') && actions.includes('delete');
    const action = replacement ? 'replace' : actions.length === 1 ? actions[0] : undefined;
    if (action !== 'create' && action !== 'update' && action !== 'delete' && action !== 'replace' && action !== 'forget'
      && !(action === 'no-op' && imported)) throw new Error('HCP Terraform returned an unsupported resource change.');
    changes.push({ address, action, ...(action === 'replace' ? { create_before_destroy: actions[0] === 'create' } : {}),
      ...(text(item.deposed) ? { deposed_key: item.deposed as string } : {}),
      ...(imported ? { imported: true } : {}),
      ...(text(item.change.generated_config) ? { generated_config: item.change.generated_config as string } : {}) });
  }
  return { changes, reads, moves };
}

export function renderHcpPlan(
  source: string, context: HcpRemoteWorkspace, jsonUi: boolean,
  mode: 'normal' | 'destroy' | 'refresh-only' = 'normal', expectedChanges = false,
): string {
  const document: unknown = JSON.parse(source);
  if (!record(document)) throw new Error('HCP Terraform returned an invalid plan.');
  const parsed = parseHclJson(source, '<HCP Terraform plan>');
  if (parsed.diagnostics.length || parsed.value?.kind !== 'object') throw new Error('HCP Terraform returned an invalid plan.');
  const property = (name: string) => parsed.value?.kind === 'object'
    ? parsed.value.properties.find((item) => item.key === name)?.value : undefined;
  const outputs = record(document.output_changes) ? document.output_changes : {};
  const { changes, reads, moves } = planChanges(document.resource_changes);
  const drift = planChanges(document.resource_drift);
  const actions: ExternalPlanAction[] = Array.isArray(document.action_invocations) ? document.action_invocations.flatMap((item) => {
    if (!record(item) || !text(item.address)) throw new Error('HCP Terraform returned an invalid action invocation.');
    const trigger = record(item.lifecycle_action_trigger) ? item.lifecycle_action_trigger : {};
    return [{ address: item.address as string,
      ...(text(trigger.triggering_resource_address) ? { resource: trigger.triggering_resource_address as string } : {}),
      ...(text(trigger.action_trigger_event) ? { event: trigger.action_trigger_event as string } : {}),
      ...(typeof trigger.action_trigger_block_index === 'number' ? { blockIndex: trigger.action_trigger_block_index } : {}),
      ...(typeof trigger.actions_list_index === 'number' ? { actionsIndex: trigger.actions_list_index } : {}),
      ...(text(trigger.on_failure) ? { onFailure: trigger.on_failure as string } : {}) }];
  }) : [];
  const outputActions: Record<string, { action: string; sensitive: boolean }> = {};
  for (const [name, value] of Object.entries(outputs)) {
    if (!record(value) || !Array.isArray(value.actions)) continue;
    const action = value.actions[0];
    if (action === 'create' || action === 'update' || action === 'delete') {
      outputActions[name] = { action, sensitive: value.after_sensitive === true || value.before_sensitive === true };
    }
  }
  const outputsChanged = Object.values(outputs).some((value) => record(value) && Array.isArray(value.actions)
    && !value.actions.includes('no-op'));
  const plan: ExecutionPlan = { format_version: 1, terraform_version: TERRAFORM_CORE_VERSION, planning_mode: mode,
    directory: '', workspace: context.location.workspace, state_file: '', prior_serial: '0', prior_lineage: '',
    changes, data_reads: reads, moved_addresses: moves, outputs_changed: outputsChanged,
    changed: !!(changes.length || reads.length || moves.length || actions.length || outputsChanged
      || mode === 'refresh-only' && drift.changes.length), resulting_state: '' };
  if (expectedChanges && !plan.changed) throw new Error('HCP Terraform returned a plan with changes that could not be displayed.');
  if (jsonUi) return renderPlanTerraformUiOutput(plan, { actions, outputs: outputActions, drift: drift.changes });
  const resourceJson = property('resource_changes');
  const outputJson = property('output_changes');
  const details = formatHumanPlanDetails(resourceJson ? renderJson(resourceJson, 0) : '[]', outputJson ? renderJson(outputJson, 0) : '{}');
  let driftText = '';
  const driftJson = property('resource_drift');
  if (driftJson && drift.changes.length) {
    const driftDetails = formatHumanPlanDetails(renderJson(driftJson, 0), '{}');
    const lines = ['Note: Objects have changed outside of Terraform', ''];
    for (const change of drift.changes) {
      const key = change.deposed_key ? change.address + '#' + change.deposed_key : change.address;
      const header = driftDetails.headers.get(key);
      const marker = change.action === 'delete' ? '-' : change.action === 'create' ? '+' : '~';
      lines.push('  # ' + change.address + ' has changed');
      if (header) lines.push('  ' + marker + ' ' + header + ' {', ...(driftDetails.resources.get(key) ?? []), '    }');
    }
    driftText = lines.join('\n') + '\n\n';
  }
  return driftText + renderPlan(plan, actions, details);
}
