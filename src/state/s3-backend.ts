import { TERRAFORM_CORE_VERSION } from '../version.js';
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { DynamoDBClient, DynamoDBClientConfig } from '@aws-sdk/client-dynamodb';
import type { ObjectCannedACL, S3Client, S3ClientConfig } from '@aws-sdk/client-s3';
import { requireBackendSdk } from './backend-sdk.js';

export interface S3BackendOptions {
  readonly bucket: string;
  readonly key: string;
  readonly region?: string;
  readonly endpoint?: string;
  readonly usePathStyle?: boolean;
  readonly workspaceKeyPrefix?: string;
  readonly useLockfile?: boolean;
  readonly dynamodbTable?: string;
  readonly dynamodbEndpoint?: string;
  readonly profile?: string;
  readonly accessKey?: string;
  readonly secretKey?: string;
  readonly token?: string;
  readonly encrypt?: boolean;
  readonly kmsKeyId?: string;
  readonly acl?: string;
  readonly assumeRole?: {
    readonly roleArn: string;
    readonly durationSeconds?: number;
    readonly externalId?: string;
    readonly policy?: string;
    readonly policyArns?: readonly string[];
    readonly sessionName?: string;
    readonly sourceIdentity?: string;
    readonly tags?: Readonly<Record<string, string>>;
    readonly transitiveTagKeys?: readonly string[];
  };
  readonly assumeRoleWithWebIdentity?: {
    readonly roleArn: string;
    readonly token?: string;
    readonly tokenFile?: string;
    readonly durationSeconds?: number;
    readonly policy?: string;
    readonly policyArns?: readonly string[];
    readonly sessionName?: string;
  };
}

export interface S3StateLocation {
  readonly options: S3BackendOptions;
  readonly bucket: string;
  readonly key: string;
  readonly client: object;
  readonly encrypt: boolean;
  readonly kmsKeyId?: string;
  readonly acl?: string;
  readonly useLockfile: boolean;
  readonly dynamodbTable?: string;
  readonly dynamodbClient?: object;
}

const DYNAMODB_STATE_DIGEST_SUFFIX = '-md5';
const S3_CONSISTENCY_RETRY_TIMEOUT_MS = 10_000;
const S3_CONSISTENCY_RETRY_INTERVAL_MS = 2_000;

