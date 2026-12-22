import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import os from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import * as AlibabaCredentials from '@alicloud/credentials';
import OSS from 'ali-oss';
import TableStore from 'tablestore';
import {
  acquireOssStateLock,
  createOssStateLocation,
  deleteOssState,
  forceUnlockOssState,
  initializeOssState,
  listOssWorkspaces,
  readOssState,
  writeOssState,
} from '../dist/state/oss-backend.js';
import { checkPortableBackendPlans } from './fixtures/portable-backend-plans.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;
const resources = 'variable "value" { default = "one" }\n'
  + 'resource "terraform_data" "example" { input = var.value }\n'
  + 'output "value" { value = terraform_data.example.output }\n';

async function fixture(t, locking = true) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-oss-'));
  const server = fork(fileURLToPath(new URL('./fixtures/oss-storage.mjs', import.meta.url)), [], {
    env: process.env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let errors = '';
  server.stderr.on('data', (chunk) => { errors += chunk; });
  const { port } = await new Promise((resolve, reject) => {
    server.once('message', resolve); server.once('error', reject);
    server.once('exit', (code) => reject(new Error('Storage fixture exited with ' + code + ': ' + errors)));
  });
  t.after(async () => {
    if (server.exitCode === null) {
      const closed = new Promise((resolve) => server.once('exit', resolve));
      server.kill('SIGTERM'); await closed;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const endpoint = 'http://127.0.0.1:' + port;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(ALICLOUD_|ALIBABA_CLOUD_|OSS_ENDPOINT$|https?_proxy$|all_proxy$|no_proxy$)/iu.test(key)));
  Object.assign(env, { NO_PROXY: '127.0.0.1,localhost', CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1' });
  delete env.TF_WORKSPACE; delete env.TF_DATA_DIR;
  const root = join(directory, 'current'), native = join(directory, 'reference');
  mkdirSync(root); mkdirSync(native);
  const config = 'terraform {\n  backend "oss" {\n    bucket = "statebucket"\n    endpoint = "' + endpoint
    + '"\n    access_key = "test-access"\n    secret_key = "test-secret"\n'
    + (locking ? '    tablestore_endpoint = "' + endpoint + '"\n    tablestore_instance_name = "instance"\n    tablestore_table = "statelock"\n' : '')
    + '  }\n}\n';
  writeFileSync(join(root, 'main.tf'), config + resources);
  writeFileSync(join(native, 'main.tf'), config + resources);
  const run = (cwd, args, useReference = false, status = 0) => {
    const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
      cwd, env, encoding: 'utf8', timeout: 60000, maxBuffer: 5 * 1024 * 1024,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr + (errors ? '\n' + errors : ''));
    return result;
  };
  return { directory, root, native, config, env, run };
}

test('exchanges saved plans with Terraform', { skip: !reference }, async (t) => {
  checkPortableBackendPlans(await fixture(t));
});

test('validates OSS paths, ACLs and optional locking', () => {
  const base = { bucket: 'statebucket', region: 'cn-beijing' };
  assert.equal(createOssStateLocation(base, 'blue').key, 'env:/blue/terraform.tfstate');
  assert.equal(createOssStateLocation({ ...base, prefix: '', key: 'state/file' }, 'default').key, 'state/file');
  assert.throws(() => createOssStateLocation({ ...base, key: '/state' }, 'default'), /key/);
  assert.throws(() => createOssStateLocation({ ...base, acl: 'wrong' }, 'default'), /ACL/);
  assert.throws(() => createOssStateLocation({ ...base, tablestore_table: 'locks' }, 'default'), /endpoint/);
  assert.throws(() => createOssStateLocation({ ...base, assume_role: 'role-arn' }, 'default'), /assume_role setting must be an object/);
});

test('validates OSS credentials, profiles, roles, and service endpoints before requests', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-oss-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const envNames = [
    'ALICLOUD_PROFILE', 'ALIBABA_CLOUD_PROFILE', 'ALICLOUD_SHARED_CREDENTIALS_FILE', 'ALIBABA_CLOUD_CREDENTIALS_FILE',
    'ALICLOUD_ACCESS_KEY', 'ALIBABA_CLOUD_ACCESS_KEY_ID', 'ALICLOUD_ACCESS_KEY_ID',
    'ALICLOUD_SECRET_KEY', 'ALIBABA_CLOUD_ACCESS_KEY_SECRET', 'ALICLOUD_ACCESS_KEY_SECRET',
    'ALICLOUD_SECURITY_TOKEN', 'ALIBABA_CLOUD_SECURITY_TOKEN', 'ALICLOUD_ECS_ROLE_NAME', 'ALIBABA_CLOUD_ECS_METADATA',
    'ALICLOUD_ASSUME_ROLE_ARN', 'ALIBABA_CLOUD_ROLE_ARN', 'ALICLOUD_REGION', 'ALIBABA_CLOUD_REGION',
    'ALICLOUD_DEFAULT_REGION', 'ALICLOUD_OSS_ENDPOINT', 'ALIBABA_CLOUD_OSS_ENDPOINT', 'OSS_ENDPOINT',
    'ALICLOUD_TABLESTORE_ENDPOINT', 'ALIBABA_CLOUD_TABLESTORE_ENDPOINT', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  ];
  const previous = new Map(envNames.map((name) => [name, process.env[name]]));
  for (const name of envNames) delete process.env[name];
  process.env.NO_PROXY = '127.0.0.1,localhost';
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  assert.throws(() => createOssStateLocation({ bucket: 'BadBucket', region: 'cn-beijing' }, 'default'), /bucket/);
  assert.throws(() => createOssStateLocation({ bucket: 'statebucket' }, 'default'), /region, endpoint, or credentials profile/);

  const endpoint = 'http://127.0.0.1:1';
  const withoutCredentials = createOssStateLocation({ bucket: 'statebucket', endpoint }, 'default', directory);
  await assert.rejects(readOssState(withoutCredentials), /requires access credentials or an ECS role/);

  const missingProfile = createOssStateLocation({
    bucket: 'statebucket', endpoint, profile: 'missing', shared_credentials_file: join(directory, 'missing.json'),
  }, 'default', directory);
  await assert.rejects(readOssState(missingProfile), /ENOENT/);
  const profileFile = join(directory, 'profiles.json');
  writeFileSync(profileFile, JSON.stringify({ profiles: 'invalid' }));
  const invalidProfiles = createOssStateLocation({
    bucket: 'statebucket', endpoint, profile: 'selected', shared_credentials_file: profileFile,
  }, 'default', directory);
  await assert.rejects(readOssState(invalidProfiles), /credentials file is invalid/);
  writeFileSync(profileFile, JSON.stringify({ profiles: [{ name: 'other' }] }));
  await assert.rejects(readOssState(invalidProfiles), /profile was not found/);
  writeFileSync(profileFile, JSON.stringify({ profiles: [{
    name: 'selected', access_key_id: 'access', access_key_secret: 'secret',
  }] }));
  const profileWithoutRegion = createOssStateLocation({
    bucket: 'statebucket', profile: 'selected', shared_credentials_file: profileFile,
  }, 'default', directory);
  await assert.rejects(readOssState(profileWithoutRegion), /OSS region was not found/);

  const credentials = { bucket: 'statebucket', endpoint, access_key: 'access', secret_key: 'secret' };
  const badRoleDuration = createOssStateLocation({
    ...credentials, assume_role_role_arn: 'role-arn', assume_role_session_expiration: 899,
  }, 'default', directory);
  await assert.rejects(readOssState(badRoleDuration), /session duration must be between 900 and 3600/);
  const invalidOssEndpoint = createOssStateLocation({ ...credentials, endpoint: 'https://user:secret@oss.example.test' }, 'default', directory);
  await assert.rejects(readOssState(invalidOssEndpoint), /OSS endpoint is invalid/);
  const invalidTableEndpoint = createOssStateLocation({
    ...credentials, tablestore_table: 'locks', tablestore_endpoint: 'https://user:secret@table.example.test',
  }, 'default', directory);
  await assert.rejects(readOssState(invalidTableEndpoint), /TableStore endpoint is invalid/);
});

test('stores OSS objects, lists workspaces, and initializes empty locations', async (t) => {
  const f = await fixture(t, false);
  const endpoint = /endpoint = "([^"]+)"/u.exec(f.config)?.[1];
  assert.ok(endpoint);
  const values = { bucket: 'statebucket', endpoint, access_key: 'test-access', secret_key: 'test-secret', acl: 'private', encrypt: true };
  const defaultLocation = createOssStateLocation(values, 'default', f.root);
  const blueLocation = createOssStateLocation(values, 'blue', f.root);
  await writeOssState(defaultLocation, '{"workspace":"default"}');
  await writeOssState(blueLocation, '{"workspace":"blue"}');
  assert.equal(await readOssState(defaultLocation), '{"workspace":"default"}');

  const profileFile = join(f.directory, 'credentials.json');
  writeFileSync(profileFile, JSON.stringify({ profiles: [{
    name: 'local', access_key_id: 'test-access', access_key_secret: 'test-secret',
  }] }));
  const profileLocation = createOssStateLocation({
    bucket: 'statebucket', endpoint, profile: 'local', shared_credentials_file: profileFile,
  }, 'default', f.root);
  assert.equal(await readOssState(profileLocation), '{"workspace":"default"}');

  assert.deepEqual(await listOssWorkspaces(defaultLocation), ['default', 'blue']);
  await assert.rejects(deleteOssState(defaultLocation), /default workspace cannot be deleted/);
  await deleteOssState(blueLocation);
  assert.deepEqual(await listOssWorkspaces(defaultLocation), ['default']);
  await initializeOssState(defaultLocation);

  const emptyLocation = createOssStateLocation({ ...values, key: 'new/state.json' }, 'default', f.root);
  assert.equal(await readOssState(emptyLocation), undefined);
  await initializeOssState(emptyLocation);
  assert.ok(await readOssState(emptyLocation));
  await writeOssState(emptyLocation, '');
  assert.equal(await readOssState(emptyLocation), undefined);
  await forceUnlockOssState(defaultLocation, 'unused');
});

