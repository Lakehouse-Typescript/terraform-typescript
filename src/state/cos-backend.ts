import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type COS from 'cos-nodejs-sdk-v5';
import type { tag } from 'tencentcloud-sdk-nodejs-tag';
import { loadBackendSdk } from './backend-sdk.js';
import { TERRAFORM_CORE_VERSION } from '../version.js';
import { cloudBoolean, cloudRecord, cloudStateKey, cloudStatePath, cloudString, cloudWorkspaceNames, type CloudStatePath } from './cloud-state-path.js';
import { emptyStateSource } from './statefile.js';

interface CosSettings extends CloudStatePath {
  readonly bucket: string;
  readonly region: string;
  readonly values: Readonly<Record<string, unknown>>;
  readonly rootDirectory: string;
  readonly endpoint: string;
  readonly domain: string;
  readonly encrypt: boolean;
  readonly acl: 'private' | 'public-read';
  readonly accelerate: boolean;
  clients?: unknown;
}

interface CosClients {
  readonly object: COS;
  readonly tag: InstanceType<typeof tag.v20180813.Client>;
}
type CosClientFactory = () => Promise<CosClients>;

export interface CosStateLocation {
  readonly settings: CosSettings;
  readonly workspace: string;
  readonly key: string;
  readonly displayName: string;
  lockId?: string;
}

const lockTagKey = 'tencentcloud-terraform-lock';

export function createCosStateLocation(
  values: Readonly<Record<string, unknown>>, workspace: string, rootDirectory = process.cwd(),
): CosStateLocation {
  const bucket = cloudString(values, 'bucket');
  const region = cloudString(values, 'region', ['TENCENTCLOUD_REGION']);
  if (!bucket || !/^[a-z0-9][a-z0-9-]*-[0-9]+$/u.test(bucket)) throw new Error('The COS backend requires a valid bucket name.');
  if (!region || !/^[a-z0-9-]+$/u.test(region)) throw new Error('The COS backend requires a valid region.');
  const path = cloudStatePath(values, '', 'COS');
  const acl = cloudString(values, 'acl', [], 'private');
  if (acl !== 'private' && acl !== 'public-read') throw new Error('The COS ACL must be private or public-read.');
  if (values.assume_role !== undefined && !cloudRecord(values.assume_role)) throw new Error('The COS assume_role setting must be an object.');
  const role = cloudRecord(values.assume_role) ? values.assume_role : undefined;
  if (role && (!role.role_arn || !role.session_name)) throw new Error('The COS assume_role setting requires role_arn and session_name.');
  const settings: CosSettings = {
    ...path, bucket, region, values, rootDirectory,
    endpoint: cloudString(values, 'endpoint', ['TENCENTCLOUD_ENDPOINT']),
    domain: cloudString(values, 'domain', ['TENCENTCLOUD_DOMAIN'], 'tencentcloudapi.com'),
    encrypt: cloudBoolean(values, 'encrypt', true), acl, accelerate: cloudBoolean(values, 'accelerate', false),
  };
  return cosStateLocationForWorkspace({ settings, workspace, key: '', displayName: '' }, workspace);
}

export function cosStateLocationForWorkspace(location: CosStateLocation, workspace: string): CosStateLocation {
  const key = cloudStateKey(location.settings, workspace);
  return { settings: location.settings, workspace, key, displayName: 'cos://' + location.settings.bucket + '/' + key };
}

export async function readCosState(location: CosStateLocation): Promise<string | undefined> {
  const result = await getObject(location, location.key);
  return result?.body.toString('utf8');
}

export async function writeCosState(location: CosStateLocation, source: string): Promise<void> {
  await putObject(location, location.key, Buffer.from(source));
}

export async function listCosWorkspaces(location: CosStateLocation): Promise<readonly string[]> {
  const { object } = await getClients(location.settings);
  const { bucket: Bucket, region: Region, prefix } = location.settings;
  const keys: string[] = [];
  let marker: string | undefined;
  do {
    const response = await object.getBucket({ Bucket, Region, Prefix: prefix, MaxKeys: 1000, ...(marker ? { Marker: marker } : {}) });
    keys.push(...(response.Contents || []).map((item) => item.Key));
    if (response.IsTruncated !== 'true') break;
    const next = response.NextMarker || response.Contents?.at(-1)?.Key;
    if (!next || next === marker) throw new Error('The COS object listing did not advance.');
    marker = next;
  } while (marker);
  return cloudWorkspaceNames(keys, location.settings);
}

export async function deleteCosState(location: CosStateLocation): Promise<void> {
  if (location.workspace === 'default') throw new Error('The default workspace cannot be deleted.');
  await deleteObject(location, location.key);
}

