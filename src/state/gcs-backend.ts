import { TERRAFORM_CORE_VERSION } from '../version.js';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AuthClient, GoogleAuth, GoogleAuthOptions } from 'google-auth-library';
import type { Storage, StorageOptions } from '@google-cloud/storage';
import { hostname } from 'node:os';
import { requireBackendSdk } from './backend-sdk.js';

const STORAGE_SCOPE = 'https://www.googleapis.com/auth/devstorage.read_write';

export interface GcsBackendOptions {
  readonly bucket: string;
  readonly prefix?: string;
  readonly credentials?: string;
  readonly accessToken?: string;
  readonly impersonateServiceAccount?: string;
  readonly impersonateServiceAccountDelegates?: readonly string[];
  readonly encryptionKey?: string;
  readonly kmsEncryptionKey?: string;
  readonly storageCustomEndpoint?: string;
}

export interface GcsStateLocation {
  readonly options: GcsBackendOptions;
  readonly bucket: string;
  readonly prefix: string;
  readonly objectName: string;
  readonly lockObjectName: string;
  readonly authSource: object;
  readonly storageOptions: object;
  readonly encryptionKey?: Buffer;
  readonly kmsEncryptionKey?: string;
  client: object;
  impersonationReady: boolean;
  impersonationPromise?: Promise<void>;
}

export function createGcsStateLocation(
  options: GcsBackendOptions,
  workspace: string,
  rootDirectory = process.cwd(),
): GcsStateLocation {
  const bucket = required(options.bucket, 'bucket');
  const prefix = (options.prefix ?? '').replace(/^\/+|\/+$/g, '');
  const authSource = createAuthSource(options, rootDirectory);
  const storageOptions: StorageOptions = {
    // Object operations use the bucket, but the SDK still requires a project ID.
    projectId: 'terraform-state',
    ...(options.storageCustomEndpoint ? {
      apiEndpoint: options.storageCustomEndpoint.replace(/\/storage\/v1\/?$/u, ''),
    } : {}),
    authClient: authSource,
  };
  const kmsEncryptionKey = options.kmsEncryptionKey;
  const encryptionKey = options.encryptionKey
    ? decodeEncryptionKey(readPathOrContents(options.encryptionKey, rootDirectory))
    : undefined;
  if (encryptionKey && kmsEncryptionKey) {
    throw new Error('The GCS backend accepts either encryption_key or kms_encryption_key, not both.');
  }
  const { Storage } = storageSdk();
  return {
    options,
    bucket,
    prefix,
    objectName: stateObjectName(prefix, workspace),
    lockObjectName: lockObjectName(prefix, workspace),
    authSource,
    storageOptions,
    client: new Storage(storageOptions),
    impersonationReady: !options.impersonateServiceAccount,
    ...(encryptionKey ? { encryptionKey } : {}),
    ...(kmsEncryptionKey ? { kmsEncryptionKey } : {}),
  };
}

export function gcsStateLocationForWorkspace(location: GcsStateLocation, workspace: string): GcsStateLocation {
  return {
    ...location,
    objectName: stateObjectName(location.prefix, workspace),
    lockObjectName: lockObjectName(location.prefix, workspace),
  };
}