test('checks TableStore digests and acquires, validates, and releases OSS locks', async (t) => {
  const f = await fixture(t, true);
  const endpoint = /endpoint = "([^"]+)"/u.exec(f.config)?.[1];
  assert.ok(endpoint);
  const values = {
    bucket: 'statebucket', endpoint, access_key: 'test-access', secret_key: 'test-secret',
    tablestore_endpoint: endpoint, tablestore_instance_name: 'instance', tablestore_table: 'statelock',
  };
  const previousUser = process.env.USER;
  const previousUsername = process.env.USERNAME;
  process.env.USER = '';
  process.env.USERNAME = 'oss-coverage-user';
  t.after(() => {
    if (previousUser === undefined) delete process.env.USER;
    else process.env.USER = previousUser;
    if (previousUsername === undefined) delete process.env.USERNAME;
    else process.env.USERNAME = previousUsername;
  });
  const location = createOssStateLocation(values, 'default', f.root);
  await writeOssState(location, '{"state":true}');
  assert.equal(await readOssState(location), '{"state":true}');

  const digestKey = location.settings.bucket + '/' + location.key + '-md5';
  const table = new TableStore.Client({ endpoint, instancename: 'instance', accessKeyId: 'test-access', accessKeySecret: 'test-secret' });
  const ignoreCondition = new TableStore.Condition(TableStore.RowExistenceExpectation.IGNORE, null);
  const writeDigest = (Digest) => table.putRow({
    tableName: 'statelock', primaryKey: [{ LockID: digestKey }], attributeColumns: [{ Digest }], condition: ignoreCondition,
  });
  await writeDigest(123);
  assert.equal(await readOssState(location), '{"state":true}');
  const emptyWorkspace = createOssStateLocation(values, 'empty', f.root);
  const emptyDigestKey = emptyWorkspace.settings.bucket + '/' + emptyWorkspace.key + '-md5';
  await table.putRow({
    tableName: 'statelock', primaryKey: [{ LockID: emptyDigestKey }], attributeColumns: [{ Digest: '' }], condition: ignoreCondition,
  });
  assert.equal(await readOssState(emptyWorkspace), undefined);
  await writeDigest('incorrect-digest');
  const realDateNow = Date.now.bind(Date);
  const started = realDateNow();
  const offsets = [0, 1000, 9000, 9999, 10001];
  let ossClockCalls = 0;
  t.mock.method(Date, 'now', () => {
    const stack = new Error().stack ?? '';
    if (!stack.includes('readOssState')) return realDateNow();
    const offset = offsets[Math.min(ossClockCalls++, offsets.length - 1)];
    return started + offset;
  });
  await assert.rejects(readOssState(location), /state checksum does not match/);
  assert.ok(ossClockCalls >= 4);

  const release = await acquireOssStateLock(location, 'test', 100);
  assert.ok(location.lockId);
  const lockRow = await table.getRow({
    tableName: 'statelock', primaryKey: [{ LockID: location.settings.bucket + '/' + location.key }], columnsToGet: ['Info'], maxVersions: 1,
  });
  const lockInfo = lockRow.row?.attributes?.find((column) => column.columnName === 'Info')?.columnValue;
  assert.match(JSON.parse(lockInfo).Who, /^oss-coverage-user@/u);
  await assert.rejects(acquireOssStateLock(location, 'nested'), /already locked by this operation/);
  const competing = createOssStateLocation(values, 'default', f.root);
  await assert.rejects(acquireOssStateLock(competing, 'competing'), /state is locked at oss:\/\/statebucket/);
  await assert.rejects(acquireOssStateLock(competing, 'wait', 300), /state is locked at oss:\/\/statebucket/);
  await assert.rejects(forceUnlockOssState(location, 'wrong-id'), /lock ID does not match/);
  await release();
  await release();
  assert.equal(location.lockId, undefined);
  await assert.rejects(forceUnlockOssState(location, 'already-released'), /lock information is invalid/);

  process.env.USER = '';
  process.env.USERNAME = '';
  const defaultIdentityLocation = createOssStateLocation(values, 'default', f.root);
  const releaseDefaultIdentity = await acquireOssStateLock(defaultIdentityLocation, 'fallback');
  const defaultIdentityRow = await table.getRow({
    tableName: 'statelock', primaryKey: [{ LockID: defaultIdentityLocation.settings.bucket + '/' + defaultIdentityLocation.key }],
    columnsToGet: ['Info'], maxVersions: 1,
  });
  const defaultIdentityInfo = defaultIdentityRow.row?.attributes?.find((column) => column.columnName === 'Info')?.columnValue;
  assert.match(JSON.parse(defaultIdentityInfo).Who, /^terraform@/u);
  await releaseDefaultIdentity();

  const blueLocation = createOssStateLocation(values, 'blue', f.root);
  await writeOssState(blueLocation, '{"workspace":"blue"}');
  await deleteOssState(blueLocation);
  assert.equal(await readOssState(blueLocation), undefined);
  await assert.rejects(acquireOssStateLock(location, 'bad-timeout', -1), /non-negative duration/);
});

