import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { hostname } from 'node:os';
import { constants, copyFile, link, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Block, Body } from '../hcl/ast.js';
import type { ConfigurationLoadResult } from '../config/loader.js';
import { expressionValue, readSavedBackendConfiguration, writeSavedBackendConfiguration } from './backend-config.js';
import { createS3StateLocation, type S3BackendOptions, type S3StateLocation } from './s3-backend.js';
import { createHttpStateLocation, type HttpBackendOptions, type HttpStateLocation } from './http-backend.js';
import { createGcsStateLocation, type GcsBackendOptions, type GcsStateLocation } from './gcs-backend.js';
import { createAzureStateLocation, type AzureBackendOptions, type AzureStateLocation } from './azure-backend.js';
import { createPgStateLocation, type PgStateLocation } from './pg-backend.js';
import { createConsulStateLocation, type ConsulStateLocation } from './consul-backend.js';
import { createKubernetesStateLocation, type KubernetesStateLocation } from './kubernetes-backend.js';
import { createOciStateLocation, type OciStateLocation } from './oci-backend.js';
import { createOssStateLocation, type OssStateLocation } from './oss-backend.js';
import { createCosStateLocation, type CosStateLocation } from './cos-backend.js';
import { createInmemStateLocation, type InmemStateLocation } from './inmem-backend.js';
import { createHcpStateLocation, hcpStateDisplayName, hcpStateLocationForWorkspace, listHcpWorkspaces, type HcpStateLocation } from './hcp-backend.js';

export interface LocalStateLocation {
  readonly workspace: string;
  readonly filename: string;
  readonly defaultFilename?: string;
  readonly workspaceDirectory?: string;
  readonly s3?: S3StateLocation;
  readonly http?: HttpStateLocation;
  readonly gcs?: GcsStateLocation;
  readonly azure?: AzureStateLocation;
  readonly pg?: PgStateLocation;
  readonly consul?: ConsulStateLocation;
  readonly kubernetes?: KubernetesStateLocation;
  readonly oci?: OciStateLocation;
  readonly oss?: OssStateLocation;
  readonly cos?: CosStateLocation;
  readonly inmem?: InmemStateLocation;
  readonly hcp?: HcpStateLocation;
}

export interface StateBackendSetup {
  readonly location: LocalStateLocation;
  readonly sourceLocation?: LocalStateLocation;
  persist(): Promise<void>;
}

export function localStateLocation(
  rootDirectory: string,
  configuration: ConfigurationLoadResult,
  workspace: string,
): LocalStateLocation {
  const selectedWorkspace = workspace;
  if (!isValidWorkspaceName(selectedWorkspace)) {
    throw new Error(`Workspace name ${JSON.stringify(selectedWorkspace)} is not a valid path segment.`);
  }
  const configuredBackend = findBackend(configuration);
  const savedBackend = readSavedBackendConfiguration(rootDirectory);
  if (configuredBackend && savedBackend && configuredBackend.name !== savedBackend.type) {
    throw new Error(`The configured backend is ${JSON.stringify(configuredBackend.name)}, but initialization selected ${JSON.stringify(savedBackend.type)}. Run init with -reconfigure to update it.`);
  }
  if (!configuredBackend && savedBackend && (savedBackend.type !== 'local'
    || (savedBackend.declared !== undefined && stableJson(savedBackend.declared) !== '{}'))) {
    throw new Error(`The initialized ${JSON.stringify(savedBackend.type)} backend changed in configuration. Run init with -migrate-state or -reconfigure.`);
  }
  if (configuredBackend && savedBackend?.declared !== undefined
    && stableJson(configuredBackend.settings) !== stableJson(savedBackend.declared)) {
    throw new Error('The backend configuration changed since the last initialization. Run init with -migrate-state or -reconfigure.');
  }
  const backend = configuredBackend ?? (savedBackend
    ? { kind: 'backend' as const, name: savedBackend.type, settings: { ...savedBackend.config } }
    : undefined);
  if (backend?.name === 'cloud' || backend?.name === 'remote') {
    const settings = savedBackend?.type === backend.name ? savedBackend.config : backend.settings;
    return stateLocationForBackend(rootDirectory, backend.name, settings, selectedWorkspace);
  }
  if (backend?.kind === 'backend' && backend.name === 's3') {
    const settings = savedBackend?.type === 's3' ? savedBackend.config : backend.settings;
    return stateLocationForBackend(rootDirectory, 's3', settings, selectedWorkspace);
  }
  if (backend?.kind === 'backend' && backend.name === 'http') {
    const settings = savedBackend?.type === 'http' ? savedBackend.config : backend.settings;
    return stateLocationForBackend(rootDirectory, 'http', settings, selectedWorkspace);
  }
  if (backend?.kind === 'backend' && backend.name === 'gcs') {
    const settings = savedBackend?.type === 'gcs' ? savedBackend.config : backend.settings;
    return stateLocationForBackend(rootDirectory, 'gcs', settings, selectedWorkspace);
  }
  if (backend?.kind === 'backend' && backend.name === 'azurerm') {
    const settings = savedBackend?.type === 'azurerm' ? savedBackend.config : backend.settings;
    return stateLocationForBackend(rootDirectory, 'azurerm', settings, selectedWorkspace);
  }
  if (backend?.kind === 'backend' && backend.name === 'pg') {
    const settings = savedBackend?.type === 'pg' ? savedBackend.config : backend.settings;
    return stateLocationForBackend(rootDirectory, 'pg', settings, selectedWorkspace);
  }
  if (backend?.kind === 'backend' && backend.name === 'consul') {
    const settings = savedBackend?.type === 'consul' ? savedBackend.config : backend.settings;
    return stateLocationForBackend(rootDirectory, 'consul', settings, selectedWorkspace);
  }
  if (backend?.kind === 'backend' && backend.name === 'kubernetes') {
    const settings = savedBackend?.type === 'kubernetes' ? savedBackend.config : backend.settings;
    return stateLocationForBackend(rootDirectory, 'kubernetes', settings, selectedWorkspace);
  }
  if (backend?.kind === 'backend' && backend.name === 'cos') {
    const settings = savedBackend?.type === 'cos' ? savedBackend.config : backend.settings;
    return stateLocationForBackend(rootDirectory, 'cos', settings, selectedWorkspace);
  }
  if (backend?.kind === 'backend' && backend.name === 'inmem') {
    const settings = savedBackend?.type === 'inmem' ? savedBackend.config : backend.settings;
    return stateLocationForBackend(rootDirectory, 'inmem', settings, selectedWorkspace);
  }
  if (backend?.kind === 'backend' && backend.name === 'oss') {
    const settings = savedBackend?.type === 'oss' ? savedBackend.config : backend.settings;
    return stateLocationForBackend(rootDirectory, 'oss', settings, selectedWorkspace);
  }
  if (backend?.kind === 'backend' && backend.name === 'oci') {
    const settings = savedBackend?.type === 'oci' ? savedBackend.config : backend.settings;
    return stateLocationForBackend(rootDirectory, 'oci', settings, selectedWorkspace);
  }
  if (backend?.kind === 'backend' && backend.name !== 'local') {
    throw new Error(`State operations for the ${JSON.stringify(backend.name)} backend require remote backend access.`);
  }
  const settings = savedBackend?.type === 'local' ? savedBackend.config
    : backend?.kind === 'backend' && backend.name === 'local' ? backend.settings : {};
  return stateLocationForBackend(rootDirectory, 'local', settings, selectedWorkspace);
}

