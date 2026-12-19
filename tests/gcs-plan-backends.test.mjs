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
import { CRC32C } from '@google-cloud/storage';
import { isTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

test('exchanges GCS backend plans with Terraform', { skip: !reference }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-gcs-plans-'));
  const root = join(directory, 'current'), native = join(directory, 'reference');
  mkdirSync(root); mkdirSync(native);
  const objects = new Map();
  let generation = 0;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const json = (status, value) => response.writeHead(status, { 'content-type': 'application/json' })
      .end(JSON.stringify(value));
    const error = (status, message) => json(status, { error: { code: status, message } });
    if (request.headers.authorization !== 'Bearer fixture-token') return error(401, 'Invalid token');
    const metadata = (name, object) => {
      const checksum = new CRC32C();
      checksum.update(object.body);
      return {
        kind: 'storage#object', bucket: 'statebucket', name, generation: object.generation,
        metageneration: '1', size: String(object.body.length), crc32c: checksum.toString(),
        md5Hash: createHash('md5').update(object.body).digest('base64'),
        etag: '"fixture"', contentType: 'application/json',
      };
    };
    const objectPath = url.pathname.match(/^\/(?:download\/)?storage\/v1\/b\/statebucket\/o(?:\/(.*))?$/u);
    const directPath = url.pathname.match(/^\/statebucket\/(.*)$/u);
    if (directPath && request.method === 'GET') {
      const name = decodeURIComponent(directPath[1]), object = objects.get(name);
      if (!object) return error(404, 'Object not found');
      return response.writeHead(200, {
        'content-type': 'application/json', 'content-length': object.body.length,
        'x-goog-generation': object.generation,
        'x-goog-hash': 'crc32c=' + metadata(name, object).crc32c + ',md5=' + metadata(name, object).md5Hash,
      }).end(object.body);
    }
    const uploadPath = url.pathname === '/upload/storage/v1/b/statebucket/o';
    if (uploadPath && request.method === 'POST') {
      let name = url.searchParams.get('name'), contents = body;
      if (url.searchParams.get('uploadType') === 'multipart') {
        const boundary = request.headers['content-type']?.match(/boundary="?([^";]+)"?/u)?.[1];
        if (!boundary) return error(400, 'Missing multipart boundary');
        const parts = body.toString('latin1').split('--' + boundary).filter((part) => part.includes('\r\n\r\n'));
        if (parts.length !== 2) return error(400, 'Invalid multipart upload');
        const partData = (part) => part.slice(part.indexOf('\r\n\r\n') + 4).replace(/\r\n$/u, '');
        name ??= JSON.parse(partData(parts[0])).name;
        contents = Buffer.from(partData(parts[1]), 'latin1');
      }
      if (!name) return error(400, 'Missing object name');
      if (url.searchParams.get('ifGenerationMatch') === '0' && objects.has(name)) return error(412, 'Object exists');
      const object = { body: contents, generation: String(++generation) };
      objects.set(name, object);
      return json(200, metadata(name, object));
    }
    if (!objectPath) return error(404, 'Unknown endpoint');
    if (!objectPath[1] && request.method === 'GET') {
      const prefix = url.searchParams.get('prefix') || '';
      return json(200, { kind: 'storage#objects', items: [...objects]
        .filter(([name]) => name.startsWith(prefix)).map(([name, object]) => metadata(name, object)) });
    }
    const name = decodeURIComponent(objectPath[1] || ''), object = objects.get(name);
    if (!object) return error(404, 'Object not found');
    if (request.method === 'DELETE') {
      const match = url.searchParams.get('ifGenerationMatch');
      if (match && match !== object.generation) return error(412, 'Generation mismatch');
      objects.delete(name);
      return response.writeHead(204).end();
    }
    if (request.method === 'GET') {
      if (url.searchParams.get('alt') === 'media' || url.pathname.startsWith('/download/')) {
        return response.writeHead(200, {
          'content-type': 'application/json', 'content-length': object.body.length,
          'x-goog-generation': object.generation,
          'x-goog-hash': 'crc32c=' + metadata(name, object).crc32c + ',md5=' + metadata(name, object).md5Hash,
        }).end(object.body);
      }
      return json(200, metadata(name, object));
    }
    return error(405, 'Method not allowed');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  const address = 'http://127.0.0.1:' + server.address().port;
  const config = 'terraform {\n  backend "gcs" {\n    bucket = "statebucket"\n'
    + '    prefix = "states"\n    access_token = "fixture-token"\n'
    + '    storage_custom_endpoint = "' + address + '/storage/v1/"\n  }\n}\n'
    + 'variable "value" { default = "one" }\nresource "terraform_data" "example" { input = var.value }\n'
    + 'output "value" { value = terraform_data.example.output }\n';
  writeFileSync(join(root, 'main.tf'), config); writeFileSync(join(native, 'main.tf'), config);
  const execute = promisify(execFile);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(GOOGLE_|GCLOUD_|GCP_|TF_WORKSPACE$|TF_DATA_DIR$|https?_proxy$|all_proxy$|no_proxy$)/iu.test(key)));
  Object.assign(env, { NO_PROXY: '127.0.0.1,localhost', CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1' });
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
  assert.equal(objects.has('states/default.tflock'), false);
});
