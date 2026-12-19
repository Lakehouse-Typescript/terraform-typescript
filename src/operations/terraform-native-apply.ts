import { decode as decodeMessagePack } from '@msgpack/msgpack';
import { resolve } from 'node:path';
import type { ConfigurationLoadResult } from '../config/loader.js';
import type { Block, LiteralExpression } from '../hcl/ast.js';
import { parseHcl } from '../hcl/parser.js';
import { referencesInExpression } from '../hcl/references.js';
import { parseTerraformModuleAddress, parseTerraformProviderAddress } from '../modules/address.js';
import type { ModuleInstallationResult, ModuleNode } from '../modules/installer.js';
import { buildProviderModuleExecutionPlan } from '../modules/planning.js';
import { decodeDynamicValue, encodeDynamicValue } from '../providers/dynamic-value.js';
import { parseLockedProviderSelections, readLockedProviderSelections } from '../providers/schema.js';
import { dynamicType, toJsonText, withSensitivePath, type TerraformValue } from '../runtime/value.js';
import { serializedSensitiveAttributePaths } from '../state/sensitive-attributes.js';
import { stateLocationForBackend } from '../state/local-backend.js';
import { stateAddressDetails } from '../state/move.js';
import { forgetStateAddresses } from '../state/forget.js';
import { advanceStateSerial, parseStateFile, renderJson, stateInstances } from '../state/statefile.js';
import { terraformDataType } from '../state/terraform-data.js';
import { TERRAFORM_CORE_VERSION } from '../version.js';
import { buildExecutionPlanWithOutputs, planVariableMetadata, PlanningError, terraformDataAddress, type ExecutionPlan, type InstanceKey, type OutputResult, type PlanConfigurationModuleSnapshot, type ProviderActionInvocation, type ProviderDataRemovalOperation } from './planning.js';
import type { CheckResult, CheckStatus, NativeConditionResult } from './checks.js';
import { actionConfiguration, actionInstanceAddress, parseActionTrigger, parseInvokeActionAddress } from './action-triggers.js';
import { conditionConfigAddress, configuredConditions } from './condition-results.js';
import { matchesPlannedValue } from './planned-value.js';
import { buildProviderExecutionPlanWithOutputs, type NativeDataChange, type NativeProviderChange } from './provider-planning.js';
import { planBytes, planInteger, planMessages, planString, type PlanMessage, type TerraformPlanArchive } from './terraform-plan-archive.js';
import { readPlanConfiguration } from './terraform-plan-config.js';
import { planPathValues, planValuePath } from './terraform-plan-path.js';
import { createTargetSelection, parseTargetAddress, type TargetAddress } from './targeting.js';
import { loadProviderSchemas } from './plan-json-output.js';
import { containsUnknown } from './provider-data-plan.js';
import { buildRemovedProvisionerPlans, prepareRemovedBlockDefinitions } from './removed-blocks.js';
import { readPlanBackendConfig, supportsPlanBackend } from './terraform-backend-schema.js';

const pureFunctions = new Set([
  'abs', 'alltrue', 'anytrue', 'base64decode', 'base64encode', 'base64gzip', 'base64sha256', 'base64sha512',
  'basename', 'can', 'ceil', 'chomp', 'chunklist', 'cidrhost', 'cidrnetmask', 'cidrsubnet', 'cidrsubnets',
  'coalesce', 'coalescelist', 'compact', 'concat', 'contains', 'convert', 'csvdecode', 'dirname', 'distinct',
  'element', 'endswith', 'ephemeralasnull', 'flatten', 'floor', 'format', 'formatdate', 'formatlist',
  'indent', 'index', 'issensitive', 'join', 'jsondecode', 'jsonencode', 'keys', 'length', 'log', 'lookup',
  'lower', 'matchkeys', 'max', 'md5', 'merge', 'min', 'nonsensitive', 'one', 'parseint', 'pow', 'range',
  'regex', 'regexall', 'replace', 'reverse', 'rsadecrypt', 'sensitive', 'setintersection', 'setproduct',
  'setsubtract', 'setunion', 'sha1', 'sha256', 'sha512', 'signum', 'slice', 'sort', 'split', 'startswith',
  'strcontains', 'strrev', 'substr', 'sum', 'textdecodebase64', 'textencodebase64', 'timeadd', 'timecmp',
  'title', 'tobool', 'tolist', 'tomap', 'tonumber', 'toset', 'tostring', 'transpose', 'trim', 'trimprefix',
  'trimspace', 'trimsuffix', 'try', 'upper', 'urlencode', 'uuidv5', 'values', 'yamldecode', 'yamlencode', 'zipmap',
  'list', 'map', 'object', 'optional', 'set', 'tuple',
]);

export interface NativeApplyPlan {
  readonly plan: ExecutionPlan;
  readonly backendType: string;
  readonly backend: Readonly<Record<string, unknown>>;
}

function unsupported(detail: string): never {
  throw new PlanningError(`This Terraform saved plan uses ${detail}, which is outside the supported apply subset.`);
}

function pureFunction(name: string): boolean {
  return pureFunctions.has(name.replace(/^core::/u, ''));
}

function safeExpressions(value: unknown): boolean {
  if (!value || typeof value !== 'object') return true;
  if (Array.isArray(value)) return value.every(safeExpressions);
  const item = value as Record<string, unknown>;
  if (item.kind === 'call' && (typeof item.name !== 'string' || !pureFunction(item.name))) return false;
  if (item.kind === 'literal' && item.literalType === 'string') {
    const calls = new Set<string>();
    referencesInExpression(item as unknown as LiteralExpression, undefined, calls);
    if ([...calls].some((name) => !pureFunction(name))) return false;
  }
  return Object.values(item).every(safeExpressions);
}

