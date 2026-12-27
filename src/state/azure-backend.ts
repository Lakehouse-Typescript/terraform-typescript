import { TERRAFORM_CORE_VERSION } from '../version.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { hostname } from 'node:os';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import type { AccessToken, GetTokenOptions, TokenCredential } from '@azure/identity';
import type { BlobClient, BlobRequestConditions, BlobServiceClient, BlockBlobClient, Metadata } from '@azure/storage-blob';
import forge from 'node-forge';
import { azureStorageEndpoint, resolveAzureCloud, type AzureCloud } from './azure-cloud.js';
import { loadBackendSdk } from './backend-sdk.js';

const execFile = promisify(execFileCallback);
const LOCK_METADATA_KEY = 'terraformlockid';
const ARM_API_VERSION = '2023-01-01';

export interface AzureBackendOptions {
  readonly storageAccountName: string;
  readonly containerName: string;
  readonly key: string;
  readonly environment?: string;
  readonly subscriptionId?: string;
  readonly resourceGroupName?: string;
  readonly lookupBlobEndpoint?: boolean;
  readonly snapshot?: boolean;
  readonly accessKey?: string;
  readonly sasToken?: string;
  readonly useAzureAdAuth?: boolean;
  readonly tenantId?: string;
  readonly clientId?: string;
  readonly clientIdFilePath?: string;
  readonly clientSecret?: string;
  readonly clientSecretFilePath?: string;
  readonly clientCertificate?: string;
  readonly clientCertificatePath?: string;
  readonly clientCertificatePassword?: string;
  readonly useOidc?: boolean;
  readonly adoPipelineServiceConnectionId?: string;
  readonly oidcRequestToken?: string;
  readonly oidcRequestUrl?: string;
  readonly oidcToken?: string;
  readonly oidcTokenFilePath?: string;
  readonly useMsi?: boolean;
  readonly msiEndpoint?: string;
  readonly useCli?: boolean;
  readonly useAksWorkloadIdentity?: boolean;
  readonly metadataHost?: string;
}

export interface AzureStateLocation {
  readonly options: AzureBackendOptions;
  readonly workspace: string;
  readonly blobName: string;
  readonly displayName: string;
  serviceClient?: object;
  cloud?: Promise<AzureCloud>;
  credential?: object;
  leaseId?: string;
}

export function createAzureStateLocation(options: AzureBackendOptions, workspace: string, rootDirectory = process.cwd()): AzureStateLocation {
  const storageAccountName = required(options.storageAccountName, 'storage_account_name');
  const containerName = required(options.containerName, 'container_name');
  const key = required(options.key, 'key');
  const resolvedOptions = {
    ...options,
    ...(options.clientIdFilePath ? { clientIdFilePath: resolve(rootDirectory, options.clientIdFilePath) } : {}),
    ...(options.clientSecretFilePath ? { clientSecretFilePath: resolve(rootDirectory, options.clientSecretFilePath) } : {}),
    ...(options.clientCertificatePath ? { clientCertificatePath: resolve(rootDirectory, options.clientCertificatePath) } : {}),
    ...(options.oidcTokenFilePath ? { oidcTokenFilePath: resolve(rootDirectory, options.oidcTokenFilePath) } : {}),
  };
  const blobName = workspace === 'default' ? key : `${key}env:${workspace}`;
  return {
    options: resolvedOptions,
    workspace,
    blobName,
    displayName: `azurerm://${storageAccountName}/${containerName}/${blobName}`,
  };
}

export function azureStateLocationForWorkspace(location: AzureStateLocation, workspace: string): AzureStateLocation {
  const key = location.options.key;
  const blobName = workspace === 'default' ? key : `${key}env:${workspace}`;
  const { leaseId: _leaseId, ...rest } = location;
  return {
    ...rest,
    workspace,
    blobName,
    displayName: `azurerm://${location.options.storageAccountName}/${location.options.containerName}/${blobName}`,
  };
}

