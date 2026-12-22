import { encode } from '@msgpack/msgpack';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { loadConfiguration } from '../config/loader.js';
import { writeZipArchive } from '../files/zip-write.js';
import { parseHclJson } from '../hcl/json.js';
import { parseTerraformProviderAddress } from '../modules/address.js';
import { configurationMayUseProviderFunctions } from '../runtime/provider-functions.js';
import { decodeDynamicValue, encodeDynamicValue, terraformTypeFromConstraintJson } from '../providers/dynamic-value.js';
import { renderProviderLockFile } from '../providers/lock-format.js';
import { readLockedProviderSelections } from '../providers/schema.js';
import { markProviderSensitiveValues, type ProviderIdentitySchema } from '../providers/schema-model.js';
import {
  dynamicType, inheritSensitiveMarks, numberValue, sensitiveValuePaths, stringValue, terraformValuesRawEqual,
  type TerraformType, type TerraformValue, type TerraformValuePath,
} from '../runtime/value.js';
import { readSavedBackendConfiguration } from '../state/backend-config.js';
import { stateAddressDetails } from '../state/move.js';
import { applySensitiveAttributePaths } from '../state/sensitive-attributes.js';
import { updateStateInstanceDependencies } from '../state/instance-lifecycle.js';
import { parseStateFile, renderJson, stateInstances, stateWithMetadata, type StateFileV4 } from '../state/statefile.js';
import { readTerraformDataAttributes, terraformDataType } from '../state/terraform-data.js';
import {
  parseSavedPlan, readStoredOutputs, terraformDataAddress, valueWithUnknownsAsNull,
  type ExecutionPlan, type PlanChange, type PlanConfigurationModuleSnapshot, type ProviderChangeOperation, type ProviderDataOperation,
} from './planning.js';
import { actionInstanceAddress } from './action-triggers.js';
import { configuredConditions, plannedConditions } from './condition-results.js';
import { decodeStateProviderValues, loadProviderSchemas } from './plan-json-output.js';
import { containsUnknown, deferredDataPlan } from './provider-data-plan.js';
import { identityBytes, stateIdentityJson, stateIdentityValue } from './provider-identity.js';
import { removeProviderDataState, updateProviderDataState, updateProviderResourceState } from './provider-apply.js';
import { planProviderVersions } from './terraform-plan-config.js';
import { MAX_TERRAFORM_PLAN_BYTES, type TerraformPlanArchive } from './terraform-plan-archive.js';
import { parseTargetAddress } from './targeting.js';
import { planBackendConfig, supportsPlanBackend } from './terraform-backend-schema.js';
import { stateLocationForBackend } from '../state/local-backend.js';
import { REMOTE_STATE_SCHEMA } from './remote-state.js';

const EMBEDDED_PLAN = 'terraform-ts/plan.json';
const LOCK_HEADER = '# This file is maintained automatically by "terraform init".\n'
  + '# Manual edits may be lost in future updates.\n';

type PortablePlan = { readonly archive: Buffer } | { readonly reason: string };

