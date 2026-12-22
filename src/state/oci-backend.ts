import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { Agent as HttpsAgent } from 'node:https';
import { hostname, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { posix } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ObjectStorageClient } from 'oci-objectstorage';
import type { AuthenticationDetailsProvider } from 'oci-common';
import { TERRAFORM_CORE_VERSION } from '../version.js';
import { emptyStateSource } from './statefile.js';
import { loadBackendSdk } from './backend-sdk.js';

interface OciSettings {
  readonly bucket: string;
  readonly namespace: string;
  readonly key: string;
  readonly prefix: string;
  readonly values: Readonly<Record<string, unknown>>;
  readonly rootDirectory: string;
  readonly encryption: { readonly kms?: string; readonly key?: string; readonly sha256?: string; readonly algorithm?: string };
  client?: unknown;
}

export interface OciStateLocation {
  readonly settings: OciSettings;
  readonly workspace: string;
  readonly key: string;
  readonly displayName: string;
  lockId?: string;
}

export function createOciStateLocation(
  values: Readonly<Record<string, unknown>>, workspace: string, rootDirectory = process.cwd(),
): OciStateLocation {
  const text = (name: string, fallback = '', required = false): string => {
    const value = values[name];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      throw new Error(`The OCI ${name} setting must be a string.`);
    }
    return (value as string | undefined) || (required ? '' : ociEnvironment(name)) || fallback;
  };
  const bucket = text('bucket', '', true);
  const namespace = text('namespace', '', true);
  if (!bucket || !/^[A-Za-z0-9_-]+$/u.test(bucket)) throw new Error('The OCI backend requires a valid bucket name.');
  if (!namespace) throw new Error('The OCI backend requires a namespace.');
  const key = text('key', 'terraform.tfstate');
  const prefix = text('workspace_key_prefix', 'tf-state-env');
  if (key.startsWith('/') || key.endsWith('/') || key.includes('//')) throw new Error('The OCI state key must be a relative object path.');
  if (prefix.startsWith('/') || prefix.includes('//')) throw new Error('The OCI workspace prefix must be a relative object path.');
  const kms = text('kms_key_id');
  const customerKey = text('sse_customer_key');
  const sha256 = text('sse_customer_key_sha256');
  const algorithm = text('sse_customer_algorithm', 'AES256');
  if (kms && customerKey) throw new Error('Choose either kms_key_id or sse_customer_key for OCI encryption.');
  if (!!customerKey !== !!sha256) throw new Error('OCI customer encryption requires both the key and its SHA-256 hash.');
  if (customerKey && algorithm !== 'AES256') throw new Error('The OCI customer encryption algorithm must be AES256.');
  const auth = text('auth', 'ApiKey').toLowerCase();
  if (!['apikey', 'instanceprincipal', 'instanceprincipalwithcerts', 'securitytoken', 'resourceprincipal', 'okeworkloadidentity'].includes(auth)) {
    throw new Error('The OCI authentication mode is invalid.');
  }
  if (!['apikey', 'okeworkloadidentity'].includes(auth) && !text('region')) throw new Error('The selected OCI authentication mode requires a region.');
  if (auth === 'securitytoken' && !text('config_file_profile')) throw new Error('OCI SecurityToken authentication requires config_file_profile.');
  if (text('private_key') && text('private_key_path')) throw new Error('Choose either private_key or private_key_path for OCI authentication.');
  const settings: OciSettings = {
    bucket, namespace, key, prefix, values, rootDirectory,
    encryption: { ...(kms ? { kms } : {}), ...(customerKey ? { key: customerKey, sha256, algorithm } : {}) },
  };
  return ociStateLocationForWorkspace({ settings, workspace, key: '', displayName: '' }, workspace);
}

export function ociStateLocationForWorkspace(location: OciStateLocation, workspace: string): OciStateLocation {
  const { settings } = location;
  const key = workspace === 'default' ? settings.key : posix.join(settings.prefix, workspace, settings.key);
  return { settings, workspace, key, displayName: `oci://${settings.namespace}/${settings.bucket}/${key}` };
}