export async function readAzureState(location: AzureStateLocation): Promise<string | undefined> {
  const blob = await stateBlob(location);
  try {
    const conditions = leaseConditions(location);
    const contents = await blob.downloadToBuffer(undefined, undefined, conditions ? { conditions } : {});
    return contents.length === 0 ? undefined : contents.toString('utf8');
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

export async function writeAzureState(location: AzureStateLocation, source: string): Promise<void> {
  const blob = await stateBlob(location);
  let metadata: Metadata = {};
  let exists = false;
  try {
    const conditions = leaseConditions(location);
    const properties = await blob.getProperties(conditions ? { conditions } : {});
    metadata = properties.metadata ?? {};
    exists = true;
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  if (location.options.snapshot && exists) {
    const conditions = leaseConditions(location);
    await blob.createSnapshot(conditions ? { conditions } : {});
  }
  await blob.uploadData(Buffer.from(source), {
    blobHTTPHeaders: { blobContentType: 'application/json' },
    metadata,
    ...(location.leaseId ? { conditions: { leaseId: location.leaseId } } : {}),
  });
}

export async function deleteAzureState(location: AzureStateLocation): Promise<void> {
  const blob = await stateBlob(location);
  try {
    const conditions = leaseConditions(location);
    await blob.delete(conditions ? { conditions } : {});
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

export async function acquireAzureStateLock(
  location: AzureStateLocation,
  operation: string,
  timeoutMs = 0,
): Promise<(() => Promise<void>) & AsyncDisposable> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('State lock timeout must be a non-negative duration.');
  const blob = await stateBlob(location);
  await ensureStateBlob(blob);
  const id = randomUUID();
  const startedAt = Date.now();
  let lease: ReturnType<BlobClient['getBlobLeaseClient']> | undefined;
  while (!lease) {
    const candidate = blob.getBlobLeaseClient(id);
    try {
      const result = await candidate.acquireLease(-1);
      location.leaseId = result.leaseId ?? id;
      lease = candidate;
    } catch (error) {
      if (!isLeaseConflict(error)) throw error;
      if (Date.now() - startedAt >= timeoutMs) throw await lockError(location, error);
      await delay(Math.min(100, Math.max(1, timeoutMs - (Date.now() - startedAt))));
    }
  }
  const lockInfo = {
    ID: location.leaseId ?? id,
    Operation: operation,
    Info: '',
    Who: `${process.env.USER || process.env.USERNAME || 'terraform'}@${hostname()}`,
    Version: TERRAFORM_CORE_VERSION,
    Created: new Date().toISOString(),
    Path: `${location.options.containerName}/${location.blobName}`,
    Line: 0,
  };
  try {
    await writeLockInfo(location, lockInfo);
  } catch (error) {
    try {
      await lease.releaseLease();
    } finally {
      delete location.leaseId;
    }
    throw error;
  }
  const release = async () => {
    const current = await readLockInfo(location);
    if (!current) throw new Error(`Azure state lock metadata is missing at ${location.displayName}.`);
    if (current.ID !== location.leaseId) throw new Error(`Azure state lock ID ${JSON.stringify(location.leaseId)} no longer matches the lock metadata.`);
    await writeLockInfo(location, undefined);
    await lease!.releaseLease();
    delete location.leaseId;
  };
  let releasing: Promise<void> | undefined;
  const unlock = () => releasing ??= release().catch((error) => {
    releasing = undefined;
    throw error;
  });
  return Object.assign(unlock, { [Symbol.asyncDispose]: unlock });
}

export async function forceUnlockAzureState(location: AzureStateLocation, lockId: string): Promise<void> {
  const blob = await stateBlob(location);
  const info = await readLockInfo(location);
  if (!info) throw new Error(`No Azure state lock exists at ${location.displayName}.`);
  if (info.ID !== lockId) throw new Error(`Lock ID ${JSON.stringify(lockId)} does not match the Azure state lock.`);
  const lease = blob.getBlobLeaseClient(lockId);
  await writeLockInfo(location, undefined, lockId);
  await lease.releaseLease();
}

export async function listAzureWorkspaces(location: AzureStateLocation): Promise<Set<string>> {
  const container = await stateContainer(location);
  const prefix = `${location.options.key}env:`;
  const names = new Set<string>();
  for await (const item of container.listBlobsFlat({ prefix })) {
    const relative = item.name.slice(prefix.length);
    if (relative && !relative.includes('/')) names.add(relative);
  }
  return names;
}

async function stateBlob(location: AzureStateLocation): Promise<BlockBlobClient> {
  const container = await stateContainer(location);
  return container.getBlockBlobClient(location.blobName);
}

async function stateContainer(location: AzureStateLocation) {
  const client = await ensureServiceClient(location);
  return client.getContainerClient(location.options.containerName);
}

async function ensureServiceClient(location: AzureStateLocation): Promise<BlobServiceClient> {
  if (location.serviceClient) return location.serviceClient as BlobServiceClient;
  const { BlobServiceClient, StorageSharedKeyCredential } = await loadBackendSdk(
    'azurerm', '@azure/storage-blob', () => import('@azure/storage-blob'),
  );
  const options = location.options;
  const cloud = await ensureCloud(location);
  const endpoint = options.lookupBlobEndpoint
    ? await lookupBlobEndpoint(location, cloud)
    : azureStorageEndpoint(options.storageAccountName, cloud);
  if (options.accessKey) {
    location.serviceClient = new BlobServiceClient(endpoint, new StorageSharedKeyCredential(options.storageAccountName, options.accessKey));
    return location.serviceClient as BlobServiceClient;
  }
  if (options.sasToken) {
    const separator = endpoint.includes('?') ? '&' : '?';
    location.serviceClient = new BlobServiceClient(`${endpoint}${separator}${options.sasToken.replace(/^\?/, '')}`);
    return location.serviceClient as BlobServiceClient;
  }
  const credential = await ensureCredential(location, cloud);
  if (!options.useAzureAdAuth) {
    const key = await lookupStorageAccessKey(location, credential, cloud);
    location.serviceClient = new BlobServiceClient(endpoint, new StorageSharedKeyCredential(options.storageAccountName, key));
    return location.serviceClient as BlobServiceClient;
  }
  location.serviceClient = new BlobServiceClient(endpoint, credential);
  return location.serviceClient as BlobServiceClient;
}

async function ensureCloud(location: AzureStateLocation): Promise<AzureCloud> {
  location.cloud ??= resolveAzureCloud(location.options);
  try {
    return await location.cloud;
  } catch (error) {
    delete location.cloud;
    throw error;
  }
}

async function ensureCredential(location: AzureStateLocation, cloud: AzureCloud): Promise<TokenCredential> {
  if (location.credential) return location.credential as TokenCredential;
  const {
    AzureCliCredential, AzurePipelinesCredential, ChainedTokenCredential, ClientAssertionCredential,
    ClientCertificateCredential, ClientSecretCredential, ManagedIdentityCredential, WorkloadIdentityCredential,
  } = await loadBackendSdk('azurerm', '@azure/identity', () => import('@azure/identity'));
  const options = location.options;
  const tenantId = await optionFileValue(options.tenantId, options.clientIdFilePath);
  const clientId = await optionFileValue(options.clientId, options.clientIdFilePath);
  const clientSecret = await optionFileValue(options.clientSecret, options.clientSecretFilePath);
  const candidates: TokenCredential[] = [];
  if (clientSecret) {
    if (!tenantId || !clientId) throw new Error('Azure client_secret authentication requires tenant_id and client_id.');
    candidates.push(new ClientSecretCredential(tenantId, clientId, clientSecret, identityOptions(cloud)));
  }
  if (options.clientCertificate || options.clientCertificatePath) {
    if (!tenantId || !clientId) throw new Error('Azure client certificate authentication requires tenant_id and client_id.');
    const certificate = await readClientCertificate(options);
    candidates.push(new ClientCertificateCredential(tenantId, clientId, {
      certificate,
      ...(options.clientCertificatePassword ? { certificatePassword: options.clientCertificatePassword } : {}),
    }, identityOptions(cloud)));
  }
  if (options.useOidc) {
    if (!tenantId || !clientId) throw new Error('Azure OIDC authentication requires tenant_id and client_id.');
    if (options.adoPipelineServiceConnectionId) {
      const requestToken = options.oidcRequestToken ?? process.env.SYSTEM_ACCESSTOKEN;
      if (!requestToken) throw new Error('Azure DevOps OIDC authentication requires oidc_request_token or SYSTEM_ACCESSTOKEN.');
      candidates.push(new AzurePipelinesCredential(
        tenantId,
        clientId,
        options.adoPipelineServiceConnectionId,
        requestToken,
        identityOptions(cloud),
      ));
    } else {
      candidates.push(new ClientAssertionCredential(
        tenantId,
        clientId,
        async () => getOidcAssertion(options),
        identityOptions(cloud),
      ));
    }
  }
  if (options.useAksWorkloadIdentity) {
    candidates.push(new WorkloadIdentityCredential({
      ...identityOptions(cloud),
      ...(tenantId ? { tenantId } : {}),
      ...(clientId ? { clientId } : {}),
      ...(options.oidcTokenFilePath ? { tokenFilePath: options.oidcTokenFilePath } : {}),
    }));
  }
  if (options.useMsi) {
    candidates.push(options.msiEndpoint
      ? new CustomManagedIdentityCredential(options.msiEndpoint, clientId)
      : clientId ? new ManagedIdentityCredential(clientId) : new ManagedIdentityCredential());
  }
  if (options.useCli ?? true) candidates.push(new AzureCliCredential({
    ...(tenantId ? { tenantId } : {}),
  }));
  if (candidates.length === 0) {
    throw new Error('Azure authentication requires access_key, sas_token, use_azuread_auth, client credentials, use_msi, use_cli, or use_oidc.');
  }
  const credential = candidates.length === 1 ? candidates[0] : new ChainedTokenCredential(...candidates);
  if (!credential) throw new Error('Azure authentication did not produce a credential.');
  location.credential = credential;
  return credential;
}

async function lookupStorageAccessKey(location: AzureStateLocation, credential: TokenCredential, cloud: AzureCloud): Promise<string> {
  const options = location.options;
  const resourceGroup = required(options.resourceGroupName ?? process.env.ARM_RESOURCE_GROUP_NAME ?? '', 'resource_group_name');
  const subscription = await resolveSubscriptionId(options);
  const url = `${cloud.managementEndpoint}/subscriptions/${encodeURIComponent(subscription)}/resourceGroups/${encodeURIComponent(resourceGroup)}/providers/Microsoft.Storage/storageAccounts/${encodeURIComponent(options.storageAccountName)}/listKeys?api-version=${ARM_API_VERSION}`;
  const response = await armRequest(url, 'POST', credential, cloud);
  const json = await response.json() as { keys?: readonly { value?: string }[] };
  const key = json.keys?.find((item) => typeof item.value === 'string')?.value;
  if (!key) throw new Error(`Azure Resource Manager did not return an access key for storage account ${JSON.stringify(options.storageAccountName)}.`);
  return key;
}

async function lookupBlobEndpoint(location: AzureStateLocation, cloud: AzureCloud): Promise<string> {
  const options = location.options;
  if (!options.resourceGroupName && !process.env.ARM_RESOURCE_GROUP_NAME) {
    throw new Error('Azure lookup_blob_endpoint requires resource_group_name.');
  }
  const credential = await ensureCredential(location, cloud);
  const subscription = await resolveSubscriptionId(options);
  const resourceGroup = options.resourceGroupName ?? process.env.ARM_RESOURCE_GROUP_NAME!;
  const url = `${cloud.managementEndpoint}/subscriptions/${encodeURIComponent(subscription)}/resourceGroups/${encodeURIComponent(resourceGroup)}/providers/Microsoft.Storage/storageAccounts/${encodeURIComponent(options.storageAccountName)}?api-version=${ARM_API_VERSION}`;
  const response = await armRequest(url, 'GET', credential, cloud);
  const json = await response.json() as { properties?: { primaryEndpoints?: { blob?: string } } };
  const endpoint = json.properties?.primaryEndpoints?.blob;
  if (!endpoint) throw new Error(`Azure Resource Manager did not return a blob endpoint for storage account ${JSON.stringify(options.storageAccountName)}.`);
  return endpoint.replace(/\/$/, '');
}

async function resolveSubscriptionId(options: AzureBackendOptions): Promise<string> {
  const configured = options.subscriptionId ?? process.env.ARM_SUBSCRIPTION_ID ?? process.env.AZURE_SUBSCRIPTION_ID;
  if (configured) return configured;
  if (options.useCli ?? true) {
    try {
      const result = await execFile('az', ['account', 'show', '--query', 'id', '--output', 'tsv'], { windowsHide: true });
      if (result.stdout.trim()) return result.stdout.trim();
    } catch {}
  }
  throw new Error('Azure key or blob endpoint lookup requires subscription_id or an active Azure CLI subscription.');
}

async function armRequest(url: string, method: 'GET' | 'POST', credential: TokenCredential, cloud: AzureCloud): Promise<Response> {
  const token = await credential.getToken(`${cloud.managementEndpoint}/.default`);
  if (!token) throw new Error('Azure authentication did not return a management token.');
  const response = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${token.token}`, 'content-type': 'application/json' },
    ...(method === 'POST' ? { body: '{}' } : {}),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Azure Resource Manager request failed with ${response.status}: ${detail}`);
  }
  return response;
}

async function getOidcAssertion(options: AzureBackendOptions): Promise<string> {
  if (options.oidcToken) return options.oidcToken;
  if (options.oidcTokenFilePath) return (await readFile(options.oidcTokenFilePath, 'utf8')).trim();
  const urlValue = options.oidcRequestUrl ?? process.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? process.env.SYSTEM_OIDCREQUESTURI;
  const requestToken = options.oidcRequestToken ?? process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? process.env.SYSTEM_ACCESSTOKEN;
  if (!urlValue || !requestToken) throw new Error('Azure OIDC authentication requires oidc_token, oidc_token_file_path, or an OIDC request URL and token.');
  const url = new URL(urlValue);
  if (!url.searchParams.has('api-version')) url.searchParams.set('api-version', '2019-06-01');
  if (!url.searchParams.has('audience')) url.searchParams.set('audience', 'api://AzureADTokenExchange');
  const response = await fetch(url, { headers: { authorization: `Bearer ${requestToken}` } });
  if (!response.ok) throw new Error(`Azure OIDC token request failed with ${response.status}: ${await response.text()}`);
  const body = await response.json() as { value?: string; id_token?: string };
  const token = body.value ?? body.id_token;
  if (!token) throw new Error('Azure OIDC token response did not contain an ID token.');
  return token;
}

class CustomManagedIdentityCredential implements TokenCredential {
  constructor(private readonly endpoint: string, private readonly clientId?: string) {}

  async getToken(scopes: string | string[], _options?: GetTokenOptions): Promise<AccessToken> {
    const scope = Array.isArray(scopes) ? scopes[0] : scopes;
    if (!scope) throw new Error('Azure managed identity authentication requires a token scope.');
    const resource = scope.replace(/\.default$/, '');
    const url = new URL(this.endpoint);
    if (!url.searchParams.has('api-version')) url.searchParams.set('api-version', '2018-02-01');
    url.searchParams.set('resource', resource);
    if (this.clientId) url.searchParams.set('clientid', this.clientId);
    const headers: Record<string, string> = { Metadata: 'true' };
    if (process.env.IDENTITY_HEADER) headers['X-IDENTITY-HEADER'] = process.env.IDENTITY_HEADER;
    else if (process.env.MSI_SECRET) headers.secret = process.env.MSI_SECRET;
    const response = await fetch(url, { headers });
    if (!response.ok) throw new Error(`Azure managed identity request failed with ${response.status}: ${await response.text()}`);
    const result = await response.json() as { access_token?: string; expires_on?: string; expires_in?: string };
    if (!result.access_token) throw new Error('Azure managed identity response did not contain an access token.');
    const expiresOnTimestamp = result.expires_on
      ? Number(result.expires_on) * 1000
      : Date.now() + Number(result.expires_in ?? 3600) * 1000;
    return { token: result.access_token, expiresOnTimestamp };
  }
}

async function ensureStateBlob(blob: BlockBlobClient): Promise<void> {
  try {
    await blob.getProperties();
  } catch (error) {
    if (!isNotFound(error)) throw error;
    try {
      await blob.uploadData(Buffer.alloc(0), {
        blobHTTPHeaders: { blobContentType: 'application/json' },
        conditions: { ifNoneMatch: '*' },
      });
    } catch (createError) {
      if (!isAlreadyExists(createError)) throw createError;
    }
  }
}

async function readLockInfo(location: AzureStateLocation): Promise<Record<string, unknown> | undefined> {
  const blob = await stateBlob(location);
  try {
    const conditions = leaseConditions(location);
    const properties = await blob.getProperties(conditions ? { conditions } : {});
    const encoded = properties.metadata?.[LOCK_METADATA_KEY];
    if (!encoded) return undefined;
    const parsed: unknown = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function writeLockInfo(location: AzureStateLocation, info: Record<string, unknown> | undefined, leaseId = location.leaseId): Promise<void> {
  const blob = await stateBlob(location);
  const conditions = leaseId ? { leaseId } : undefined;
  const properties = await blob.getProperties(conditions ? { conditions } : {});
  const metadata: Metadata = { ...(properties.metadata ?? {}) };
  if (info) metadata[LOCK_METADATA_KEY] = Buffer.from(JSON.stringify(info)).toString('base64');
  else delete metadata[LOCK_METADATA_KEY];
  await blob.setMetadata(metadata, { ...(conditions ? { conditions } : {}) });
}

async function lockError(location: AzureStateLocation, error: unknown): Promise<Error> {
  let info: Record<string, unknown> | undefined;
  try {
    info = await readLockInfo(location);
  } catch {
    info = undefined;
  }
  const holder = info && typeof info.ID === 'string' ? ` by lock ${info.ID}` : '';
  return new Error(`Azure state is locked${holder} at ${location.displayName}: ${errorMessage(error)}`);
}

function leaseConditions(location: AzureStateLocation): BlobRequestConditions | undefined {
  return location.leaseId ? { leaseId: location.leaseId } : undefined;
}

function identityOptions(cloud: AzureCloud): { authorityHost: string; disableInstanceDiscovery?: boolean } {
  if (!cloud.authorityHost) throw new Error('Azure metadata did not provide an authentication login endpoint.');
  return { authorityHost: cloud.authorityHost, ...(cloud.custom ? { disableInstanceDiscovery: true } : {}) };
}

async function readClientCertificate(options: AzureBackendOptions): Promise<string> {
  if (options.clientCertificate) return decodeCertificate(Buffer.from(options.clientCertificate, 'base64'), options.clientCertificatePassword);
  if (!options.clientCertificatePath) throw new Error('Azure client certificate configuration is missing.');
  return decodeCertificate(await readFile(options.clientCertificatePath), options.clientCertificatePassword);
}

function decodeCertificate(contents: Buffer, password?: string): string {
  const text = contents.toString('utf8');
  if (text.includes('-----BEGIN CERTIFICATE-----') && text.includes('PRIVATE KEY-----')) return text;
  try {
    const asn1 = forge.asn1.fromDer(forge.util.createBuffer(contents.toString('binary'), 'raw'));
    const bundle = forge.pkcs12.pkcs12FromAsn1(asn1, false, password ?? '');
    const shroudedKeyBagType = '1.2.840.113549.1.12.10.1.2';
    const keyBagType = '1.2.840.113549.1.12.10.1.1';
    const certBagType = '1.2.840.113549.1.12.10.1.3';
    const bags = bundle.getBags({ bagType: shroudedKeyBagType });
    const keyBag = bags[shroudedKeyBagType]?.find((bag) => bag.key)?.key
      ?? bundle.getBags({ bagType: keyBagType })[keyBagType]?.find((bag) => bag.key)?.key;
    const certificates = bundle.getBags({ bagType: certBagType })[certBagType] ?? [];
    const certificate = certificates.find((bag) => bag.cert)?.cert;
    if (!keyBag || !certificate) throw new Error('The PKCS#12 bundle must contain a certificate and private key.');
    return `${forge.pki.certificateToPem(certificate)}${forge.pki.privateKeyToPem(keyBag)}`;
  } catch (error) {
    throw new Error(`Azure client certificate must be a PEM certificate or a valid PKCS#12 bundle: ${errorMessage(error)}`);
  }
}

async function optionFileValue(value: string | undefined, filename: string | undefined): Promise<string | undefined> {
  if (value) return value;
  if (!filename) return undefined;
  return (await readFile(filename, 'utf8')).trim();
}

function required(value: string, name: string): string {
  if (!value.trim()) throw new Error(`The AzureRM backend requires ${name}.`);
  return value;
}

function isNotFound(error: unknown): boolean {
  return errorStatus(error) === 404;
}

function isAlreadyExists(error: unknown): boolean {
  return [409, 412].includes(errorStatus(error) ?? 0);
}

function isLeaseConflict(error: unknown): boolean {
  return [409, 412].includes(errorStatus(error) ?? 0);
}

function errorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('statusCode' in error && typeof error.statusCode === 'number') return error.statusCode;
  if ('status' in error && typeof error.status === 'number') return error.status;
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}