export async function createPortableTerraformPlan(plan: ExecutionPlan): Promise<PortablePlan> {
  const reason = portablePlanReason(plan);
  if (reason) return { reason };
  const original = parseStateFile(plan.prior_state_snapshot!).state;
  const migratedSource = plan.imported_state ?? plan.moved_state;
  const migrated = migratedSource ? parseStateFile(migratedSource).state : undefined;
  if (!original || migratedSource && !migrated) return { reason: 'the state snapshot is unavailable' };
  const stateSource = migrated ? stateWithMetadata(migrated, original.serial, original.lineage) : plan.prior_state_snapshot!;
  const state = parseStateFile(stateSource).state;
  if (!state) return { reason: 'the state snapshot is unavailable' };
  const files = await configurationFiles(plan);
  if (!files) return { reason: 'the configuration changed or uses provider functions' };

  let lock: Buffer | undefined;
  try { lock = await readFile(join(plan.directory, '.terraform.lock.hcl')); } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (lock) {
    try { lock = Buffer.from(renderProviderLockFile(await readLockedProviderSelections(plan.directory))); } catch {
      return { reason: 'the provider lock file cannot be normalized' };
    }
  }
  const versions = planProviderVersions(new Map(lock ? [['.terraform.lock.hcl', lock]] : []));
  const sources = new Map<string, string>();
  for (const operation of plan.provider_operations ?? []) {
    if (versions.get(operation.source) !== operation.provider_version) return { reason: 'a provider is missing from the lock file' };
    sources.set(operation.source, operation.provider_version);
  }
  for (const operation of plan.provider_data_operations ?? []) {
    if (operation.builtin === 'terraform_remote_state' && operation.source === 'terraform.io/builtin/terraform'
      && operation.type_name === 'terraform_remote_state') continue;
    if (versions.get(operation.source) !== operation.provider_version) return { reason: 'a data provider is missing from the lock file' };
    sources.set(operation.source, operation.provider_version);
  }
  for (const operation of plan.provider_ephemeral_operations ?? []) {
    if (versions.get(operation.source) !== operation.provider_version) return { reason: 'an ephemeral provider is missing from the lock file' };
    sources.set(operation.source, operation.provider_version);
  }
  for (const operation of plan.action_invocations ?? []) {
    if (versions.get(operation.source) !== operation.provider_version) return { reason: 'an action provider is missing from the lock file' };
    sources.set(operation.source, operation.provider_version);
  }
  for (const resource of state.resources) {
    const source = parseTerraformProviderAddress(resource.provider)?.source;
    if (source === 'terraform.io/builtin/terraform') continue;
    const version = source && versions.get(source);
    if (!source || !version) return { reason: 'a state provider is missing from the lock file' };
    sources.set(source, version);
  }
  if (configurationHasExternalProviders(plan.configuration_snapshot!) && !lock) {
    return { reason: 'the provider lock file is unavailable' };
  }
  let schemas: Awaited<ReturnType<typeof loadProviderSchemas>>;
  try { schemas = await loadProviderSchemas(plan.directory, sources); } catch {
    return { reason: 'the provider schemas are unavailable' };
  }
  const providerValues = decodeStateProviderValues(state, schemas);
  const prior = new Map<string, TerraformValue>();
  const priorTypes = new Map<string, TerraformType>();
  const priorProviders = new Map<string, string>();
  const priorPrivate = new Map<string, Buffer>();
  const priorIdentities = new Map<string, Buffer>();
  const priorIdentitySchemas = new Map<string, ProviderIdentitySchema>();
  const priorInstances = new Map<string, ReturnType<typeof stateInstances>[number]['instance']>();
  const priorData = new Set<string>();
  const priorTainted = new Set<string>();
  for (const { address, resource, instance } of stateInstances(state)) {
    if (instance.deposed || instance.status && (instance.status !== 'tainted' || resource.mode !== 'managed')
      || instance.attributes?.kind !== 'object') {
      return { reason: 'the state contains resources outside the portable subset' };
    }
    if (instance.status === 'tainted') priorTainted.add(address);
    priorInstances.set(address, instance);
    const source = parseTerraformProviderAddress(resource.provider)?.source;
    if (resource.mode === 'data') {
      const builtin = source === 'terraform.io/builtin/terraform' && resource.type === 'terraform_remote_state';
      if (!builtin && (!source || !schemas.get(source)?.dataSources.has(resource.type))) {
        return { reason: 'a data source schema is outside the portable subset' };
      }
      priorData.add(address);
      continue;
    }
    if (resource.mode !== 'managed') return { reason: 'the state contains resources outside the portable subset' };
    if (resource.type === 'terraform_data' && source === 'terraform.io/builtin/terraform') {
      prior.set(address, readTerraformDataAttributes(instance.attributes, instance.sensitiveAttributes));
      priorTypes.set(address, terraformDataType);
    } else {
      const schema = source ? schemas.get(source) : undefined;
      const resourceSchema = schema?.resources.get(resource.type);
      const value = providerValues.get(instance);
      if (!resourceSchema || !value
        || instance.schemaVersion !== BigInt(resourceSchema.version)) return { reason: 'a resource schema or identity is outside the portable subset' };
      const storedIdentity = stateIdentityJson(instance);
      const identitySchema = schema?.resourceIdentities.get(resource.type);
      if (identitySchema) priorIdentitySchemas.set(address, identitySchema);
      if (storedIdentity) {
        if (!identitySchema || storedIdentity.version !== BigInt(identitySchema.version)) {
          return { reason: 'a resource identity schema is outside the portable subset' };
        }
        priorIdentities.set(address, Buffer.from(identityBytes(stateIdentityValue(storedIdentity.json, identitySchema), identitySchema), 'base64'));
      }
      prior.set(address, value);
      priorTypes.set(address, resourceSchema.valueType);
    }
    const privateValue = instance.raw.properties.find((property) => property.key === 'private')?.value;
    priorProviders.set(address, resource.provider);
    priorPrivate.set(address, privateValue?.kind === 'string' ? Buffer.from(privateValue.value, 'base64') : Buffer.alloc(0));
  }
  const changes = new Map(plan.changes.map((change) => [change.address, change]));
  const previousAddresses = new Map((plan.moved_addresses ?? []).map((move) => [move.to, move.from]));
  const previousField = (address: string): Buffer[] => previousAddresses.has(address) ? [field(14, previousAddresses.get(address)!)] : [];
  const resourceMessages: Buffer[] = [];
  const driftMessages: Buffer[] = [];
  let refreshedState = state;
  const refreshOnly = plan.planning_mode === 'refresh-only';
  const seen = new Set<string>();
  const forceReplace: Buffer[] = [];
  if (!refreshOnly) {
    for (const operation of plan.provider_operations ?? []) {
      const address = providerChangeAddress(operation);
      const schema = schemas.get(operation.source);
      const resourceSchema = schema?.resources.get(operation.type_name);
      if (!resourceSchema || operation.schema_version !== resourceSchema.version) {
        return { reason: 'a provider resource schema is outside the portable subset' };
      }
      const before = prior.get(address);
      const decoded = markProviderSensitiveValues(decodeDynamicValue({
        msgpack: Buffer.from(operation.refresh_only ? operation.planned_state : operation.prior_state, 'base64'),
      }, resourceSchema.valueType), resourceSchema);
      const refreshed = before ? inheritSensitiveMarks(decoded, before) : decoded;
      if (containsUnknown(refreshed)) return { reason: 'a refreshed resource is incomplete' };
      if (!before) {
        if (operation.refresh_only || refreshed.state !== 'null') return { reason: 'a refreshed resource has no prior state' };
        continue;
      }
      const privateState = Buffer.from(operation.refresh_only ? operation.planned_private : operation.prior_private, 'base64');
      const identityBytes = operation.refresh_only ? operation.planned_identity : operation.prior_identity;
      const identitySchema = schema?.resourceIdentities.get(operation.type_name);
      const oldIdentity = priorIdentities.get(address);
      const newIdentity = identityBytes ? Buffer.from(identityBytes, 'base64') : undefined;
      const valueChanged = !terraformValuesRawEqual(before, refreshed);
      const privateChanged = !priorPrivate.get(address)?.equals(privateState);
      if (operation.binding_only || priorTainted.has(address) && (valueChanged || privateChanged || operation.refresh_only)
        || priorProviders.get(address) !== providerChangeProvider(operation)
        || refreshed.state !== 'null' && (!!oldIdentity !== !!newIdentity || oldIdentity && newIdentity
          && (!identitySchema || !terraformValuesRawEqual(
            decodeDynamicValue({ msgpack: oldIdentity }, identitySchema.valueType),
            decodeDynamicValue({ msgpack: newIdentity }, identitySchema.valueType),
          )))) return { reason: 'a refreshed resource binding or identity changed' };
      if (operation.refresh_only) {
        const previous = decodeDynamicValue({ msgpack: Buffer.from(operation.prior_state, 'base64') }, resourceSchema.valueType);
        if (!terraformValuesRawEqual(before, previous) || !priorPrivate.get(address)?.equals(Buffer.from(operation.prior_private, 'base64'))
          || (operation.action === 'delete') !== (refreshed.state === 'null')) {
          return { reason: 'a refreshed resource does not match its prior state' };
        }
      }
      if (!valueChanged && !privateChanged && !operation.refresh_only) continue;
      if (plan.moved_addresses?.length || plan.imported_addresses?.length) {
        return { reason: 'resource refresh is combined with state migrations' };
      }
      const marked = operation.refresh_only && operation.sensitive_paths
        ? applySensitiveAttributePaths(refreshed, parseHclJson(operation.sensitive_paths).value)
        : refreshed;
      const instance = priorInstances.get(address)!;
      refreshedState = parseRefreshedState(updateProviderResourceState(
        refreshedState, { ...operation, dependencies: instance.dependencies, create_before_destroy: instance.createBeforeDestroy ?? false },
        marked.state === 'null' ? null : marked, privateState, resourceSchema,
        newIdentity && identitySchema ? { schema: identitySchema, value: decodeDynamicValue({ msgpack: newIdentity }, identitySchema.valueType) } : undefined,
        false,
      ));
      if (valueChanged) driftMessages.push(resourceDriftMessage(providerChangeProvider(operation), address, before, marked, resourceSchema.valueType));
      if (marked.state === 'null') {
        prior.delete(address);
        priorPrivate.delete(address);
        priorIdentities.delete(address);
        priorProviders.delete(address);
      } else {
        prior.set(address, marked);
        priorPrivate.set(address, privateState);
        if (newIdentity) priorIdentities.set(address, newIdentity);
      }
    }
  }
  for (const operation of plan.terraform_data_operations ?? []) {
    const address = terraformDataAddress(operation);
    const change = changes.get(address);
    const before = prior.get(address);
    if (!change || change.action !== operation.action || seen.has(address) || operation.deposed_key
      || (operation.action !== 'create' && !before)
      || priorTainted.has(address) && operation.action !== 'delete'
        && (operation.action !== 'replace' || change.reason !== 'resource is tainted')
      || (operation.action !== 'delete' && !operation.planned_value)) {
      return { reason: 'the resource changes cannot be represented completely' };
    }
    seen.add(address);
    let after: TerraformValue | undefined;
    if (operation.action !== 'delete') {
      const wrapped = decodeDynamicValue({ msgpack: Buffer.from(operation.planned_value!, 'base64') }, dynamicType);
      if (wrapped.state !== 'known' || wrapped.type.kind !== 'object') {
        return { reason: 'a planned resource value is unavailable' };
      }
      after = (wrapped.value as ReadonlyMap<string, TerraformValue>).get('value');
      if (!after) return { reason: 'a planned resource value is unavailable' };
      if (operation.sensitive_paths) {
        const paths = parseHclJson(operation.sensitive_paths).value;
        after = applySensitiveAttributePaths(after, paths);
      }
    }
    const action = operation.action === 'create' ? 1 : operation.action === 'update' ? 3
      : operation.action === 'delete' ? 5 : change.create_before_destroy ? 7 : 6;
    const values = action === 1 ? [after!] : action === 5 ? [before!] : [before!, after!];
    const changeMessage = message(
      integer(1, action),
      ...values.map((value) => field(2, dynamic(encodeDynamicValue(value, terraformDataType).msgpack!))),
      ...before && action !== 1 ? sensitiveValuePaths(before).map((path) => field(3, encodePath(path))) : [],
      ...after ? sensitiveValuePaths(after).map((path) => field(4, encodePath(path))) : [],
      ...importChangeFields(change),
    );
    const required = (change.replace_paths ?? []).map((path) => field(11, encodeKeyPath(path, before ?? after!)));
    if (change.reason === 'replace by request') forceReplace.push(field(16, address));
    resourceMessages.push(field(3, message(
      field(8, 'provider["terraform.io/builtin/terraform"]'), field(9, changeMessage),
      ...required, integer(12, changeReason(change.reason)), field(13, address), ...previousField(address),
    )));
  }
  for (const operation of plan.provider_operations ?? []) {
    if (!refreshOnly && operation.refresh_only) continue;
    const address = providerChangeAddress(operation);
    const provider = providerChangeProvider(operation);
    const schema = schemas.get(operation.source);
    const resourceSchema = schema?.resources.get(operation.type_name);
    const change = changes.get(address);
    const before = prior.get(address);
    const identitySchema = schema?.resourceIdentities.get(operation.type_name);
    if (refreshOnly) {
      if (!operation.refresh_only || operation.binding_only || !before || !resourceSchema || seen.has(address)
        || priorTainted.has(address) || priorProviders.get(address) !== provider
        || operation.schema_version !== resourceSchema.version) {
        return { reason: 'a refreshed resource cannot be represented completely' };
      }
      const previous = decodeDynamicValue({ msgpack: Buffer.from(operation.prior_state, 'base64') }, resourceSchema.valueType);
      const after = markProviderSensitiveValues(
        decodeDynamicValue({ msgpack: Buffer.from(operation.planned_state, 'base64') }, resourceSchema.valueType), resourceSchema,
      );
      if (!terraformValuesRawEqual(before, previous) || containsUnknown(after)
        || !priorPrivate.get(address)?.equals(Buffer.from(operation.prior_private, 'base64'))) {
        return { reason: 'a refreshed resource does not match its prior state' };
      }
      const oldIdentity = priorIdentities.get(address);
      const newIdentity = operation.planned_identity ? Buffer.from(operation.planned_identity, 'base64') : undefined;
      if (after.state !== 'null' && (!!oldIdentity !== !!newIdentity || oldIdentity && newIdentity
        && (!identitySchema || !terraformValuesRawEqual(
          decodeDynamicValue({ msgpack: oldIdentity }, identitySchema.valueType),
          decodeDynamicValue({ msgpack: newIdentity }, identitySchema.valueType),
        )))) return { reason: 'a refreshed resource identity changed' };
      const paths = operation.sensitive_paths ? parseHclJson(operation.sensitive_paths).value : undefined;
      const marked = inheritSensitiveMarks(applySensitiveAttributePaths(after, paths), before);
      const instance = priorInstances.get(address)!;
      const identity = newIdentity && identitySchema
        ? { schema: identitySchema, value: decodeDynamicValue({ msgpack: newIdentity }, identitySchema.valueType) } : undefined;
      refreshedState = parseRefreshedState(updateProviderResourceState(
        refreshedState, { ...operation, dependencies: instance.dependencies,
          ...(instance.createBeforeDestroy ? { create_before_destroy: true } : {}) },
        marked.state === 'null' ? null : marked, Buffer.from(operation.planned_private, 'base64'), resourceSchema, identity, false,
      ));
      if (!terraformValuesRawEqual(before, marked)) {
        driftMessages.push(resourceDriftMessage(provider, address, before, marked, resourceSchema.valueType));
      }
      seen.add(address);
      continue;
    }
    if (!change || change.action !== operation.action || seen.has(address) || !resourceSchema
      || operation.prior_tainted && !priorTainted.has(address)
      || priorTainted.has(address) && operation.action !== 'delete'
        && (!operation.prior_tainted || operation.action !== 'replace' || change.reason !== 'resource is tainted')
      || operation.schema_version !== resourceSchema.version
      || operation.identity_schema_version !== undefined && operation.identity_schema_version !== identitySchema?.version
      || (operation.prior_identity || operation.planned_identity) && !identitySchema
      || (operation.action !== 'create' && (!before || priorProviders.get(address) !== provider))) {
      return { reason: 'a provider resource cannot be represented completely' };
    }
    if (before) {
      const refreshed = decodeDynamicValue({ msgpack: Buffer.from(operation.prior_state, 'base64') }, resourceSchema.valueType);
      if (!terraformValuesRawEqual(before, refreshed)
        || !priorPrivate.get(address)?.equals(Buffer.from(operation.prior_private, 'base64'))) {
        return { reason: 'the plan contains provider state changes from refresh' };
      }
      const storedIdentity = priorIdentities.get(address);
      const refreshedIdentity = operation.prior_identity ? Buffer.from(operation.prior_identity, 'base64') : undefined;
      if (!!storedIdentity !== !!refreshedIdentity || storedIdentity && refreshedIdentity && identitySchema
        && !terraformValuesRawEqual(decodeDynamicValue({ msgpack: storedIdentity }, identitySchema.valueType),
          decodeDynamicValue({ msgpack: refreshedIdentity }, identitySchema.valueType))) {
        return { reason: 'the plan contains resource identity changes from refresh' };
      }
    }
    seen.add(address);
    let after: TerraformValue | undefined;
    if (operation.action !== 'delete') {
      after = markProviderSensitiveValues(
        decodeDynamicValue({ msgpack: Buffer.from(operation.planned_state, 'base64') }, resourceSchema.valueType), resourceSchema,
      );
      if (operation.sensitive_paths) after = applySensitiveAttributePaths(after, parseHclJson(operation.sensitive_paths).value);
    }
    const action = operation.action === 'create' ? 1 : operation.action === 'update' ? 3
      : operation.action === 'delete' ? 5 : change.create_before_destroy ? 7 : 6;
    const beforeBytes = Buffer.from(operation.prior_state, 'base64');
    const afterBytes = Buffer.from(operation.planned_state, 'base64');
    const values = action === 1 ? [afterBytes] : action === 5 ? [beforeBytes] : [beforeBytes, afterBytes];
    const changeMessage = message(
      integer(1, action),
      ...values.map((value) => field(2, dynamic(value))),
      ...before && action !== 1 ? sensitiveValuePaths(before).map((path) => field(3, encodePath(path))) : [],
      ...after ? sensitiveValuePaths(after).map((path) => field(4, encodePath(path))) : [],
      ...operation.prior_identity && action !== 1 ? [field(7, dynamic(Buffer.from(operation.prior_identity, 'base64')))] : [],
      ...operation.planned_identity && action !== 5 ? [field(8, dynamic(Buffer.from(operation.planned_identity, 'base64')))] : [],
      ...importChangeFields(change, identitySchema),
    );
    const required = (change.replace_paths ?? []).map((path) => field(11, encodeKeyPath(path, before ?? after!)));
    if (change.reason === 'replace by request') forceReplace.push(field(16, address));
    const privateState = Buffer.from(operation.planned_private, 'base64');
    resourceMessages.push(field(3, message(
      field(8, provider), field(9, changeMessage), ...privateState.length ? [field(10, privateState)] : [],
      ...required, integer(12, changeReason(change.reason)), field(13, address), ...previousField(address),
    )));
  }
  for (const address of plan.invoke_action || refreshOnly ? [] : plan.no_op_addresses ?? []) {
    const value = prior.get(address);
    if (!value || seen.has(address) || priorTainted.has(address)) return { reason: 'a no-op resource is missing from the state snapshot' };
    seen.add(address);
    const paths = sensitiveValuePaths(value);
    resourceMessages.push(field(3, message(
      field(8, priorProviders.get(address)!),
      field(9, message(
        field(2, dynamic(encodeDynamicValue(value, priorTypes.get(address)!).msgpack!)),
        ...paths.map((path) => field(3, encodePath(path))),
        ...paths.map((path) => field(4, encodePath(path))),
        ...priorIdentities.get(address) ? [field(7, dynamic(priorIdentities.get(address)!)), field(8, dynamic(priorIdentities.get(address)!))] : [],
        ...importChangeFields(changes.get(address), priorIdentitySchemas.get(address)),
      )),
      ...priorPrivate.get(address)?.length ? [field(10, priorPrivate.get(address)!)] : [],
      field(13, address), ...previousField(address),
    )));
  }
  for (const change of plan.changes.filter((item) => item.action === 'forget')) {
    const value = prior.get(change.address);
    if (!value || seen.has(change.address) || priorTainted.has(change.address)) return { reason: 'a forgotten resource is missing from the state snapshot' };
    seen.add(change.address);
    resourceMessages.push(field(3, message(
      field(8, priorProviders.get(change.address)!),
      field(9, message(integer(1, 8),
        field(2, dynamic(encodeDynamicValue(value, priorTypes.get(change.address)!).msgpack!)),
        ...sensitiveValuePaths(value).map((path) => field(3, encodePath(path))),
        ...priorIdentities.get(change.address) ? [field(7, dynamic(priorIdentities.get(change.address)!))] : [],
      )),
      integer(12, 4), field(13, change.address), ...previousField(change.address),
    )));
  }
  if ([...changes.keys()].some((address) => !seen.has(address))) return { reason: 'some changes have no portable resource operation' };
  if ([...previousAddresses.keys()].some((address) => !seen.has(address))) return { reason: 'a moved resource is missing from the plan' };
  if (!plan.targeted && !plan.invoke_action && !refreshOnly && [...prior.keys()].some((address) => !seen.has(address))) {
    return { reason: 'the plan does not cover every state resource' };
  }

  const dataReads = new Set(plan.data_reads ?? []);
  const seenData = new Set<string>();
  for (const operation of plan.provider_data_operations ?? []) {
    const address = dataChangeAddress(operation);
    const schema = operation.builtin ? REMOTE_STATE_SCHEMA : schemas.get(operation.source)?.dataSources.get(operation.type_name);
    if (seenData.has(address) || !schema || operation.schema_version !== schema.version
      || operation.builtin && (operation.source !== 'terraform.io/builtin/terraform' || operation.type_name !== 'terraform_remote_state')
      || operation.test_mock) {
      return { reason: 'a data source is outside the portable subset' };
    }
    seenData.add(address);
    priorData.delete(address);
    if (operation.planned_value && !dataReads.has(address)) {
      const value = markProviderSensitiveValues(
        decodeDynamicValue({ msgpack: Buffer.from(operation.planned_value, 'base64') }, schema.valueType), schema,
      );
      if (value.state !== 'known' || containsUnknown(value)) return { reason: 'a data source value is incomplete' };
      refreshedState = parseRefreshedState(updateProviderDataState(refreshedState, operation, value, schema, false));
      if (operation.check_name && !refreshOnly) {
        resourceMessages.push(field(3, message(
          field(8, providerChangeProvider(operation)),
          field(9, message(
            integer(1, 2), field(2, dynamic(Buffer.of(0xc0))),
            field(2, dynamic(encodeDynamicValue(value, schema.valueType).msgpack!)),
            ...sensitiveValuePaths(value).map((path) => field(4, encodePath(path))),
          )),
          integer(12, 13), field(13, address),
        )));
      }
      continue;
    }
    if (operation.planned_value || !dataReads.delete(address)) {
      return { reason: 'a deferred data source cannot be represented completely' };
    }
    const deferred = deferredDataPlan(operation, schema, plan);
    if (!deferred || !deferred.reason && !(operation.check_name && operation.check_read_failed)) {
      return { reason: 'a deferred data source configuration is outside the portable subset' };
    }
    const { value } = deferred;
    const paths = sensitiveValuePaths(value);
    if (!refreshOnly) resourceMessages.push(field(3, message(
      field(8, providerChangeProvider(operation)),
      field(9, message(
        integer(1, 2), field(2, dynamic(Buffer.of(0xc0))),
        field(2, dynamic(encodeDynamicValue(value, schema.valueType).msgpack!)),
        ...paths.map((path) => field(4, encodePath(path))),
      )),
      integer(12, deferred.reason === 'config_unknown' ? 10 : deferred.reason === 'dependency_pending' ? 11 : 13), field(13, address),
    )));
    refreshedState = parseRefreshedState(operation.check_read_failed
      ? updateProviderDataState(refreshedState, operation, valueWithUnknownsAsNull(value), schema, false)
      : removeProviderDataState(refreshedState, operation, false));
  }
  for (const operation of plan.provider_data_removals ?? []) {
    const address = dataChangeAddress(operation);
    if (seenData.has(address)) return { reason: 'a data source is outside the portable subset' };
    seenData.add(address);
    priorData.delete(address);
    refreshedState = parseRefreshedState(removeProviderDataState(refreshedState, operation, false));
  }
  if (dataReads.size || !plan.targeted && !plan.invoke_action && priorData.size) return { reason: 'the plan does not cover every data source' };

  const actionMessages: Buffer[] = [];
  for (const operation of plan.action_invocations ?? []) {
    const schema = schemas.get(operation.source)?.actions.get(operation.type_name);
    if (!schema || schema.version !== operation.schema_version) return { reason: 'an action schema is outside the portable subset' };
    const config = markProviderSensitiveValues(
      decodeDynamicValue({ msgpack: Buffer.from(operation.config_value, 'base64') }, schema.valueType), schema,
    );
    const sensitive = operation.sensitive_paths
      ? applySensitiveAttributePaths(config, parseHclJson(operation.sensitive_paths).value) : config;
    const trigger = operation.trigger;
    const events = { before_create: 1, after_create: 2, before_update: 3, after_update: 4, before_destroy: 5, after_destroy: 6 };
    const failures = { halt: 0, taint: 1, continue: 2 };
    actionMessages.push(field(30, message(
      field(1, actionInstanceAddress(operation.type_name, operation.action_name, operation.instance_key, operation.module_address)),
      field(2, providerChangeProvider(operation)), field(4, dynamic(Buffer.from(operation.config_value, 'base64'))),
      ...sensitiveValuePaths(sensitive).map((path) => field(5, encodePath(path))),
      trigger.kind === 'invoke'
        ? field(7, message(...trigger.caller_address ? [field(1, trigger.caller_address)] : []))
        : field(6, message(field(1, trigger.resource_address), integer(2, events[trigger.event]),
          integer(3, trigger.block_index), integer(4, trigger.action_index), integer(5, failures[trigger.on_failure]))),
    )));
  }

  const previousOutputs = readStoredOutputs(state);
  const outputMessages: Buffer[] = [];
  for (const output of plan.invoke_action ? [] : plan.planned_outputs!) {
    const type = terraformTypeFromConstraintJson(JSON.parse(output.type) as unknown);
    const after = decodeDynamicValue({ msgpack: Buffer.from(output.value, 'base64') }, type);
    const before = previousOutputs.get(output.name);
    previousOutputs.delete(output.name);
    const action = !before ? 1 : terraformValuesRawEqual(before.value, after) && before.sensitive === output.sensitive ? 0 : 3;
    const values = action === 1 ? [after] : action === 0 ? [before!.value] : [before!.value, after];
    outputMessages.push(outputChange(output.name, action, values.map((value) =>
      encodeDynamicValue(value, dynamicType).msgpack!), output.sensitive));
  }
  for (const [name, output] of plan.targeted || plan.invoke_action ? [] : previousOutputs) {
    outputMessages.push(outputChange(name, 5, [encodeDynamicValue(output.value, dynamicType).msgpack!], output.sensitive));
  }
  const variables: Buffer[] = [];
  if (plan.variable_values) {
    const values = decodeDynamicValue({ msgpack: Buffer.from(plan.variable_values, 'base64') }, dynamicType);
    if (values.state !== 'known' || values.type.kind !== 'object') return { reason: 'the input values are unavailable' };
    for (const [name, value] of values.value as ReadonlyMap<string, TerraformValue>) {
      variables.push(field(2, message(field(1, name), field(2, dynamic(encodeDynamicValue(value, dynamicType).msgpack!)))));
    }
  }
  const savedBackend = readSavedBackendConfiguration(plan.directory);
  const backendType = savedBackend?.type ?? 'local';
  const backendConfig = planBackendConfig(backendType, savedBackend?.config ?? {});
  if (!backendConfig) return { reason: 'the backend configuration is outside the portable subset' };
  const backend = message(field(1, backendType), field(2, dynamic(encode(backendConfig))), field(3, plan.workspace));
  const mode = plan.invoke_action || refreshOnly ? 2 : plan.planning_mode === 'destroy' ? 1 : 0;
  const timestamp = (plan.plan_timestamp ?? new Date().toISOString()).replace(/\.\d{3}Z$/, 'Z');
  const tfplan = message(
    integer(1, 3), ...variables, ...resourceMessages, ...outputMessages, ...actionMessages,
    ...(plan.target_addresses ?? []).map((address) => field(5, address)), ...forceReplace,
    ...plan.invoke_action ? [field(32, plan.invoke_action)] : [],
    field(13, backend), field(14, plan.terraform_version), integer(17, mode), ...driftMessages,
    ...checkMessages(plan.invoke_action ? [] : plan.targeted ? deferredChecks(plan.configuration_snapshot!) : plan.check_results ?? []),
    ...conditionMessages(plan),
    field(21, timestamp), integer(25, plan.changed ? 1 : 0), integer(26, plan.targeted ? 0 : 1),
    ...(plan.apply_time_variables ?? []).map((name) => field(28, name)),
  );
  files.set('tfplan', tfplan);
  const dependencyState = updateStateInstanceDependencies(refreshedState, plan.dependency_state_updates ?? []);
  if (dependencyState) {
    const updated = parseRefreshedState(dependencyState);
    refreshedState = parseRefreshedState(stateWithMetadata(updated, state.serial, state.lineage));
  }
  files.set('tfstate', Buffer.from(refreshedState === state ? stateSource : renderRefreshedState(refreshedState)));
  files.set('tfstate-prev', Buffer.from(stateSource));
  files.set('.terraform.lock.hcl', lock ?? Buffer.from(LOCK_HEADER));
  const digest = archiveDigest(files, plan);
  files.set(EMBEDDED_PLAN, Buffer.from(JSON.stringify({ version: 1, digest, plan })));
  if ([...files.values()].reduce((total, value) => total + value.length, 0) > MAX_TERRAFORM_PLAN_BYTES) {
    return { reason: 'the archive exceeds the supported size' };
  }
  return { archive: writeZipArchive(files) };
}

