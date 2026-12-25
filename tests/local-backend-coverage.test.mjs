import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { open as openFileHandle } from 'node:fs/promises';
import test from 'node:test';
import { loadConfiguration } from '../dist/config/loader.js';
import { parseHcl } from '../dist/hcl/parser.js';
import {
  acquireLocalStateLock,
  configureStateBackend,
  currentWorkspace,
  isValidWorkspaceName,
  localStateLocation,
  localWorkspaceDirectory,
  setCurrentWorkspace,
  stateLocationForBackend,
  writeLocalState,
} from '../dist/state/local-backend.js';

const environmentKeys = [
  'TF_DATA_DIR', 'TF_WORKSPACE',
  'TF_HTTP_ADDRESS', 'TF_HTTP_UPDATE_METHOD', 'TF_HTTP_LOCK_ADDRESS', 'TF_HTTP_UNLOCK_ADDRESS',
  'TF_HTTP_LOCK_METHOD', 'TF_HTTP_UNLOCK_METHOD', 'TF_HTTP_USERNAME', 'TF_HTTP_PASSWORD',
  'TF_HTTP_RETRY_MAX', 'TF_HTTP_RETRY_WAIT_MIN', 'TF_HTTP_RETRY_WAIT_MAX',
  'TF_HTTP_CLIENT_CA_CERTIFICATE_PEM', 'TF_HTTP_CLIENT_CERTIFICATE_PEM', 'TF_HTTP_CLIENT_PRIVATE_KEY_PEM',
  'GOOGLE_BACKEND_CREDENTIALS', 'GOOGLE_CREDENTIALS', 'GOOGLE_OAUTH_ACCESS_TOKEN',
  'GOOGLE_BACKEND_IMPERSONATE_SERVICE_ACCOUNT', 'GOOGLE_IMPERSONATE_SERVICE_ACCOUNT',
  'GOOGLE_ENCRYPTION_KEY', 'GOOGLE_KMS_ENCRYPTION_KEY',
  'GOOGLE_BACKEND_STORAGE_CUSTOM_ENDPOINT', 'GOOGLE_STORAGE_CUSTOM_ENDPOINT',
  'ARM_ENVIRONMENT', 'ARM_SUBSCRIPTION_ID', 'ARM_RESOURCE_GROUP_NAME', 'ARM_USE_DNS_ZONE_ENDPOINT',
  'ARM_SNAPSHOT', 'ARM_ACCESS_KEY', 'ARM_SAS_TOKEN', 'ARM_USE_AZUREAD', 'ARM_TENANT_ID',
  'ARM_CLIENT_ID', 'ARM_CLIENT_ID_FILE_PATH', 'ARM_CLIENT_SECRET', 'ARM_CLIENT_SECRET_FILE_PATH',
  'ARM_CLIENT_CERTIFICATE', 'ARM_CLIENT_CERTIFICATE_PATH', 'ARM_CLIENT_CERTIFICATE_PASSWORD',
  'ARM_USE_OIDC', 'ARM_ADO_PIPELINE_SERVICE_CONNECTION_ID', 'ARM_OIDC_REQUEST_TOKEN',
  'ARM_OIDC_REQUEST_URL', 'ARM_OIDC_TOKEN', 'ARM_OIDC_TOKEN_FILE_PATH', 'ARM_USE_MSI',
  'ARM_MSI_ENDPOINT', 'ARM_USE_CLI', 'ARM_USE_AKS_WORKLOAD_IDENTITY', 'ARM_METADATA_HOSTNAME', 'ARM_METADATA_HOST',
];

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-local-backend-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function isolateEnvironment(t) {
  const prior = new Map(environmentKeys.map((name) => [name, process.env[name]]));
  for (const name of environmentKeys) delete process.env[name];
  t.after(() => {
    for (const [name, value] of prior) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

async function configuration(directory, backend, body) {
  const declaration = backend === 'cloud'
    ? `terraform {\n  cloud {\n${body}\n  }\n}\n`
    : `terraform {\n  backend "${backend}" {\n${body}\n  }\n}\n`;
  writeFileSync(join(directory, 'main.tf'), declaration);
  return loadConfiguration(directory);
}

test('routes configured backends to their locations and validates local workspace paths', async (t) => {
  isolateEnvironment(t);
  const root = fixture(t);
  const cases = [
    ['local', 'path = "state.tfstate"\nworkspace_dir = "workspaces"', 'defaultFilename'],
    ['s3', 'bucket = "statebucket"\nkey = "state"\nregion = "us-east-1"', 's3'],
    ['http', 'address = "https://user:secret@example.test/state"', 'http'],
    ['gcs', 'bucket = "statebucket"\naccess_token = "fixture-token"', 'gcs'],
    ['azurerm', 'storage_account_name = "account"\ncontainer_name = "container"\nkey = "state"', 'azure'],
    ['pg', 'conn_str = "postgresql://user:pass@localhost:5432/db?sslmode=disable"', 'pg'],
    ['consul', 'address = "http://127.0.0.1:8500"\npath = "team/state"', 'consul'],
    ['kubernetes', 'secret_suffix = "tf"\nnamespace = "default"\ntoken = "fixture"', 'kubernetes'],
    ['cos', 'bucket = "statebucket-123"\nregion = "ap-guangzhou"', 'cos'],
    ['inmem', '', 'inmem'],
    ['oss', 'bucket = "statebucket"\nregion = "cn-beijing"', 'oss'],
    ['oci', 'namespace = "team"\nbucket = "state"', 'oci'],
    ['remote', 'hostname = "example.test"\norganization = "org"\ntoken = "fixture"\nworkspaces { name = "blue" }', 'hcp'],
    ['cloud', 'hostname = "example.test"\norganization = "org"\ntoken = "fixture"\nworkspaces { name = "blue" }', 'hcp'],
  ];

  for (const [backend, body, property] of cases) {
    const directory = join(root, backend);
    mkdirSync(directory);
    const loaded = await configuration(directory, backend, body);
    assert.deepEqual(loaded.diagnostics, [], backend);
    const workspace = backend === 'http' || backend === 'remote' || backend === 'cloud' ? 'default' : 'blue';
    const location = localStateLocation(directory, loaded, workspace);
    assert.ok(location[property], backend);

    const setup = await configureStateBackend(directory, loaded, workspace, {}, { reconfigure: true });
    await setup.persist();
    const restored = localStateLocation(directory, loaded, workspace);
    assert.ok(restored[property], `${backend} reuses saved settings`);
  }

  const emptyConfiguration = await loadConfiguration(root);
  const defaultLocation = localStateLocation(root, emptyConfiguration, 'default');
  assert.equal(defaultLocation.filename, join(root, 'terraform.tfstate'));
  assert.equal(localWorkspaceDirectory(root, emptyConfiguration), join(root, 'terraform.tfstate.d'));
  const localConfig = await configuration(join(root, 'local'), 'local', 'workspace_dir = "workspaces"');
  assert.equal(localWorkspaceDirectory(join(root, 'local'), localConfig), join(root, 'local', 'workspaces'));
  const nestedS3Directory = join(root, 'nested-s3');
  mkdirSync(nestedS3Directory);
  const nestedAssumeRole = await configuration(nestedS3Directory, 's3', [
    'bucket = "statebucket"',
    'key = "state"',
    'region = "us-east-1"',
    'assume_role {',
    '  role_arn = "arn:aws:iam::123456789012:role/state"',
    '}',
  ].join('\n'));
  assert.equal(localStateLocation(nestedS3Directory, nestedAssumeRole, 'default').s3.options.assumeRole.roleArn,
    'arn:aws:iam::123456789012:role/state');
  assert.throws(() => localStateLocation(root, emptyConfiguration, '../unsafe'), /not a valid path segment/);
  assert.throws(() => stateLocationForBackend(root, 'local', {}, '.'), /not a valid path segment/);
  assert.throws(() => stateLocationForBackend(root, 'unknown', {}, 'default'), /require remote backend access/);
  const s3Config = await configuration(join(root, 's3'), 's3', 'bucket = "statebucket"\nkey = "state"');
  assert.throws(() => localWorkspaceDirectory(join(root, 's3'), s3Config), /require remote backend access/);
  const unsupportedDirectory = join(root, 'unsupported');
  mkdirSync(unsupportedDirectory);
  const unsupported = await configuration(unsupportedDirectory, 'unsupported', '');
  assert.throws(() => localStateLocation(unsupportedDirectory, unsupported, 'default'), /require remote backend access/);
  assert.equal(isValidWorkspaceName('blue_team-1.2'), true);
  for (const name of ['', '.', '..', 'bad/name', ' leading-space']) assert.equal(isValidWorkspaceName(name), false, name);
});

test('normalizes S3, HTTP, GCS, and Azure backend environment options', (t) => {
  isolateEnvironment(t);
  const root = fixture(t);
  assert.throws(() => stateLocationForBackend(root, 'http', {}, 'default'));
  assert.throws(() => stateLocationForBackend(root, 's3', {}, 'default'));
  const s3 = stateLocationForBackend(root, 's3', {
    bucket: 'statebucket', key: 'state', region: 'us-east-1',
    profile: 'state-profile', access_key: 'access-key', secret_key: 'secret-key', token: 'session-token',
    encrypt: true, kms_key_id: 'kms-key', acl: 'private', workspace_key_prefix: 'workspace-state',
    endpoints: { s3: 'http://s3.example.test', dynamodb: 'http://dynamodb.example.test' },
    force_path_style: true, use_lockfile: false, dynamodb_table: 'locks',
    assume_role: {
      role_arn: 'arn:aws:iam::123456789012:role/state', duration: '1h30m1s', external_id: 'external',
      policy: '{}', policy_arns: ['arn:policy'], session_name: 'state-session', source_identity: 'source',
      tags: { purpose: 'state' }, transitive_tag_keys: ['purpose'],
    },
    assume_role_with_web_identity: {
      role_arn: 'arn:aws:iam::123456789012:role/web', web_identity_token_file: 'token.jwt',
      duration: 3600, policy_arns: ['arn:web-policy'], session_name: 'web-session',
    },
  }, 'default').s3.options;
  assert.equal(s3.endpoint, 'http://s3.example.test');
  assert.equal(s3.profile, 'state-profile');
  assert.equal(s3.accessKey, 'access-key');
  assert.equal(s3.secretKey, 'secret-key');
  assert.equal(s3.token, 'session-token');
  assert.equal(s3.encrypt, true);
  assert.equal(s3.kmsKeyId, 'kms-key');
  assert.equal(s3.acl, 'private');
  assert.equal(s3.workspaceKeyPrefix, 'workspace-state');
  assert.equal(s3.dynamodbEndpoint, 'http://dynamodb.example.test');
  assert.equal(s3.usePathStyle, true);
  assert.equal(s3.useLockfile, false);
  assert.deepEqual(s3.assumeRole, {
    roleArn: 'arn:aws:iam::123456789012:role/state', durationSeconds: 5401, externalId: 'external', policy: '{}',
    policyArns: ['arn:policy'], sessionName: 'state-session', sourceIdentity: 'source',
    tags: { purpose: 'state' }, transitiveTagKeys: ['purpose'],
  });
  assert.equal(s3.assumeRoleWithWebIdentity.tokenFile, resolve(root, 'token.jwt'));
  assert.equal(s3.assumeRoleWithWebIdentity.durationSeconds, 3600);
  const sparseRoles = stateLocationForBackend(root, 's3', {
    bucket: 'statebucket', key: 'state', region: 'us-east-1',
    assume_role: { role_arn: 'arn:aws:iam::123456789012:role/sparse', duration: 3600 },
    assume_role_with_web_identity: {
      role_arn: 'arn:aws:iam::123456789012:role/web-inline', web_identity_token: 'inline-token',
      duration: '45m', policy: '{}', session_name: 'inline-session',
    },
  }, 'default').s3.options;
  assert.equal(sparseRoles.assumeRole.durationSeconds, 3600);
  assert.equal(sparseRoles.assumeRoleWithWebIdentity.token, 'inline-token');
  assert.equal(sparseRoles.assumeRoleWithWebIdentity.durationSeconds, 2700);
  assert.equal(sparseRoles.assumeRoleWithWebIdentity.policy, '{}');
  const zeroDuration = stateLocationForBackend(root, 's3', {
    bucket: 'statebucket', key: 'state', region: 'us-east-1', assume_role_with_web_identity: {
      role_arn: 'arn:aws:iam::123456789012:role/web', web_identity_token: 'inline-token', duration: 0,
    },
  }, 'default').s3.options.assumeRoleWithWebIdentity;
  assert.equal(zeroDuration.durationSeconds, undefined);
  const relativeWebToken = stateLocationForBackend('', 's3', {
    bucket: 'statebucket', key: 'state', region: 'us-east-1', assume_role_with_web_identity: {
      role_arn: 'arn:aws:iam::123456789012:role/web', web_identity_token_file: 'token.jwt',
    },
  }, 'default').s3.options.assumeRoleWithWebIdentity;
  assert.equal(relativeWebToken.tokenFile, 'token.jwt');
  assert.throws(() => stateLocationForBackend(root, 's3', {
    bucket: 'statebucket', key: 'state', dynamodb_endpoint: 'http://legacy',
    endpoints: { dynamodb: 'http://new' },
  }, 'default'), /cannot configure both/);
  assert.throws(() => stateLocationForBackend(root, 's3', { bucket: 'statebucket', key: 'state', assume_role: true }, 'default'), /must be an object/);
  assert.throws(() => stateLocationForBackend(root, 's3', {
    bucket: 'statebucket', key: 'state', assume_role: {},
  }, 'default'), /requires role_arn/);
  assert.throws(() => stateLocationForBackend(root, 's3', {
    bucket: 'statebucket', key: 'state', assume_role_with_web_identity: {},
  }, 'default'), /requires role_arn/);
  assert.throws(() => stateLocationForBackend(root, 's3', {
    bucket: 'statebucket', key: 'state', region: 'us-east-1', assume_role_with_web_identity: true,
  }, 'default'), /must be an object/);
  const partialRoles = stateLocationForBackend(root, 's3', {
    bucket: 'statebucket', key: 'state', region: 'us-east-1', force_path_style: true,
    assume_role: { role_arn: 'arn:aws:iam::123456789012:role/state', duration: 'invalid', policy_arns: [3], tags: { invalid: 1 } },
  }, 'default').s3.options;
  assert.equal(partialRoles.usePathStyle, true);
  assert.equal(partialRoles.assumeRole.durationSeconds, undefined);
  assert.equal(partialRoles.assumeRole.policyArns, undefined);
  assert.equal(partialRoles.assumeRole.tags, undefined);

  process.env.TF_HTTP_ADDRESS = 'https://example.test/state';
  process.env.TF_HTTP_RETRY_MAX = '7';
  process.env.TF_HTTP_RETRY_WAIT_MIN = '3';
  const http = stateLocationForBackend(root, 'http', {}, 'default');
  assert.equal(http.filename, 'https://example.test/state');
  assert.equal(http.http.retryMax, 7);
  assert.equal(http.http.retryWaitMin, 3);
  const configuredHttp = stateLocationForBackend(root, 'http', {
    address: 'https://example.test/state', update_method: 'PATCH', lock_address: 'https://example.test/lock',
    unlock_address: 'https://example.test/unlock', lock_method: 'LOCK', unlock_method: 'UNLOCK',
    username: 'user', password: 'secret', retry_max: 4, retry_wait_min: 2, retry_wait_max: 5,
    client_ca_certificate_pem: 'ca', client_certificate_pem: 'cert', client_private_key_pem: 'key',
    skip_cert_verification: true,
  }, 'default').http;
  assert.equal(configuredHttp.updateMethod, 'PATCH');
  assert.equal(configuredHttp.lockMethod, 'LOCK');
  assert.equal(configuredHttp.unlockMethod, 'UNLOCK');
  assert.equal(configuredHttp.username, 'user');
  assert.equal(configuredHttp.password, 'secret');
  assert.equal(configuredHttp.retryWaitMax, 5);
  assert.equal(configuredHttp.clientCaCertificatePem, 'ca');
  assert.equal(configuredHttp.clientCertificatePem, 'cert');
  assert.equal(configuredHttp.clientPrivateKeyPem, 'key');
  assert.equal(configuredHttp.skipCertVerification, true);
  process.env.TF_HTTP_RETRY_MAX = 'bad';
  assert.throws(() => stateLocationForBackend(root, 'http', {}, 'default'), /retry_max/);

  for (const [backend, settings] of [['http', {}], ['gcs', {}], ['azurerm', {}]]) {
    assert.throws(() => stateLocationForBackend(root, backend, settings, 'default'));
  }
  assert.throws(() => stateLocationForBackend(root, 'gcs', { bucket: '' }, 'default'));
  assert.throws(() => stateLocationForBackend(root, 'azurerm', {
    storage_account_name: '', container_name: '', key: '',
  }, 'default'));
  const explicitAzure = stateLocationForBackend(root, 'azurerm', {
    storage_account_name: 'account', container_name: 'container', key: 'state',
    use_msi: false, use_cli: true, use_oidc: true, use_azuread_auth: true,
    lookup_blob_endpoint: true, snapshot: true,
  }, 'default').azure.options;
  assert.equal(explicitAzure.useMsi, false);
  assert.equal(explicitAzure.useCli, true);
  assert.equal(explicitAzure.useOidc, true);
  assert.equal(explicitAzure.useAzureAdAuth, true);
  assert.equal(explicitAzure.lookupBlobEndpoint, true);
  assert.equal(explicitAzure.snapshot, true);

  process.env.GOOGLE_OAUTH_ACCESS_TOKEN = 'environment-token';
  process.env.GOOGLE_BACKEND_IMPERSONATE_SERVICE_ACCOUNT = 'state@example.test';
  const gcs = stateLocationForBackend(root, 'gcs', { bucket: 'statebucket', prefix: 'states' }, 'blue').gcs;
  assert.equal(gcs.options.accessToken, 'environment-token');
  assert.equal(gcs.options.impersonateServiceAccount, 'state@example.test');
  const encryptionKey = Buffer.alloc(32, 1).toString('base64');
  const configuredGcs = stateLocationForBackend(root, 'gcs', {
    bucket: 'statebucket', credentials: '{"type":"service_account"}',
    impersonate_service_account_delegates: ['one@example.test', 'two@example.test'],
    encryption_key: encryptionKey, storage_custom_endpoint: 'http://storage.example.test',
  }, 'default').gcs.options;
  assert.equal(configuredGcs.credentials, '{"type":"service_account"}');
  assert.deepEqual(configuredGcs.impersonateServiceAccountDelegates, ['one@example.test', 'two@example.test']);
  assert.equal(configuredGcs.encryptionKey, encryptionKey);
  assert.equal(configuredGcs.storageCustomEndpoint, 'http://storage.example.test');
  const kmsGcs = stateLocationForBackend(root, 'gcs', {
    bucket: 'statebucket', kms_encryption_key: 'kms',
  }, 'default').gcs.options;
  assert.equal(kmsGcs.kmsEncryptionKey, 'kms');
  assert.throws(() => stateLocationForBackend(root, 'gcs', {
    bucket: 'statebucket', impersonate_service_account_delegates: ['valid', 3],
  }, 'default'), /must be a list of strings/);

  process.env.ARM_USE_MSI = 'true';
  process.env.ARM_USE_CLI = '0';
  process.env.ARM_METADATA_HOST = 'metadata.example.test';
  const azure = stateLocationForBackend(root, 'azurerm', {
    storage_account_name: 'account', container_name: 'container', key: 'state',
    msi_endpoint: 'http://msi.example.test',
  }, 'default').azure.options;
  assert.equal(azure.useMsi, true);
  assert.equal(azure.useCli, false);
  assert.equal(azure.metadataHost, 'metadata.example.test');
  assert.equal(azure.msiEndpoint, 'http://msi.example.test');
  process.env.ARM_USE_MSI = 'sometimes';
  assert.throws(() => stateLocationForBackend(root, 'azurerm', {
    storage_account_name: 'account', container_name: 'container', key: 'state',
  }, 'default'), /must be true or false/);
});

test('persists backend initialization and handles configuration changes and migration', async (t) => {
  isolateEnvironment(t);
  const root = fixture(t);
  const noBackend = await loadConfiguration(root);
  const emptySetup = await configureStateBackend(root, noBackend, 'default');
  await emptySetup.persist();
  assert.equal(existsSync(join(root, '.terraform', 'terraform.tfstate')), false);

  const original = await configuration(root, 'local', 'path = "old.tfstate"');
  const initialized = await configureStateBackend(root, original, 'default');
  assert.equal(initialized.location.filename, join(root, 'old.tfstate'));
  await initialized.persist();
  const backendFile = join(root, '.terraform', 'terraform.tfstate');
  const saved = JSON.parse(readFileSync(backendFile, 'utf8'));
  assert.equal(saved.backend.type, 'local');
  assert.equal(saved.serial, 1);
  await assert.rejects(configureStateBackend(root, noBackend, 'default'), /configuration changed/);

  const changed = await configuration(root, 'local', 'path = "new.tfstate"');
  await assert.rejects(configureStateBackend(root, changed, 'default'), /configuration changed/);
  assert.throws(() => localStateLocation(root, changed, 'default'), /configuration changed/);
  const reconfigured = await configureStateBackend(root, changed, 'default', {}, { reconfigure: true });
  assert.equal(reconfigured.location.filename, join(root, 'new.tfstate'));
  await reconfigured.persist();
  const reused = await configureStateBackend(root, changed, 'default');
  assert.equal(reused.location.filename, join(root, 'new.tfstate'));
  await reused.persist();

  const destination = await configuration(root, 's3', 'bucket = "statebucket"\nkey = "state"\nregion = "us-east-1"');
  await assert.rejects(configureStateBackend(root, destination, 'default'), /backend changed from/);
  const migration = await configureStateBackend(root, destination, 'default', {}, { migrateState: true });
  assert.ok(migration.sourceLocation);
  assert.equal(migration.sourceLocation.filename, join(root, 'new.tfstate'));
  assert.ok(migration.location.s3);
  await migration.persist();

  const httpRoot = fixture(t);
  const httpConfig = await configuration(httpRoot, 'http', 'address = "https://example.test/state"');
  const initializedHttp = await configureStateBackend(httpRoot, httpConfig, 'default');
  await initializedHttp.persist();
  const migrateHttp = await configureStateBackend(httpRoot, noBackend, 'default', {}, { migrateState: true });
  assert.equal(migrateHttp.sourceLocation?.workspace, 'default');
  assert.ok(migrateHttp.sourceLocation?.http);
  assert.throws(() => localStateLocation(root, noBackend, 'default'), /backend changed in configuration/);
  await assert.rejects(configureStateBackend(root, noBackend, 'default'), /backend was removed/);

  const backToLocal = await configureStateBackend(root, noBackend, 'default', {}, { reconfigure: true });
  assert.ok(backToLocal.location.defaultFilename);
  await backToLocal.persist();
  const stillConfiguredS3 = await loadConfiguration(root);
  assert.throws(() => localStateLocation(root, stillConfiguredS3, 'default'), /configured backend is/);

  const malformedRoot = fixture(t);
  mkdirSync(join(malformedRoot, '.terraform'));
  writeFileSync(join(malformedRoot, '.terraform', 'terraform.tfstate'), '{}');
  assert.throws(() => localStateLocation(malformedRoot, noBackend, 'default'), /configuration file is malformed/);
});

test('reads and writes the selected workspace through Terraform data directories', async (t) => {
  isolateEnvironment(t);
  const root = fixture(t);
  assert.equal(await currentWorkspace(root), 'default');
  mkdirSync(join(root, '.terraform'), { recursive: true });
  writeFileSync(join(root, '.terraform', 'environment'), '\n');
  assert.equal(await currentWorkspace(root), 'default');
  rmSync(join(root, '.terraform', 'environment'));
  assert.equal(await setCurrentWorkspace(root, 'blue'), undefined);
  assert.equal(await currentWorkspace(root), 'blue');

  const customData = join(root, 'custom-data');
  process.env.TF_DATA_DIR = customData;
  await setCurrentWorkspace(root, 'green');
  assert.equal(await currentWorkspace(root), 'green');
  process.env.TF_WORKSPACE = 'environment-workspace';
  assert.equal(await currentWorkspace(root), 'environment-workspace');
  await assert.rejects(setCurrentWorkspace(root, '../invalid'), /not a valid path segment/);

  delete process.env.TF_WORKSPACE;
  process.env.TF_DATA_DIR = join(root, 'bad-data');
  mkdirSync(join(root, 'bad-data', 'environment'), { recursive: true });
  await assert.rejects(currentWorkspace(root), { code: 'EISDIR' });
});

test('writes atomic state backups and cleans temporary files after failed renames', async (t) => {
  const root = fixture(t);
  const filename = join(root, 'nested', 'terraform.tfstate');
  await writeLocalState(filename, '  {"serial":1}  ');
  assert.equal(readFileSync(filename, 'utf8'), '{"serial":1}\n');
  await writeLocalState(filename, '{"serial":2}');
  assert.equal(readFileSync(`${filename}.backup`, 'utf8'), '{"serial":1}\n');
  await writeLocalState(filename, 'no backup', null);
  assert.equal(readFileSync(filename, 'utf8'), 'no backup\n');

  const directoryTarget = join(root, 'directory-target');
  mkdirSync(directoryTarget);
  await assert.rejects(writeLocalState(directoryTarget, 'cannot replace directory', null));
  assert.deepEqual(readdirSync(root).filter((name) => name.includes('directory-target')), ['directory-target']);

  const copySource = join(root, 'copy-source');
  const blockedBackup = join(root, 'blocked-backup');
  writeFileSync(copySource, 'existing');
  mkdirSync(blockedBackup);
  await assert.rejects(writeLocalState(copySource, 'next', blockedBackup));

  const failedTarget = join(root, 'failed-target');
  mkdirSync(failedTarget);
  const require = createRequire(import.meta.url);
  const fsPromises = require('node:fs/promises');
  const originalUnlink = fsPromises.unlink;
  fsPromises.unlink = async (filename, ...args) => {
    if (String(filename).startsWith(failedTarget + '.')) throw new Error('temporary cleanup failed');
    return originalUnlink(filename, ...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(writeLocalState(failedTarget, 'cannot replace directory', null));
  } finally {
    fsPromises.unlink = originalUnlink;
    syncBuiltinESMExports();
  }
  for (const name of readdirSync(root).filter((entry) => entry.startsWith('failed-target.') && entry.endsWith('.tmp'))) {
    rmSync(join(root, name));
  }
});

test('handles empty configuration files and backend blocks without labels', async (t) => {
  isolateEnvironment(t);
  const root = fixture(t);
  const noParsedBody = { directory: root, files: [{ filename: 'generated.tf', format: 'hcl', diagnostics: [] }], diagnostics: [] };
  assert.equal(localStateLocation(root, noParsedBody, 'default').defaultFilename, join(root, 'terraform.tfstate'));

  const malformedBackend = parseHcl('terraform {\n  backend {}\n}', 'backend.tf');
  assert.deepEqual(malformedBackend.diagnostics, []);
  const configurationWithNoBackendLabel = {
    directory: root,
    files: [{ filename: 'backend.tf', format: 'hcl', parseResult: malformedBackend, diagnostics: [] }],
    diagnostics: [],
  };
  assert.throws(() => localStateLocation(root, configurationWithNoBackendLabel, 'default'), /remote backend access/);

  const withExec = await configuration(root, 'local', 'exec { command = "terraform" }');
  assert.equal(localStateLocation(root, withExec, 'default').defaultFilename, join(root, 'terraform.tfstate'));
});

test('selects the only workspace from a remote prefix mapping', async (t) => {
  isolateEnvironment(t);
  const root = fixture(t);
  const remote = await configuration(root, 'remote', [
    'hostname = "example.test"',
    'organization = "org"',
    'token = "fixture-token"',
    'workspaces { prefix = "team-" }',
  ].join('\n'));
  const originalFetch = globalThis.fetch;
  let workspaceNames = ['team-blue'];
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === '/.well-known/terraform.json') return Response.json({ 'tfe.v2': 'https://example.test/api/v2/' });
    if (url.pathname.endsWith('/organizations/org/workspaces')) {
      return Response.json({ data: workspaceNames.map((name) => ({ attributes: { name } })) });
    }
    return new Response(null, { status: 404 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const selected = await configureStateBackend(root, remote, 'default');
  assert.equal(selected.location.workspace, 'blue');
  assert.equal(selected.location.hcp.remoteName, 'team-blue');

  workspaceNames = ['team-blue', 'team-green'];
  await assert.rejects(configureStateBackend(root, remote, 'default'), /Select an HCP Terraform workspace/);
});

test('acquires local state locks with timeout and ownership checks', async (t) => {
  const root = fixture(t);
  const filename = join(root, 'nested', 'terraform.tfstate');
  await assert.rejects(acquireLocalStateLock(filename, { timeoutMs: Number.NaN }), /non-negative duration/);
  await assert.rejects(acquireLocalStateLock(filename, 5), TypeError);
  await assert.rejects(acquireLocalStateLock(filename, { timeoutMs: -1 }), /non-negative duration/);
  await assert.rejects(acquireLocalStateLock(join(root, 'x'.repeat(300))), { code: 'ENAMETOOLONG' });

  const probe = await openFileHandle(join(root, 'handle-probe'), 'wx');
  const fileHandlePrototype = Object.getPrototypeOf(probe);
  await probe.close();
  const originalWriteFile = fileHandlePrototype.writeFile;
  fileHandlePrototype.writeFile = async () => { throw new Error('lock write failed'); };
  try {
    await assert.rejects(acquireLocalStateLock(join(root, 'failed-lock')), /lock write failed/);
  } finally {
    fileHandlePrototype.writeFile = originalWriteFile;
  }
  assert.equal(existsSync(join(root, 'failed-lock.lock')), false);

  const release = await acquireLocalStateLock(filename, { timeoutMs: 0, operation: 'apply' });
  const lockFilename = `${filename}.lock`;
  assert.equal(JSON.parse(readFileSync(lockFilename, 'utf8')).Operation, 'apply');
  await assert.rejects(acquireLocalStateLock(filename, { timeoutMs: 0, operation: 'plan' }), /locked by another operation/);
  await assert.rejects(acquireLocalStateLock(filename, { timeoutMs: 30, operation: 'plan' }), /locked by another operation/);
  await release();
  assert.equal(existsSync(lockFilename), false);

  const releaseMissing = await acquireLocalStateLock(filename);
  rmSync(lockFilename);
  await releaseMissing();

  const releaseOtherOwner = await acquireLocalStateLock(filename);
  writeFileSync(lockFilename, JSON.stringify({ ID: 'another-owner' }));
  await releaseOtherOwner();
  assert.equal(existsSync(lockFilename), true);
  rmSync(lockFilename);

  const releaseMalformed = await acquireLocalStateLock(filename);
  writeFileSync(lockFilename, '{');
  await assert.rejects(releaseMalformed, SyntaxError);
  rmSync(lockFilename);
});

test('canceling a lock waiter preserves the current owner', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'state-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const filename = join(root, 'state');
  const controller = new AbortController();
  const release = await acquireLocalStateLock(filename, { timeoutMs: 0, operation: 'owner', signal: controller.signal });
  const reason = new Error('stop waiting');
  const waiting = acquireLocalStateLock(filename, { timeoutMs: 10_000, operation: 'waiter', signal: controller.signal });
  setTimeout(() => controller.abort(reason), 20);
  await assert.rejects(waiting, (error) => error === reason);
  await assert.rejects(acquireLocalStateLock(filename), /locked by another/);
  await release();
  await assert.rejects(acquireLocalStateLock(filename, { timeoutMs: 0, operation: 'next', signal: controller.signal }), (error) => error === reason);
  await (await acquireLocalStateLock(filename))();
});