test('paginates OSS workspaces and detects listings that do not advance', async (t) => {
  const location = createOssStateLocation({
    bucket: 'statebucket', endpoint: 'http://127.0.0.1:1', access_key: 'test-access', secret_key: 'test-secret',
  }, 'default');
  const calls = [];
  let responses = [
    { objects: [{ name: 'env:/blue/terraform.tfstate' }], isTruncated: true },
    { objects: [{ name: 'env:/green/terraform.tfstate' }], isTruncated: false },
  ];
  t.mock.method(OSS.prototype, 'list', async (options) => {
    calls.push(options);
    return responses.shift();
  });
  assert.deepEqual(await listOssWorkspaces(location), ['default', 'blue', 'green']);
  assert.equal(calls[0].prefix, 'env:/');
  assert.equal(calls[1].marker, 'env:/blue/terraform.tfstate');

  calls.length = 0;
  responses = [{ objects: undefined, isTruncated: false }];
  assert.deepEqual(await listOssWorkspaces(location), ['default']);
  const emptyPrefixLocation = createOssStateLocation({
    bucket: 'statebucket', prefix: '', endpoint: 'http://127.0.0.1:1', access_key: 'test-access', secret_key: 'test-secret',
  }, 'default');
  calls.length = 0;
  responses = [{ objects: [{ name: 'terraform.tfstate' }, { name: 'blue/terraform.tfstate' }], isTruncated: false }];
  assert.deepEqual(await listOssWorkspaces(emptyPrefixLocation), ['default', 'blue']);
  assert.equal(calls[0].prefix, '');

  calls.length = 0;
  responses = [{ objects: [], isTruncated: true }];
  await assert.rejects(listOssWorkspaces(location), /listing did not advance/);
  calls.length = 0;
  responses = [
    { objects: [{ name: 'env:/blue/terraform.tfstate' }], isTruncated: true, nextMarker: 'env:/blue/terraform.tfstate' },
    { objects: [{ name: 'env:/green/terraform.tfstate' }], isTruncated: true, nextMarker: 'env:/blue/terraform.tfstate' },
  ];
  await assert.rejects(listOssWorkspaces(location), /listing did not advance/);

  const getMock = t.mock.method(OSS.prototype, 'get', async () => { throw new Error('storage unavailable'); });
  await assert.rejects(readOssState(location), /storage unavailable/);
  getMock.mock.mockImplementation(async () => {
    throw Object.assign(new Error('missing'), { status: 404 });
  });
  assert.equal(await readOssState(location), undefined);
});