export async function readGcsState(location: GcsStateLocation): Promise<string | undefined> {
  await ensureClient(location);
  try {
    const [contents] = await stateFile(location).download();
    return contents.toString('utf8');
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

export async function writeGcsState(location: GcsStateLocation, source: string): Promise<void> {
  await ensureClient(location);
  await stateFile(location).save(source, {
    contentType: 'application/json',
    resumable: false,
    ...(location.kmsEncryptionKey ? { kmsKeyName: location.kmsEncryptionKey } : {}),
  });
}

export async function acquireGcsStateLock(
  location: GcsStateLocation,
  operation: string,
  timeoutMs = 0,
): Promise<() => Promise<void>> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('State lock timeout must be a non-negative duration.');
  await ensureClient(location);
  const id = randomUUID();
  const lockInfo = {
    ID: id,
    Operation: operation,
    Info: '',
    Who: `${process.env.USER || process.env.USERNAME || 'terraform'}@${hostname()}`,
    Version: TERRAFORM_CORE_VERSION,
    Created: new Date().toISOString(),
    Path: `gs://${location.bucket}/${location.lockObjectName}`,
    Line: 0,
  };
  const lockFile = storageClient(location).bucket(location.bucket).file(location.lockObjectName);
  const startedAt = Date.now();
  let generation: string | undefined;
  while (!generation) {
    try {
      await lockFile.save(JSON.stringify(lockInfo), {
        contentType: 'application/json',
        resumable: false,
        preconditionOpts: { ifGenerationMatch: 0 },
      });
      const [metadata] = await lockFile.getMetadata();
      generation = metadata.generation?.toString();
      if (!generation) throw new Error(`Cloud Storage did not return a generation for ${location.lockObjectName}.`);
    } catch (error) {
      if (!isGenerationConflict(error)) throw error;
      const elapsed = Date.now() - startedAt;
      if (elapsed >= timeoutMs) {
        const holder = await readGcsLockInfo(location);
        throw new Error(`GCS state is locked${holder?.id ? ` by lock ${holder.id}` : ''} at gs://${location.bucket}/${location.objectName}.`);
      }
      await delay(Math.min(100, Math.max(1, timeoutMs - elapsed)));
    }
  }
  const lockGeneration = generation;
  return async () => {
    await lockFile.delete({ ifGenerationMatch: lockGeneration, ignoreNotFound: true });
  };
}

export async function forceUnlockGcsState(location: GcsStateLocation, lockId: string): Promise<void> {
  if (!/^\d+$/.test(lockId)) throw new Error(`GCS lock ID ${JSON.stringify(lockId)} must be a numeric object generation.`);
  await ensureClient(location);
  const lockFile = storageClient(location).bucket(location.bucket).file(location.lockObjectName);
  const lock = await readGcsLockInfo(location);
  if (!lock) throw new Error(`No GCS state lock exists at gs://${location.bucket}/${location.lockObjectName}.`);
  if (lock.id !== lockId) throw new Error(`Lock ID ${JSON.stringify(lockId)} does not match the GCS state lock.`);
  await lockFile.delete({ ifGenerationMatch: lockId });
}

export async function listGcsWorkspaces(location: GcsStateLocation): Promise<Set<string>> {
  await ensureClient(location);
  const [files] = await storageClient(location).bucket(location.bucket).getFiles({
    delimiter: '/',
    prefix: location.prefix ? `${location.prefix}/` : '',
  });
  const names = new Set<string>();
  for (const file of files) {
    const relative = location.prefix ? file.name.slice(location.prefix.length + 1) : file.name;
    if (!relative.endsWith('.tfstate') || relative.includes('/')) continue;
    const name = relative.slice(0, -'.tfstate'.length);
    if (name && name !== 'default') names.add(name);
  }
  return names;
}

export async function deleteGcsState(location: GcsStateLocation): Promise<void> {
  await ensureClient(location);
  await stateFile(location).delete({ ignoreNotFound: true });
}

async function readGcsLockInfo(location: GcsStateLocation): Promise<{ readonly id: string } | undefined> {
  const lockFile = storageClient(location).bucket(location.bucket).file(location.lockObjectName);
  try {
    const [[contents], [metadata]] = await Promise.all([lockFile.download(), lockFile.getMetadata()]);
    const parsed: unknown = JSON.parse(contents.toString('utf8'));
    const generation = metadata.generation?.toString();
    if (!generation || typeof parsed !== 'object' || parsed === null) return undefined;
    return { id: generation };
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

function stateFile(location: GcsStateLocation) {
  return storageClient(location).bucket(location.bucket).file(location.objectName, {
    ...(location.encryptionKey ? { encryptionKey: location.encryptionKey } : {}),
  });
}

async function ensureClient(location: GcsStateLocation): Promise<void> {
  const target = location.options.impersonateServiceAccount;
  if (!target || location.impersonationReady) return;
  location.impersonationPromise ??= (async () => {
    const { GoogleAuth, Impersonated } = authSdk();
    const { Storage } = storageSdk();
    const sourceClient = location.authSource instanceof GoogleAuth
      ? await location.authSource.getClient()
      : location.authSource as AuthClient;
    const impersonated = new Impersonated({
      sourceClient,
      targetPrincipal: target,
      targetScopes: [STORAGE_SCOPE],
      ...(location.options.impersonateServiceAccountDelegates
        ? { delegates: [...location.options.impersonateServiceAccountDelegates] }
        : {}),
    });
    location.client = new Storage({
      ...location.storageOptions as StorageOptions,
      authClient: impersonated,
    });
    location.impersonationReady = true;
  })();
  await location.impersonationPromise;
}

function createAuthSource(options: GcsBackendOptions, rootDirectory: string): GoogleAuth | AuthClient {
  const { GoogleAuth, OAuth2Client } = authSdk();
  if (options.accessToken) {
    const client = new OAuth2Client();
    client.setCredentials({ access_token: options.accessToken });
    return client;
  }
  const authOptions: GoogleAuthOptions = { scopes: [STORAGE_SCOPE] };
  if (options.credentials) {
    const contents = readPathOrContents(options.credentials, rootDirectory);
    let credentials: unknown;
    try {
      credentials = JSON.parse(contents);
    } catch {
      throw new Error('The GCS credentials setting must be a JSON document or a path to a credentials file.');
    }
    if (typeof credentials !== 'object' || credentials === null || Array.isArray(credentials)) {
      throw new Error('The GCS credentials setting must contain a JSON object.');
    }
    authOptions.credentials = credentials as NonNullable<GoogleAuthOptions['credentials']>;
  }
  return new GoogleAuth(authOptions);
}

function storageClient(location: GcsStateLocation): Storage {
  return location.client as Storage;
}

function authSdk() {
  return requireBackendSdk<typeof import('google-auth-library')>('gcs', 'google-auth-library');
}

function storageSdk() {
  return requireBackendSdk<typeof import('@google-cloud/storage')>('gcs', '@google-cloud/storage');
}

function readPathOrContents(value: string, rootDirectory: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('{')) return trimmed;
  const filename = resolve(rootDirectory, trimmed);
  try {
    return readFileSync(filename, 'utf8');
  } catch {
    return trimmed;
  }
}

function decodeEncryptionKey(value: string): Buffer {
  const encoded = value.replace(/[\r\n\t ]/g, '');
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    throw new Error('The GCS encryption_key must decode to exactly 32 bytes of valid base64.');
  }
  return key;
}

function stateObjectName(prefix: string, workspace: string): string {
  return [prefix, `${workspace}.tfstate`].filter(Boolean).join('/');
}

function lockObjectName(prefix: string, workspace: string): string {
  return [prefix, `${workspace}.tflock`].filter(Boolean).join('/');
}

function required(value: string, name: string): string {
  if (!value.trim()) throw new Error(`The GCS backend requires ${name}.`);
  return value;
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('code' in error && Number(error.code) === 404) return true;
  return 'response' in error && typeof error.response === 'object' && error.response !== null
    && 'status' in error.response && Number(error.response.status) === 404;
}

function isGenerationConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('code' in error && [409, 412].includes(Number(error.code))) return true;
  return 'response' in error && typeof error.response === 'object' && error.response !== null
    && 'status' in error.response && [409, 412].includes(Number(error.response.status));
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}