export async function readOciState(location: OciStateLocation): Promise<string | undefined> {
  const client = await getClient(location.settings);
  const request = objectRequest(location, location.key);
  const encryption = customerEncryption(location.settings);
  try {
    const head = await client.headObject({ ...request, ...encryption });
    const response = await client.getObject({ ...request, ...encryption, ...(head.eTag ? { ifMatch: head.eTag } : {}) });
    const bytes = await readBody(response.value);
    if (!bytes.length) throw new Error('The OCI state object is empty.');
    if (response.contentMd5 && /^[A-Za-z0-9+/]{22}==$/u.test(response.contentMd5)
      && createHash('md5').update(bytes).digest('base64') !== response.contentMd5) {
      throw new Error('The OCI state object checksum does not match.');
    }
    return bytes.toString('utf8');
  } catch (error) {
    if (hasStatus(error, 404)) return undefined;
    throw error;
  }
}

export async function writeOciState(location: OciStateLocation, source: string): Promise<void> {
  const client = await getClient(location.settings);
  const body = Buffer.from(source);
  const { kms } = location.settings.encryption;
  await client.putObject({
    ...objectRequest(location, location.key), putObjectBody: body, contentLength: body.length,
    contentType: 'application/json', contentMD5: createHash('md5').update(body).digest('base64'),
    ...(kms ? { opcSseKmsKeyId: kms } : {}), ...customerEncryption(location.settings),
  });
}

export async function listOciWorkspaces(location: OciStateLocation): Promise<readonly string[]> {
  const client = await getClient(location.settings);
  const { prefix, key } = location.settings;
  const names = new Set<string>();
  let start: string | undefined;
  do {
    const response = await client.listObjects({
      namespaceName: location.settings.namespace, bucketName: location.settings.bucket,
      prefix: prefix ? prefix.replace(/\/+$/u, '') + '/' : '', limit: 1000, ...(start ? { start } : {}),
    });
    for (const object of response.listObjects.objects ?? []) {
      const base = prefix ? prefix.replace(/\/+$/u, '') + '/' : '';
      if (!object.name.startsWith(base) || !object.name.endsWith('/' + key)) continue;
      const name = object.name.slice(base.length, -key.length - 1);
      if (name && !name.includes('/') && name !== 'default') names.add(name);
    }
    const next = response.listObjects.nextStartWith;
    if (next && next === start) throw new Error('OCI object listing did not advance.');
    start = next;
  } while (start);
  return ['default', ...[...names].sort()];
}

export async function deleteOciState(location: OciStateLocation): Promise<void> {
  if (location.workspace === 'default') throw new Error('The default workspace cannot be deleted.');
  const client = await getClient(location.settings);
  const versions: Array<{ versionId?: string }> = [];
  let page: string | undefined;
  do {
    const response = await client.listObjectVersions({
      namespaceName: location.settings.namespace, bucketName: location.settings.bucket,
      prefix: location.key, ...(page ? { page } : {}),
    });
    for (const item of response.objectVersionCollection.items ?? []) {
      if (item.name === location.key) versions.push(item.versionId ? { versionId: item.versionId } : {});
    }
    const next = response.opcNextPage;
    if (next && next === page) throw new Error('OCI object version listing did not advance.');
    page = next;
  } while (page);
  for (const version of versions) await client.deleteObject({ ...objectRequest(location, location.key), ...version });
}

export async function initializeOciState(location: OciStateLocation): Promise<void> {
  if (await readOciState(location) !== undefined) return;
  const release = await acquireOciStateLock(location, 'init');
  try {
    if (await readOciState(location) === undefined) await writeOciState(location, emptyStateSource(randomUUID()));
  } finally {
    await release();
  }
}

export async function acquireOciStateLock(
  location: OciStateLocation, operation: string, timeoutMs = 0,
): Promise<() => Promise<void>> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('State lock timeout must be a non-negative duration.');
  if (location.lockId) throw new Error('OCI state is already locked by this operation.');
  const client = await getClient(location.settings);
  const id = randomUUID();
  const body = Buffer.from(JSON.stringify({
    ID: id, Operation: operation, Info: '', Who: `${process.env.USER || process.env.USERNAME || 'terraform'}@${hostname()}`,
    Version: TERRAFORM_CORE_VERSION, Created: new Date().toISOString(), Path: location.key,
  }));
  const started = Date.now();
  while (true) {
    try {
      await client.putObject({
        ...objectRequest(location, location.key + '.lock'), putObjectBody: body, contentLength: body.length,
        ifNoneMatch: '*',
      });
      location.lockId = id;
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try { await forceUnlockOciState(location, id); }
        finally { delete location.lockId; }
      };
    } catch (error) {
      if (!hasStatus(error, 412) && !hasStatus(error, 409)) throw error;
      const remaining = timeoutMs - (Date.now() - started);
      if (remaining <= 0) throw new Error(`OCI state is locked at ${location.displayName}.`, { cause: error });
      await delay(Math.min(250, remaining));
    }
  }
}

