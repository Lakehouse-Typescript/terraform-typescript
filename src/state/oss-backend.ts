import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type OSS from 'ali-oss';
import type * as TableStore from 'tablestore';
import type { CredentialsProvider } from '@alicloud/credentials';
import { loadBackendSdk } from './backend-sdk.js';
import { TERRAFORM_CORE_VERSION } from '../version.js';
import { cloudBoolean, cloudRecord, cloudStateKey, cloudStatePath, cloudString, cloudWorkspaceNames, type CloudStatePath } from './cloud-state-path.js';
import { emptyStateSource } from './statefile.js';

interface OssSettings extends CloudStatePath {
  readonly bucket: string;
  readonly values: Readonly<Record<string, unknown>>;
  readonly rootDirectory: string;
  readonly endpoint: string;
  readonly region: string;
  readonly table: string;
  readonly tableEndpoint: string;
  readonly instance: string;
  readonly encrypt: boolean;
  readonly acl: string;
  clients?: unknown;
}

interface OssClients {
  readonly object: OSS;
  table?: TableStore.Client;
  readonly tableApi?: typeof TableStore;
  readonly refreshTable?: () => Promise<void>;
}

export interface OssStateLocation {
  readonly settings: OssSettings;
  readonly workspace: string;
  readonly key: string;
  readonly displayName: string;
  lockId?: string;
}

export function createOssStateLocation(
  values: Readonly<Record<string, unknown>>, workspace: string, rootDirectory = process.cwd(),
): OssStateLocation {
  const bucket = cloudString(values, 'bucket');
  if (!bucket || !/^[a-z0-9][a-z0-9.-]*$/u.test(bucket)) throw new Error('The OSS backend requires a valid bucket name.');
  const path = cloudStatePath(values, 'env:', 'OSS');
  const endpoint = cloudString(values, 'endpoint', ['ALICLOUD_OSS_ENDPOINT', 'ALIBABA_CLOUD_OSS_ENDPOINT', 'OSS_ENDPOINT']);
  const region = cloudString(values, 'region', ['ALICLOUD_REGION', 'ALIBABA_CLOUD_REGION', 'ALICLOUD_DEFAULT_REGION']);
  if (!endpoint && !region && !cloudString(values, 'profile', ['ALICLOUD_PROFILE', 'ALIBABA_CLOUD_PROFILE'])) {
    throw new Error('The OSS backend requires a region, endpoint, or credentials profile.');
  }
  const table = cloudString(values, 'tablestore_table');
  const tableEndpoint = cloudString(values, 'tablestore_endpoint', ['ALICLOUD_TABLESTORE_ENDPOINT', 'ALIBABA_CLOUD_TABLESTORE_ENDPOINT']);
  if (table && !tableEndpoint) throw new Error('The OSS TableStore lock requires tablestore_endpoint.');
  const acl = cloudString(values, 'acl');
  if (acl && !['private', 'public-read', 'public-read-write'].includes(acl)) throw new Error('The OSS ACL is invalid.');
  if (values.assume_role !== undefined && !cloudRecord(values.assume_role)) throw new Error('The OSS assume_role setting must be an object.');
  const settings: OssSettings = {
    ...path, bucket, values, rootDirectory, endpoint, region,
    table, tableEndpoint, instance: cloudString(values, 'tablestore_instance_name'),
    encrypt: cloudBoolean(values, 'encrypt', false), acl,
  };
  return ossStateLocationForWorkspace({ settings, workspace, key: '', displayName: '' }, workspace);
}

export function ossStateLocationForWorkspace(location: OssStateLocation, workspace: string): OssStateLocation {
  const key = cloudStateKey(location.settings, workspace);
  return { settings: location.settings, workspace, key, displayName: 'oss://' + location.settings.bucket + '/' + key };
}