export function readEmbeddedTerraformPlan(archive: TerraformPlanArchive): ExecutionPlan | undefined {
  const embedded = archive.files.get(EMBEDDED_PLAN);
  if (!embedded) return undefined;
  let envelope: unknown;
  try { envelope = JSON.parse(embedded.toString('utf8')) as unknown; } catch {
    throw new Error('The saved plan contains invalid TypeScript plan data.');
  }
  if (!envelope || typeof envelope !== 'object' || !('version' in envelope) || envelope.version !== 1
    || !('digest' in envelope) || typeof envelope.digest !== 'string' || !('plan' in envelope)) {
    throw new Error('The saved plan contains unsupported TypeScript plan data.');
  }
  const plan = parseSavedPlan(JSON.stringify(envelope.plan));
  const nativeFiles = new Map(archive.files);
  nativeFiles.delete(EMBEDDED_PLAN);
  if (archiveDigest(nativeFiles, plan) !== envelope.digest) throw new Error('The saved plan archive failed its integrity check.');
  return plan;
}

function portablePlanReason(plan: ExecutionPlan): string | undefined {
  if (!plan.configuration_snapshot || !plan.prior_state_snapshot || !plan.planned_outputs) return 'the plan lacks a complete snapshot';
  if (plan.targeted && !plan.target_addresses?.length) return 'the target addresses are unavailable';
  if (plan.target_addresses?.some((address) => { try { parseTargetAddress(address); return false; } catch { return true; } })) {
    return 'the target addresses are invalid';
  }
  const imports = plan.changes.filter((change) => change.imported);
  if (!!plan.imported_state !== !!imports.length || imports.some((change) => change.generated_config
    || (change.import_id === undefined) === (change.import_identity === undefined))
    || imports.some((change) => !plan.imported_addresses?.includes(change.address))) {
    return 'the resource imports cannot be represented completely';
  }
  const moves = plan.moved_addresses ?? [];
  if (!!plan.moved_state !== !!moves.length || new Set(moves.map((move) => move.to)).size !== moves.length
    || moves.some((move) => {
      try {
        const from = stateAddressDetails(move.from);
        const to = stateAddressDetails(move.to);
        return from.mode !== 'managed' || to.mode !== 'managed' || from.type !== to.type || move.from === move.to;
      } catch { return true; }
    })) return 'the resource moves cannot be represented completely';
  const forgotten = plan.changes.filter((change) => change.action === 'forget');
  if (!!plan.forgotten_state !== !!forgotten.length || forgotten.some((change) => !plan.forgotten_addresses?.includes(change.address))) {
    return 'the forgotten resources cannot be represented completely';
  }
  const ephemeralNames = new Set(plan.ephemeral_variables ?? []);
  if (plan.ephemeral_values_present && ((!ephemeralNames.size && !plan.provider_ephemeral_operations?.length) || plan.ephemeral_values_scrubbed !== true)
    || (plan.apply_time_variables ?? []).some((name) => !ephemeralNames.has(name))
    || ephemeralNames.size !== (plan.ephemeral_variables?.length ?? 0)
    || new Set(plan.apply_time_variables).size !== (plan.apply_time_variables?.length ?? 0)
    || ephemeralNames.size > 0 && (!plan.variable_values || !plan.variable_blocks || plan.ephemeral_values_scrubbed !== true)
    || plan.planning_mode === 'refresh-only' && (plan.changes.length > 0 || plan.data_reads?.length
      || plan.moved_addresses?.length || plan.imported_addresses?.length || plan.forgotten_addresses?.length
      || plan.terraform_data_operations?.length || plan.invoke_action)
    || plan.lifecycle_state_updates?.length) return 'the plan uses features outside the portable subset';
  if (plan.removed_provisioners?.some((provisioner) => !plan.changes.some((change) =>
    change.address === provisioner.address && change.action === 'delete'))) {
    return 'a removed provisioner has no matching resource deletion';
  }
  if (plan.condition_operations?.some((operation) => !plan.no_op_addresses?.includes(operation.address))) {
    return 'a condition operation is outside the portable subset';
  }
  const configured = configuredConditions(plan.configuration_snapshot);
  if (plan.planned_condition_results?.some((group) => configured.get(group.config_address) !== group.kind)
    || new Set(plan.planned_condition_results?.map((group) => group.config_address)).size !== (plan.planned_condition_results?.length ?? 0)) {
    return 'the condition results are outside the portable subset';
  }
  if (plan.provider_operations?.some((operation) => operation.refresh_only && plan.invoke_action || operation.binding_only
    || operation.deposed_key || operation.test_mock)) {
    return 'the plan contains provider operations outside the portable subset';
  }
  const backend = readSavedBackendConfiguration(plan.directory);
  if (!planBackendConfig(backend?.type ?? 'local', backend?.config ?? {})) return 'the plan uses an unsupported backend configuration';
  if ((!backend || backend.type === 'local') && !plan.legacy_state_path) {
    const expected = stateLocationForBackend(plan.directory, 'local', backend?.config ?? {}, plan.workspace).filename;
    if (resolve(plan.state_file) !== expected) return 'the plan uses a configured state location';
  }
  const supported = (module: PlanConfigurationModuleSnapshot): boolean => module.blocks.every((block) => {
    if (!['terraform', 'variable', 'locals', 'resource', 'data', 'ephemeral', 'output', 'module', 'provider', 'check', 'action', 'import', 'moved', 'removed'].includes(block.type)) return false;
    const nested = block.body.items.filter((item) => item.kind === 'block');
    if (block.type === 'import') return block.labels.length === 0 && nested.length === 0
      && block.body.items.every((item) => item.kind === 'attribute' && ['to', 'id', 'identity', 'for_each', 'provider'].includes(item.name));
    if (block.type === 'moved') return block.labels.length === 0 && nested.length === 0 && block.body.items.length === 2
      && block.body.items.every((item) => item.kind === 'attribute' && ['from', 'to'].includes(item.name));
    if (block.type === 'removed') return block.labels.length === 0 && block.body.items.every((item) => item.kind === 'attribute'
      ? item.name === 'from' : ['provisioner', 'connection'].includes(item.type)
        || item.type === 'lifecycle' && item.body.items.every((entry) => entry.kind === 'attribute' && entry.name === 'destroy'));
    if (block.type === 'terraform') return nested.every((item) => item.type === 'required_providers'
      || item.type === 'backend' && !!item.labels[0] && supportsPlanBackend(item.labels[0]));
    if (block.type === 'provider') return true;
    if (block.type === 'action') return nested.every((item) => item.type === 'config');
    if (block.type === 'check') return nested.every((item) => item.type === 'assert'
      ? item.body.items.every((child) => child.kind === 'attribute')
      : item.type === 'data' && item.labels.length === 2
        && !item.body.items.some((child) => child.kind === 'block' && ['lifecycle', 'provisioner', 'connection'].includes(child.type)));
    if (block.type === 'variable') return nested.every((item) => item.type === 'validation');
    if (block.type === 'output') return nested.every((item) => item.type === 'precondition');
    if (block.type === 'resource' || block.type === 'data' || block.type === 'ephemeral') return nested.every((item) => item.type === 'lifecycle'
      ? item.body.items.every((entry) => entry.kind === 'attribute'
        ? block.type === 'resource' && ['create_before_destroy', 'prevent_destroy', 'ignore_changes', 'replace_triggered_by'].includes(entry.name)
        : ['precondition', 'postcondition'].includes(entry.type) || block.type === 'resource' && entry.type === 'action_trigger')
      : ['provisioner', 'connection'].includes(item.type) ? block.type === 'resource' : true);
    return nested.length === 0;
  }) && module.children.every(supported);
  if (!supported(plan.configuration_snapshot)) return 'the configuration uses features outside the portable subset';
  if (plan.check_results?.some((result) => !/(?:^|\.)check\.[\w-]+$/.test(result.address)
    || !/(?:^|\.)check\.[\w-]+$/.test(result.config_address))
    || plan.check_diagnostics?.length && !plan.check_results?.length) {
    return 'the check results are outside the portable subset';
  }
  return undefined;
}