export async function forceUnlockOciState(location: OciStateLocation, id: string): Promise<void> {
  const client = await getClient(location.settings);
  const request = objectRequest(location, location.key + '.lock');
  const response = await client.getObject(request);
  const bytes = await readBody(response.value);
  let info: unknown;
  try { info = JSON.parse(bytes.toString('utf8')) as unknown; }
  catch { throw new Error('The OCI state lock information is invalid.'); }
  if (!isRecord(info) || info.ID !== id) throw new Error('The OCI state lock ID does not match.');
  if (!response.eTag) throw new Error('The OCI state lock has no entity tag.');
  await client.deleteObject({ ...request, ifMatch: response.eTag });
}

function objectRequest(location: OciStateLocation, key: string) {
  return { namespaceName: location.settings.namespace, bucketName: location.settings.bucket, objectName: key };
}

function customerEncryption(settings: OciSettings) {
  const { key, sha256, algorithm } = settings.encryption;
  return key && sha256 && algorithm
    ? { opcSseCustomerKey: key, opcSseCustomerKeySha256: sha256, opcSseCustomerAlgorithm: algorithm } : {};
}

async function readBody(value: NodeJS.ReadableStream | ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of value as AsyncIterable<Uint8Array | string>) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function hasStatus(error: unknown, status: number): boolean {
  return isRecord(error) && error.statusCode === status;
}

function ociEnvironment(name: string): string {
  return process.env['OCI_' + name] || process.env['OCI_' + name.toUpperCase()] || process.env[name] || '';
}

function getClient(settings: OciSettings): Promise<ObjectStorageClient> {
  settings.client ??= createClient(settings).catch((error: unknown) => {
    delete settings.client;
    throw error;
  });
  return settings.client as Promise<ObjectStorageClient>;
}