export function createS3StateLocation(options: S3BackendOptions, workspace: string): S3StateLocation {
  const bucket = required(options.bucket, 'bucket');
  const configuredKey = required(options.key, 'key');
  const region = options.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;
  if (!region) throw new Error('The S3 backend requires a region. Set region in the backend configuration or AWS_REGION.');
  if (!!options.accessKey !== !!options.secretKey) {
    throw new Error('The S3 backend requires both access_key and secret_key when static credentials are configured.');
  }
  const prefix = options.workspaceKeyPrefix ?? 'env:';
  const key = workspace === 'default' ? configuredKey : joinKey(prefix, workspace, configuredKey);
  const { fromIni, fromTemporaryCredentials, fromTokenFile, fromWebToken } =
    requireBackendSdk<typeof import('@aws-sdk/credential-providers')>('s3', '@aws-sdk/credential-providers');
  let credentials = options.accessKey && options.secretKey
    ? {
      accessKeyId: options.accessKey,
      secretAccessKey: options.secretKey,
      ...(options.token ? { sessionToken: options.token } : {}),
    }
    : options.profile ? fromIni({ profile: options.profile }) : undefined;
  const webIdentity = options.assumeRoleWithWebIdentity;
  if (webIdentity) {
    const roleArn = required(webIdentity.roleArn, 'assume_role_with_web_identity.role_arn');
    const providerOptions = {
      roleArn,
      clientConfig: { region },
      ...(webIdentity.sessionName ? { roleSessionName: webIdentity.sessionName } : {}),
      ...(webIdentity.durationSeconds ? { durationSeconds: webIdentity.durationSeconds } : {}),
      ...(webIdentity.policy ? { policy: webIdentity.policy } : {}),
      ...(webIdentity.policyArns ? { policyArns: webIdentity.policyArns.map((arn) => ({ arn })) } : {}),
    };
    if (webIdentity.tokenFile && !webIdentity.token) {
      credentials = fromTokenFile({ ...providerOptions, webIdentityTokenFile: webIdentity.tokenFile });
    } else if (webIdentity.token) {
      credentials = fromWebToken({ ...providerOptions, webIdentityToken: webIdentity.token });
    } else {
      throw new Error('The S3 assume_role_with_web_identity setting requires a token or token file.');
    }
  }
  const assumeRole = options.assumeRole;
  const assumedRoleCredentials = assumeRole
    ? fromTemporaryCredentials({
      params: {
        RoleArn: required(assumeRole.roleArn, 'assume_role.role_arn'),
        ...(assumeRole.sessionName ? { RoleSessionName: assumeRole.sessionName } : {}),
        ...(assumeRole.durationSeconds ? { DurationSeconds: assumeRole.durationSeconds } : {}),
        ...(assumeRole.externalId ? { ExternalId: assumeRole.externalId } : {}),
        ...(assumeRole.policy ? { Policy: assumeRole.policy } : {}),
        ...(assumeRole.policyArns ? { PolicyArns: assumeRole.policyArns.map((arn) => ({ arn })) } : {}),
        ...(assumeRole.sourceIdentity ? { SourceIdentity: assumeRole.sourceIdentity } : {}),
        ...(assumeRole.tags ? { Tags: Object.entries(assumeRole.tags).map(([Key, Value]) => ({ Key, Value })) } : {}),
        ...(assumeRole.transitiveTagKeys ? { TransitiveTagKeys: [...assumeRole.transitiveTagKeys] } : {}),
      },
      clientConfig: { region },
      ...(credentials ? { masterCredentials: credentials } : {}),
    })
    : undefined;
  const effectiveCredentials = assumedRoleCredentials ?? credentials;
  const commonClientOptions = {
    region,
    ...(options.profile ? { profile: options.profile } : {}),
    ...(effectiveCredentials ? { credentials: effectiveCredentials } : {}),
  };
  const clientOptions: S3ClientConfig = {
    ...commonClientOptions,
    ...(options.endpoint ? { endpoint: options.endpoint } : {}),
    ...(options.usePathStyle === undefined ? {} : { forcePathStyle: options.usePathStyle }),
  };
  const dynamodbClientOptions: DynamoDBClientConfig = {
    ...commonClientOptions,
    ...(options.dynamodbEndpoint ? { endpoint: options.dynamodbEndpoint } : {}),
  };
  const dynamodbTable = options.dynamodbTable || undefined;
  const { S3Client } = s3Sdk();
  return {
    options,
    bucket,
    key,
    client: new S3Client(clientOptions),
    encrypt: options.encrypt ?? false,
    ...(options.kmsKeyId ? { kmsKeyId: options.kmsKeyId } : {}),
    ...(options.acl ? { acl: options.acl } : {}),
    useLockfile: options.useLockfile ?? false,
    ...(dynamodbTable ? { dynamodbTable, dynamodbClient: new (dynamodbSdk().DynamoDBClient)(dynamodbClientOptions) } : {}),
  };
}