function conditionMessages(plan: ExecutionPlan): Buffer[] {
  const statuses = { unknown: 0, pass: 1, fail: 2, error: 3 } as const;
  const kinds = { resource: 1, output: 2, var: 4 } as const;
  return plannedConditions(plan).map((group) => field(19, message(
    integer(1, kinds[group.kind]), field(2, group.config_address), integer(3, statuses[group.status]),
    ...group.objects.map((object) => field(4, message(
      field(1, object.address), integer(2, statuses[object.status]), ...object.problems.map((problem) => field(3, problem)),
    ))),
  )));
}

function deferredChecks(module: PlanConfigurationModuleSnapshot): NonNullable<ExecutionPlan['check_results']> {
  const prefix = module.address ? module.address + '.' : '';
  return [
    ...module.blocks.filter((block) => block.type === 'check').map((block) => {
      const address = prefix + 'check.' + block.labels[0];
      return { address, config_address: address, status: 'unknown' as const, problems: [], instance: false as const };
    }),
    ...module.children.flatMap(deferredChecks),
  ];
}

function checkMessages(results: NonNullable<ExecutionPlan['check_results']>): Buffer[] {
  const groups = new Map<string, typeof results[number][]>();
  for (const result of results) groups.set(result.config_address, [...(groups.get(result.config_address) ?? []), result]);
  const statuses = { unknown: 0, pass: 1, fail: 2, error: 3 } as const;
  return [...groups].sort(([left], [right]) => left.localeCompare(right)).map(([address, instances]) => {
    const status = Math.max(...instances.map((instance) => statuses[instance.status]));
    return field(19, message(
      integer(1, 3), field(2, address), integer(3, status),
      ...instances.filter((instance) => instance.instance !== false).map((instance) => field(4, message(
        field(1, instance.address), integer(2, statuses[instance.status]),
        ...instance.problems.map((problem) => field(3, problem)),
      ))),
    ));
  });
}

