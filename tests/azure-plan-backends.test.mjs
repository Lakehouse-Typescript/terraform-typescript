import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createProxy } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import forge from 'node-forge';
import { isTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

function certificate(host) {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } });
  const privateKey = forge.pki.privateKeyFromPem(pair.privateKey);
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(pair.publicKey);
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 3_600_000);
  cert.setSubject([{ name: 'commonName', value: host }]);
  cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([{ name: 'basicConstraints', cA: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, keyCertSign: true },
    { name: 'extKeyUsage', serverAuth: true }, { name: 'subjectAltName', altNames: [{ type: 2, value: host }] }]);
  cert.sign(privateKey, forge.md.sha256.create());
  return { key: pair.privateKey, cert: forge.pki.certificateToPem(cert) };
}

test('exchanges AzureRM backend plans with Terraform', { skip: !reference }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-azure-plans-'));
  const root = join(directory, 'current'), native = join(directory, 'reference');
  mkdirSync(root); mkdirSync(native);
  const host = 'stateaccount.blob.core.windows.net';
  const tls = certificate(host);
  const certPath = join(directory, 'ca.pem');
  writeFileSync(certPath, tls.cert);
  const blobs = new Map();
  const sockets = new Set();
  const track = (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };
  const server = createHttpsServer(tls, async (request, response) => {
    const url = new URL(request.url, 'https://' + host);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const fail = (status, code) => response.writeHead(status, {
      'content-type': 'application/xml', 'x-ms-error-code': code,
    }).end('<Error><Code>' + code + '</Code><Message>' + code + '</Message></Error>');
    if (!request.headers.authorization?.startsWith('SharedKey stateaccount:')) return fail(403, 'AuthenticationFailed');
    const path = decodeURIComponent(url.pathname);
    if (!path.startsWith('/statecontainer')) return fail(404, 'ContainerNotFound');
    if (url.searchParams.get('comp') === 'list') {
      const prefix = url.searchParams.get('prefix') || '';
      const items = [...blobs].filter(([name]) => name.startsWith(prefix)).map(([name, blob]) =>
        '<Blob><Name>' + name.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
        + '</Name><Properties><Content-Length>' + blob.body.length + '</Content-Length>'
        + '<BlobType>BlockBlob</BlobType><LeaseStatus>' + (blob.lease ? 'locked' : 'unlocked')
        + '</LeaseStatus></Properties></Blob>').join('');
      return response.writeHead(200, { 'content-type': 'application/xml' }).end(
        '<?xml version="1.0" encoding="utf-8"?><EnumerationResults ServiceEndpoint="https://' + host
        + '/" ContainerName="statecontainer"><Prefix>' + prefix + '</Prefix><Blobs>' + items
        + '</Blobs><NextMarker /></EnumerationResults>');
    }
    const name = path.slice('/statecontainer/'.length);
    let blob = blobs.get(name);
    const properties = (value) => ({
      'content-type': 'application/json', 'content-length': value.body.length,
      etag: '"fixture"', 'last-modified': 'Thu, 01 Jan 2026 00:00:00 GMT',
      'x-ms-blob-type': 'BlockBlob', 'x-ms-lease-status': value.lease ? 'locked' : 'unlocked',
      'x-ms-lease-state': value.lease ? 'leased' : 'available', ...value.metadata,
    });
    const comp = url.searchParams.get('comp');
    if (comp === 'lease' && request.method === 'PUT') {
      if (!blob) return fail(404, 'BlobNotFound');
      const action = request.headers['x-ms-lease-action'];
      if (action === 'acquire') {
        if (blob.lease) return fail(409, 'LeaseAlreadyPresent');
        blob.lease = request.headers['x-ms-proposed-lease-id'] || randomUUID();
        return response.writeHead(201, { 'x-ms-lease-id': blob.lease }).end();
      }
      if (action === 'release') {
        if (blob.lease !== request.headers['x-ms-lease-id']) return fail(412, 'LeaseIdMismatchWithBlobOperation');
        delete blob.lease;
        return response.writeHead(200).end();
      }
      return fail(400, 'InvalidHeaderValue');
    }
    if (blob?.lease && request.headers['x-ms-lease-id'] && blob.lease !== request.headers['x-ms-lease-id']) {
      return fail(412, 'LeaseIdMismatchWithBlobOperation');
    }
    const metadata = Object.fromEntries(Object.entries(request.headers).filter(([key]) => key.startsWith('x-ms-meta-')));
    if (request.method === 'PUT') {
      if (blob?.lease && !request.headers['x-ms-lease-id']) return fail(412, 'LeaseIdMissing');
      if (request.headers['if-none-match'] === '*' && blob) return fail(412, 'ConditionNotMet');
      if (comp === 'metadata') {
        if (!blob) return fail(404, 'BlobNotFound');
        blob.metadata = metadata;
        return response.writeHead(200, { etag: '"fixture"' }).end();
      }
      if (comp) return fail(400, 'InvalidQueryParameterValue');
      blob = { body, metadata, ...(blob?.lease ? { lease: blob.lease } : {}) };
      blobs.set(name, blob);
      return response.writeHead(201, { etag: '"fixture"' }).end();
    }
    if (!blob) return fail(404, 'BlobNotFound');
    if (request.method === 'HEAD') return response.writeHead(200, properties(blob)).end();
    if (request.method === 'GET') {
      const range = request.headers['x-ms-range'] || request.headers.range;
      const match = typeof range === 'string' && range.match(/^bytes=(\d+)-(\d*)$/u);
      if (match && blob.body.length) {
        const start = Number(match[1]), end = Math.min(Number(match[2] || blob.body.length - 1), blob.body.length - 1);
        if (start > end) return fail(416, 'InvalidRange');
        return response.writeHead(206, { ...properties(blob), 'content-length': end - start + 1,
          'content-range': `bytes ${start}-${end}/${blob.body.length}` }).end(blob.body.subarray(start, end + 1));
      }
      return response.writeHead(200, properties(blob)).end(blob.body);
    }
    if (request.method === 'DELETE') { blobs.delete(name); return response.writeHead(202).end(); }
    return fail(405, 'MethodNotAllowed');
  });
  server.on('connection', track);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const proxy = createProxy();
  proxy.on('connection', track);
  proxy.on('connect', (request, client, head) => {
    if (request.url !== host + ':443') { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const upstream = connect(server.address().port, '127.0.0.1');
    track(upstream);
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([new Promise((resolve) => server.close(resolve)), new Promise((resolve) => proxy.close(resolve))]);
    rmSync(directory, { recursive: true, force: true });
  });
  const config = 'terraform {\n  backend "azurerm" {\n    storage_account_name = "stateaccount"\n'
    + '    container_name = "statecontainer"\n    key = "state"\n'
    + '    access_key = "' + Buffer.from('fixture-key').toString('base64') + '"\n  }\n}\n'
    + 'variable "value" { default = "one" }\nresource "terraform_data" "example" { input = var.value }\n'
    + 'output "value" { value = terraform_data.example.output }\n';
  writeFileSync(join(root, 'main.tf'), config); writeFileSync(join(native, 'main.tf'), config);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(ARM_|AZURE_|TF_WORKSPACE$|TF_DATA_DIR$|https?_proxy$|all_proxy$|no_proxy$)/iu.test(key)));
  const proxyUrl = 'http://127.0.0.1:' + proxy.address().port;
  Object.assign(env, { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, NO_PROXY: '127.0.0.1,localhost',
    NODE_EXTRA_CA_CERTS: certPath, SSL_CERT_FILE: certPath, CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1' });
  const execute = promisify(execFile);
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
  assert.equal(blobs.get('state')?.lease, undefined);
  assert.equal(blobs.get('state')?.metadata['x-ms-meta-terraformlockid'], undefined);
});