test('refreshes TableStore clients when Alibaba role credentials rotate', async (t) => {
  const f = await fixture(t, true);
  const endpoint = /endpoint = "([^"]+)"/u.exec(f.config)?.[1];
  assert.ok(endpoint);
  const requested = {};
  let credentialReads = 0;
  t.mock.method(AlibabaCredentials.RAMRoleARNCredentialsProvider, 'builder', () => {
    const builder = {
      withCredentialsProvider(provider) { requested.provider = provider; return this; },
      withRoleArn(value) { requested.role = value; return this; },
      withRoleSessionName(value) { requested.session = value; return this; },
      withDurationSeconds(value) { requested.duration = value; return this; },
      withStsEndpoint(value) { requested.stsEndpoint = value; return this; },
      withPolicy(value) { requested.policy = value; return this; },
      build() {
        return { getCredentials: async () => ({
          accessKeyId: 'test-access', accessKeySecret: 'test-secret', securityToken: `rotated-${++credentialReads}`,
        }) };
      },
    };
    return builder;
  });
  const location = createOssStateLocation({
    bucket: 'statebucket', endpoint, access_key: 'base-access', secret_key: 'base-secret',
    assume_role_role_arn: 'role-arn', assume_role_session_name: 'session', assume_role_policy: '{"Version":"1"}',
    assume_role_session_expiration: 1200, sts_endpoint: 'https://sts.example.test',
    tablestore_endpoint: endpoint, tablestore_instance_name: 'instance', tablestore_table: 'statelock',
  }, 'default', f.root);

  await writeOssState(location, '{"role":"assumed"}');
  assert.equal(await readOssState(location), '{"role":"assumed"}');
  assert.equal(requested.role, 'role-arn');
  assert.equal(requested.session, 'session');
  assert.equal(requested.duration, 1200);
  assert.equal(requested.stsEndpoint, 'https://sts.example.test');
  assert.equal(requested.policy, '{"Version":"1"}');
  assert.equal(credentialReads, 3);

  for (const key of Object.keys(requested)) delete requested[key];
  const legacyLocation = createOssStateLocation({
    bucket: 'statebucket', endpoint, access_key: 'base-access', secret_key: 'base-secret',
    assume_role: { role_arn: 'legacy-role', session_name: 'legacy-session', policy: 'legacy-policy', session_expiration: 1500 },
  }, 'blue', f.root);
  assert.equal(await readOssState(legacyLocation), undefined);
  assert.equal(requested.role, 'legacy-role');
  assert.equal(requested.session, 'legacy-session');
  assert.equal(requested.duration, 1500);
  assert.equal(requested.policy, 'legacy-policy');
  assert.equal(requested.stsEndpoint, undefined);

  for (const key of Object.keys(requested)) delete requested[key];
  const defaultRoleLocation = createOssStateLocation({
    bucket: 'statebucket', endpoint, access_key: 'base-access', secret_key: 'base-secret',
    assume_role: { role_arn: 'bare-role' },
  }, 'green', f.root);
  assert.equal(await readOssState(defaultRoleLocation), undefined);
  assert.equal(requested.role, 'bare-role');
  assert.equal(requested.session, 'terraform');
  assert.equal(requested.duration, 3600);
  assert.equal(requested.policy, undefined);
});