function configurationHasExternalProviders(module: PlanConfigurationModuleSnapshot): boolean {
  return module.blocks.some((block) => block.type === 'provider' || block.type === 'data' && block.labels[0] !== 'terraform_remote_state'
    || block.type === 'ephemeral' || block.type === 'action'
    || block.type === 'check' && block.body.items.some((item) =>
      item.kind === 'block' && item.type === 'data' && item.labels[0] !== 'terraform_remote_state')
    || block.type === 'resource' && block.labels[0] !== 'terraform_data'
    || block.type === 'terraform' && block.body.items.some((item) => item.kind === 'block' && item.type === 'required_providers'))
    || module.children.some(configurationHasExternalProviders);
}

function providerChangeAddress(operation: ProviderChangeOperation): string {
  const base = (operation.module_address ? operation.module_address + '.' : '')
    + operation.type_name + '.' + operation.resource_name;
  const key = operation.instance_key;
  return !key ? base : base + '[' + (key.kind === 'number' ? key.value : JSON.stringify(key.value)) + ']';
}

function providerChangeProvider(operation: Pick<ProviderChangeOperation, 'source' | 'provider_module_address' | 'provider_alias'>): string {
  return (operation.provider_module_address ? operation.provider_module_address + '.' : '')
    + 'provider[' + JSON.stringify(operation.source) + ']' + (operation.provider_alias ? '.' + operation.provider_alias : '');
}