function supportedBlock(block: Block): boolean {
  if (!safeExpressions(block)) return false;
  const nested = block.body.items.filter((item): item is Block => item.kind === 'block');
  switch (block.type) {
    case 'terraform':
      return nested.every((item) => item.type === 'required_providers'
        || item.type === 'backend' && !!item.labels[0] && supportsPlanBackend(item.labels[0]));
    case 'locals':
    case 'module':
      return nested.length === 0 && !block.body.items.some((item) => item.kind === 'attribute' && item.name === 'ephemeral');
    case 'moved':
      return block.labels.length === 0 && block.body.items.length === 2 && block.body.items.every((item) =>
        item.kind === 'attribute' && ['from', 'to'].includes(item.name));
    case 'removed':
      return block.labels.length === 0 && block.body.items.every((item) => item.kind === 'attribute'
        ? item.name === 'from' : item.type === 'provisioner' || item.type === 'connection' || item.type === 'lifecycle'
          && item.body.items.every((entry) => entry.kind === 'attribute' && entry.name === 'destroy'));
    case 'import':
      return block.labels.length === 0 && block.body.items.every((item) => item.kind === 'attribute'
        && ['to', 'id', 'identity', 'for_each', 'provider'].includes(item.name));
    case 'variable':
      return nested.every((item) => item.type === 'validation');
    case 'output':
      return nested.every((item) => item.type === 'precondition');
    case 'provider':
      return nested.every(supportedProviderBlock);
    case 'action':
      try { actionConfiguration(block); } catch { return false; }
      return nested.every((item) => item.type === 'config' && supportedProviderBlock(item));
    case 'check':
      return block.labels.length === 1 && block.body.items.every((item) => item.kind === 'block'
        && (item.type === 'assert' && item.labels.length === 0
          && item.body.items.every((argument) => argument.kind === 'attribute'
            && ['condition', 'error_message'].includes(argument.name))
          || item.type === 'data' && item.labels.length === 2 && supportedProviderBlock(item)));
    case 'ephemeral':
      return nested.every((item) => item.type === 'lifecycle'
        ? item.body.items.every((entry) => entry.kind === 'block' && ['precondition', 'postcondition'].includes(entry.type))
        : supportedProviderBlock(item));
    case 'data':
      return nested.every((item) => item.type === 'lifecycle' ? supportedLifecycle(item) : supportedProviderBlock(item));
    case 'resource':
      return nested.every((item) => {
        if (item.type === 'lifecycle') return supportedLifecycle(item);
        if (item.type === 'provisioner' || item.type === 'connection') return true;
        if (block.labels[0] === 'terraform_data') {
          return item.type === 'store' && item.labels.length === 0 && item.body.items.every((entry) =>
            entry.kind === 'attribute' && ['input', 'sensitive', 'version', 'replace'].includes(entry.name));
        }
        return supportedProviderBlock(item);
      });
    default:
      return false;
  }
}

function supportedLifecycle(block: Block): boolean {
  return block.body.items.every((item) => item.kind === 'attribute'
    ? ['ignore_changes', 'replace_triggered_by', 'create_before_destroy', 'prevent_destroy'].includes(item.name)
    : item.type === 'action_trigger' ? (() => { try { parseActionTrigger(item); return true; } catch { return false; } })()
      : ['precondition', 'postcondition'].includes(item.type));
}

function snapshotSupported(module: PlanConfigurationModuleSnapshot): boolean {
  return module.blocks.every(supportedBlock) && module.children.every(snapshotSupported);
}

function configuredChecks(module: PlanConfigurationModuleSnapshot, withData = false): string[] {
  return [
    ...module.blocks.filter((block) => block.type === 'check' && (!withData
      || block.body.items.some((item) => item.kind === 'block' && item.type === 'data'))).map((block) =>
      (module.address ? module.address + '.' : '') + 'check.' + block.labels[0]),
    ...module.children.flatMap((child) => configuredChecks(child, withData)),
  ];
}

function nativeConditions(message: PlanMessage, configured: ReadonlyMap<string, NativeConditionResult['kind']>): NativeConditionResult[] {
  const statuses: readonly CheckStatus[] = ['unknown', 'pass', 'fail', 'error'];
  const seen = new Set<string>();
  const results: NativeConditionResult[] = [];
  for (const check of planMessages(message, 19)) {
    const kind = planInteger(check, 1);
    if (kind === 3) continue;
    const address = planString(check, 2);
    const expected = kind === 1 ? 'resource' : kind === 2 ? 'output' : kind === 4 ? 'var' : undefined;
    const status = statuses[planInteger(check, 3)];
    if (!expected || configured.get(address) !== expected || !status || seen.has(address)) {
      unsupported('check results outside the supported conditions');
    }
    seen.add(address);
    const addresses = new Set<string>();
    const objects = planMessages(check, 4).map((object) => {
      const objectAddress = planString(object, 1);
      const objectStatus = statuses[planInteger(object, 2)];
      const problems = (object.get(3) ?? []).map((value) => Buffer.isBuffer(value) ? value.toString('utf8') : undefined);
      const configAddress = conditionConfigAddress(objectAddress);
      if (!objectAddress || configAddress !== address || !objectStatus || addresses.has(objectAddress)
        || problems.some((problem) => problem === undefined)) unsupported('an invalid condition result');
      addresses.add(objectAddress);
      return { address: objectAddress, status: objectStatus, problems: problems as string[] };
    });
    results.push({ kind: expected, config_address: address, status, objects });
  }
  if (seen.size !== configured.size) unsupported('unrecorded conditions');
  return results;
}

