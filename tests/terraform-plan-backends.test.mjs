import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { planBackendConfig, readPlanBackendConfig, supportsPlanBackend } from '../dist/operations/terraform-backend-schema.js';
import { isTerraformPlanArchive, readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

test('round-trips backend configuration shapes in plan archives', () => {
  for (const type of ['local', 'http', 's3', 'gcs', 'azurerm', 'pg', 'consul', 'kubernetes', 'oci', 'oss', 'cos', 'inmem']) {
    assert.equal(supportsPlanBackend(type), true);
    assert.deepEqual(readPlanBackendConfig(type, planBackendConfig(type, {})), {});
  }
  assert.equal(supportsPlanBackend('unknown'), false);
  assert.equal(planBackendConfig('s3', { unknown: 'value' }), undefined);
  assert.equal(readPlanBackendConfig('http', []), undefined);
  const role = { role_arn: 'role', session_name: 'session' };
  for (const type of ['s3', 'oss', 'cos']) {
    const encoded = planBackendConfig(type, { assume_role: role });
    assert.deepEqual(readPlanBackendConfig(type, encoded).assume_role, role);
  }
  assert.equal(planBackendConfig('s3', { assume_role: { invalid: true } }), undefined);
  assert.equal(readPlanBackendConfig('oss', { assume_role: [{}, {}] }), undefined);
});

test('exchanges plans for an explicitly configured local backend', { skip: !reference }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-local-plans-'));
  const root = join(directory, 'current'), native = join(directory, 'reference');
  mkdirSync(root); mkdirSync(native);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = 'terraform {\n  backend "local" {\n    path = ' + JSON.stringify(join(directory, 'shared.tfstate'))
    + '\n    workspace_dir = ' + JSON.stringify(join(directory, 'workspaces')) + '\n  }\n}\n'
    + 'variable "value" { default = "one" }\nresource "terraform_data" "example" { input = var.value }\n'
    + 'output "value" { value = terraform_data.example.output }\n';
  writeFileSync(join(root, 'main.tf'), config); writeFileSync(join(native, 'main.tf'), config);
  const execute = promisify(execFile);
  const env = { ...process.env, CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1' };
  delete env.TF_WORKSPACE; delete env.TF_DATA_DIR;
  const run = (cwd, args, useReference = false) => execute(useReference ? reference : process.execPath,
    useReference ? args : [cli, ...args], { cwd, env, timeout: 60000 });
  await run(root, ['init']); await run(native, ['init'], true);
  await run(root, ['plan', '-out=typescript.plan']);
  const plan = join(root, 'typescript.plan');
  assert.equal(isTerraformPlanArchive(readFileSync(plan)), true);
  assert.ok(JSON.parse((await run(native, ['show', '-json', plan], true)).stdout).resource_changes.length);
  await run(native, ['apply', plan], true);
  assert.equal((await run(root, ['output', '-raw', 'value'])).stdout, 'one');
  await run(native, ['plan', '-out=native.plan', '-var=value=native'], true);
  await run(root, ['apply', join(native, 'native.plan')]);
  assert.equal((await run(root, ['output', '-raw', 'value'])).stdout, 'native');
});

test('exchanges HTTP backend plans with Terraform', { skip: !reference }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-http-plans-'));
  const root = join(directory, 'current'), native = join(directory, 'reference');
  mkdirSync(root); mkdirSync(native);
  let state, lock;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (request.method === 'GET') return response.writeHead(state ? 200 : 404).end(state);
    if (request.method === 'POST') { state = body; return response.writeHead(200).end(); }
    if (request.method === 'LOCK') {
      if (lock) return response.writeHead(423).end(lock);
      lock = body; return response.writeHead(200).end();
    }
    if (request.method === 'UNLOCK') { lock = undefined; return response.writeHead(200).end(); }
    return response.writeHead(405).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  const address = 'http://127.0.0.1:' + server.address().port;
  const config = 'terraform {\n  backend "http" {\n    address = "' + address + '/state"\n'
    + '    lock_address = "' + address + '/lock"\n    unlock_address = "' + address + '/lock"\n  }\n}\n'
    + 'variable "value" { default = "one" }\nresource "terraform_data" "example" { input = var.value }\n'
    + 'output "value" { value = terraform_data.example.output }\n';
  writeFileSync(join(root, 'main.tf'), config); writeFileSync(join(native, 'main.tf'), config);
  const execute = promisify(execFile);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('TF_HTTP_')));
  Object.assign(env, { CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1' });
  delete env.TF_WORKSPACE; delete env.TF_DATA_DIR;
  const run = (cwd, args, useReference = false) => execute(useReference ? reference : process.execPath,
    useReference ? args : [cli, ...args], { cwd, env, timeout: 60000 });
  await run(root, ['init']); await run(native, ['init'], true);
  await run(root, ['plan', '-out=typescript.plan']);
  const plan = join(root, 'typescript.plan');
  assert.equal(isTerraformPlanArchive(readFileSync(plan)), true);
  const archive = await readTerraformPlanArchive(readFileSync(plan));
  assert.ok(archive.message.has(13));
  assert.ok(JSON.parse((await run(native, ['show', '-json', plan], true)).stdout).resource_changes.length);
  await run(native, ['apply', plan], true);
  assert.equal((await run(root, ['output', '-raw', 'value'])).stdout, 'one');
  await run(native, ['plan', '-out=native.plan', '-var=value=native'], true);
  await run(root, ['apply', join(native, 'native.plan')]);
  assert.equal((await run(root, ['output', '-raw', 'value'])).stdout, 'native');
});