function resourceDriftMessage(provider: string, address: string, before: TerraformValue, after: TerraformValue, type: TerraformType): Buffer {
  const deleting = after.state === 'null';
  return field(18, message(
    field(8, provider), field(9, message(integer(1, deleting ? 5 : 3),
      field(2, dynamic(encodeDynamicValue(before, type).msgpack!)),
      ...deleting ? [] : [field(2, dynamic(encodeDynamicValue(after, type).msgpack!))],
      ...sensitiveValuePaths(before).map((path) => field(3, encodePath(path))),
      ...deleting ? [] : sensitiveValuePaths(after).map((path) => field(4, encodePath(path))),
    )), field(13, address),
  ));
}

function importChangeFields(change: PlanChange | undefined, schema?: ProviderIdentitySchema): Buffer[] {
  if (!change?.imported) return [];
  if (change.import_id !== undefined) return [field(5, message(field(1, change.import_id)))];
  if (change.import_identity === undefined || !schema) throw new Error(`The import identity for ${change.address} has no provider schema.`);
  const identity = Buffer.from(identityBytes(stateIdentityValue(change.import_identity, schema), schema), 'base64');
  return [field(5, message(field(3, dynamic(identity))))];
}

function dataChangeAddress(operation: Pick<ProviderDataOperation, 'module_address' | 'type_name' | 'data_name' | 'instance_key'>): string {
  const base = (operation.module_address ? operation.module_address + '.' : '')
    + 'data.' + operation.type_name + '.' + operation.data_name;
  const key = operation.instance_key;
  return !key ? base : base + '[' + (key.kind === 'number' ? key.value : JSON.stringify(key.value)) + ']';
}