export async function readOssState(location: OssStateLocation): Promise<string | undefined> {
  const clients = await getClients(location.settings);
  const deadline = Date.now() + 10000;
  while (true) {
    let bytes: Buffer | undefined;
    try {
      const response = await clients.object.get(location.key);
      bytes = Buffer.from(response.content);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    if (clients.table) {
      const expected = await getColumn(location, clients, 'Digest', '-md5');
      if (expected !== undefined && expected !== (bytes ? md5(bytes) : '')) {
        if (Date.now() >= deadline) throw new Error('The OSS state checksum does not match the TableStore digest.');
        await delay(Math.min(2000, deadline - Date.now()));
        continue;
      }
    }
    return bytes?.length ? bytes.toString('utf8') : undefined;
  }
}

export async function writeOssState(location: OssStateLocation, source: string): Promise<void> {
  const clients = await getClients(location.settings);
  const body = Buffer.from(source);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (location.settings.acl) headers['x-oss-object-acl'] = location.settings.acl;
  if (location.settings.encrypt) headers['x-oss-server-side-encryption'] = 'AES256';
  await clients.object.put(location.key, body, { headers });
  if (clients.table && clients.tableApi) {
    const { Condition, RowExistenceExpectation } = clients.tableApi;
    await clients.table.putRow({
      tableName: location.settings.table, primaryKey: [{ LockID: lockPath(location) + '-md5' }],
      attributeColumns: [{ Digest: md5(body) }], condition: new Condition(RowExistenceExpectation.IGNORE, null),
    });
  }
}

export async function listOssWorkspaces(location: OssStateLocation): Promise<readonly string[]> {
  const clients = await getClients(location.settings);
  const prefix = location.settings.prefix ? location.settings.prefix.replace(/\/+$/u, '') + '/' : '';
  const keys: string[] = [];
  let marker: string | undefined;
  do {
    const response = await clients.object.list({ prefix, 'max-keys': 1000, ...(marker ? { marker } : {}) }, {});
    keys.push(...(response.objects || []).map((object) => object.name));
    if (!response.isTruncated) break;
    const next = response.nextMarker || response.objects?.at(-1)?.name;
    if (!next || next === marker) throw new Error('The OSS object listing did not advance.');
    marker = next;
  } while (marker);
  return cloudWorkspaceNames(keys, location.settings);
}

export async function deleteOssState(location: OssStateLocation): Promise<void> {
  if (location.workspace === 'default') throw new Error('The default workspace cannot be deleted.');
  const clients = await getClients(location.settings);
  await clients.object.delete(location.key);
  if (clients.table && clients.tableApi) {
    const { Condition, RowExistenceExpectation } = clients.tableApi;
    await clients.table.deleteRow({
      tableName: location.settings.table, primaryKey: [{ LockID: lockPath(location) + '-md5' }],
      condition: new Condition(RowExistenceExpectation.IGNORE, null),
    });
  }
}

export async function initializeOssState(location: OssStateLocation): Promise<void> {
  if (await readOssState(location) !== undefined) return;
  const release = await acquireOssStateLock(location, 'init');
  try {
    if (await readOssState(location) === undefined) await writeOssState(location, emptyStateSource(randomUUID()));
  } finally { await release(); }
}

export async function acquireOssStateLock(
  location: OssStateLocation, operation: string, timeoutMs = 0,
): Promise<() => Promise<void>> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('State lock timeout must be a non-negative duration.');
  if (!location.settings.table) return async () => {};
  if (location.lockId) throw new Error('The OSS state is already locked by this operation.');
  const clients = await getClients(location.settings);
  const { table, tableApi } = clients;
  if (!table || !tableApi) throw new Error('The OSS TableStore client is unavailable.');
  const id = randomUUID();
  const info = JSON.stringify({
    ID: id, Operation: operation, Info: '', Who: (process.env.USER || process.env.USERNAME || 'terraform') + '@' + hostname(),
    Version: TERRAFORM_CORE_VERSION, Created: new Date().toISOString(), Path: lockPath(location),
  });
  const { Condition, RowExistenceExpectation } = tableApi;
  const started = Date.now();
  while (true) {
    try {
      await table.putRow({
        tableName: location.settings.table, primaryKey: [{ LockID: lockPath(location) }],
        attributeColumns: [{ Info: info }], condition: new Condition(RowExistenceExpectation.EXPECT_NOT_EXIST, null),
      });
      location.lockId = id;
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try { await forceUnlockOssState(location, id); }
        finally { delete location.lockId; }
      };
    } catch (error) {
      if (!isConditionFailure(error)) throw error;
      const remaining = timeoutMs - (Date.now() - started);
      if (remaining <= 0) throw new Error('The OSS state is locked at ' + location.displayName + '.', { cause: error });
      await delay(Math.min(250, remaining));
    }
  }
}

export async function forceUnlockOssState(location: OssStateLocation, id: string): Promise<void> {
  if (!location.settings.table) return;
  const clients = await getClients(location.settings);
  if (!clients.table || !clients.tableApi) throw new Error('The OSS TableStore client is unavailable.');
  const info = await getColumn(location, clients, 'Info', '');
  let parsed: unknown;
  try { parsed = JSON.parse(info || ''); }
  catch { throw new Error('The OSS state lock information is invalid.'); }
  if (!cloudRecord(parsed) || parsed.ID !== id) throw new Error('The OSS state lock ID does not match.');
  const { Condition, RowExistenceExpectation, SingleColumnCondition, ComparatorType } = clients.tableApi;
  await clients.table.deleteRow({
    tableName: location.settings.table, primaryKey: [{ LockID: lockPath(location) }],
    condition: new Condition(RowExistenceExpectation.EXPECT_EXIST,
      new SingleColumnCondition('Info', info!, ComparatorType.EQUAL, false, true)),
  });
}