export async function initializeCosState(location: CosStateLocation): Promise<void> {
  if (await readCosState(location) !== undefined) return;
  const release = await acquireCosStateLock(location, 'init');
  try {
    if (await readCosState(location) === undefined) await writeCosState(location, emptyStateSource(randomUUID()));
  } finally { await release(); }
}

export async function acquireCosStateLock(
  location: CosStateLocation, operation: string, timeoutMs = 0,
): Promise<() => Promise<void>> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('State lock timeout must be a non-negative duration.');
  if (location.lockId) throw new Error('The COS state is already locked by this operation.');
  const started = Date.now();
  while (true) {
    let tagHeld = false;
    let id: string | undefined;
    try {
      const { tag: tagClient } = await getClients(location.settings);
      try {
        await tagClient.CreateTag({ TagKey: lockTagKey, TagValue: lockTagValue(location) });
        tagHeld = true;
      } catch (error) {
        if (!hasCode(error, 'ResourceInUse.TagDuplicate')) throw error;
      }
      if (tagHeld) {
        try {
          if (!await getObject(location, location.key + '.tflock')) {
            const body = Buffer.from(JSON.stringify({
              ID: randomUUID(), Operation: operation, Info: '', Who: (process.env.USER || process.env.USERNAME || 'terraform') + '@' + hostname(),
              Version: TERRAFORM_CORE_VERSION, Created: new Date().toISOString(), Path: location.key + '.tflock',
            }));
            await putObject(location, location.key + '.tflock', body);
            id = md5(body);
          }
        } finally {
          await deleteTag(location, tagClient);
        }
      }
    } catch (error) {
      if (id) throw new Error('The COS lock was written but its temporary tag could not be released. Lock ID: ' + id + '.', { cause: error });
      throw error;
    }
    if (id) {
      location.lockId = id;
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try { await forceUnlockCosState(location, id!); }
        finally { delete location.lockId; }
      };
    }
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) throw new Error('The COS state is locked at ' + location.displayName + '.');
    await delay(Math.min(250, remaining));
  }
}

export async function forceUnlockCosState(location: CosStateLocation, id: string): Promise<void> {
  const key = location.key + '.tflock';
  const lock = await getObject(location, key);
  if (!lock || md5(lock.body) !== id) throw new Error('The COS state lock ID does not match.');
  let info: unknown;
  try { info = JSON.parse(lock.body.toString('utf8')) as unknown; }
  catch { throw new Error('The COS state lock information is invalid.'); }
  if (!cloudRecord(info)) throw new Error('The COS state lock information is invalid.');
  await deleteObject(location, key);
  const { tag: tagClient } = await getClients(location.settings);
  await deleteTag(location, tagClient);
}

async function getObject(location: CosStateLocation, Key: string): Promise<{ body: Buffer } | undefined> {
  const { object } = await getClients(location.settings);
  const { bucket: Bucket, region: Region } = location.settings;
  let response: Awaited<ReturnType<COS['getObject']>>;
  try { response = await object.getObject({ Bucket, Region, Key }); }
  catch (error) {
    if (cloudRecord(error) && (error.code === 'NoSuchKey' || (error.statusCode === 404 && !error.code))) return undefined;
    throw error;
  }
  const body = Buffer.from(response.Body);
  const checksum = response.headers?.['x-cos-meta-md5'];
  if (typeof checksum !== 'string' || !/^[a-f0-9]{32}$/u.test(checksum) || md5(body) !== checksum) {
    throw new Error('The COS object checksum is invalid for ' + Key + '.');
  }
  return { body };
}

async function putObject(location: CosStateLocation, Key: string, body: Buffer): Promise<void> {
  const { object } = await getClients(location.settings);
  const { bucket: Bucket, region: Region, acl: ACL, encrypt } = location.settings;
  await object.putObject({
    Bucket, Region, Key, Body: body, ContentLength: body.length, ACL, ContentType: 'application/json',
    'x-cos-meta-md5': md5(body), ...(encrypt ? { ServerSideEncryption: 'AES256' } : {}),
  });
}

async function deleteObject(location: CosStateLocation, Key: string): Promise<void> {
  const { object } = await getClients(location.settings);
  await object.deleteObject({ Bucket: location.settings.bucket, Region: location.settings.region, Key });
}

async function deleteTag(location: CosStateLocation, client: CosClients['tag']): Promise<void> {
  try { await client.DeleteTag({ TagKey: lockTagKey, TagValue: lockTagValue(location) }); }
  catch (error) { if (!hasCode(error, 'ResourceNotFound.TagNonExist')) throw error; }
}

