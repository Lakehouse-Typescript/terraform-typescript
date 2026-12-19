import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tables = require('tablestore');
const proto = require('tablestore/lib/protocol/tablestore_compiled_proto');
const objects = new Map();
const rows = new Map();
const hash = (bytes, algorithm = 'md5', encoding = 'hex') => createHash(algorithm).update(bytes).digest(encoding);
const sign = (text) => createHmac('sha1', 'test-secret').update(text).digest('base64');
const escapeXml = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const matches = (actual, expected) => {
  const a = Buffer.from(actual || ''), b = Buffer.from(expected || '');
  return a.length === b.length && timingSafeEqual(a, b);
};
const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const url = new URL(request.url, 'http://localhost');
  const send = (status, data = '', headers = {}) => {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    response.writeHead(status, { 'content-length': bytes.length, ...headers });
    response.end(request.method === 'HEAD' ? undefined : bytes);
  };
  const error = (status, code) => send(status, '<Error><Code>' + code + '</Code><Message>' + code
    + '</Message><RequestId>test</RequestId></Error>', { 'content-type': 'application/xml', 'x-ots-requestid': 'test', 'x-oss-request-id': 'test' });
  if (request.method === 'POST' && /^\/(DescribeTable|GetRow|PutRow|DeleteRow)$/u.test(url.pathname)) {
    const headers = Object.entries(request.headers).filter(([key]) => key.startsWith('x-ots-') && key !== 'x-ots-signature')
      .sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => key + ':' + value).join('\n');
    const signature = sign(url.pathname + '\n' + request.method + '\n\n' + headers + '\n');
    if (request.headers['x-ots-accesskeyid'] !== 'test-access' || !matches(request.headers['x-ots-signature'], signature)
      || request.headers['x-ots-contentmd5'] !== hash(body, 'md5', 'base64')) return error(403, 'SignatureDoesNotMatch');
    const action = url.pathname.slice(1);
    let input;
    try { input = proto.main.proto[action + 'Request'].decode(body); }
    catch { return error(400, 'InvalidParameter'); }
    if (action === 'DescribeTable') {
      const encoded = proto.main.proto.DescribeTableResponse.encode({
        tableMeta: { tableName: input.tableName, primaryKey: [{ name: 'LockID', type: 2 }] },
        reservedThroughputDetails: { capacityUnit: { read: 0, write: 0 }, lastIncreaseTime: 0 },
        tableOptions: { timeToLive: -1, maxVersions: 1 }, tableStatus: 1,
      }).finish();
      return send(200, Buffer.from(encoded), { 'content-type': 'application/x-protobuf', 'x-ots-requestid': 'test' });
    }
    const row = tables.decoder._parsePlainBufferRow(action === 'PutRow' ? input.row : input.primaryKey);
    const key = input.tableName + ':' + row.primaryKey[0]?.value;
    const existing = rows.get(key);
    if (action === 'GetRow') {
      const encoded = proto.main.proto.GetRowResponse.encode({
        consumed: { capacityUnit: { read: 1, write: 0 } },
        row: existing ? tables.PlainBufferBuilder.serializeForPutRow(existing.pk, existing.columns) : Buffer.alloc(0),
      }).finish();
      return send(200, Buffer.from(encoded), { 'content-type': 'application/x-protobuf', 'x-ots-requestid': 'test' });
    }
    const condition = input.condition;
    if ((condition.rowExistence === 2 && existing) || (condition.rowExistence === 1 && !existing)) {
      return error(400, 'OTSConditionCheckFail');
    }
    if (condition.columnCondition?.length) {
      const filter = proto.filter.proto.Filter.decode(condition.columnCondition);
      const comparison = proto.filter.proto.SingleColumnValueFilter.decode(filter.filter);
      const actual = existing?.columns.find((column) => Object.hasOwn(column, comparison.columnName))?.[comparison.columnName];
      const expected = tables.PlainBufferBuilder.serializeColumnValue(actual || '');
      if (!Buffer.from(comparison.columnValue).equals(expected)) return error(400, 'OTSConditionCheckFail');
    }
    if (action === 'PutRow') {
      rows.set(key, { pk: row.primaryKey.map(({ name, value }) => ({ [name]: value })),
        columns: row.attributes.map(({ columnName, columnValue }) => ({ [columnName]: columnValue })) });
    } else rows.delete(key);
    const encoded = proto.main.proto[action + 'Response'].encode({ consumed: { capacityUnit: { read: 0, write: 1 } } }).finish();
    return send(200, Buffer.from(encoded), { 'content-type': 'application/x-protobuf', 'x-ots-requestid': 'test' });
  }
  const hostBucket = /^([^.]+)\./u.exec(request.headers.host || '')?.[1];
  const parts = decodeURIComponent(url.pathname).split('/').slice(1);
  const bucket = parts[0] === 'statebucket' ? parts.shift() : hostBucket;
  const key = parts.join('/');
  if (bucket !== 'statebucket') return error(404, 'NoSuchBucket');
  const ossHeaders = Object.entries(request.headers).filter(([name]) => name.startsWith('x-oss-'))
    .sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => name + ':' + String(value).trim() + '\n').join('');
  const date = request.headers['x-oss-date'] || request.headers.date || '';
  const subresource = url.searchParams.has('objectMeta') ? '?objectMeta' : '';
  const canonical = [request.method, request.headers['content-md5'] || '', request.headers['content-type'] || '', date,
    ossHeaders + '/' + bucket + '/' + key + subresource].join('\n');
  if (!matches(request.headers.authorization, 'OSS test-access:' + sign(canonical))) {
    return error(403, 'SignatureDoesNotMatch');
  }
  if (request.method === 'GET' && !key) {
    const prefix = url.searchParams.get('prefix') || '';
    const marker = url.searchParams.get('marker') || '';
    const names = [...objects.keys()].filter((name) => name.startsWith(prefix) && name > marker).sort();
    const limit = Math.min(Number(url.searchParams.get('max-keys') || 1000), 1000);
    const selected = names.slice(0, limit);
    const contents = selected.map((name) => '<Contents><Key>' + escapeXml(name) + '</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified>'
      + '<ETag>"' + hash(objects.get(name)) + '"</ETag><Size>' + objects.get(name).length + '</Size><StorageClass>Standard</StorageClass>'
      + '<Type>Normal</Type><Owner><ID>test</ID><DisplayName>test</DisplayName></Owner></Contents>').join('');
    return send(200, '<ListBucketResult><Name>statebucket</Name><Prefix>' + escapeXml(prefix) + '</Prefix><Marker>' + escapeXml(marker)
      + '</Marker><MaxKeys>' + limit + '</MaxKeys><IsTruncated>' + (names.length > limit) + '</IsTruncated>'
      + (names.length > limit ? '<NextMarker>' + escapeXml(selected.at(-1)) + '</NextMarker>' : '') + contents + '</ListBucketResult>',
    { 'content-type': 'application/xml' });
  }
  if (request.method === 'PUT') {
    objects.set(key, body);
    return send(200, '', { etag: '"' + hash(body) + '"', 'x-oss-request-id': 'test' });
  }
  if (request.method === 'DELETE') { objects.delete(key); return send(204); }
  const value = objects.get(key);
  if (!value) return error(404, 'NoSuchKey');
  return send(200, value, { etag: '"' + hash(value) + '"', 'content-type': 'application/json', 'x-oss-request-id': 'test' });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
process.send?.({ port: server.address().port });