async function createClient(settings: OciSettings): Promise<ObjectStorageClient> {
  const common = await loadBackendSdk('oci', 'oci-common', () => import('oci-common'));
  const { ObjectStorageClient } = await loadBackendSdk('oci', 'oci-objectstorage', () => import('oci-objectstorage'));
  const { HttpsProxyAgent } = await import('https-proxy-agent');
  const { getProxyForUrl } = await import('proxy-from-env');
  const text = (name: string): string => {
    const value = settings.values[name];
    return (typeof value === 'string' ? value : '') || ociEnvironment(name);
  };
  const auth = (text('auth') || 'ApiKey').toLowerCase();
  const region = text('region') || (auth === 'okeworkloadidentity' ? process.env.OCI_RESOURCE_PRINCIPAL_REGION || '' : '');
  const profile = text('config_file_profile');
  const home = process.env.OCI_HOME_OVERRIDE || homedir();
  const expand = (path: string): string => path === '~' ? home : path.startsWith('~/')
    ? join(home, path.slice(2)) : resolve(settings.rootDirectory, path);
  const configPath = join(home, '.oci', 'config');
  const regionObject = (name: string) => common.Region.fromRegionId(name)
    || common.Region.register(name, common.Realm.OC1);
  let provider: AuthenticationDetailsProvider;
  if (auth === 'apikey') {
    const file = existsSync(configPath) ? common.ConfigFileReader.parseFileFromPath(configPath, profile || 'DEFAULT') : undefined;
    if (profile && !file) throw new Error('The OCI configuration file was not found.');
    const tenancy = text('tenancy_ocid') || file?.get('tenancy') || '';
    const user = text('user_ocid') || file?.get('user') || '';
    const fingerprint = text('fingerprint') || file?.get('fingerprint') || '';
    const inlineKey = text('private_key');
    const keyPath = text('private_key_path') || file?.get('key_file') || '';
    const privateKey = inlineKey ? inlineKey.replace(/\\n/gu, '\n') : keyPath ? readFileSync(expand(keyPath), 'utf8') : '';
    const passphrase = text('private_key_password') || file?.get('pass_phrase') || null;
    const regionName = region || file?.get('region') || '';
    if (!tenancy || !user || !fingerprint || !privateKey || !regionName) {
      throw new Error('OCI API key authentication requires tenancy, user, fingerprint, private key, and region.');
    }
    provider = new common.SimpleAuthenticationDetailsProvider(tenancy, user, fingerprint, privateKey, passphrase, regionObject(regionName));
  } else if (auth === 'securitytoken') {
    const session = new common.SessionAuthDetailProvider(configPath, profile);
    if (region) session.setRegion(region);
    provider = session;
  } else if (auth === 'resourceprincipal') {
    provider = common.ResourcePrincipalAuthenticationDetailsProvider.builder();
  } else if (auth === 'okeworkloadidentity') {
    provider = common.OkeWorkloadIdentityAuthenticationDetailsProvider.builder(undefined as unknown as string, undefined as unknown as string);
  } else {
    class RegionInstanceBuilder extends common.InstancePrincipalsAuthenticationDetailsProviderBuilder {
      setRegion(name: string): void { this.region = regionObject(name); }
    }
    const builder = new RegionInstanceBuilder();
    builder.setRegion(region);
    const selectedRegion = regionObject(region);
    builder.federationEndpoint = `https://auth.${selectedRegion.regionId}.${selectedRegion.realm.secondLevelDomain}`;
    if (auth === 'instanceprincipalwithcerts') {
      const sshpk = (await import('sshpk')).default;
      const directory = expand(ociEnvironment('test_certificates_location') || settings.rootDirectory);
      const certificate = sshpk.parseCertificate(readFileSync(join(directory, 'ip_cert.pem'), 'utf8'), 'pem');
      const passphrasePath = join(directory, 'leaf_passphrase');
      const passphrase = existsSync(passphrasePath) ? readFileSync(passphrasePath, 'utf8').trim() : undefined;
      const privateKey = sshpk.parsePrivateKey(readFileSync(join(directory, 'ip_key.pem'), 'utf8'), 'pem',
        passphrase ? { passphrase } : undefined);
      const intermediate = sshpk.parseCertificate(readFileSync(join(directory, 'intermediate.pem'), 'utf8'), 'pem');
      const supplier = (cert: typeof certificate, key: typeof privateKey | null) => ({
        getCertificateAndKeyPair: () => ({ getCertificate: () => cert, getPrivateKey: () => key }),
      }) as unknown as typeof builder.leafCertificateSupplier;
      builder.leafCertificateSupplier = supplier(certificate, privateKey);
      builder.intermediateCertificateSuppliers = [supplier(intermediate, null)];
      if (text('tenancy_ocid')) builder.tenancyId = text('tenancy_ocid');
    }
    provider = await builder.build();
  }
  const endpoint = ociEnvironment('object_storage_endpoint');
  const regionName = region || ('getRegion' in provider && typeof provider.getRegion === 'function' ? provider.getRegion()?.regionId : '');
  if (!regionName && !endpoint) throw new Error('The OCI region could not be determined.');
  const customCert = ociEnvironment('custom_cert_location');
  const acceptLocal = ['1', 'true', 'TRUE', 'True', 't', 'T'].includes(ociEnvironment('accept_local_certs'));
  const tls = { ...(customCert ? { ca: readFileSync(expand(customCert)) } : {}), rejectUnauthorized: !acceptLocal };
  const target = endpoint || `https://objectstorage.${regionName}.oraclecloud.com`;
  let targetUrl: URL;
  try {
    targetUrl = new URL(target);
    if (!['https:', 'http:'].includes(targetUrl.protocol) || targetUrl.username || targetUrl.password) throw new Error();
  } catch { throw new Error('The OCI Object Storage endpoint is invalid.'); }
  const proxy = getProxyForUrl(target);
  const agent = proxy && targetUrl.protocol === 'https:' ? new HttpsProxyAgent(proxy, tls)
    : targetUrl.protocol === 'https:' ? new HttpsAgent(tls) : undefined;
  const client = new ObjectStorageClient({ authenticationDetailsProvider: provider }, {
    ...(agent ? { httpOptions: { agent } } : {}),
  });
  if (regionName) client.regionId = regionName;
  if (endpoint) client.endpoint = endpoint.replace(/\/$/u, '');
  else {
    const domain = ociEnvironment('domain_name_override');
    if (domain) client.endpoint = client.endpoint.replace(/[-\w]+\.\w+$/u, domain);
  }
  return client;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
