import { createHash, createVerify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect } from 'node:net';

const objects = new Map();
const publicKey = readFileSync(process.env.OCI_TEST_PUBLIC_KEY);
const server = createHttpsServer({
  key: readFileSync(process.env.OCI_TEST_TLS_KEY),
  cert: readFileSync(process.env.OCI_TEST_TLS_CERT),
}, async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const send = (status, value, headers = {}) => {
    const data = value === undefined ? Buffer.alloc(0) : Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
    response.writeHead(status, { 'content-type': 'application/json', ...headers });
    response.end(request.method === 'HEAD' ? undefined : data);
  };
  const authorization = request.headers.authorization || '';
  const signed = /headers="([^"]+)"/u.exec(authorization)?.[1];
  const signature = /signature="([^"]+)"/u.exec(authorization)?.[1];
  if (!signed || !signature) return send(401, { code: 'NotAuthenticated', message: 'Signature required.' });
  const lines = signed.split(' ').map((name) => {
    const value = name === '(request-target)' ? `${request.method.toLowerCase()} ${request.url}` : request.headers[name];
    return `${name}: ${value}`;
  }).join('\n');
  if (!createVerify('RSA-SHA256').update(lines).verify(publicKey, signature, 'base64')) {
    return send(401, { code: 'NotAuthenticated', message: 'Signature did not match.' });
  }
  const sha = request.headers['x-content-sha256'];
  if (sha && sha !== createHash('sha256').update(body).digest('base64')) {
    return send(400, { code: 'InvalidContent', message: 'Content checksum did not match.' });
  }
  const url = new URL(request.url, 'https://localhost');
  const match = /^\/n\/([^/]+)\/b\/([^/]+)\/(o(?:\/(.+))?|objectversions)$/u.exec(url.pathname);
  if (!match) return send(404, { code: 'NotFound', message: 'Unknown endpoint.' });
  const namespace = decodeURIComponent(match[1]);
  const bucket = decodeURIComponent(match[2]);
  const scope = namespace + '/' + bucket + '/';
  const prefix = url.searchParams.get('prefix') || '';
  if (match[3] === 'o' && !match[4]) {
    const names = [...objects.keys()].filter((key) => key.startsWith(scope + prefix))
      .map((key) => key.slice(scope.length)).sort();
    const start = url.searchParams.get('start');
    const filtered = start ? names.filter((name) => name >= start) : names;
    return send(200, { objects: filtered.map((name) => ({ name })) });
  }
  if (match[3] === 'objectversions') {
    const items = [];
    for (const [key, versions] of objects) {
      if (!key.startsWith(scope + prefix)) continue;
      for (const version of versions) items.push({ name: key.slice(scope.length), versionId: version.id, isDeleteMarker: false });
    }
    return send(200, { items });
  }
  const name = decodeURIComponent(match[4]);
  const key = scope + name;
  const versions = objects.get(key) || [];
  const current = versions.at(-1);
  const ifMatch = request.headers['if-match'];
  if (ifMatch && ifMatch !== current?.etag) return send(412, { code: 'NoEtagMatch', message: 'Entity tag changed.' });
  if (request.method === 'PUT') {
    if (request.headers['if-none-match'] === '*' && current) return send(412, { code: 'ObjectAlreadyExists', message: 'Object exists.' });
    const id = String((current ? Number(current.id) : 0) + 1);
    const etag = '"' + createHash('sha256').update(body).digest('hex') + '"';
    versions.push({ id, body, etag });
    objects.set(key, versions);
    return send(200, undefined, { etag });
  }
  if (!current) return send(404, { code: 'ObjectNotFound', message: 'Object not found.' });
  if (request.method === 'GET' || request.method === 'HEAD') {
    return send(200, current.body, { etag: current.etag, 'content-length': current.body.length,
      'content-md5': createHash('md5').update(current.body).digest('base64') });
  }
  if (request.method === 'DELETE') {
    const id = url.searchParams.get('versionId');
    if (id) {
      const index = versions.findIndex((version) => version.id === id);
      if (index >= 0) versions.splice(index, 1);
      if (!versions.length) objects.delete(key);
    } else objects.delete(key);
    return send(204);
  }
  return send(405, { code: 'MethodNotAllowed', message: 'Method not supported.' });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const proxy = createHttpServer();
proxy.on('connect', (request, socket, head) => {
  if (request.url !== 'objectstorage.us-phoenix-1.example.test:443') {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  const upstream = connect(port, '127.0.0.1', () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
process.send?.({ port, proxyPort: proxy.address().port });