export async function configureStateBackend(
  rootDirectory: string,
  configuration: ConfigurationLoadResult,
  workspace: string,
  overrides: Readonly<Record<string, unknown>> = {},
  options: { readonly reconfigure?: boolean; readonly migrateState?: boolean } = {},
): Promise<StateBackendSetup> {
  const reconfigure = options.reconfigure ?? false;
  const migrateState = options.migrateState ?? false;
  const configured = findBackend(configuration);
  const saved = readSavedBackendConfiguration(rootDirectory);
  const destinationType = configured?.name ?? 'local';
  const declared = configured?.settings ?? {};
  const changed = saved !== undefined && (saved.type !== destinationType
    || (saved.declared !== undefined && stableJson(saved.declared) !== stableJson(declared)));
  if (!configured) {
    if (saved && !reconfigure && !migrateState && saved.type !== 'local') {
      throw new Error(`The initialized ${JSON.stringify(saved.type)} backend was removed from configuration. Pass -reconfigure to use the local backend.`);
    }
    if (saved?.type === 'local' && !reconfigure && !migrateState && saved.declared
      && stableJson(saved.declared) !== '{}') {
      throw new Error('The backend configuration changed since the last initialization. Pass -reconfigure to initialize it again.');
    }
  } else if (saved && changed && !reconfigure && !migrateState) {
    if (saved.type !== destinationType) {
      throw new Error(`The configured backend changed from ${JSON.stringify(saved.type)} to ${JSON.stringify(destinationType)}. Pass -reconfigure or -migrate-state to initialize the new backend.`);
    }
    throw new Error('The backend configuration changed since the last initialization. Pass -reconfigure or -migrate-state to initialize it again.');
  }
  const reuseSavedConfig = saved?.type === destinationType && !reconfigure && !changed;
  const backendConfig = reuseSavedConfig ? { ...saved.config, ...overrides } : { ...declared, ...overrides };
  const configuredName = recordValue(backendConfig.workspaces)?.name;
  const destinationWorkspace = destinationType === 'cloud' && typeof configuredName === 'string'
    ? configuredName : (destinationType === 'remote' && typeof configuredName === 'string')
      || (migrateState && destinationType === 'http') ? 'default' : workspace;
  let location = stateLocationForBackend(rootDirectory, destinationType, backendConfig, destinationWorkspace);
  if (location.hcp && location.workspace === 'default' && location.hcp.client.settings.mapping !== 'name') {
    const workspaces = await listHcpWorkspaces(location.hcp);
    if (workspaces.length !== 1) {
      throw new Error('Select an HCP Terraform workspace with TF_WORKSPACE before initializing this configuration.');
    }
    const hcp = hcpStateLocationForWorkspace(location.hcp, workspaces[0]!);
    location = { workspace: hcp.workspace, filename: hcpStateDisplayName(hcp), hcp };
  }
  const sourceLocation = migrateState && !reconfigure
    ? stateLocationForBackend(rootDirectory, saved?.type ?? 'local', saved?.config ?? {}, saved?.type === 'http' ? 'default' : workspace)
    : undefined;
  const shouldPersist = configured !== undefined || saved !== undefined || reconfigure || migrateState;
  return {
    location,
    ...(sourceLocation ? { sourceLocation } : {}),
    persist: async () => {
      if (!shouldPersist) return;
      await writeSavedBackendConfiguration(rootDirectory, {
        type: destinationType,
        config: backendConfig,
        declared,
      });
    },
  };
}