test('exchanges S3 backend plans with Terraform', { skip: !reference }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-s3-plans-'));
  const root = join(directory, 'current'), native = join(directory, 'reference');
  mkdirSync(root); mkdirSync(native);
  const objects = new Map();
  const escape = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const etag = (body) => '"' + createHash('md5').update(body).digest('hex') + '"';
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const key = decodeURIComponent(url.pathname).replace(/^\/statebucket\/?/u, '');
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const error = (status, code) => response.writeHead(status, { 'content-type': 'application/xml' })
      .end('<Error><Code>' + code + '</Code><Message>' + code + '</Message></Error>');
    if (!url.pathname.startsWith('/statebucket')) return error(404, 'NoSuchBucket');
    if (!key && request.method === 'HEAD') return response.writeHead(200).end();
    if (!key && request.method === 'GET') {
      const prefix = url.searchParams.get('prefix') || '';
      const entries = [...objects].filter(([name]) => name.startsWith(prefix));
      const contents = entries.map(([name, value]) => '<Contents><Key>' + escape(name)
        + '</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified><ETag>' + escape(etag(value))
        + '</ETag><Size>' + value.length + '</Size><StorageClass>STANDARD</StorageClass></Contents>').join('');
      return response.writeHead(200, { 'content-type': 'application/xml' }).end(
        '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>statebucket</Name>'
        + '<Prefix>' + escape(prefix) + '</Prefix><KeyCount>' + entries.length
        + '</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>' + contents + '</ListBucketResult>');
    }
    const current = objects.get(key);
    if (request.method === 'PUT') {
      if (request.headers['if-none-match'] === '*' && current) return error(412, 'PreconditionFailed');
      objects.set(key, body);
      return response.writeHead(200, { etag: etag(body) }).end();
    }
    if (request.method === 'DELETE') {
      if (request.headers['if-match'] && request.headers['if-match'] !== etag(current || Buffer.alloc(0))) {
        return error(412, 'PreconditionFailed');
      }
      objects.delete(key); return response.writeHead(204).end();
    }
    if (!current) return error(404, 'NoSuchKey');
    if (request.method === 'GET' || request.method === 'HEAD') {
      return response.writeHead(200, { etag: etag(current), 'content-length': current.length }).end(
        request.method === 'HEAD' ? undefined : current);
    }
    return error(405, 'MethodNotAllowed');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  const address = 'http://127.0.0.1:' + server.address().port;
  const config = 'terraform {\n  backend "s3" {\n    bucket = "statebucket"\n    key = "state"\n'
    + '    region = "us-east-1"\n    endpoints = { s3 = "' + address + '" }\n    use_path_style = true\n'
    + '    use_lockfile = true\n    access_key = "test-access"\n    secret_key = "test-secret"\n'
    + '    skip_credentials_validation = true\n    skip_region_validation = true\n'
    + '    skip_requesting_account_id = true\n    skip_metadata_api_check = true\n  }\n}\n'
    + 'variable "value" { default = "one" }\nresource "terraform_data" "example" { input = var.value }\n'
    + 'output "value" { value = terraform_data.example.output }\n';
  writeFileSync(join(root, 'main.tf'), config); writeFileSync(join(native, 'main.tf'), config);
  const execute = promisify(execFile);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(AWS_|TF_WORKSPACE$|TF_DATA_DIR$|https?_proxy$|all_proxy$|no_proxy$)/iu.test(key)));
  Object.assign(env, { AWS_EC2_METADATA_DISABLED: 'true', NO_PROXY: '127.0.0.1,localhost',
    CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1' });
  const run = (cwd, args, useReference = false) => execute(useReference ? reference : process.execPath,
    useReference ? args : [cli, ...args], { cwd, env, timeout: 60000 });
  await run(root, ['init']); await run(native, ['init'], true);
  await run(root, ['plan', '-out=typescript.plan']);
  const plan = join(root, 'typescript.plan');
  assert.equal(isTerraformPlanArchive(readFileSync(plan)), true);
  assert.ok(JSON.parse((await run(native, ['show', '-json', plan], true)).stdout).resource_changes.length);
  await run(native, ['apply', plan], true);
  assert.equal((await run(root, ['output', '-raw', 'value'])).stdout, 'one');
  await run(native, ['plan', '-out=native.plan', '-var=value=native'], true);
  await run(root, ['apply', join(native, 'native.plan')]);
  assert.equal((await run(root, ['output', '-raw', 'value'])).stdout, 'native');
  assert.equal(objects.has('state.tflock'), false);
});