export async function readS3State(location: S3StateLocation): Promise<string | undefined> {
  const { GetObjectCommand } = s3Sdk();
  const deadline = Date.now() + S3_CONSISTENCY_RETRY_TIMEOUT_MS;
  while (true) {
    let source: string | undefined;
    let digest = '';
    try {
      const result = await s3Client(location).send(new GetObjectCommand({ Bucket: location.bucket, Key: location.key }));
      const contents = result.Body ? Buffer.from(await result.Body.transformToByteArray()) : undefined;
      if (contents?.length) {
        source = contents.toString('utf8');
        digest = createHash('md5').update(contents).digest('hex');
      }
    } catch (error) {
      if (!isMissingObject(error)) throw error;
    }

    if (!location.dynamodbTable || !location.dynamodbClient) return source;
    let expectedDigest: string | undefined;
    try {
      expectedDigest = await readS3StateDigest(location);
    } catch (error) {
      process.stderr.write(`Warning: unable to read the S3 state digest from DynamoDB: ${message(error)}\n`);
      return source;
    }
    if (!expectedDigest || expectedDigest.toLowerCase() === digest) return source;
    if (Date.now() >= deadline) {
      throw new Error(`The state data at ${location.bucket}/${location.key} does not match its DynamoDB checksum.`);
    }
    await delay(S3_CONSISTENCY_RETRY_INTERVAL_MS);
  }
}

export function s3StateLocationForWorkspace(location: S3StateLocation, workspace: string): S3StateLocation {
  const key = workspace === 'default'
    ? required(location.options.key, 'key')
    : joinKey(location.options.workspaceKeyPrefix ?? 'env:', workspace, required(location.options.key, 'key'));
  return { ...location, key };
}

export async function writeS3State(location: S3StateLocation, source: string): Promise<void> {
  const { PutObjectCommand } = s3Sdk();
  await s3Client(location).send(new PutObjectCommand({
    Bucket: location.bucket,
    Key: location.key,
    Body: source,
    ContentType: 'application/json',
    ...(location.kmsKeyId
      ? { ServerSideEncryption: 'aws:kms', SSEKMSKeyId: location.kmsKeyId }
      : location.encrypt ? { ServerSideEncryption: 'AES256' } : {}),
    ...(location.acl ? { ACL: location.acl as ObjectCannedACL } : {}),
  }));
  if (location.dynamodbTable && location.dynamodbClient) {
    await writeS3StateDigest(location, createHash('md5').update(source, 'utf8').digest('hex'));
  }
}