export function stateLocationForBackend(
  rootDirectory: string,
  type: string,
  settings: Readonly<Record<string, unknown>>,
  workspace: string,
): LocalStateLocation {
  if (!isValidWorkspaceName(workspace)) throw new Error(`Workspace name ${JSON.stringify(workspace)} is not a valid path segment.`);
  if (type === 's3') {
    const s3 = createS3StateLocation(normalizeBackendOptions({ ...settings }, rootDirectory), workspace);
    return { workspace, filename: `s3://${s3.bucket}/${s3.key}`, s3 };
  }
  if (type === 'http') {
    const http = createHttpStateLocation(normalizeHttpBackendOptions(settings), workspace);
    const displayUrl = new URL(http.address);
    displayUrl.username = '';
    displayUrl.password = '';
    return { workspace, filename: displayUrl.toString(), http };
  }
  if (type === 'gcs') {
    const gcs = createGcsStateLocation(normalizeGcsBackendOptions(settings), workspace, rootDirectory);
    return { workspace, filename: `gs://${gcs.bucket}/${gcs.objectName}`, gcs };
  }
  if (type === 'azurerm') {
    const azure = createAzureStateLocation(normalizeAzureBackendOptions(settings), workspace, rootDirectory);
    return { workspace, filename: azure.displayName, azure };
  }
  if (type === 'pg') {
    const pg = createPgStateLocation(settings, workspace);
    return { workspace, filename: pg.displayName, pg };
  }
  if (type === 'consul') {
    const consul = createConsulStateLocation(settings, workspace);
    return { workspace, filename: consul.displayName, consul };
  }
  if (type === 'kubernetes') {
    const kubernetes = createKubernetesStateLocation(settings, workspace, rootDirectory);
    return { workspace, filename: kubernetes.displayName, kubernetes };
  }
  if (type === 'cos') {
    const cos = createCosStateLocation(settings, workspace, rootDirectory);
    return { workspace, filename: cos.displayName, cos };
  }
  if (type === 'inmem') {
    const inmem = createInmemStateLocation(settings, workspace);
    return { workspace, filename: inmem.displayName, inmem };
  }
  if (type === 'oss') {
    const oss = createOssStateLocation(settings, workspace, rootDirectory);
    return { workspace, filename: oss.displayName, oss };
  }
  if (type === 'oci') {
    const oci = createOciStateLocation(settings, workspace, rootDirectory);
    return { workspace, filename: oci.displayName, oci };
  }
  if (type === 'cloud' || type === 'remote') {
    const hcp = createHcpStateLocation(settings, workspace, type === 'cloud');
    return { workspace: hcp.workspace, filename: hcpStateDisplayName(hcp), hcp };
  }
  if (type !== 'local') throw new Error(`State operations for the ${JSON.stringify(type)} backend require remote backend access.`);
  const pathValue = typeof settings.path === 'string' ? settings.path : undefined;
  const defaultFilename = pathValue ? resolve(rootDirectory, pathValue) : join(rootDirectory, 'terraform.tfstate');
  const workspaceDirectory = typeof settings.workspace_dir === 'string'
    ? resolve(rootDirectory, settings.workspace_dir)
    : join(rootDirectory, 'terraform.tfstate.d');
  return {
    workspace,
    defaultFilename,
    workspaceDirectory,
    filename: workspace === 'default' ? defaultFilename : join(workspaceDirectory, workspace, 'terraform.tfstate'),
  };
}

export function localWorkspaceDirectory(rootDirectory: string, configuration: ConfigurationLoadResult): string {
  const backend = findBackend(configuration);
  if (backend?.kind === 'cloud' || (backend?.kind === 'backend' && backend.name !== 'local')) {
    throw new Error(`Workspace operations for the ${JSON.stringify(backend.name)} backend require remote backend access.`);
  }
  return backend?.workspaceDirectory
    ? resolve(rootDirectory, backend.workspaceDirectory)
    : join(rootDirectory, 'terraform.tfstate.d');
}

export function isValidWorkspaceName(value: string): boolean {
  return value.length > 0 && value !== '.' && value !== '..' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(value);
}

export async function currentWorkspace(rootDirectory: string): Promise<string> {
  const environmentValue = process.env.TF_WORKSPACE;
  if (environmentValue) return environmentValue;
  try {
    const configured = (await readFile(join(process.env.TF_DATA_DIR ?? join(rootDirectory, '.terraform'), 'environment'), 'utf8')).trim();
    return configured || 'default';
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return 'default';
    throw error;
  }
}