async function getColumn(location: OssStateLocation, clients: OssClients, name: string, suffix: string): Promise<string | undefined> {
  const result = await clients.table!.getRow({
    tableName: location.settings.table, primaryKey: [{ LockID: lockPath(location) + suffix }],
    columnsToGet: [name], maxVersions: 1,
  });
  const value = result.row?.attributes?.find((column) => column.columnName === name)?.columnValue;
  return typeof value === 'string' ? value : undefined;
}

function lockPath(location: OssStateLocation): string { return location.settings.bucket + '/' + location.key; }
function md5(value: Buffer): string { return createHash('md5').update(value).digest('hex'); }
function isMissing(error: unknown): boolean {
  return cloudRecord(error) && (error.code === 'NoSuchKey' || (error.status === 404 && !error.code));
}
function isConditionFailure(error: unknown): boolean {
  if (!cloudRecord(error)) return false;
  const code = String(error.code);
  if (['OTSConditionCheckFail', 'OTSConditionCheckFailed'].includes(code)) return true;
  // Some TableStore SDK versions expose the HTTP status and the unparsed response.
  return code === '400' && typeof error.message === 'string' && /\bOTSConditionCheckFail(?:ed)?\b/u.test(error.message);
}

async function getClients(settings: OssSettings): Promise<OssClients> {
  settings.clients ??= createClients(settings).catch((error: unknown) => {
    delete settings.clients;
    throw error;
  });
  const clients = await (settings.clients as Promise<OssClients>);
  await clients.refreshTable?.();
  return clients;
}