function verifyNativeChecks(
  message: PlanMessage,
  configurations: readonly string[],
  results: readonly CheckResult[],
  scopedData: ReadonlySet<string>,
  destroy: boolean,
  targeted: boolean,
): void {
  const statuses: readonly CheckStatus[] = ['unknown', 'pass', 'fail', 'error'];
  const seen = new Set<string>();
  const objects = new Map(results.filter((result) => result.instance !== false).map((result) => [result.address, result]));
  for (const check of planMessages(message, 19)) {
    if ([1, 2, 4].includes(planInteger(check, 1))) continue;
    const address = planString(check, 2);
    const status = statuses[planInteger(check, 3)];
    if (planInteger(check, 1) !== 3 || !address || !status || seen.has(address) || !configurations.includes(address)) {
      unsupported('check results outside the supported check blocks');
    }
    seen.add(address);
    const recorded = planMessages(check, 4);
    if (targeted) {
      if (status !== 'unknown' || recorded.length || objects.size) unsupported('targeted check results');
      continue;
    }
    const actual = results.filter((result) => result.config_address === address && result.instance !== false);
    const aggregate = destroy ? 'unknown' : (['error', 'fail', 'unknown'] as const).find((value) =>
      actual.some((result) => result.status === value)) ?? 'pass';
    if ((!scopedData.has(address) && status !== aggregate) || recorded.length !== actual.length) unsupported('checks that differ from the recorded plan');
    for (const object of recorded) {
      const objectAddress = planString(object, 1);
      const result = objects.get(objectAddress);
      const messages = (object.get(3) ?? []).map((value) => Buffer.isBuffer(value) ? value.toString('utf8') : undefined);
      const recordedStatus = statuses[planInteger(object, 2)];
      if (!result || result.config_address !== address || !recordedStatus || messages.some((value) => value === undefined)
        || !scopedData.has(address) && (result.status !== recordedStatus
          || messages.length !== result.problems.length || messages.some((value, index) => value !== result.problems[index]))) {
        unsupported('checks that differ from the recorded plan');
      }
      objects.delete(objectAddress);
    }
  }
  if (seen.size !== configurations.length || objects.size) unsupported('unrecorded checks');
}

function nativeTargets(message: PlanMessage): { readonly addresses: string[]; readonly targets: TargetAddress[] } {
  const addresses = planBytes(message, 5).map((value) => value.toString('utf8'));
  if (addresses.some((address) => !address)) unsupported('an invalid target address');
  return { addresses, targets: addresses.map(parseTargetAddress) };
}

function nativeInvokeTarget(message: PlanMessage): string | undefined {
  const targets = planBytes(message, 32).map((value) => value.toString('utf8'));
  if (targets.length > 1) unsupported('multiple direct action targets');
  if (!targets.length) return undefined;
  try { return parseInvokeActionAddress(targets[0]!); } catch { return unsupported('an invalid action target'); }
}

async function replayNativeActions(
  message: PlanMessage, operations: readonly ProviderActionInvocation[], directory: string,
): Promise<readonly ProviderActionInvocation[]> {
  const selections = new Map(operations.map((operation) => [operation.source, operation.provider_version]));
  const schemas = await loadProviderSchemas(directory, selections);
  const recorded = new Map<string, PlanMessage>();
  const events = ['invalid', 'before_create', 'after_create', 'before_update', 'after_update', 'before_destroy', 'after_destroy'] as const;
  const failures = ['halt', 'taint', 'continue'] as const;
  const key = (address: string, trigger: ProviderActionInvocation['trigger']): string => trigger.kind === 'invoke'
    ? JSON.stringify([address, 'invoke', trigger.caller_address ?? ''])
    : JSON.stringify([address, 'lifecycle', trigger.resource_address, trigger.event, trigger.block_index, trigger.action_index, trigger.on_failure]);
  for (const action of planMessages(message, 30)) {
    const address = planString(action, 1);
    const lifecycle = planMessages(action, 6);
    const invoke = planMessages(action, 7);
    if (!address || lifecycle.length + invoke.length !== 1) unsupported('an invalid action invocation');
    let identity: string;
    if (lifecycle.length) {
      const trigger = lifecycle[0]!;
      const event = events[planInteger(trigger, 2)];
      const failure = failures[planInteger(trigger, 5)];
      const resource = planString(trigger, 1);
      if (!event || event === 'invalid' || !failure || !resource) unsupported('an invalid lifecycle action trigger');
      identity = key(address, { kind: 'lifecycle', resource_address: resource, event,
        block_index: planInteger(trigger, 3), action_index: planInteger(trigger, 4), on_failure: failure });
    } else {
      const caller = planString(invoke[0]!, 1);
      identity = key(address, { kind: 'invoke', ...(caller ? { caller_address: caller } : {}) });
    }
    if (recorded.has(identity)) unsupported('duplicate action invocations');
    recorded.set(identity, action);
  }
  const replayed: ProviderActionInvocation[] = [];
  for (const operation of operations) {
    const address = actionInstanceAddress(operation.type_name, operation.action_name, operation.instance_key, operation.module_address);
    const identity = key(address, operation.trigger);
    const action = recorded.get(identity);
    const schema = schemas.get(operation.source)?.actions.get(operation.type_name);
    const provider = (operation.provider_module_address ? operation.provider_module_address + '.' : '')
      + 'provider[' + JSON.stringify(operation.source) + ']' + (operation.provider_alias ? '.' + operation.provider_alias : '');
    const config = action && planMessages(action, 4)[0];
    const bytes = config && planBytes(config, 1).at(-1);
    if (!action || !schema || schema.version !== operation.schema_version || planString(action, 2) !== provider || !bytes?.length) {
      unsupported('actions that differ from the recorded plan');
    }
    const expected = decodeDynamicValue({ msgpack: bytes }, schema.valueType);
    const actual = decodeDynamicValue({ msgpack: Buffer.from(operation.config_value, 'base64') }, schema.valueType);
    if (!matchesPlannedValue(expected, actual)) unsupported('action configuration that differs from the recorded plan');
    let marked = expected;
    for (const path of planMessages(action, 5)) marked = withSensitivePath(marked, planValuePath(marked, planPathValues(path)));
    replayed.push({ ...operation, config_value: bytes.toString('base64'), sensitive_paths: serializedSensitiveAttributePaths(marked) });
    recorded.delete(identity);
  }
  if (recorded.size) unsupported('unrecorded action invocations');
  return replayed;
}