export async function setCurrentWorkspace(rootDirectory: string, workspace: string): Promise<void> {
  if (!isValidWorkspaceName(workspace)) throw new Error(`Workspace name ${JSON.stringify(workspace)} is not a valid path segment.`);
  const dataDirectory = resolve(process.env.TF_DATA_DIR ?? join(rootDirectory, '.terraform'));
  await mkdir(dataDirectory, { recursive: true });
  await writeFile(join(dataDirectory, 'environment'), `${workspace}\n`, 'utf8');
}

async function backupLocalState(filename: string, backup: string): Promise<void> {
  await mkdir(dirname(backup), { recursive: true });
  // Publish a complete copy without writing through an existing link or
  // truncating the previous backup if the copy fails.
  const temporary = join(dirname(backup), `.terraform-${randomUUID()}.tmp`);
  try {
    await copyFile(filename, temporary, constants.COPYFILE_EXCL);
  } catch (error) {
    if (isMissingFile(error)) return;
    throw error;
  }
  try {
    await rename(temporary, backup);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export async function writeLocalState(
  filename: string,
  source: string,
  backupFilename: string | null = `${filename}.backup`,
): Promise<void> {
  await mkdir(dirname(filename), { recursive: true });
  if (backupFilename !== null && resolve(backupFilename) !== resolve(filename)) {
    if (resolve(backupFilename) === resolve(filename + '.lock')) {
      throw new Error('The backup path must be different from the state lock path.');
    }
    await backupLocalState(filename, backupFilename);
  }
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${source.trim()}\n`, { encoding: 'utf8', flag: 'wx', flush: true });
    await rename(temporary, filename);
  } catch (error) {
    try {
      const { unlink } = await import('node:fs/promises');
      await unlink(temporary);
    } catch {
      // The temporary file can already be gone after a failed rename.
    }
    throw error;
  }
  // Persist the directory entry after publishing the flushed state file.
  if (process.platform !== 'win32') {
    const directory = await open(dirname(filename), 'r');
    try {
      await directory.sync();
    } catch (error) {
      // Some filesystems do not implement fsync for directories.
      if (!['EINVAL', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    } finally {
      await directory.close();
    }
  }
}

export interface LocalStateLockOptions {
  /** Maximum time to wait for the owner. Zero attempts acquisition once. */
  readonly timeoutMs?: number;
  readonly operation?: string;
  readonly signal?: AbortSignal;
}

/** Only a confirmed dead local owner can be removed. Fail closed for old or foreign locks. */
export async function forceUnlockLocalState(filename: string, id: string): Promise<void> {
  const path = filename + '.lock';
  const read = async (): Promise<string> => {
    try { return await readFile(path, 'utf8'); }
    catch (error) {
      if (isMissingFile(error)) throw new Error('Local state locks cannot be force-unlocked when no lock exists.');
      throw error;
    }
  };
  const original = await read();
  const lock = JSON.parse(original) as { ID?: unknown; PID?: unknown; Host?: unknown; Path?: unknown } | null;
  if (!lock || lock.ID !== id) throw new Error('The local lock ID does not match.');
  if (lock.Host !== hostname() || typeof lock.Path !== 'string' || resolve(lock.Path) !== resolve(filename) ||
    typeof lock.PID !== 'number' || !Number.isSafeInteger(lock.PID) || lock.PID < 1 || lock.PID > 0x7fffffff) {
    throw new Error('Cannot verify the local lock owner on this host.');
  }
  try {
    process.kill(lock.PID, 0);
    throw new Error('The local state lock owner is still running.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  // Serialize competing unlocks. A dead owner cannot release its lock, and
  // other cooperating writers can only acquire after this unlink succeeds.
  const claim = path + '.unlocking';
  await link(path, claim);
  try {
    if (await read() !== original) throw new Error('The local state lock changed during unlock.');
    await unlink(path);
  } finally {
    await unlink(claim);
  }
}

export async function acquireLocalStateLock(
  filename: string,
  options: LocalStateLockOptions = {},
): Promise<(() => Promise<void>) & AsyncDisposable> {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Expected lock options with timeoutMs, operation and signal.');
  }
  const { timeoutMs = 0, operation = 'state rm', signal } = options;
  signal?.throwIfAborted();
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('State lock timeout must be a non-negative duration.');
  const lockFilename = `${filename}.lock`;
  const lockId = randomUUID();
  const startedAt = Date.now();
  await mkdir(dirname(filename), { recursive: true });
  // Publish complete metadata without ever replacing another owner's lock.
  // A process killed before link() can leave only an unclaimed temporary file.
  const temporary = join(dirname(filename), `.terraform-${lockId}.tmp`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify({
        ID: lockId, Operation: operation, Path: filename,
        Created: new Date().toISOString(), Host: hostname(), PID: process.pid,
      }));
    } finally {
      await handle.close();
    }
    while (true) {
      signal?.throwIfAborted();
      try {
        await link(temporary, lockFilename);
        break;
      } catch (error) {
        if (!isAlreadyExists(error)) {
          if (['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
            throw new Error(`Local state locking requires permission to create hard links in ${JSON.stringify(dirname(filename))}.`, { cause: error });
          }
          throw error;
        }
        const remaining = timeoutMs - (Date.now() - startedAt);
        if (remaining <= 0) {
          throw new Error(`State is locked by another operation at ${JSON.stringify(lockFilename)}.`);
        }
        try {
          await sleep(Math.min(50, Math.max(1, remaining)), undefined, { signal });
        } catch (cause) {
          signal?.throwIfAborted();
          throw cause;
        }
      }
    }
  } finally {
    // Cleanup failure must not strand a published lock without a release callback.
    await unlink(temporary).catch(() => undefined);
  }

  const release = async () => {
    let lock: unknown;
    try {
      lock = JSON.parse(await readFile(lockFilename, 'utf8')) as unknown;
    } catch (error) {
      if (isMissingFile(error)) return;
      throw error;
    }
    if (typeof lock === 'object' && lock !== null && 'ID' in lock && lock.ID === lockId) {
      await unlink(lockFilename);
    }
  };
  if (signal?.aborted) {
    await release();
    signal.throwIfAborted();
  }

  // Two concurrent checks of the same ID could otherwise unlink a later owner.
  let releasing: Promise<void> | undefined;
  const unlock = () => releasing ??= release().catch((error) => {
    releasing = undefined;
    throw error;
  });
  return Object.assign(unlock, { [Symbol.asyncDispose]: unlock });
}

function findBackend(configuration: ConfigurationLoadResult):
  | { readonly kind: 'backend'; readonly name: string; readonly path?: string; readonly workspaceDirectory?: string; readonly settings: Record<string, unknown> }
  | { readonly kind: 'cloud'; readonly name: 'cloud'; readonly settings: Record<string, unknown> }
  | undefined {
  for (const file of configuration.files) {
    for (const item of file.parseResult?.body.items ?? []) {
      if (item.kind !== 'block' || item.type !== 'terraform') continue;
      for (const nested of item.body.items) {
        if (nested.kind !== 'block') continue;
        if (nested.type === 'cloud') return { kind: 'cloud', name: 'cloud', settings: backendSettings(nested.body) };
        if (nested.type === 'backend') {
          const name = nested.labels[0] ?? 'unknown';
          const path = literalString(nested.body, 'path');
          const workspaceDirectory = literalString(nested.body, 'workspace_dir');
          const settings = backendSettings(nested.body);
          return {
            kind: 'backend',
            name,
            ...(path === undefined ? {} : { path }),
            ...(workspaceDirectory === undefined ? {} : { workspaceDirectory }),
            settings,
          };
        }
      }
    }
  }
  return undefined;
}

function backendSettings(body: Body): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  for (const item of body.items) {
    if (item.kind === 'attribute') options[item.name] = expressionValue(item.value);
    else if (item.type === 'workspaces' || item.type === 'exec' || item.type === 'assume_role') options[item.type] = backendSettings(item.body);
  }
  return options;
}

function normalizeBackendOptions(values: Record<string, unknown>, rootDirectory?: string): S3BackendOptions {
  const stringValue = (name: string): string | undefined => typeof values[name] === 'string' ? values[name] as string : undefined;
  const booleanValue = (name: string): boolean | undefined => typeof values[name] === 'boolean' ? values[name] as boolean : undefined;
  const endpointSettings = recordValue(values.endpoints);
  const endpoint = stringValue('endpoint') ?? (typeof endpointSettings?.s3 === 'string' ? endpointSettings.s3 : undefined);
  const legacyDynamodbEndpoint = stringValue('dynamodb_endpoint');
  const configuredDynamodbEndpoint = typeof endpointSettings?.dynamodb === 'string' ? endpointSettings.dynamodb : undefined;
  if (legacyDynamodbEndpoint !== undefined && configuredDynamodbEndpoint !== undefined) {
    throw new Error('The S3 backend cannot configure both dynamodb_endpoint and endpoints.dynamodb.');
  }
  const dynamodbEndpoint = legacyDynamodbEndpoint ?? configuredDynamodbEndpoint;
  const assumeRoleValue = recordValue(values.assume_role);
  if (values.assume_role !== undefined && !assumeRoleValue) throw new Error('The S3 assume_role setting must be an object.');
  const webIdentityValue = recordValue(values.assume_role_with_web_identity);
  if (values.assume_role_with_web_identity !== undefined && !webIdentityValue) {
    throw new Error('The S3 assume_role_with_web_identity setting must be an object.');
  }
  const roleArn = typeof assumeRoleValue?.role_arn === 'string' ? assumeRoleValue.role_arn : undefined;
  if (assumeRoleValue && !roleArn) throw new Error('The S3 assume_role setting requires role_arn.');
  const roleDuration = typeof assumeRoleValue?.duration === 'string'
    ? parseDurationSeconds(assumeRoleValue.duration)
    : typeof assumeRoleValue?.duration === 'number' ? assumeRoleValue.duration : undefined;
  const rolePolicyArns = stringArray(assumeRoleValue?.policy_arns);
  const roleTags = stringRecord(assumeRoleValue?.tags);
  const transitiveTagKeys = stringArray(assumeRoleValue?.transitive_tag_keys);
  const webIdentityRoleArn = typeof webIdentityValue?.role_arn === 'string' ? webIdentityValue.role_arn : undefined;
  if (webIdentityValue && !webIdentityRoleArn) throw new Error('The S3 assume_role_with_web_identity setting requires role_arn.');
  const webIdentityDuration = typeof webIdentityValue?.duration === 'string'
    ? parseDurationSeconds(webIdentityValue.duration)
    : typeof webIdentityValue?.duration === 'number' ? webIdentityValue.duration : undefined;
  const webIdentityPolicyArns = stringArray(webIdentityValue?.policy_arns);
  const region = stringValue('region');
  const workspaceKeyPrefix = stringValue('workspace_key_prefix');
  const profile = stringValue('profile');
  const accessKey = stringValue('access_key');
  const secretKey = stringValue('secret_key');
  const token = stringValue('token');
  const kmsKeyId = stringValue('kms_key_id');
  const acl = stringValue('acl');
  const usePathStyle = booleanValue('use_path_style') ?? booleanValue('force_path_style');
  const useLockfile = booleanValue('use_lockfile');
  const dynamodbTable = stringValue('dynamodb_table');
  const encrypt = booleanValue('encrypt');
  return {
    bucket: stringValue('bucket') ?? '',
    key: stringValue('key') ?? '',
    ...(region ? { region } : {}),
    ...(endpoint ? { endpoint } : {}),
    ...(usePathStyle === undefined ? {} : { usePathStyle }),
    ...(workspaceKeyPrefix ? { workspaceKeyPrefix } : {}),
    ...(useLockfile === undefined ? {} : { useLockfile }),
    ...(dynamodbTable ? { dynamodbTable } : {}),
    ...(dynamodbEndpoint ? { dynamodbEndpoint } : {}),
    ...(profile ? { profile } : {}),
    ...(accessKey ? { accessKey } : {}),
    ...(secretKey ? { secretKey } : {}),
    ...(token ? { token } : {}),
    ...(encrypt === undefined ? {} : { encrypt }),
    ...(kmsKeyId ? { kmsKeyId } : {}),
    ...(acl ? { acl } : {}),
    ...(roleArn ? { assumeRole: {
      roleArn,
      ...(roleDuration ? { durationSeconds: roleDuration } : {}),
      ...(typeof assumeRoleValue?.external_id === 'string' ? { externalId: assumeRoleValue.external_id } : {}),
      ...(typeof assumeRoleValue?.policy === 'string' ? { policy: assumeRoleValue.policy } : {}),
      ...(rolePolicyArns ? { policyArns: rolePolicyArns } : {}),
      ...(typeof assumeRoleValue?.session_name === 'string' ? { sessionName: assumeRoleValue.session_name } : {}),
      ...(typeof assumeRoleValue?.source_identity === 'string' ? { sourceIdentity: assumeRoleValue.source_identity } : {}),
      ...(roleTags ? { tags: roleTags } : {}),
      ...(transitiveTagKeys ? { transitiveTagKeys } : {}),
    } } : {}),
    ...(webIdentityRoleArn ? { assumeRoleWithWebIdentity: {
      roleArn: webIdentityRoleArn,
      ...(typeof webIdentityValue?.web_identity_token === 'string' ? { token: webIdentityValue.web_identity_token } : {}),
      ...(typeof webIdentityValue?.web_identity_token_file === 'string'
        ? { tokenFile: rootDirectory ? resolve(rootDirectory, webIdentityValue.web_identity_token_file) : webIdentityValue.web_identity_token_file }
        : {}),
      ...(webIdentityDuration ? { durationSeconds: webIdentityDuration } : {}),
      ...(typeof webIdentityValue?.policy === 'string' ? { policy: webIdentityValue.policy } : {}),
      ...(webIdentityPolicyArns ? { policyArns: webIdentityPolicyArns } : {}),
      ...(typeof webIdentityValue?.session_name === 'string' ? { sessionName: webIdentityValue.session_name } : {}),
    } } : {}),
  };
}

function normalizeHttpBackendOptions(values: Readonly<Record<string, unknown>>): HttpBackendOptions {
  const stringValue = (name: string, environmentName: string): string | undefined =>
    typeof values[name] === 'string' ? values[name] as string : process.env[environmentName];
  const numberValue = (name: string, environmentName: string): number | undefined => {
    if (typeof values[name] === 'number') return values[name] as number;
    const environmentValue = process.env[environmentName];
    if (environmentValue === undefined) return undefined;
    const parsed = Number(environmentValue);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  };
  const booleanValue = (name: string): boolean | undefined => typeof values[name] === 'boolean' ? values[name] as boolean : undefined;
  const address = stringValue('address', 'TF_HTTP_ADDRESS');
  const updateMethod = stringValue('update_method', 'TF_HTTP_UPDATE_METHOD');
  const lockAddress = stringValue('lock_address', 'TF_HTTP_LOCK_ADDRESS');
  const unlockAddress = stringValue('unlock_address', 'TF_HTTP_UNLOCK_ADDRESS');
  const lockMethod = stringValue('lock_method', 'TF_HTTP_LOCK_METHOD');
  const unlockMethod = stringValue('unlock_method', 'TF_HTTP_UNLOCK_METHOD');
  const username = stringValue('username', 'TF_HTTP_USERNAME');
  const password = stringValue('password', 'TF_HTTP_PASSWORD');
  const retryMax = numberValue('retry_max', 'TF_HTTP_RETRY_MAX');
  const retryWaitMin = numberValue('retry_wait_min', 'TF_HTTP_RETRY_WAIT_MIN');
  const retryWaitMax = numberValue('retry_wait_max', 'TF_HTTP_RETRY_WAIT_MAX');
  const clientCaCertificatePem = stringValue('client_ca_certificate_pem', 'TF_HTTP_CLIENT_CA_CERTIFICATE_PEM');
  const clientCertificatePem = stringValue('client_certificate_pem', 'TF_HTTP_CLIENT_CERTIFICATE_PEM');
  const clientPrivateKeyPem = stringValue('client_private_key_pem', 'TF_HTTP_CLIENT_PRIVATE_KEY_PEM');
  const skipCertVerification = booleanValue('skip_cert_verification');
  return {
    address: address ?? '',
    ...(updateMethod ? { updateMethod } : {}),
    ...(lockAddress ? { lockAddress } : {}),
    ...(unlockAddress ? { unlockAddress } : {}),
    ...(lockMethod ? { lockMethod } : {}),
    ...(unlockMethod ? { unlockMethod } : {}),
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    ...(skipCertVerification === undefined ? {} : { skipCertVerification }),
    ...(retryMax === undefined ? {} : { retryMax }),
    ...(retryWaitMin === undefined ? {} : { retryWaitMin }),
    ...(retryWaitMax === undefined ? {} : { retryWaitMax }),
    ...(clientCaCertificatePem ? { clientCaCertificatePem } : {}),
    ...(clientCertificatePem ? { clientCertificatePem } : {}),
    ...(clientPrivateKeyPem ? { clientPrivateKeyPem } : {}),
  };
}

function normalizeGcsBackendOptions(values: Readonly<Record<string, unknown>>): GcsBackendOptions {
  const stringValue = (name: string, ...environmentNames: string[]): string | undefined => {
    const configured = values[name];
    if (typeof configured === 'string' && configured !== '') return configured;
    const environmentValue = environmentNames.map((environmentName) => process.env[environmentName])
      .find((value) => value !== undefined && value !== '');
    return environmentValue ?? (typeof configured === 'string' ? configured : undefined);
  };
  const delegates = values.impersonate_service_account_delegates;
  if (delegates !== undefined && (!Array.isArray(delegates) || delegates.some((value) => typeof value !== 'string'))) {
    throw new Error('The GCS impersonate_service_account_delegates setting must be a list of strings.');
  }
  const bucket = stringValue('bucket');
  const prefix = stringValue('prefix');
  const credentials = stringValue('credentials', 'GOOGLE_BACKEND_CREDENTIALS', 'GOOGLE_CREDENTIALS');
  const accessToken = stringValue('access_token', 'GOOGLE_OAUTH_ACCESS_TOKEN');
  const impersonateServiceAccount = stringValue(
    'impersonate_service_account',
    'GOOGLE_BACKEND_IMPERSONATE_SERVICE_ACCOUNT',
    'GOOGLE_IMPERSONATE_SERVICE_ACCOUNT',
  );
  const encryptionKey = stringValue('encryption_key', 'GOOGLE_ENCRYPTION_KEY');
  const kmsEncryptionKey = stringValue('kms_encryption_key', 'GOOGLE_KMS_ENCRYPTION_KEY');
  const storageCustomEndpoint = stringValue(
    'storage_custom_endpoint',
    'GOOGLE_BACKEND_STORAGE_CUSTOM_ENDPOINT',
    'GOOGLE_STORAGE_CUSTOM_ENDPOINT',
  );
  return {
    bucket: bucket ?? '',
    ...(prefix ? { prefix } : {}),
    ...(credentials ? { credentials } : {}),
    ...(accessToken ? { accessToken } : {}),
    ...(impersonateServiceAccount ? { impersonateServiceAccount } : {}),
    ...(Array.isArray(delegates) ? { impersonateServiceAccountDelegates: delegates as string[] } : {}),
    ...(encryptionKey ? { encryptionKey } : {}),
    ...(kmsEncryptionKey ? { kmsEncryptionKey } : {}),
    ...(storageCustomEndpoint ? { storageCustomEndpoint } : {}),
  };
}

function normalizeAzureBackendOptions(values: Readonly<Record<string, unknown>>): AzureBackendOptions {
  const stringValue = (name: string, ...environmentNames: string[]): string | undefined => {
    const configured = values[name];
    if (typeof configured === 'string' && configured !== '') return configured;
    const environmentValue = environmentNames.map((environmentName) => process.env[environmentName])
      .find((value) => value !== undefined && value !== '');
    return environmentValue ?? (typeof configured === 'string' ? configured : undefined);
  };
  const booleanValue = (name: string, fallback: boolean, ...environmentNames: string[]): boolean => {
    const configured = values[name];
    if (typeof configured === 'boolean') return configured;
    const raw = environmentNames.map((environmentName) => process.env[environmentName])
      .find((value) => value !== undefined && value !== '');
    if (raw === undefined) return fallback;
    if (raw.toLowerCase() === 'true' || raw === '1') return true;
    if (raw.toLowerCase() === 'false' || raw === '0') return false;
    throw new Error(`The AzureRM ${name} setting must be true or false.`);
  };
  const optionalString = <K extends keyof AzureBackendOptions>(
    key: K,
    name: string,
    ...environmentNames: string[]
  ): Partial<AzureBackendOptions> => {
    const value = stringValue(name, ...environmentNames);
    return value ? { [key]: value } as Partial<AzureBackendOptions> : {};
  };
  const msiEndpoint = stringValue('msi_endpoint', 'ARM_MSI_ENDPOINT') ?? stringValue('endpoint');
  return {
    storageAccountName: stringValue('storage_account_name') ?? '',
    containerName: stringValue('container_name') ?? '',
    key: stringValue('key') ?? '',
    ...optionalString('environment', 'environment', 'ARM_ENVIRONMENT'),
    ...optionalString('subscriptionId', 'subscription_id', 'ARM_SUBSCRIPTION_ID', 'AZURE_SUBSCRIPTION_ID'),
    ...optionalString('resourceGroupName', 'resource_group_name', 'ARM_RESOURCE_GROUP_NAME'),
    lookupBlobEndpoint: booleanValue('lookup_blob_endpoint', false, 'ARM_USE_DNS_ZONE_ENDPOINT'),
    snapshot: booleanValue('snapshot', false, 'ARM_SNAPSHOT'),
    ...optionalString('accessKey', 'access_key', 'ARM_ACCESS_KEY'),
    ...optionalString('sasToken', 'sas_token', 'ARM_SAS_TOKEN'),
    useAzureAdAuth: booleanValue('use_azuread_auth', false, 'ARM_USE_AZUREAD'),
    ...optionalString('tenantId', 'tenant_id', 'ARM_TENANT_ID', 'AZURE_TENANT_ID'),
    ...optionalString('clientId', 'client_id', 'ARM_CLIENT_ID', 'AZURE_CLIENT_ID'),
    ...optionalString('clientIdFilePath', 'client_id_file_path', 'ARM_CLIENT_ID_FILE_PATH'),
    ...optionalString('clientSecret', 'client_secret', 'ARM_CLIENT_SECRET', 'AZURE_CLIENT_SECRET'),
    ...optionalString('clientSecretFilePath', 'client_secret_file_path', 'ARM_CLIENT_SECRET_FILE_PATH'),
    ...optionalString('clientCertificate', 'client_certificate', 'ARM_CLIENT_CERTIFICATE'),
    ...optionalString('clientCertificatePath', 'client_certificate_path', 'ARM_CLIENT_CERTIFICATE_PATH', 'AZURE_CLIENT_CERTIFICATE_PATH'),
    ...optionalString('clientCertificatePassword', 'client_certificate_password', 'ARM_CLIENT_CERTIFICATE_PASSWORD', 'AZURE_CLIENT_CERTIFICATE_PASSWORD'),
    useOidc: booleanValue('use_oidc', false, 'ARM_USE_OIDC'),
    ...optionalString('adoPipelineServiceConnectionId', 'ado_pipeline_service_connection_id', 'ARM_ADO_PIPELINE_SERVICE_CONNECTION_ID', 'ARM_OIDC_AZURE_SERVICE_CONNECTION_ID'),
    ...optionalString('oidcRequestToken', 'oidc_request_token', 'ARM_OIDC_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'SYSTEM_ACCESSTOKEN'),
    ...optionalString('oidcRequestUrl', 'oidc_request_url', 'ARM_OIDC_REQUEST_URL', 'ACTIONS_ID_TOKEN_REQUEST_URL', 'SYSTEM_OIDCREQUESTURI'),
    ...optionalString('oidcToken', 'oidc_token', 'ARM_OIDC_TOKEN'),
    ...optionalString('oidcTokenFilePath', 'oidc_token_file_path', 'ARM_OIDC_TOKEN_FILE_PATH'),
    useMsi: booleanValue('use_msi', false, 'ARM_USE_MSI'),
    ...(msiEndpoint ? { msiEndpoint } : {}),
    useCli: booleanValue('use_cli', true, 'ARM_USE_CLI'),
    useAksWorkloadIdentity: booleanValue('use_aks_workload_identity', false, 'ARM_USE_AKS_WORKLOAD_IDENTITY'),
    ...optionalString('metadataHost', 'metadata_host', 'ARM_METADATA_HOSTNAME', 'ARM_METADATA_HOST'),
  };
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) return undefined;
  return value as string[];
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  const record = recordValue(value);
  if (!record || Object.values(record).some((item) => typeof item !== 'string')) return undefined;
  return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, item as string]));
}

function parseDurationSeconds(value: string): number | undefined {
  const parts = [...value.matchAll(/(\d+)(h|m|s)/g)];
  if (parts.length === 0 || parts.map((part) => part[0]).join('') !== value) return undefined;
  return parts.reduce((seconds, part) => seconds + Number(part[1]) * (part[2] === 'h' ? 3600 : part[2] === 'm' ? 60 : 1), 0);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    return `{${Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function literalString(body: Body, name: string): string | undefined {
  for (const item of body.items) {
    if (item.kind === 'attribute' && item.name === name && item.value.kind === 'literal'
      && item.value.literalType === 'string') return item.value.value as string;
  }
  return undefined;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST';
}
