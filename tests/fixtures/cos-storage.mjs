import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as httpServer, request as httpRequest } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { connect } from 'node:net';

const objects = new Map();
const tags = new Set();
if (process.env.COS_TEST_PRECREATE_LOCK_TAG) {
  tags.add('tencentcloud-terraform-lock:' + process.env.COS_TEST_PRECREATE_LOCK_TAG);
}
const secret = 'test-secret';
const digest = (value, algorithm = 'sha256', encoding = 'hex') => createHash(algorithm).update(value).digest(encoding);
const hmac = (key, value, algorithm = 'sha256', encoding = 'hex') => createHmac(algorithm, key).update(value).digest(encoding);
const equal = (a, b) => {
  const left = Buffer.from(a || ''), right = Buffer.from(b || '');
  return left.length === right.length && timingSafeEqual(left, right);
};
const encode = (value) => encodeURIComponent(String(value)).replace(/[!'()*]/gu, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
const xml = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
function crc64(bytes) {
  const mask = 0xffffffffffffffffn, polynomial = 0xc96c5795d7870f42n;
  let crc = mask;
  for (const byte of bytes) {
    crc ^= BigInt(byte);
    for (let bit = 0; bit < 8; bit++) crc = (crc >> 1n) ^ ((crc & 1n) ? polynomial : 0n);
  }
  return (crc ^ mask).toString();
}
function verifyCos(request, url) {
  const auth = new URLSearchParams(request.headers.authorization || '');
  if (!['test-access', 'assumed-access'].includes(auth.get('q-ak')) || auth.get('q-sign-algorithm') !== 'sha1') return false;
  const fields = (names, values) => names ? names.split(';').map((name) => encode(name).toLowerCase() + '=' + encode(values(name) || '')).join('&') : '';
  const params = fields(auth.get('q-url-param-list'), (name) => {
    for (const [key, value] of url.searchParams) if (encode(key).toLowerCase() === name) return value;
    return '';
  });
  const headers = fields(auth.get('q-header-list'), (name) => request.headers[name]);
  const canonical = [request.method.toLowerCase(), decodeURIComponent(url.pathname), params, headers, ''].join('\n');
  const credentialSecret = auth.get('q-ak') === 'assumed-access' ? 'assumed-secret' : secret;
  const key = hmac(credentialSecret, auth.get('q-key-time') || '', 'sha1');
  const signature = hmac(key, ['sha1', auth.get('q-sign-time'), digest(canonical, 'sha1'), ''].join('\n'), 'sha1');
  return equal(auth.get('q-signature'), signature);
}
function verifyTc(request, body) {
  const auth = request.headers.authorization || '';
  const match = /^TC3-HMAC-SHA256 Credential=test-access\/([^/]+)\/([^/]+)\/tc3_request, SignedHeaders=([^,]+), Signature=([a-f0-9]+)$/u.exec(auth);
  if (!match) return false;
  const [, date, service, signed, signature] = match;
  const headers = signed.split(';').map((key) => key + ':' + String(request.headers[key] || '').trim().toLowerCase() + '\n').join('');
  const canonical = [request.method, '/', '', headers, signed, digest(body)].join('\n');
  const stringToSign = ['TC3-HMAC-SHA256', request.headers['x-tc-timestamp'], date + '/' + service + '/tc3_request', digest(canonical)].join('\n');
  const dateKey = hmac('TC3' + secret, date, 'sha256', 'buffer');
  const serviceKey = hmac(dateKey, service, 'sha256', 'buffer');
  const signingKey = hmac(serviceKey, 'tc3_request', 'sha256', 'buffer');
  return equal(signature, hmac(signingKey, stringToSign));
}
async function handle(request, response) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const url = new URL(request.url, 'http://localhost');
  const send = (status, data = '', headers = {}) => {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    response.writeHead(status, { 'content-length': bytes.length, ...headers });
    response.end(request.method === 'HEAD' ? undefined : bytes);
  };
  const error = (status, code) => send(status, '<Error><Code>' + code + '</Code><Message>' + code + '</Message></Error>', { 'content-type': 'application/xml' });
  const tc = request.headers['x-tc-action'];
  if (tc) {
    const json = (result) => send(200, JSON.stringify({ Response: { ...result, RequestId: 'test' } }), { 'content-type': 'application/json' });
    const failure = (Code) => json({ Error: { Code, Message: Code } });
    if (!verifyTc(request, body)) return failure('AuthFailure.SignatureFailure');
    const input = JSON.parse(body.toString('utf8'));
    const key = input.TagKey + ':' + input.TagValue;
    if (tc === 'CreateTag') {
      if (process.env.COS_TEST_FAIL_CREATE_TAG === '1') return failure('AccessDenied');
      if (tags.has(key)) return failure('ResourceInUse.TagDuplicate');
      tags.add(key); return json({});
    }
    if (tc === 'DeleteTag') {
      if (process.env.COS_TEST_FAIL_DELETE_TAG === '1') return failure('AccessDenied');
      if (!tags.delete(key)) return failure('ResourceNotFound.TagNonExist');
      return json({});
    }
    if (tc === 'AssumeRole') {
      if (process.env.COS_TEST_STS_INCOMPLETE === '1') {
        return json({ Credentials: { TmpSecretId: 'assumed-access', TmpSecretKey: 'assumed-secret' }, ExpiredTime: 2082758400 });
      }
      return json({ Credentials: { TmpSecretId: 'assumed-access', TmpSecretKey: 'assumed-secret', Token: 'assumed-token' },
        ExpiredTime: process.env.COS_TEST_STS_EXPIRED === '1' ? 1 : 2082758400 });
    }
    return failure('InvalidAction');
  }
  if (!verifyCos(request, url)) return error(403, 'SignatureDoesNotMatch');
  const key = decodeURIComponent(url.pathname).slice(1);
  if (request.method === 'GET' && !key) {
    const prefix = url.searchParams.get('prefix') || '', marker = url.searchParams.get('marker') || '';
    const names = [...objects.keys()].filter((name) => name.startsWith(prefix) && name > marker).sort();
    const limit = Math.min(Number(url.searchParams.get('max-keys') || 1000), 2);
    const selected = names.slice(0, limit);
    const stuck = prefix === 'stuck';
    const repeat = prefix === 'repeat' && Boolean(marker);
    const truncated = stuck || repeat || names.length > limit;
    const nextMarker = repeat ? marker : selected.at(-1);
    const contents = selected.map((name) => '<Contents><Key>' + xml(name) + '</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified>'
      + '<ETag>"' + digest(objects.get(name), 'md5') + '"</ETag><Size>' + objects.get(name).length + '</Size><StorageClass>STANDARD</StorageClass></Contents>').join('');
    return send(200, '<ListBucketResult><Name>statebucket-123</Name><Prefix>' + xml(prefix) + '</Prefix><Marker>' + xml(marker)
      + '</Marker><MaxKeys>' + limit + '</MaxKeys><IsTruncated>' + truncated + '</IsTruncated>'
      + (truncated && nextMarker && prefix !== 'fallback' ? '<NextMarker>' + xml(nextMarker) + '</NextMarker>' : '') + contents + '</ListBucketResult>',
    { 'content-type': 'application/xml' });
  }
  if (request.method === 'PUT') {
    if (request.headers['x-cos-meta-md5'] !== digest(body, 'md5')) return error(400, 'BadDigest');
    objects.set(key, body);
    return send(200, '', { etag: '"' + digest(body, 'md5') + '"', 'x-cos-hash-crc64ecma': crc64(body) });
  }
  if (request.method === 'DELETE') { objects.delete(key); return send(204); }
  const value = objects.get(key);
  if (!value && key.endsWith('coverage-access-denied')) return error(403, 'AccessDenied');
  if (!value) return error(404, 'NoSuchKey');
  const metadata = key.endsWith('coverage-missing-checksum') ? {} : {
    'x-cos-meta-md5': key.endsWith('coverage-malformed-checksum') ? 'not-an-md5'
      : key.endsWith('coverage-mismatched-checksum') ? '0'.repeat(32) : digest(value, 'md5'),
  };
  return send(200, value, { ...metadata, 'x-cos-hash-crc64ecma': crc64(value), etag: '"' + digest(value, 'md5') + '"' });
}
const plain = httpServer((req, res) => { handle(req, res).catch(() => { res.writeHead(500); res.end(); }); });
const secure = httpsServer({ key: readFileSync(process.env.COS_TEST_TLS_KEY), cert: readFileSync(process.env.COS_TEST_TLS_CERT) },
  (req, res) => { handle(req, res).catch(() => { res.writeHead(500); res.end(); }); });
await new Promise((resolve) => plain.listen(0, '127.0.0.1', resolve));
await new Promise((resolve) => secure.listen(0, '127.0.0.1', resolve));
const proxy = httpServer((request, response) => {
  let url;
  try { url = new URL(request.url); } catch { response.writeHead(400); response.end(); return; }
  if (url.hostname !== 'statebucket-123.cos-internal.ap-test.tencentcos.cn') { response.writeHead(403); response.end(); return; }
  const upstream = httpRequest({ hostname: '127.0.0.1', port: plain.address().port, method: request.method,
    path: url.pathname + url.search, headers: request.headers }, (result) => {
    response.writeHead(result.statusCode, result.headers); result.pipe(response);
  });
  upstream.on('error', () => { response.writeHead(502); response.end(); });
  request.pipe(upstream);
});
proxy.on('connect', (request, socket, head) => {
  if (!['tag.example.test:443', 'sts.example.test:443', 'cos-custom.example.test:443',
    'statebucket-123.cos-custom.example.test:443',
    'statebucket-123.cos.ap-test.myqcloud.com:443', 'statebucket-123.cos.accelerate.myqcloud.com:443',
    'statebucket-123.cos-internal.ap-test.tencentcos.cn:443'].includes(request.url)) {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return;
  }
  const upstream = connect(secure.address().port, '127.0.0.1', () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on('error', () => socket.destroy()); socket.on('error', () => upstream.destroy());
});
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
process.send?.({ proxyPort: proxy.address().port });