async function createClients(settings: OssSettings): Promise<OssClients> {
  const [{ default: Oss }, credentials, tableModule, { getProxyForUrl }, { HttpsProxyAgent }] = await Promise.all([
    loadBackendSdk('oss', 'ali-oss', () => import('ali-oss')),
    loadBackendSdk('oss', '@alicloud/credentials', () => import('@alicloud/credentials')),
    loadBackendSdk('oss', 'tablestore', () => import('tablestore')),
    import('proxy-from-env'), import('https-proxy-agent'),
  ]);
  const values = settings.values;
  const text = (name: string, ...environment: string[]): string => cloudString(values, name, environment);
  const profileName = text('profile', 'ALICLOUD_PROFILE', 'ALIBABA_CLOUD_PROFILE');
  let profile: Record<string, unknown> = {};
  if (profileName) {
    const configured = text('shared_credentials_file', 'ALICLOUD_SHARED_CREDENTIALS_FILE', 'ALIBABA_CLOUD_CREDENTIALS_FILE')
      || join(homedir(), '.aliyun', 'config.json');
    const path = configured.startsWith('~/') ? join(homedir(), configured.slice(2)) : resolve(settings.rootDirectory, configured);
    const file: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!cloudRecord(file) || !Array.isArray(file.profiles)) throw new Error('The Alibaba credentials file is invalid.');
    const selected: unknown = file.profiles.find((item: unknown) => cloudRecord(item) && item.name === profileName);
    if (!cloudRecord(selected)) throw new Error('The Alibaba credentials profile was not found.');
    profile = selected;
  }
  const profileText = (name: string): string => typeof profile[name] === 'string' ? profile[name] as string : '';
  const accessKey = text('access_key', 'ALICLOUD_ACCESS_KEY', 'ALIBABA_CLOUD_ACCESS_KEY_ID', 'ALICLOUD_ACCESS_KEY_ID')
    || profileText('access_key_id');
  const secretKey = text('secret_key', 'ALICLOUD_SECRET_KEY', 'ALIBABA_CLOUD_ACCESS_KEY_SECRET', 'ALICLOUD_ACCESS_KEY_SECRET')
    || profileText('access_key_secret');
  const token = text('security_token', 'ALICLOUD_SECURITY_TOKEN', 'ALIBABA_CLOUD_SECURITY_TOKEN') || profileText('sts_token');
  const ecsRole = text('ecs_role_name', 'ALICLOUD_ECS_ROLE_NAME', 'ALIBABA_CLOUD_ECS_METADATA') || profileText('ram_role_name');
  let provider: CredentialsProvider;
  if (accessKey && secretKey) {
    provider = token
      ? credentials.StaticSTSCredentialsProvider.builder().withAccessKeyId(accessKey).withAccessKeySecret(secretKey).withSecurityToken(token).build()
      : credentials.StaticAKCredentialsProvider.builder().withAccessKeyId(accessKey).withAccessKeySecret(secretKey).build();
  } else if (ecsRole) {
    provider = credentials.ECSRAMRoleCredentialsProvider.builder().withRoleName(ecsRole).build();
  } else {
    throw new Error('The OSS backend requires access credentials or an ECS role.');
  }
  const legacyRole = cloudRecord(values.assume_role) ? values.assume_role : {};
  const role = text('assume_role_role_arn', 'ALICLOUD_ASSUME_ROLE_ARN', 'ALIBABA_CLOUD_ROLE_ARN')
    || (typeof legacyRole.role_arn === 'string' ? legacyRole.role_arn : '') || profileText('ram_role_arn');
  if (role) {
    const session = text('assume_role_session_name', 'ALICLOUD_ASSUME_ROLE_SESSION_NAME', 'ALIBABA_CLOUD_ROLE_SESSION_NAME')
      || (typeof legacyRole.session_name === 'string' ? legacyRole.session_name : '') || profileText('ram_session_name') || 'terraform';
    const policy = text('assume_role_policy') || (typeof legacyRole.policy === 'string' ? legacyRole.policy : '');
    const duration = values.assume_role_session_expiration || legacyRole.session_expiration || profile.expired_seconds || 3600;
    if (typeof duration !== 'number' || duration < 900 || duration > 3600) throw new Error('The Alibaba role session duration must be between 900 and 3600 seconds.');
    const builder = credentials.RAMRoleARNCredentialsProvider.builder().withCredentialsProvider(provider)
      .withRoleArn(role).withRoleSessionName(session).withDurationSeconds(duration);
    const endpoint = text('sts_endpoint', 'ALICLOUD_STS_ENDPOINT', 'ALIBABA_CLOUD_STS_ENDPOINT');
    if (endpoint) builder.withStsEndpoint(endpoint);
    if (policy) builder.withPolicy(policy);
    provider = builder.build();
  }
  const current = async () => {
    const result = await provider.getCredentials();
    if (!result.accessKeyId || !result.accessKeySecret) throw new Error('The Alibaba credentials are incomplete.');
    return { accessKeyId: result.accessKeyId, accessKeySecret: result.accessKeySecret, stsToken: result.securityToken || '' };
  };
  const initial = await current();
  const region = settings.region || profileText('region_id');
  const configuredEndpoint = settings.endpoint || (region ? 'oss-' + region + '.aliyuncs.com' : '');
  if (!configuredEndpoint) throw new Error('The OSS region was not found in the credentials profile.');
  const endpoint = /^https?:\/\//u.test(configuredEndpoint) ? configuredEndpoint : 'https://' + configuredEndpoint;
  const parsed = new URL(endpoint);
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('The OSS endpoint is invalid.');
  const proxy = getProxyForUrl(endpoint);
  const object = new Oss({
    ...initial, endpoint, bucket: settings.bucket,
    ...(initial.stsToken ? { refreshSTSToken: current } : {}),
    ...(proxy ? { enableProxy: true, proxy } : {}),
  });
  if (['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
    (object as unknown as { setSLDEnabled(enabled: boolean): void }).setSLDEnabled(true);
  }
  if (!settings.table) return { object };
  const tableApi = tableModule.default as typeof TableStore;
  const tableEndpoint = /^https?:\/\//u.test(settings.tableEndpoint) ? settings.tableEndpoint : 'https://' + settings.tableEndpoint;
  const tableUrl = new URL(tableEndpoint);
  if (!['https:', 'http:'].includes(tableUrl.protocol) || tableUrl.username || tableUrl.password) throw new Error('The TableStore endpoint is invalid.');
  const instance = settings.instance || tableUrl.hostname.split('.')[0]!;
  const tableProxy = getProxyForUrl(tableEndpoint);
  const agent = tableProxy && tableUrl.protocol === 'https:' ? new HttpsProxyAgent(tableProxy) : undefined;
  const httpOptions = agent ? { agent, timeout: 30000, maxSockets: 100 } : undefined;
  const makeTable = (credential: typeof initial) => new tableApi.Client({
    endpoint: tableEndpoint, instancename: instance, accessKeyId: credential.accessKeyId,
    accessKeySecret: credential.accessKeySecret, ...(credential.stsToken ? { stsToken: credential.stsToken } : {}),
    ...(httpOptions ? { httpOptions } : {}),
  });
  let last = initial;
  const clients: OssClients = { object, table: makeTable(initial), tableApi, refreshTable: async () => {
    const credential = await current();
    if (credential.accessKeyId !== last.accessKeyId || credential.stsToken !== last.stsToken) {
      clients.table = makeTable(credential);
      last = credential;
    }
  } };
  await clients.table!.describeTable({ tableName: settings.table });
  return clients;
}