function lockTagValue(location: CosStateLocation): string { return md5(Buffer.from(location.settings.bucket + ':' + location.key + '.tflock')); }
function md5(body: Buffer): string { return createHash('md5').update(body).digest('hex'); }
function hasCode(error: unknown, code: string): boolean { return cloudRecord(error) && error.code === code; }

async function getClients(settings: CosSettings): Promise<CosClients> {
  settings.clients ??= createClientFactory(settings).catch((error: unknown) => {
    delete settings.clients;
    throw error;
  });
  return (await (settings.clients as Promise<CosClientFactory>))();
}

interface TencentCredentials {
  readonly secretId: string;
  readonly secretKey: string;
  readonly token: string;
  readonly expires?: number;
}

async function createClientFactory(settings: CosSettings): Promise<CosClientFactory> {
  const [{ default: Cos }, { tag: tags }, { sts }, { getProxyForUrl }, { HttpsProxyAgent }] = await Promise.all([
    loadBackendSdk('cos', 'cos-nodejs-sdk-v5', () => import('cos-nodejs-sdk-v5')),
    loadBackendSdk('cos', 'tencentcloud-sdk-nodejs-tag', () => import('tencentcloud-sdk-nodejs-tag')),
    loadBackendSdk('cos', 'tencentcloud-sdk-nodejs-sts', () => import('tencentcloud-sdk-nodejs-sts')),
    import('proxy-from-env'), import('https-proxy-agent'),
  ]);
  const values = settings.values;
  const text = (name: string, ...environment: string[]): string => cloudString(values, name, environment);
  let secretId = text('secret_id', 'TENCENTCLOUD_SECRET_ID');
  let secretKey = text('secret_key', 'TENCENTCLOUD_SECRET_KEY');
  let token = text('security_token', 'TENCENTCLOUD_SECURITY_TOKEN');
  const profileName = text('profile', 'TENCENTCLOUD_PROFILE') || 'default';
  if (!/^[A-Za-z0-9_.-]+$/u.test(profileName) || profileName === '.' || profileName === '..') throw new Error('The Tencent credentials profile name is invalid.');
  const directory = text('shared_credentials_dir', 'TENCENTCLOUD_SHARED_CREDENTIALS_DIR') || join(homedir(), '.tccli');
  const resolvedDirectory = directory.startsWith('~/') ? join(homedir(), directory.slice(2)) : resolve(settings.rootDirectory, directory);
  const credentialPath = join(resolvedDirectory, profileName + '.credential');
  let profile: Record<string, unknown> = {};
  if (!secretId && !secretKey && !token) {
    if (existsSync(credentialPath)) {
      const parsed: unknown = JSON.parse(readFileSync(credentialPath, 'utf8'));
      if (!cloudRecord(parsed)) throw new Error('The Tencent credentials file is invalid.');
      profile = parsed;
    } else if (text('profile', 'TENCENTCLOUD_PROFILE')) {
      throw new Error('The Tencent credentials profile was not found.');
    }
  }
  const profileText = (name: string): string => typeof profile[name] === 'string' ? (profile[name] as string).trim() : '';
  if (!secretId && !secretKey && !token) {
    secretId = profileText('secretId'); secretKey = profileText('secretKey'); token = profileText('token');
  }
  const camRole = text('cam_role_name', 'TENCENTCLOUD_CAM_ROLE_NAME');
  if (!camRole && (!secretId || !secretKey)) throw new Error('The COS backend requires a secret ID and key or a CAM role.');
  const role = cloudRecord(values.assume_role) ? values.assume_role : {};
  const roleArn = (typeof role.role_arn === 'string' ? role.role_arn : '')
    || text('assume_role_role_arn', 'TENCENTCLOUD_ASSUME_ROLE_ARN') || profileText('role-arn');
  const sessionName = (typeof role.session_name === 'string' ? role.session_name : '')
    || text('assume_role_session_name', 'TENCENTCLOUD_ASSUME_ROLE_SESSION_NAME') || profileText('role-session-name');
  if (!!roleArn !== !!sessionName) throw new Error('The Tencent role ARN and session name must both be configured.');
  const duration = role.session_duration ?? (process.env.TENCENTCLOUD_ASSUME_ROLE_SESSION_DURATION
    ? Number(process.env.TENCENTCLOUD_ASSUME_ROLE_SESSION_DURATION) : 7200);
  if (typeof duration !== 'number' || !Number.isInteger(duration) || duration < 0 || duration > 43200) {
    throw new Error('The Tencent role session duration must be between 0 and 43200 seconds.');
  }
  let cachedBase: TencentCredentials | undefined;
  let cachedRole: TencentCredentials | undefined;
  const base = async (): Promise<TencentCredentials> => {
    if (!camRole) return { secretId, secretKey, token };
    if (cachedBase && cachedBase.expires !== undefined && cachedBase.expires > Date.now() + 300000) return cachedBase;
    const response = await fetch('http://metadata.tencentyun.com/latest/meta-data/cam/security-credentials/' + encodeURIComponent(camRole),
      { signal: AbortSignal.timeout(2000) });
    if (!response.ok) throw new Error('The Tencent CAM role credentials could not be read.');
    const data: unknown = await response.json();
    if (!cloudRecord(data) || data.Code !== 'Success' || typeof data.TmpSecretId !== 'string'
      || typeof data.TmpSecretKey !== 'string' || typeof data.Token !== 'string' || typeof data.ExpiredTime !== 'number') {
      throw new Error('The Tencent CAM role credentials are invalid.');
    }
    cachedBase = { secretId: data.TmpSecretId, secretKey: data.TmpSecretKey, token: data.Token, expires: data.ExpiredTime * 1000 };
    return cachedBase;
  };
  const apiClientOptions = (service: string, credential: TencentCredentials) => {
    const endpoint = service + '.' + settings.domain;
    const proxy = getProxyForUrl('https://' + endpoint);
    return {
      credential: { secretId: credential.secretId, secretKey: credential.secretKey, ...(credential.token ? { token: credential.token } : {}) },
      region: settings.region,
      profile: { language: 'en-US' as const, httpProfile: { endpoint, reqTimeout: 60, ...(proxy ? { agent: new HttpsProxyAgent(proxy) } : {}) } },
    };
  };
  const current = async (): Promise<TencentCredentials> => {
    if (!roleArn) return base();
    if (cachedRole && cachedRole.expires !== undefined && cachedRole.expires > Date.now() + 300000) return cachedRole;
    const client = new sts.v20180813.Client(apiClientOptions('sts', await base()));
    const externalId = (typeof role.external_id === 'string' ? role.external_id : '')
      || process.env.TENCENTCLOUD_ASSUME_ROLE_EXTERNAL_ID || '';
    const response = await client.AssumeRole({
      RoleArn: roleArn, RoleSessionName: sessionName, DurationSeconds: duration,
      ...(typeof role.policy === 'string' && role.policy ? { Policy: encodeURIComponent(role.policy) } : {}),
      ...(externalId ? { ExternalId: externalId } : {}),
    });
    const credential = response.Credentials;
    if (!credential?.TmpSecretId || !credential.TmpSecretKey || !credential.Token || !response.ExpiredTime) {
      throw new Error('The Tencent role credentials are incomplete.');
    }
    cachedRole = { secretId: credential.TmpSecretId, secretKey: credential.TmpSecretKey, token: credential.Token, expires: response.ExpiredTime * 1000 };
    return cachedRole;
  };
  let cached: { credential: TencentCredentials; clients: CosClients } | undefined;
  return async () => {
    const credential = await current();
    if (cached && cached.credential.secretId === credential.secretId && cached.credential.token === credential.token) return cached.clients;
    const options: COS.COSOptions = {
      SecretId: credential.secretId, SecretKey: credential.secretKey, Timeout: 60000,
      ...(credential.token ? { SecurityToken: credential.token } : {}),
    };
    if (settings.endpoint) {
      const endpoint = new URL(/^https?:\/\//u.test(settings.endpoint) ? settings.endpoint : 'https://' + settings.endpoint);
      if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.pathname !== '/') {
        throw new Error('The COS endpoint is invalid.');
      }
      const internal = /^cos-internal\.([a-z0-9-]+)\.tencentcos\.cn$/u.exec(endpoint.hostname);
      options.Protocol = endpoint.protocol as 'http:' | 'https:';
      options.Domain = internal ? '{Bucket}.cos-internal.' + internal[1] + '.tencentcos.cn'
        : endpoint.hostname.startsWith(settings.bucket + '.') ? endpoint.host : '{Bucket}.' + endpoint.host;
      if (!internal) options.CompatibilityMode = true;
    } else if (settings.accelerate) {
      options.Domain = '{Bucket}.cos.accelerate.myqcloud.com';
    }
    const target = options.Domain
      ? (options.Protocol || 'https:') + '//' + options.Domain.replace('{Bucket}', settings.bucket)
      : 'https://' + settings.bucket + '.cos.' + settings.region + '.myqcloud.com';
    const proxy = getProxyForUrl(target);
    if (proxy) options.Proxy = proxy;
    const clients = { object: new Cos(options), tag: new tags.v20180813.Client(apiClientOptions('tag', credential)) };
    cached = { credential, clients };
    return clients;
  };
}