test('uses the ECS role credential provider when no access key is configured', async (t) => {
  const f = await fixture(t, false);
  const endpoint = /endpoint = "([^"]+)"/u.exec(f.config)?.[1];
  assert.ok(endpoint);
  let configuredRole;
  t.mock.method(AlibabaCredentials.ECSRAMRoleCredentialsProvider, 'builder', () => ({
    withRoleName(value) { configuredRole = value; return this; },
    build() {
      return { getCredentials: async () => ({ accessKeyId: 'test-access', accessKeySecret: 'test-secret' }) };
    },
  }));
  const location = createOssStateLocation({
    bucket: 'statebucket', endpoint, ecs_role_name: 'fixture-role',
  }, 'default', f.root);
  assert.equal(await readOssState(location), undefined);
  assert.equal(configuredRole, 'fixture-role');
});

test('reports incomplete Alibaba credentials and separates TableStore lock errors', async (t) => {
  const f = await fixture(t, true);
  const endpoint = /endpoint = "([^"]+)"/u.exec(f.config)?.[1];
  assert.ok(endpoint);
  const credentialMock = t.mock.method(AlibabaCredentials.StaticAKCredentialsProvider, 'builder', () => {
    const builder = {
      withAccessKeyId() { return this; },
      withAccessKeySecret() { return this; },
      build() { return { getCredentials: async () => ({ accessKeyId: '', accessKeySecret: 'test-secret' }) }; },
    };
    return builder;
  });
  const incomplete = createOssStateLocation({
    bucket: 'statebucket', endpoint, access_key: 'test-access', secret_key: 'test-secret',
  }, 'default', f.root);
  await assert.rejects(readOssState(incomplete), /credentials are incomplete/);
  credentialMock.mock.mockImplementation(() => ({
    withAccessKeyId() { return this; },
    withAccessKeySecret() { return this; },
    build() { return { getCredentials: async () => ({ accessKeyId: 'test-access', accessKeySecret: 'test-secret' }) }; },
  }));

  const values = {
    bucket: 'statebucket', endpoint, access_key: 'test-access', secret_key: 'test-secret',
    tablestore_endpoint: endpoint, tablestore_instance_name: 'instance', tablestore_table: 'statelock',
  };
  const location = createOssStateLocation(values, 'default', f.root);
  await assert.equal(await readOssState(location), undefined);
  const putMock = t.mock.method(TableStore.Client.prototype, 'putRow', async () => {
    throw Object.assign(new Error('OTSConditionCheckFail'), { code: '400' });
  });
  await assert.rejects(acquireOssStateLock(location, 'condition', 0), /state is locked/);
  putMock.mock.mockImplementation(async () => { throw Object.assign(new Error('other failure'), { code: '400' }); });
  await assert.rejects(acquireOssStateLock(location, 'other', 0), /other failure/);
  putMock.mock.mockImplementation(async () => { throw Object.assign(new Error('OTSConditionCheckFailed'), { code: 'OTSConditionCheckFailed' }); });
  await assert.rejects(acquireOssStateLock(location, 'condition-variant', 0), /state is locked/);
  putMock.mock.mockImplementation(async () => { throw 'unstructured TableStore failure'; });
  await assert.rejects(acquireOssStateLock(location, 'unstructured', 0), (error) => error === 'unstructured TableStore failure');
});