function parseRefreshedState(source: string): StateFileV4 {
  const state = parseStateFile(source).state;
  if (!state) throw new Error('The refreshed plan state is invalid.');
  return state;
}

function renderRefreshedState(state: StateFileV4): string {
  return renderJson(state.document);
}

async function configurationFiles(plan: ExecutionPlan): Promise<Map<string, Buffer> | undefined> {
  const files = new Map<string, Buffer>();
  const records: Array<{ Key: string; Dir: string; Source?: string; Version?: string }> = [];
  let manifest: Array<{ Key: string; Dir: string; Source?: string; Version?: string }> = [];
  if (plan.configuration_snapshot!.children.length) {
    const dataDir = process.env.TF_DATA_DIR ? resolve(plan.directory, process.env.TF_DATA_DIR) : join(plan.directory, '.terraform');
    try {
      const document = JSON.parse(await readFile(join(dataDir, 'modules', 'modules.json'), 'utf8')) as {
        Modules?: typeof manifest;
      };
      if (!Array.isArray(document.Modules)) return undefined;
      manifest = document.Modules;
    } catch { return undefined; }
  }
  const visit = async (module: PlanConfigurationModuleSnapshot, key: string): Promise<boolean> => {
    const entry = key ? manifest.find((item) => item.Key === key) : { Key: '', Dir: '.' };
    if (!entry || typeof entry.Dir !== 'string' || key && entry.Source !== module.source) return false;
    const directory = resolve(plan.directory, entry.Dir);
    let loaded: Awaited<ReturnType<typeof loadConfiguration>>;
    try { loaded = await loadConfiguration(directory, { includeSource: true }); } catch { return false; }
    const blocks = loaded.files.flatMap((file) => file.parseResult?.body.items ?? []).filter((item) => item.kind === 'block');
    if (loaded.diagnostics.length || configurationMayUseProviderFunctions(loaded) || !isDeepStrictEqual(blocks, module.blocks)) return false;
    records.push(key ? { Key: key, Dir: entry.Dir, Source: module.source, ...(module.version ? { Version: module.version } : {}) }
      : { Key: '', Dir: '.' });
    for (const file of loaded.files) {
      if (file.source === undefined) return false;
      files.set('tfconfig/m-' + key + '/' + file.filename, Buffer.from(file.source));
    }
    for (const child of module.children) {
      const childKey = key ? key + '.' + child.name : child.name;
      if (!await visit(child, childKey)) return false;
    }
    return true;
  };
  if (!await visit(plan.configuration_snapshot!, '')) return undefined;
  files.set('tfconfig/modules.json', Buffer.from(JSON.stringify(records)));
  return files;
}