function snapshotInstallation(snapshot: PlanConfigurationModuleSnapshot, directory: string): ModuleInstallationResult {
  const configurations: ConfigurationLoadResult[] = [];
  const emptyBody = parseHcl('', '<saved plan>').body;
  const makeNode = (module: PlanConfigurationModuleSnapshot, address: string, callBlock?: Block): ModuleNode => {
    const moduleDirectory = module.directory ? resolve(directory, module.directory) : directory;
    const configuration: ConfigurationLoadResult = {
      directory: moduleDirectory, diagnostics: [],
      files: [{ filename: '<saved plan>', format: 'hcl', diagnostics: [],
        parseResult: { body: { ...emptyBody, items: module.blocks }, diagnostics: [] } }],
    };
    configurations.push(configuration);
    const calls = module.blocks.filter((block) => block.type === 'module');
    if (calls.length !== module.children.length || new Set(calls.map((block) => block.labels[0])).size !== calls.length) {
      unsupported('an inconsistent module snapshot');
    }
    const children = module.children.map((child) => {
      const call = calls.find((block) => block.labels[0] === child.name);
      if (!call) unsupported('an inconsistent module snapshot');
      return makeNode(child, address ? `${address}.${child.name}` : child.name, call);
    });
    return { address, name: module.name, source: module.source, directory: moduleDirectory, configuration, children,
      ...(callBlock ? { callBlock } : {}), ...(module.version ? { version: module.version } : {}) };
  };
  return { root: makeNode(snapshot, ''), configurations };
}

function nativeAddress(address: string): ReturnType<typeof stateAddressDetails> {
  try {
    return stateAddressDetails(address);
  } catch {
    throw new PlanningError('The Terraform saved plan contains an invalid resource address.');
  }
}

function supportedProviderBlock(block: Block): boolean {
  return !['provisioner', 'connection', 'action_trigger', 'lifecycle'].includes(block.type)
    && block.body.items.every((item) => item.kind !== 'block' || supportedProviderBlock(item));
}

function dynamicValue(message: PlanMessage, schema = dynamicType): TerraformValue {
  const bytes = planBytes(message, 1).at(-1);
  if (!bytes?.length) throw new PlanningError('The Terraform saved plan contains an invalid value.');
  return decodeDynamicValue({ msgpack: bytes }, schema);
}

function encodeValue(value: TerraformValue): string {
  const bytes = encodeDynamicValue(value, dynamicType).msgpack;
  if (!bytes?.length) throw new PlanningError('The Terraform saved plan value cannot be encoded.');
  return Buffer.from(bytes).toString('base64');
}

function nativeVariables(message: PlanMessage): Map<string, TerraformValue> {
  const variables = new Map<string, TerraformValue>();
  for (const variable of planMessages(message, 2)) {
    const name = planString(variable, 1);
    const value = planMessages(variable, 2)[0];
    if (!name || !value || variables.has(name)) throw new PlanningError('The Terraform saved plan has invalid variables.');
    variables.set(name, dynamicValue(value));
  }
  return variables;
}

export function readNativePlanHeader(archive: TerraformPlanArchive, directory: string): NativeApplyPlan {
  const message = archive.message;
  if (planInteger(message, 20)) unsupported('an errored plan');
  if ([22, 27, 29, 31].some((field) => message.has(field))) {
    unsupported('deferred changes or apply-time inputs');
  }
  const { addresses } = nativeTargets(message);
  const mode = planInteger(message, 17);
  const invokeAction = nativeInvokeTarget(message);
  if (invokeAction && (mode !== 2 || addresses.length || planMessages(message, 3).length || planMessages(message, 4).length)) {
    unsupported('an invalid direct action plan');
  }
  const drift = planMessages(message, 18);
  for (const resource of drift) {
    const address = planString(resource, 13);
    const previous = planString(resource, 14);
    const change = planMessages(resource, 9)[0];
    if (!address || !parseTerraformProviderAddress(planString(resource, 8)) || !change
      || planString(resource, 7) || planMessages(change, 5).length
      || planMessages(change, 7).length || planMessages(change, 8).length
      || !(previous ? planInteger(change, 1) === 0 : [3, 5].includes(planInteger(change, 1)))) unsupported('this kind of resource drift');
    nativeAddress(address);
    if (previous) nativeAddress(previous);
  }
  if (mode !== 0 && mode !== 1 && mode !== 2) unsupported('an unknown planning mode');
  const backend = planMessages(message, 13)[0];
  const backendType = backend ? planString(backend, 1) : '';
  if (!backend || !supportsPlanBackend(backendType)) unsupported('this backend');
  const workspace = planString(backend, 3);
  const backendConfig = planMessages(backend, 2)[0];
  const configBytes = backendConfig && planBytes(backendConfig, 1).at(-1);
  if (!workspace || !configBytes) throw new PlanningError('The Terraform saved plan has an invalid backend.');
  const raw: unknown = decodeMessagePack(configBytes);
  const settings = readPlanBackendConfig(backendType, raw);
  if (!settings) throw new PlanningError('The Terraform saved plan has an invalid backend configuration.');

  const state = parseStateFile(archive.state, 'tfstate').state;
  if (!state) throw new PlanningError('The Terraform saved plan contains an invalid state snapshot.');
  const location = stateLocationForBackend(directory, backendType, settings, workspace);
  const configuration = readPlanConfiguration(archive.files);
  const variables = nativeVariables(message);
  const variableMetadata = planVariableMetadata(configuration.blocks, variables, new Map());
  const ephemeralNames = new Set(variableMetadata.ephemeral_variables ?? []);
  const applyTimeVariables = planBytes(message, 28).map((value) => value.toString('utf8'));
  if ((message.get(28)?.length ?? 0) !== applyTimeVariables.length
    || new Set(applyTimeVariables).size !== applyTimeVariables.length
    || applyTimeVariables.some((name) => !ephemeralNames.has(name))
    || [...variables.keys()].some((name) => ephemeralNames.has(name))) {
    unsupported('invalid or persisted ephemeral input variables');
  }
  return {
    backendType,
    backend: settings,
    plan: {
      format_version: 1, terraform_version: TERRAFORM_CORE_VERSION,
      planning_mode: invokeAction ? 'normal' : mode === 1 ? 'destroy' : mode === 2 ? 'refresh-only' : 'normal',
      ...(invokeAction ? { invoke_action: invokeAction } : {}),
      directory, workspace, state_file: location.filename,
      ...(addresses.length ? { targeted: true, target_addresses: addresses } : {}),
      ...(ephemeralNames.size ? {
        ...variableMetadata, ephemeral_values_scrubbed: true,
        ...(applyTimeVariables.length ? { apply_time_variables: applyTimeVariables, ephemeral_values_present: true } : {}),
      } : {}),
      prior_serial: state.serial.toString(), prior_lineage: state.lineage,
      changes: [], outputs_changed: false, changed: false, resulting_state: archive.state,
    },
  };
}