export async function acquireS3StateLock(
  location: S3StateLocation,
  operation: string,
  timeoutMs = 0,
): Promise<() => Promise<void>> {
  const usesDynamodb = Boolean(location.dynamodbTable && location.dynamodbClient);
  if (!location.useLockfile && !usesDynamodb) return async () => undefined;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('State lock timeout must be a non-negative duration.');
  const id = randomUUID();
  const lockKey = `${location.key}.tflock`;
  const startedAt = Date.now();
  const lockInfo = {
    ID: id,
    Operation: operation,
    Info: '',
    Who: `${process.env.USER || process.env.USERNAME || 'terraform'}@${hostname()}`,
    Version: TERRAFORM_CORE_VERSION,
    Created: new Date().toISOString(),
    Path: `${location.bucket}/${location.key}`,
  };
  while (true) {
    let fileLockAcquired = false;
    try {
      if (location.useLockfile) {
        await acquireS3FileLock(location, lockKey, lockInfo, startedAt, timeoutMs);
        fileLockAcquired = true;
      }
      if (usesDynamodb) await putDynamodbLock(location, lockInfo);
    } catch (error) {
      if (fileLockAcquired) {
        try {
          await releaseS3FileLock(location, lockKey, id);
        } catch (unlockError) {
          throw new AggregateError([error, unlockError], 'Unable to clean up the S3 lock after DynamoDB lock acquisition failed.');
        }
      }
      if (!isDynamodbConditionalConflict(error)) throw error;
      const elapsed = Date.now() - startedAt;
      if (elapsed >= timeoutMs) {
        let holder: string | undefined;
        try {
          holder = (await readDynamodbLockInfo(location))?.ID;
        } catch {
          holder = undefined;
        }
        throw new Error(`State is locked by another operation${holder ? ` (lock ID ${holder})` : ''} at ${location.bucket}/${location.key}.`);
      }
      await delay(Math.min(100, Math.max(1, timeoutMs - elapsed)));
      continue;
    }
    break;
  }
  return async () => {
    const errors: unknown[] = [];
    if (location.useLockfile) {
      try {
        await releaseS3FileLock(location, lockKey, id);
      } catch (error) {
        errors.push(error);
      }
    }
    if (usesDynamodb) {
      try {
        await releaseDynamodbLock(location, id);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'Unable to release both S3 and DynamoDB state locks.');
  };
}

export async function listS3Workspaces(options: S3BackendOptions): Promise<Set<string>> {
  const { ListObjectsV2Command } = s3Sdk();
  const location = createS3StateLocation(options, 'default');
  const root = `${(options.workspaceKeyPrefix ?? 'env:').replace(/^\/+|\/+$/g, '')}/`;
  const suffix = `/${required(options.key, 'key')}`;
  const names = new Set<string>();
  const tokens = new Set<string>();
  const client = s3Client(location);
  let continuationToken: string | undefined;
  try {
    for (;;) {
      const response = await client.send(new ListObjectsV2Command({
        Bucket: location.bucket,
        Prefix: root,
        ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
      }));
      for (const item of response.Contents ?? []) {
        const key = item.Key;
        if (!key?.startsWith(root) || !key.endsWith(suffix)) continue;
        const name = key.slice(root.length, -suffix.length);
        if (name && !name.includes('/')) names.add(name);
      }
      if (!response.IsTruncated) return names;
      continuationToken = response.NextContinuationToken;
      if (!continuationToken || tokens.has(continuationToken)) {
        throw new Error('S3 workspace listing returned a missing or repeated continuation token.');
      }
      tokens.add(continuationToken);
    }
  } finally {
    client.destroy();
    if (location.dynamodbClient) dynamodbClient(location).destroy();
  }
}

export async function deleteS3State(location: S3StateLocation): Promise<void> {
  const { DeleteObjectCommand } = s3Sdk();
  await s3Client(location).send(new DeleteObjectCommand({ Bucket: location.bucket, Key: location.key }));
  if (location.dynamodbTable && location.dynamodbClient) {
    const { DeleteItemCommand } = dynamodbSdk();
    await dynamodbClient(location).send(new DeleteItemCommand({
      TableName: location.dynamodbTable,
      Key: { LockID: { S: `${lockPath(location)}${DYNAMODB_STATE_DIGEST_SUFFIX}` } },
    }));
  }
}

export async function forceUnlockS3State(location: S3StateLocation, lockId: string): Promise<void> {
  const usesDynamodb = Boolean(location.dynamodbTable && location.dynamodbClient);
  if (!location.useLockfile && !usesDynamodb) throw new Error('S3 state locking is not enabled.');
  const lockKey = `${location.key}.tflock`;
  const errors: unknown[] = [];
  if (location.useLockfile) {
    try {
      const lock = await readLockInfo(location, lockKey);
      if (!lock) throw new Error(`No S3 state lock exists at ${location.bucket}/${lockKey}.`);
      if (lock.info.ID !== lockId) throw new Error(`Lock ID ${JSON.stringify(lockId)} does not match the S3 state lock.`);
      await deleteS3FileLock(location, lockKey, lock.etag);
    } catch (error) {
      errors.push(error);
    }
  }
  if (usesDynamodb) {
    try {
      await releaseDynamodbLock(location, lockId);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Unable to unlock S3 state in both configured locking systems.');
}

async function acquireS3FileLock(
  location: S3StateLocation,
  lockKey: string,
  lockInfo: Readonly<Record<string, unknown>> & { readonly ID: string },
  startedAt: number,
  timeoutMs: number,
): Promise<void> {
  const { PutObjectCommand } = s3Sdk();
  while (true) {
    try {
      await s3Client(location).send(new PutObjectCommand({
        Bucket: location.bucket,
        Key: lockKey,
        Body: JSON.stringify(lockInfo),
        ContentType: 'application/json',
        IfNoneMatch: '*',
      }));
      return;
    } catch (error) {
      if (!isConditionalConflict(error)) throw error;
      const elapsed = Date.now() - startedAt;
      if (elapsed >= timeoutMs) {
        const holder = await readLock(location, lockKey);
        throw new Error(`State is locked by another operation${holder ? ` (lock ID ${holder})` : ''} at ${location.bucket}/${location.key}.`);
      }
      await delay(Math.min(100, Math.max(1, timeoutMs - elapsed)));
    }
  }
}

async function releaseS3FileLock(location: S3StateLocation, lockKey: string, lockId: string): Promise<void> {
  const lock = await readLockInfo(location, lockKey);
  if (!lock) return;
  if (lock.info.ID !== lockId) throw new Error(`State lock ${location.bucket}/${lockKey} is held by a different operation.`);
  await deleteS3FileLock(location, lockKey, lock.etag);
}

async function deleteS3FileLock(location: S3StateLocation, lockKey: string, etag?: string): Promise<void> {
  const { DeleteObjectCommand } = s3Sdk();
  await s3Client(location).send(new DeleteObjectCommand({
    Bucket: location.bucket,
    Key: lockKey,
    ...(etag ? { IfMatch: etag } : {}),
  }));
}

async function putDynamodbLock(
  location: S3StateLocation,
  lockInfo: Readonly<Record<string, unknown>> & { readonly ID: string },
): Promise<void> {
  const { PutItemCommand } = dynamodbSdk();
  await dynamodbClient(location).send(new PutItemCommand({
    TableName: dynamodbTable(location),
    Item: {
      LockID: { S: lockPath(location) },
      Info: { S: JSON.stringify(lockInfo) },
    },
    ConditionExpression: 'attribute_not_exists(LockID)',
  }));
}

async function releaseDynamodbLock(location: S3StateLocation, lockId: string): Promise<void> {
  const lock = await readDynamodbLockInfo(location);
  if (!lock) throw new Error(`No DynamoDB state lock exists for ${lockPath(location)}.`);
  if (lock.ID !== lockId) throw new Error(`Lock ID ${JSON.stringify(lockId)} does not match the DynamoDB state lock.`);
  await deleteDynamodbLock(location);
}

async function readDynamodbLockInfo(location: S3StateLocation): Promise<{ readonly ID: string } | undefined> {
  const { GetItemCommand } = dynamodbSdk();
  const result = await dynamodbClient(location).send(new GetItemCommand({
    TableName: dynamodbTable(location),
    Key: { LockID: { S: lockPath(location) } },
    ProjectionExpression: 'LockID, Info',
    ConsistentRead: true,
  }));
  const source = result.Item?.Info?.S;
  if (!source) return undefined;
  const value: unknown = JSON.parse(source);
  if (typeof value !== 'object' || value === null || !('ID' in value) || typeof value.ID !== 'string') return undefined;
  return { ID: value.ID };
}

async function deleteDynamodbLock(location: S3StateLocation): Promise<void> {
  const { DeleteItemCommand } = dynamodbSdk();
  await dynamodbClient(location).send(new DeleteItemCommand({
    TableName: dynamodbTable(location),
    Key: { LockID: { S: lockPath(location) } },
  }));
}

async function readS3StateDigest(location: S3StateLocation): Promise<string | undefined> {
  const { GetItemCommand } = dynamodbSdk();
  const result = await dynamodbClient(location).send(new GetItemCommand({
    TableName: dynamodbTable(location),
    Key: { LockID: { S: `${lockPath(location)}${DYNAMODB_STATE_DIGEST_SUFFIX}` } },
    ProjectionExpression: 'LockID, Digest',
    ConsistentRead: true,
  }));
  const digest = result.Item?.Digest?.S;
  if (digest === undefined) return undefined;
  if (!/^[a-fA-F0-9]{32}$/.test(digest)) throw new Error('DynamoDB contains an invalid S3 state checksum.');
  return digest;
}

async function writeS3StateDigest(location: S3StateLocation, digest: string): Promise<void> {
  const { PutItemCommand } = dynamodbSdk();
  try {
    await dynamodbClient(location).send(new PutItemCommand({
      TableName: dynamodbTable(location),
      Item: {
        LockID: { S: `${lockPath(location)}${DYNAMODB_STATE_DIGEST_SUFFIX}` },
        Digest: { S: digest },
      },
    }));
  } catch (error) {
    process.stderr.write(`Warning: unable to store the S3 state digest in DynamoDB: ${message(error)}\n`);
  }
}

function dynamodbClient(location: S3StateLocation): DynamoDBClient {
  if (!location.dynamodbClient) throw new Error('The S3 backend does not configure a DynamoDB client.');
  return location.dynamodbClient as DynamoDBClient;
}

function s3Client(location: S3StateLocation): S3Client {
  return location.client as S3Client;
}

function s3Sdk() {
  return requireBackendSdk<typeof import('@aws-sdk/client-s3')>('s3', '@aws-sdk/client-s3');
}

function dynamodbSdk() {
  return requireBackendSdk<typeof import('@aws-sdk/client-dynamodb')>('s3', '@aws-sdk/client-dynamodb');
}

function dynamodbTable(location: S3StateLocation): string {
  if (!location.dynamodbTable) throw new Error('The S3 backend does not configure a DynamoDB table.');
  return location.dynamodbTable;
}

function lockPath(location: S3StateLocation): string {
  return `${location.bucket}/${location.key}`;
}

async function readLock(location: S3StateLocation, key: string): Promise<string | undefined> {
  return (await readLockInfo(location, key))?.info.ID;
}

async function readLockInfo(
  location: S3StateLocation,
  key: string,
): Promise<{ readonly info: Record<string, unknown> & { readonly ID: string }; readonly etag?: string } | undefined> {
  const { GetObjectCommand } = s3Sdk();
  try {
    const result = await s3Client(location).send(new GetObjectCommand({ Bucket: location.bucket, Key: key }));
    const source = await result.Body?.transformToString('utf-8');
    if (!source) return undefined;
    const value: unknown = JSON.parse(source);
    if (typeof value !== 'object' || value === null || !('ID' in value) || typeof value.ID !== 'string') return undefined;
    return {
      info: value as Record<string, unknown> & { readonly ID: string },
      ...(result.ETag ? { etag: result.ETag } : {}),
    };
  } catch (error) {
    if (isMissingObject(error)) return undefined;
    throw error;
  }
}

function joinKey(prefix: string, workspace: string, key: string): string {
  return [prefix, workspace, key].map((part) => part.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/');
}

function required(value: string, name: string): string {
  if (!value.trim()) throw new Error(`The S3 backend requires a ${name}.`);
  return value;
}

function isMissingObject(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return ('$metadata' in error && typeof error.$metadata === 'object' && error.$metadata !== null
    && 'httpStatusCode' in error.$metadata && error.$metadata.httpStatusCode === 404)
    || ('name' in error && (error.name === 'NoSuchKey' || error.name === 'NotFound'));
}

function isConditionalConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return ('$metadata' in error && typeof error.$metadata === 'object' && error.$metadata !== null
    && 'httpStatusCode' in error.$metadata && [409, 412].includes(Number(error.$metadata.httpStatusCode)))
    || ('name' in error && ['PreconditionFailed', 'ConditionalRequestConflict'].includes(String(error.name)));
}

function isDynamodbConditionalConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return ('name' in error && error.name === 'ConditionalCheckFailedException')
    || ('code' in error && error.code === 'ConditionalCheckFailedException');
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