test('uses Alibaba profile regions and expands home-relative profile paths', async (t) => {
  const aliases = ['ALICLOUD_REGION', 'ALIBABA_CLOUD_REGION', 'ALICLOUD_DEFAULT_REGION', 'ALICLOUD_OSS_ENDPOINT', 'ALIBABA_CLOUD_OSS_ENDPOINT', 'OSS_ENDPOINT'];
  const previous = new Map(aliases.map((name) => [name, process.env[name]]));
  for (const name of aliases) delete process.env[name];
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const profileName = `terraform-oss-${process.pid}-${Math.random().toString(16).slice(2)}.json`;
  const profilePath = join(homedir(), profileName);
  writeFileSync(profilePath, JSON.stringify({ profiles: [{
    name: 'regional', access_key_id: 'test-access', access_key_secret: 'test-secret', region_id: 'cn-beijing',
  }] }));
  t.after(() => rmSync(profilePath, { force: true }));

  let configuredEndpoint;
  t.mock.method(OSS.prototype, 'get', async function () {
    configuredEndpoint = this.options.endpoint.href;
    return { content: Buffer.alloc(0) };
  });
  const location = createOssStateLocation({
    bucket: 'statebucket', profile: 'regional', shared_credentials_file: `~/${profileName}`,
  }, 'default');
  assert.equal(await readOssState(location), undefined);
  assert.equal(configuredEndpoint, 'https://oss-cn-beijing.aliyuncs.com/');
});