export async function readNativeApplyPlan(
  archive: TerraformPlanArchive,
  directory: string,
  rootVariables?: ReadonlyMap<string, TerraformValue>,
): Promise<NativeApplyPlan> {
  const header = readNativePlanHeader(archive, directory);
  const { workspace } = header.plan;
  const settings = header.backend;
  const message = archive.message;
  const mode = planInteger(message, 17);
  const invokeAction = nativeInvokeTarget(message);
  const drift = planMessages(message, 18);
  if (mode === 2 && planMessages(message, 3).length) unsupported('resource actions in a refresh-only plan');
  const configuration = readPlanConfiguration(archive.files);
  if (!snapshotSupported(configuration)) {
    unsupported('configuration features outside the supported resource subset');
  }
  const checks = invokeAction ? [] : configuredChecks(configuration);
  if (new Set(checks).size !== checks.length) unsupported('duplicate check blocks');
  const conditions = nativeConditions(message, invokeAction ? new Map() : configuredConditions(configuration));
  const state = parseStateFile(archive.state, 'tfstate').state;
  if (!state || state.resources.some((resource) => !['managed', 'data'].includes(resource.mode)
    || resource.module && !parseTerraformModuleAddress(resource.module)
    || !parseTerraformProviderAddress(resource.provider)
    || resource.instances.some((instance) => instance.deposed || instance.status
      && (instance.status !== 'tainted' || resource.mode !== 'managed')))) {
    unsupported('state outside the supported resource subset');
  }
  const installation = snapshotInstallation(configuration, directory);
  const { addresses: targetAddresses, targets } = nativeTargets(message);
  const targetSelection = targets.length ? createTargetSelection(installation.root, targets, mode === 1, state) : undefined;
  const previous = parseStateFile(archive.files.get('tfstate-prev')!.toString('utf8'), 'tfstate-prev').state;
  if (!previous) throw new PlanningError('The Terraform saved plan contains an invalid previous state.');
  const priorChecks = previous.document.properties.find((property) => property.key === 'check_results')?.value;
  const previousConditions = priorChecks?.kind === 'array' && priorChecks.items.some((item) => {
    if (item.kind !== 'object') return false;
    const value: unknown = JSON.parse(renderJson(item));
    return !!value && typeof value === 'object' && ['resource', 'output', 'var'].includes((value as { object_kind?: string }).object_kind ?? '');
  });
  const trackConditions = conditions.length > 0 || previousConditions;
  const variables = nativeVariables(message);
  for (const name of header.plan.ephemeral_variables ?? []) {
    const value = rootVariables?.get(name);
    if (value) variables.set(name, value);
    else if (header.plan.apply_time_variables?.includes(name)) {
      throw new PlanningError(`Ephemeral variable ${JSON.stringify(name)} must be set again when applying this saved plan.`);
    }
  }
  const replace = (message.get(16) ?? []).map((value) => {
    if (!Buffer.isBuffer(value)) throw new PlanningError('The Terraform saved plan has an invalid replacement address.');
    return value.toString('utf8');
  });
  for (const resource of planMessages(message, 3)) {
    if (planInteger(resource, 12) === 2) replace.push(planString(resource, 13));
  }
  const nativeProviders = new Map<string, NativeProviderChange>();
  const nativeData = new Map<string, NativeDataChange>();
  const moves: Array<{ from: string; to: string }> = [];
  const imports = new Map<string, { readonly id?: string; readonly identity?: Buffer; readonly source: string; readonly type: string }>();
  const forgotten = new Set<string>();
  const savedInstances = new Map(stateInstances(state).map((entry) => [entry.address, entry]));
  const savedManaged = new Set(stateInstances(state).filter(({ resource }) => resource.mode === 'managed').map(({ address }) => address));
  const currentData = new Set<string>();
  for (const { address, resource, instance } of stateInstances(state)) {
    if (resource.mode === 'data') {
      currentData.add(address);
      if (mode !== 1 && (!targetSelection || targetSelection.allowsAddress(address))) {
        nativeData.set(address, { provider: resource.provider, state: instance, deferred: false, sensitivePaths: [] });
      }
    }
  }
  const dataChanges = new Set<string>();
  const archivedLock = archive.files.get('.terraform.lock.hcl');
  const archivedSelections = archivedLock ? parseLockedProviderSelections(archivedLock.toString('utf8')) : new Map();
  for (const resource of planMessages(message, 3)) {
    const address = planString(resource, 13);
    const provider = planString(resource, 8);
    const previousAddress = planString(resource, 14);
    const parsedProvider = parseTerraformProviderAddress(provider);
    const change = planMessages(resource, 9)[0];
    if (!address || !parsedProvider || parsedProvider.moduleAddress && !parseTerraformModuleAddress(parsedProvider.moduleAddress)
      || !change || planString(resource, 7)) unsupported('invalid or deposed resource objects');
    const identityMessages = [planMessages(change, 7), planMessages(change, 8)];
    const [beforeIdentity, afterIdentity] = identityMessages.map((messages) => {
      if (messages.length > 1) unsupported('duplicate resource identities');
      if (!messages.length) return undefined;
      const bytes = planBytes(messages[0]!, 1).at(-1);
      if (!bytes?.length) unsupported('an invalid resource identity');
      return bytes;
    });
    if ((beforeIdentity || afterIdentity)
      && (nativeAddress(address).mode === 'data' || parsedProvider.source === 'terraform.io/builtin/terraform')) {
      unsupported('identities on resources without provider identity schemas');
    }
    if (targetSelection && !targetSelection.allowsAddress(address)) unsupported('a resource outside the target selection');
    const importing = planMessages(change, 5);
    if (importing.length) {
      const imported = importing[0]!;
      const id = planString(imported, 1);
      const identities = planMessages(imported, 3);
      const identity = identities[0] && planBytes(identities[0], 1).at(-1);
      if (mode !== 0 || importing.length !== 1 || !!id === !!identity?.length || planInteger(imported, 2)
        || identities.length > 1 || planString(change, 6) || previousAddress
        || nativeAddress(address).mode !== 'managed' || !savedManaged.has(address) || imports.has(address)) {
        unsupported('this kind of resource import');
      }
      imports.set(address, { ...(id ? { id } : {}), ...(identity ? { identity } : {}),
        source: parsedProvider.source, type: nativeAddress(address).type });
    }
    if (previousAddress) {
      const from = nativeAddress(previousAddress);
      const to = nativeAddress(address);
      if (previousAddress === address || from.mode !== to.mode || from.type !== to.type
        || moves.some((move) => move.from === previousAddress || move.to === address)) unsupported('this kind of resource move');
      moves.push({ from: previousAddress, to: address });
    }
    const action = planInteger(change, 1);
    const saved = savedInstances.get(address);
    if (saved?.instance.status === 'tainted' && action !== 5
      && (![6, 7].includes(action) || planInteger(resource, 12) !== 1)) {
      unsupported('a tainted resource without a matching replacement');
    }
    if (action === 8) {
      const saved = savedInstances.get(address);
      const before = planMessages(change, 2)[0];
      if (mode !== 0 || nativeAddress(address).mode !== 'managed' || !saved || saved.resource.provider !== provider
        || !before || !planBytes(before, 1).at(-1)?.length || forgotten.has(address) || imports.has(address)) {
        unsupported('this kind of forgotten resource');
      }
      forgotten.add(address);
      continue;
    }
    if (nativeAddress(address).mode === 'data') {
      if (dataChanges.has(address)) unsupported('a duplicate data source action');
      dataChanges.add(address);
      if (action === 5) {
        nativeData.delete(address);
        continue;
      }
      if (action !== 2 || mode === 1) unsupported('a data source action');
      const planned = planMessages(change, 2)[1];
      const bytes = planned && planBytes(planned, 1).at(-1);
      if (!bytes?.length) throw new PlanningError('The saved data source read has no planned value.');
      nativeData.set(address, { provider, planned: bytes, deferred: true,
        sensitivePaths: planMessages(change, 4).map(planPathValues) });
      continue;
    }
    if (parsedProvider.source === 'terraform.io/builtin/terraform') continue;
    if (![0, 1, 3, 5, 6, 7].includes(action) || nativeProviders.has(address)) unsupported('a provider resource action');
    const values = planMessages(change, 2).map((value) => planBytes(value, 1).at(-1));
    const before = action === 1 ? undefined : values[0];
    const after = action === 5 ? undefined : values[action === 0 || action === 1 ? 0 : 1];
    if (action !== 1 && !before?.length || action !== 5 && !after?.length) {
      throw new PlanningError('The Terraform saved plan is missing a provider resource value.');
    }
    nativeProviders.set(address, {
      provider, action: action === 0 ? 'no-op' : action === 1 ? 'create' : action === 3 ? 'update' : action === 5 ? 'delete' : 'replace',
      ...(before ? { before } : {}), ...(after ? { after } : {}),
      ...(beforeIdentity ? { beforeIdentity } : {}), ...(afterIdentity ? { afterIdentity } : {}),
      privateState: planBytes(resource, 10).at(-1) ?? Buffer.alloc(0),
      sensitivePaths: planMessages(change, 4).map(planPathValues),
      forceReplace: planInteger(resource, 12) === 2,
    });
  }
  const forgottenState = forgotten.size ? forgetStateAddresses(state, [...forgotten]).source : undefined;
  const planningState = forgottenState ? parseStateFile(forgottenState).state : state;
  if (!planningState) throw new PlanningError('The saved plan contains an invalid forgotten state.');
  const removedData: ProviderDataRemovalOperation[] = [];
  for (const { address, resource, instance } of stateInstances(previous)) {
    if (resource.mode !== 'data' || currentData.has(address) || nativeData.has(address)) continue;
    if (targetSelection && !targetSelection.allowsAddress(address)) continue;
    if (instance.deposed) unsupported('deposed data source objects');
    const key = instance.indexKey;
    const instanceKey: InstanceKey | undefined = key?.kind === 'string' ? { kind: 'string', value: key.value }
      : key?.kind === 'number' && Number.isSafeInteger(Number(key.raw)) && Number(key.raw) >= 0
        ? { kind: 'number', value: Number(key.raw) } : undefined;
    if (key && !instanceKey) unsupported('an invalid data source instance key');
    removedData.push({ type_name: resource.type, data_name: resource.name,
      ...(resource.module ? { module_address: resource.module } : {}),
      ...(instanceKey ? { instance_key: instanceKey, each_mode: instanceKey.kind === 'number' ? 'list' : 'map' } : {}) });
  }
  const external = nativeProviders.size > 0 || nativeData.size > 0 || message.has(30)
    || currentData.size > 0 || removedData.length > 0
    || state.resources.some((resource) => resource.type !== 'terraform_data')
    || (function hasExternal(module: PlanConfigurationModuleSnapshot): boolean {
      return module.blocks.some((block) => block.type === 'data' || block.type === 'ephemeral' || block.type === 'action' || block.type === 'resource' && block.labels[0] !== 'terraform_data'
        || block.type === 'check' && block.body.items.some((item) => item.kind === 'block' && item.type === 'data'))
        || module.children.some(hasExternal);
    })(configuration);
  if (external) {
    const installedSelections = await readLockedProviderSelections(directory);
    if (archivedLock && (archivedSelections.size !== installedSelections.size || [...archivedSelections].some(([source, selection]) => {
      const installed = installedSelections.get(source);
      const hashes = [...new Set(selection.hashes)].sort();
      const installedHashes = [...new Set(installed?.hashes ?? [])].sort();
      return !installed || installed.version !== selection.version || hashes.length !== installedHashes.length
        || hashes.some((hash, index) => hash !== installedHashes[index]);
    }))) throw new PlanningError('The saved plan has different provider dependency selections or checksums.');
    const providers = [...nativeProviders.values(), ...nativeData.values(), ...state.resources];
    for (const change of providers) {
      const source = parseTerraformProviderAddress(change.provider)!.source;
      if (source === 'terraform.io/builtin/terraform') continue;
      const version = archivedSelections.get(source)?.version;
      if (!version || installedSelections.get(source)?.version !== version) {
        throw new PlanningError(`The saved plan requires the locked version of provider ${source}.`);
      }
    }
  }
  const root = installation.root.configuration;
  const location = stateLocationForBackend(directory, header.backendType, settings, workspace);
  let candidate: { readonly plan: ExecutionPlan; readonly outputs: ReadonlyMap<string, OutputResult> };
  if (configuration.children.length || state.resources.some((resource) => resource.module)) {
    let outputs: ReadonlyMap<string, OutputResult> = new Map();
    const plan = await buildProviderModuleExecutionPlan({
      directory, workspace, stateFile: location.filename, installation, state: planningState, variables,
      forceReplaceAddresses: replace, destroy: mode === 1, refreshOnly: mode === 2, refresh: mode === 2,
      ...(invokeAction ? { invokeAction } : {}),
      ...(targetSelection ? { targetSelection } : {}),
      nativeResourceChanges: nativeProviders, nativeDataChanges: nativeData, deferEphemeralResources: true,
      onRootOutputs: (value) => { outputs = value; },
    });
    candidate = { plan, outputs };
  } else candidate = external || checks.length > 0 || trackConditions
    ? await buildProviderExecutionPlanWithOutputs({
      directory, workspace, stateFile: location.filename, configuration: root, state: planningState,
      variables, forceReplaceAddresses: replace, destroy: mode === 1, refreshOnly: mode === 2, refresh: mode === 2,
      ...(invokeAction ? { invokeAction } : {}),
      ...(targetSelection ? { targetSelection } : {}),
      nativeResourceChanges: nativeProviders, nativeDataChanges: nativeData, deferEphemeralResources: true,
    })
    : buildExecutionPlanWithOutputs(directory, workspace, location.filename, root, planningState, {
      variables, forceReplaceAddresses: replace, destroy: mode === 1, refreshOnly: mode === 2, refresh: mode !== 2,
      ...(targetSelection ? { targetSelection } : {}),
    });
  verifyNativeChecks(message, checks, invokeAction ? [] : candidate.plan.check_results ?? [],
    new Set(configuredChecks(configuration, true)), mode === 1, !!targetSelection);
  const actions = await replayNativeActions(message, candidate.plan.action_invocations ?? [], directory);
  const changes = new Map(candidate.plan.changes.map((change) => [change.address, change]));
  const operations = new Map((candidate.plan.terraform_data_operations ?? []).map((operation) => [terraformDataAddress(operation), operation]));
  const native = new Map<string, { readonly action: number; readonly after?: string }>();
  for (const resource of planMessages(message, 3)) {
    const address = planString(resource, 13);
    const change = planMessages(resource, 9)[0];
    if (nativeAddress(address).mode === 'data') continue;
    if (!address || !change || planString(resource, 7) || native.has(address)) unsupported('duplicate or deposed resource objects');
    const action = planInteger(change, 1);
    if (action === 8 && forgotten.has(address)) {
      native.set(address, { action });
      changes.set(address, { address, action: 'forget', reason: 'removed block sets destroy = false' });
      continue;
    }
    if (![0, 1, 3, 5, 6, 7].includes(action)) unsupported('a resource action');
    const afterIndex = action === 1 || action === 0 ? 0 : action === 5 ? -1 : 1;
    const after = afterIndex < 0 ? undefined : planMessages(change, 2)[afterIndex];
    const bytes = after && planBytes(after, 1).at(-1);
    if (afterIndex >= 0 && !bytes?.length) throw new PlanningError('The Terraform saved plan is missing a resource value.');
    if (bytes && !nativeProviders.has(address)) {
      const expected = decodeDynamicValue({ msgpack: bytes }, terraformDataType);
      const operation = operations.get(address);
      if (operation?.planned_value) {
        const wrapped = decodeDynamicValue({ msgpack: Buffer.from(operation.planned_value, 'base64') }, dynamicType);
        const value = wrapped.state === 'known' && wrapped.type.kind === 'object'
          ? (wrapped.value as ReadonlyMap<string, TerraformValue>).get('value') : undefined;
        if (!value || !matchesPlannedValue(expected, value)) unsupported('resource values that differ from the recorded plan');
      }
    }
    native.set(address, { action, ...(bytes ? { after: bytes.toString('base64') } : {}) });
    const actual = changes.get(address)?.action ?? 'no-op';
    const expectedAction = action === 0 ? 'no-op' : action === 1 ? 'create' : action === 3 ? 'update' : action === 5 ? 'delete' : 'replace';
    if (actual !== expectedAction) unsupported('resource actions that differ from the recorded plan');
  }
  if ([...changes.keys()].some((address) => !native.has(address))) unsupported('unrecorded resource changes');

  const outputs: Array<{ name: string; value?: string }> = [];
  let outputsChanged = false;
  for (const output of planMessages(message, 4)) {
    const name = planString(output, 1);
    const change = planMessages(output, 2)[0];
    if (!name || !change || outputs.some((item) => item.name === name)) throw new PlanningError('The Terraform saved plan has invalid outputs.');
    const action = planInteger(change, 1);
    if (![0, 1, 3, 5].includes(action)) unsupported('an output action');
    outputsChanged ||= action !== 0;
    if (action === 5) {
      if (candidate.outputs.has(name)) unsupported('outputs that differ from the recorded plan');
      outputs.push({ name });
      continue;
    }
    const value = planMessages(change, 2)[action === 3 ? 1 : 0];
    const actual = candidate.outputs.get(name);
    if (!value || !actual) unsupported('outputs that differ from the recorded plan');
    const expected = dynamicValue(value);
    if (!matchesPlannedValue(expected, actual.value) || actual.sensitive !== !!planInteger(output, 3)) {
      unsupported('output values that differ from the recorded plan');
    }
    outputs.push({ name, value: encodeValue(expected) });
  }
  const selectedOutputNames = targetSelection ? new Set(candidate.plan.planned_outputs?.map((output) => output.name) ?? []) : undefined;
  if (!invokeAction && [...candidate.outputs.keys()].some((name) => (!selectedOutputNames || selectedOutputNames.has(name))
    && !outputs.some((output) => output.name === name))) {
    unsupported('unrecorded outputs');
  }
  const changed = mode === 2 ? !!planInteger(message, 25)
    : candidate.plan.changes.length > 0 || outputsChanged || !!candidate.plan.data_reads?.length || moves.length > 0 || imports.size > 0 || forgotten.size > 0;
  if (changed !== !!planInteger(message, 25)) unsupported('changes that differ from the recorded plan');
  const operationsWithValues = (candidate.plan.terraform_data_operations ?? []).map((operation) => {
    const recorded = native.get(terraformDataAddress(operation));
    return { ...operation, ...(operation.action === 'replace' ? { create_before_destroy: recorded?.action === 7 } : {}),
      ...(recorded?.after ? { native_planned_value: recorded.after } : {}) };
  });
  const identitySelections = new Map<string, string>();
  for (const imported of imports.values()) {
    if (!imported.identity) continue;
    const version = archivedSelections.get(imported.source)?.version;
    if (!version) unsupported('an import identity without a provider selection');
    identitySelections.set(imported.source, version);
  }
  const identitySchemas = await loadProviderSchemas(directory, identitySelections);
  for (const [address, imported] of imports) {
    let identity: string | undefined;
    if (imported.identity) {
      const schema = identitySchemas.get(imported.source)?.resourceIdentities.get(imported.type);
      if (!schema) unsupported('an import identity without a provider schema');
      const value = decodeDynamicValue({ msgpack: imported.identity }, schema.valueType);
      if (value.state !== 'known' || containsUnknown(value)) unsupported('an incomplete import identity');
      identity = toJsonText(value);
    }
    changes.set(address, { ...(changes.get(address) ?? { address, action: 'no-op' as const }), imported: true,
      ...(imported.id ? { import_id: imported.id } : {}), ...(identity ? { import_identity: identity } : {}) });
  }
  let resultingState = candidate.plan.resulting_state;
  if ((imports.size || moves.length || forgotten.size) && !candidate.plan.changed) {
    const result = parseStateFile(resultingState).state;
    if (result && result.serial === state.serial) resultingState = advanceStateSerial(result);
  }
  const removedProvisioners = mode === 0 && !invokeAction
    ? buildRemovedProvisionerPlans(candidate.plan, prepareRemovedBlockDefinitions(
      configuration.blocks.filter((block) => block.type === 'removed'), state, undefined,
      (address) => native.get(address)?.action === 5,
    )) : [];
  return {
    backendType: header.backendType,
    backend: settings,
    plan: { ...candidate.plan, changed, resulting_state: resultingState, outputs_changed: outputsChanged, configuration_snapshot: configuration,
      ...(header.plan.ephemeral_variables ? {
        variable_values: header.plan.variable_values!, variable_blocks: header.plan.variable_blocks!,
        ephemeral_variables: header.plan.ephemeral_variables, apply_time_variables: header.plan.apply_time_variables ?? [],
        ephemeral_values_scrubbed: true,
      } : {}),
      ...(removedProvisioners.length ? { removed_provisioners: removedProvisioners } : {}),
      ...(actions.length ? { action_invocations: actions } : {}),
      ...(invokeAction ? { invoke_action: invokeAction, planning_mode: 'normal' as const, changes: [], provider_operations: [],
        provider_data_operations: [], terraform_data_operations: [], condition_operations: [], provider_data_removals: [] } : {}),
      ...(targetAddresses.length ? { targeted: true, target_addresses: targetAddresses } : {}),
      prior_state_snapshot: archive.state, native_planned_outputs: outputs,
      ...(forgottenState ? { forgotten_state: forgottenState, forgotten_addresses: [...forgotten],
        prior_serial: state.serial.toString(), prior_lineage: state.lineage } : {}),
      ...(trackConditions ? { native_condition_results: conditions } : {}),
      ...(drift.length || moves.length || imports.size || mode === 2 && changed && !invokeAction ? { native_refreshed_state: true as const } : {}),
      ...(moves.length ? { moved_addresses: moves } : {}),
      ...(mode === 2 && !changed ? { provider_data_operations: [], provider_data_removals: [] } : {}),
      terraform_data_operations: invokeAction ? [] : operationsWithValues,
      ...(removedData.length ? { provider_data_removals: [...(candidate.plan.provider_data_removals ?? []), ...removedData] } : {}),
      ...(candidate.plan.provider_operations ? { provider_operations: candidate.plan.provider_operations.map((operation) => {
        const address = (operation.module_address ? operation.module_address + '.' : '') + operation.type_name + '.' + operation.resource_name;
        const keyed = operation.instance_key ? address + (operation.instance_key.kind === 'number'
          ? '[' + operation.instance_key.value + ']' : '[' + JSON.stringify(operation.instance_key.value) + ']') : address;
        return operation.action === 'replace' ? { ...operation, create_before_destroy: native.get(keyed)?.action === 7 } : operation;
      }) } : {}),
      changes: (invokeAction ? [] : [...changes.values()]).sort((left, right) => left.address.localeCompare(right.address)).map((change) => change.action === 'replace'
        ? { ...change, create_before_destroy: native.get(change.address)?.action === 7 } : change) },
  };
}