function archiveDigest(files: ReadonlyMap<string, Buffer>, plan: ExecutionPlan): string {
  const hash = createHash('sha256');
  for (const [name, content] of [...files].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) {
    hash.update(name).update('\0').update(String(content.length)).update('\0').update(content);
  }
  return hash.update('\0').update(JSON.stringify(plan)).digest('hex');
}

function outputChange(name: string, action: number, values: readonly Uint8Array[], sensitive: boolean): Buffer {
  return field(4, message(field(1, name), field(2, message(integer(1, action),
    ...values.map((value) => field(2, dynamic(value))))), integer(3, sensitive ? 1 : 0)));
}

function changeReason(reason: string | undefined): number {
  switch (reason) {
    case 'resource is tainted': return 1;
    case 'replace by request': return 2;
    case 'cannot update': return 3;
    case 'removed block':
    case 'removed from configuration': return 4;
    case 'instance removed from configuration': return 5;
    case 'replace by triggers': return 9;
    default: return 0;
  }
}

function encodePath(path: TerraformValuePath): Buffer {
  return message(...path.map((step) => field(1, step.kind === 'attribute'
    ? field(1, step.name) : field(2, dynamic(encodeDynamicValue(step.key, step.key.type).msgpack!)))));
}

function encodeKeyPath(keys: readonly (string | number)[], value: TerraformValue): Buffer {
  const steps: Array<TerraformValuePath[number]> = [];
  let current: TerraformValue | undefined = value;
  for (const key of keys) {
    if (typeof key === 'string' && current?.type.kind === 'object') steps.push({ kind: 'attribute', name: key });
    else steps.push({ kind: 'index', key: typeof key === 'string' ? stringValue(key) : numberValue(BigInt(key)) });
    if (current?.state !== 'known') { current = undefined; continue; }
    if (current.type.kind === 'object' || current.type.kind === 'map') {
      current = (current.value as ReadonlyMap<string, TerraformValue>).get(String(key));
    } else if (current.type.kind === 'list' || current.type.kind === 'tuple' || current.type.kind === 'set') {
      current = (current.value as readonly TerraformValue[])[Number(key)];
    } else current = undefined;
  }
  return encodePath(steps);
}

function varint(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid plan field.');
  const bytes: number[] = [];
  do {
    const next = value % 128;
    value = Math.floor(value / 128);
    bytes.push(next | (value ? 128 : 0));
  } while (value);
  return Buffer.from(bytes);
}

function integer(number: number, value: number): Buffer {
  return value ? message(varint(number * 8), varint(value)) : Buffer.alloc(0);
}

function field(number: number, value: string | Uint8Array): Buffer {
  const bytes = Buffer.from(value);
  return message(varint(number * 8 + 2), varint(bytes.length), bytes);
}

function dynamic(value: Uint8Array): Buffer { return field(1, value); }
function message(...fields: Buffer[]): Buffer { return Buffer.concat(fields); }