test('uses the default Alibaba credentials file when a profile path is omitted', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'terraform-oss-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const homeMock = t.mock.method(os, 'homedir', () => home);
  syncBuiltinESMExports();
  const configuredEndpoints = [];
  t.mock.method(OSS.prototype, 'get', async function () {
    configuredEndpoints.push(this.options.endpoint.href);
    return { content: Buffer.alloc(0) };
  });
  t.after(() => {
    homeMock.mock.restore();
    syncBuiltinESMExports();
  });
  mkdirSync(join(home, '.aliyun'));
  writeFileSync(join(home, '.aliyun', 'config.json'), JSON.stringify({ profiles: [{
    name: 'default-profile', access_key_id: 'test-access', access_key_secret: 'test-secret', region_id: 'cn-beijing',
  }] }));
  const location = createOssStateLocation({ bucket: 'statebucket', profile: 'default-profile', endpoint: 'http://objects.example.test' }, 'default');
  assert.equal(await readOssState(location), undefined);
  assert.deepEqual(configuredEndpoints, ['http://objects.example.test/']);
});

test('reports when a cached OSS client does not include its configured TableStore client', async () => {
  const location = createOssStateLocation({
    bucket: 'statebucket', endpoint: 'http://127.0.0.1:1', access_key: 'test-access', secret_key: 'test-secret',
    tablestore_endpoint: 'http://127.0.0.1:1', tablestore_table: 'locks',
  }, 'default');
  location.settings.clients = Promise.resolve({ object: {} });
  await assert.rejects(acquireOssStateLock(location, 'incomplete-client'), /TableStore client is unavailable/);
  await assert.rejects(forceUnlockOssState(location, 'incomplete-client'), /TableStore client is unavailable/);
});

test('normalizes OSS endpoints and configures HTTP and HTTPS proxy clients', async (t) => {
  const envNames = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];
  const previous = new Map(envNames.map((name) => [name, process.env[name]]));
  const proxy = 'http://proxy.example.test:8080';
  process.env.HTTP_PROXY = proxy;
  process.env.HTTPS_PROXY = proxy;
  process.env.http_proxy = proxy;
  process.env.https_proxy = proxy;
  process.env.NO_PROXY = '';
  process.env.no_proxy = '';
  delete process.env.ALL_PROXY;
  delete process.env.all_proxy;
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const originalClient = TableStore.Client;
  const tableOptions = [];
  TableStore.Client = class {
    constructor(options) { tableOptions.push(options); }
    async describeTable() {}
    async getRow() { return {}; }
    async putRow() {}
    async deleteRow() {}
  };
  t.after(() => { TableStore.Client = originalClient; });

  let objectOptions;
  t.mock.method(OSS.prototype, 'get', async function () {
    objectOptions = this.options;
    return { content: Buffer.from('proxy-state') };
  });
  const location = createOssStateLocation({
    bucket: 'statebucket', endpoint: 'oss.example.test', access_key: 'test-access', secret_key: 'test-secret',
    security_token: 'test-token', tablestore_table: 'locks', tablestore_endpoint: 'table.example.test',
  }, 'default');
  assert.equal(await readOssState(location), 'proxy-state');
  assert.equal(objectOptions.endpoint.href, 'https://oss.example.test/');
  assert.equal(objectOptions.enableProxy, true);
  assert.equal(objectOptions.proxy, proxy);
  assert.equal(tableOptions[0].endpoint, 'https://table.example.test');
  assert.equal(tableOptions[0].instancename, 'table');
  assert.equal(tableOptions[0].stsToken, 'test-token');
  assert.equal(tableOptions[0].httpOptions.timeout, 30000);
  assert.equal(tableOptions[0].httpOptions.maxSockets, 100);
  assert.ok(tableOptions[0].httpOptions.agent);
});

test('stores state and workspaces without a TableStore table', async (t) => {
  const f = await fixture(t, false);
  f.run(f.root, ['init']); f.run(f.root, ['apply', '-auto-approve']);
  assert.equal(f.run(f.root, ['output', '-raw', 'value']).stdout, 'one');
  f.run(f.root, ['workspace', 'new', 'blue']);
  f.run(f.root, ['apply', '-auto-approve', '-var=value=blue']);
  f.run(f.root, ['workspace', 'select', 'default']);
  f.run(f.root, ['workspace', 'delete', '-force', 'blue']);
  assert.doesNotMatch(f.run(f.root, ['workspace', 'list']).stdout, /blue/);
});

test('shares TableStore locks, checksums and state with Terraform', { skip: !reference }, async (t) => {
  const f = await fixture(t);
  f.run(f.root, ['init']); f.run(f.root, ['apply', '-auto-approve']);
  f.run(f.native, ['init'], true);
  assert.equal(f.run(f.native, ['output', '-raw', 'value'], true).stdout, 'one');
  f.run(f.native, ['plan', '-detailed-exitcode'], true);
  f.run(f.native, ['apply', '-auto-approve', '-var=value=native'], true);
  assert.equal(f.run(f.root, ['output', '-raw', 'value']).stdout, 'native');
  f.run(f.native, ['workspace', 'new', 'blue'], true);
  f.run(f.native, ['apply', '-auto-approve', '-var=value=blue'], true);
  f.run(f.root, ['workspace', 'select', 'blue']);
  assert.equal(f.run(f.root, ['output', '-raw', 'value']).stdout, 'blue');
});

test('respects a TableStore lock held by Terraform', { skip: !reference || process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  f.run(f.root, ['init']); f.run(f.native, ['init'], true);
  writeFileSync(join(f.native, 'main.tf'), f.config + 'resource "terraform_data" "hold" {\n'
    + '  provisioner "local-exec" { command = "node hold.mjs" }\n}\n');
  writeFileSync(join(f.native, 'hold.mjs'), "import { existsSync, writeFileSync } from 'node:fs';\n"
    + "writeFileSync('ready', '');\nconst timer = setInterval(() => { if (existsSync('continue')) clearInterval(timer); }, 20);\n"
    + 'setTimeout(() => clearInterval(timer), 30000).unref();');
  const child = spawn(reference, ['apply', '-auto-approve'], { cwd: f.native, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; }); child.stderr.on('data', (chunk) => { output += chunk; });
  const finished = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  try {
    const deadline = Date.now() + 25000;
    while (!existsSync(join(f.native, 'ready')) && child.exitCode === null && Date.now() < deadline) await delay(30);
    assert.ok(existsSync(join(f.native, 'ready')), output);
    assert.match(f.run(f.root, ['plan', '-lock-timeout=0s'], false, 1).stderr, /locked/);
  } finally {
    writeFileSync(join(f.native, 'continue'), '');
    assert.equal(await finished, 0, output);
  }
});
