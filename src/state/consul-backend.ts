import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { TERRAFORM_CORE_VERSION } from '../version.js';
import { emptyStateSource } from './statefile.js';

interface ConsulSettings {
  readonly address: URL;
  readonly socketPath?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly tls: Pick<RequestOptions, 'ca' | 'cert' | 'key' | 'servername' | 'rejectUnauthorized'>;
  readonly query: Readonly<Record<string, string>>;
  readonly path: string;
  readonly gzip: boolean;
  readonly locking: boolean;
}

interface ConsulLock {
  readonly id: string;
  readonly timer: NodeJS.Timeout;
  renewal?: Promise<void>;
  lost?: boolean;
}

export interface ConsulStateLocation {
  readonly settings: ConsulSettings;
  readonly path: string;
  readonly displayName: string;
  modifyIndex?: number;
  lock?: ConsulLock;
}

interface ConsulPair {
  readonly Key: string;
  readonly Value: string | null;
  readonly ModifyIndex: number;
  readonly Flags: number;
  readonly Session?: string;
}

interface Manifest {
  readonly hash: string;
  readonly chunks: readonly string[];
}

const CHUNK_SIZE = 524288;
const LOCK_FLAG = 0x2ddccbc058a50c18n.toString();

export function createConsulStateLocation(values: Readonly<Record<string, unknown>>, workspace: string): ConsulStateLocation {
  const string = (name: string, fallback = ''): string => {
    const value = values[name];
    if (value !== undefined && value !== null && typeof value !== 'string') throw new Error(`Invalid Consul ${name} setting.`);
    return (value as string | undefined) || fallback;
  };
  const boolean = (name: string, fallback: boolean): boolean => {
    const value = values[name] ?? fallback;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      if (['1', 't', 'T', 'true', 'TRUE', 'True'].includes(value)) return true;
      if (['0', 'f', 'F', 'false', 'FALSE', 'False'].includes(value)) return false;
    }
    throw new Error(`Invalid Consul ${name} setting.`);
  };
  const path = string('path');
  if (!path) throw new Error('The Consul backend requires a path.');
  if (path.startsWith('/')) throw new Error('The Consul state path must not begin with a slash.');
  const configuredAddress = string('address', process.env.CONSUL_HTTP_ADDR || 'localhost:8500');
  const environmentTls = process.env.CONSUL_HTTP_SSL;
  const useTls = environmentTls !== undefined && environmentTls !== ''
    && !['0', 'f', 'F', 'false', 'FALSE', 'False'].includes(environmentTls);
  const scheme = string('scheme', useTls ? 'https' : 'http');
  const unix = configuredAddress.startsWith('unix://') ? configuredAddress.slice('unix://'.length) : undefined;
  let address: URL;
  try {
    const raw = unix ? 'http://localhost' : configuredAddress.includes('://')
      ? configuredAddress : `${scheme}://${configuredAddress}`;
    address = new URL(raw);
    if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password
      || address.search || address.hash) throw new Error();
    if (scheme === 'https') address.protocol = 'https:';
    else if (scheme !== 'http') throw new Error();
  } catch {
    throw new Error('The Consul address or scheme is invalid.');
  }
  const tokenFile = process.env.CONSUL_HTTP_TOKEN_FILE;
  const token = string('access_token') || (tokenFile ? readFileSync(tokenFile, 'utf8').trim() : '')
    || process.env.CONSUL_HTTP_TOKEN || '';
  const auth = string('http_auth', process.env.CONSUL_HTTP_AUTH || '');
  const caFile = string('ca_file', process.env.CONSUL_CACERT || '');
  const caPath = process.env.CONSUL_CAPATH;
  const certFile = string('cert_file', process.env.CONSUL_CLIENT_CERT || '');
  const keyFile = string('key_file', process.env.CONSUL_CLIENT_KEY || '');
  if (!!certFile !== !!keyFile) throw new Error('The Consul backend requires both cert_file and key_file for client TLS.');
  const authorities = [
    ...(caFile ? [readFileSync(caFile)] : []),
    ...(caPath ? readdirSync(caPath, { withFileTypes: true }).filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(caPath, entry.name))) : []),
  ];
  const verify = !['0', 'f', 'F', 'false', 'FALSE', 'False'].includes(process.env.CONSUL_HTTP_SSL_VERIFY || '');
  const settings: ConsulSettings = {
    address, ...(unix ? { socketPath: unix } : {}),
    headers: {
      ...(token ? { 'X-Consul-Token': token } : {}),
      ...(auth ? { Authorization: `Basic ${Buffer.from(auth.includes(':') ? auth : auth + ':').toString('base64')}` } : {}),
    },
    tls: {
      rejectUnauthorized: verify,
      ...(authorities.length ? { ca: authorities } : {}),
      ...(certFile ? { cert: readFileSync(certFile), key: readFileSync(keyFile) } : {}),
      ...(process.env.CONSUL_TLS_SERVER_NAME ? { servername: process.env.CONSUL_TLS_SERVER_NAME } : {}),
    },
    query: {
      ...(string('datacenter') ? { dc: string('datacenter') } : {}),
      ...(process.env.CONSUL_NAMESPACE ? { ns: process.env.CONSUL_NAMESPACE } : {}),
      ...(process.env.CONSUL_PARTITION ? { partition: process.env.CONSUL_PARTITION } : {}),
    },
    path, gzip: boolean('gzip', false), locking: boolean('lock', true),
  };
  return consulStateLocationForWorkspace({ settings, path, displayName: '' }, workspace);
}

export function consulStateLocationForWorkspace(location: ConsulStateLocation, workspace: string): ConsulStateLocation {
  const path = location.settings.path + (workspace === 'default' ? '' : `-env:${workspace}`);
  const address = location.settings.address;
  const host = location.settings.socketPath ? `unix:${encodeURIComponent(location.settings.socketPath)}` : address.host;
  const prefix = address.pathname.replace(/\/$/u, '');
  const query = new URLSearchParams(location.settings.query).toString();
  return { settings: location.settings, path, displayName: `consul://${host}${prefix}/${path}${query ? '?' + query : ''}` };
}

export async function readConsulState(location: ConsulStateLocation): Promise<string | undefined> {
  const pair = await getPair(location, location.path);
  location.modifyIndex = pair?.ModifyIndex ?? 0;
  if (!pair) return undefined;
  const manifest = parseManifest(pair, location.path);
  let payload: Buffer;
  if (manifest) {
    const chunks: Buffer[] = [];
    for (const key of manifest.chunks) {
      const chunk = await getPair(location, key);
      if (!chunk) throw new Error(`A Consul state chunk is missing at ${key}.`);
      chunks.push(Buffer.from(chunk.Value ?? '', 'base64'));
    }
    payload = Buffer.concat(chunks);
  } else payload = Buffer.from(pair.Value ?? '', 'base64');
  if (payload[0] === 0x1f) payload = gunzipSync(payload);
  if (manifest && md5(payload) !== manifest.hash) throw new Error('The Consul state checksum does not match.');
  return payload.toString('utf8');
}

export async function writeConsulState(location: ConsulStateLocation, source: string): Promise<void> {
  if (location.lock) {
    const lock = await getPair(location, lockPath(location));
    if (location.lock.lost || lock?.Session !== location.lock.id) throw new Error('The Consul state lock was lost.');
  }
  const previous = await getPair(location, location.path);
  const index = location.modifyIndex ?? previous?.ModifyIndex ?? 0;
  if (index !== (previous?.ModifyIndex ?? 0)) throw new Error('The Consul state changed during this operation.');
  const oldManifest = previous ? parseManifest(previous, location.path) : undefined;
  const raw = Buffer.from(source);
  const payload = location.settings.gzip ? gzipSync(raw) : raw;
  let nextManifest: Manifest | undefined;
  let stored = false;
  if (payload.length <= CHUNK_SIZE) {
    try {
      await compareAndSet(location, payload, index);
      stored = true;
    } catch (error) {
      if (!isSizeError(error)) throw error;
    }
  }
  if (!stored) {
    const hash = md5(raw);
    const chunks: string[] = [];
    for (let offset = 0; offset < payload.length; offset += CHUNK_SIZE) {
      const key = `${location.path.replace(/\/+$/u, '')}/tfstate.${hash}/${chunks.length}`;
      await putKey(location, key, payload.subarray(offset, offset + CHUNK_SIZE));
      chunks.push(key);
    }
    nextManifest = { hash, chunks };
    await compareAndSet(location, Buffer.from(JSON.stringify({ 'current-hash': hash, chunks })), index);
  }
  if (oldManifest && oldManifest.hash !== nextManifest?.hash) {
    for (const key of oldManifest.chunks) await deleteKey(location, key).catch(() => undefined);
  }
}

export async function listConsulWorkspaces(location: ConsulStateLocation): Promise<readonly string[]> {
  const prefix = location.settings.path + '-env:';
  const response = await request(location, 'GET', kvPath(prefix), { keys: '', separator: '/' });
  if (response.status === 404) return ['default'];
  expectStatus(response, [200]);
  const keys: unknown = JSON.parse(response.body.toString('utf8'));
  if (!Array.isArray(keys)) throw new Error('Invalid Consul workspace list.');
  const names = keys.filter((key): key is string => typeof key === 'string' && key.startsWith(prefix))
    .map((key) => key.slice(prefix.length)).filter((name) => name && !name.includes('/'));
  return ['default', ...new Set(names.sort())];
}

export async function deleteConsulState(location: ConsulStateLocation): Promise<void> {
  const pair = await getPair(location, location.path);
  const manifest = pair ? parseManifest(pair, location.path) : undefined;
  await deleteKey(location, location.path);
  if (manifest) for (const key of manifest.chunks) await deleteKey(location, key);
}

export async function initializeConsulState(location: ConsulStateLocation, workspace: string): Promise<void> {
  if (workspace === 'default') {
    await readConsulState(location);
    return;
  }
  const release = await acquireConsulStateLock(location, 'init');
  try {
    if (await readConsulState(location) === undefined) await writeConsulState(location, emptyStateSource(randomUUID()));
  } finally {
    await release();
  }
}

export async function acquireConsulStateLock(
  location: ConsulStateLocation,
  operation: string,
  timeoutMs = 0,
): Promise<() => Promise<void>> {
  if (!location.settings.locking) return async () => undefined;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('State lock timeout must be a non-negative duration.');
  if (location.lock) throw new Error('Consul state is already locked by this operation.');
  const started = Date.now();
  while (true) {
    const created = await request(location, 'PUT', '/v1/session/create', {}, Buffer.from(JSON.stringify({
      Name: 'Terraform state lock', TTL: '15s', LockDelay: 5_000_000_000,
    })), 'application/json');
    expectStatus(created, [200]);
    const session: unknown = JSON.parse(created.body.toString('utf8'));
    const id = isRecord(session) && typeof session.ID === 'string' ? session.ID : '';
    if (!id) throw new Error('Consul did not return a lock session.');
    let acquired = false;
    try {
      const existing = await getPair(location, lockPath(location));
      if (existing && existing.Flags !== Number(LOCK_FLAG)) throw new Error('The Consul lock key has conflicting flags.');
      if (!existing?.Session) {
        const response = await request(location, 'PUT', kvPath(lockPath(location)), { acquire: id, flags: LOCK_FLAG }, Buffer.alloc(0));
        expectStatus(response, [200]);
        acquired = response.body.toString('utf8').trim() === 'true';
      }
      if (acquired) {
        const info = {
          ID: id, Operation: operation, Info: `consul session: ${id}`,
          Who: `${process.env.USER || process.env.USERNAME || 'terraform'}@${hostname()}`,
          Version: TERRAFORM_CORE_VERSION, Created: new Date().toISOString(), Path: location.path, Line: 0,
        };
        await putKey(location, lockInfoPath(location), Buffer.from(JSON.stringify(info)));
      }
    } catch (error) {
      await destroySession(location, id).catch(() => undefined);
      throw error;
    }
    if (!acquired) {
      await destroySession(location, id);
      const remaining = timeoutMs - (Date.now() - started);
      if (remaining <= 0) throw new Error(`Consul state is locked at ${location.displayName}.`);
      await delay(Math.min(1000, remaining));
      continue;
    }
    let lastRenewed = Date.now();
    const timer = setInterval(() => {
      const lock = location.lock;
      if (!lock || lock.renewal) return;
      lock.renewal = (async () => {
        try {
          const response = await request(location, 'PUT', `/v1/session/renew/${encodeURIComponent(id)}`);
          if (response.status !== 200) throw new Error('Consul lock session expired.');
          lastRenewed = Date.now();
        } catch {
          if (Date.now() - lastRenewed >= 15_000) lock.lost = true;
        } finally {
          delete lock.renewal;
        }
      })();
    }, 7000);
    timer.unref();
    const lock: ConsulLock = { id, timer };
    location.lock = lock;
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      clearInterval(timer);
      if (lock.renewal) await lock.renewal;
      try {
        const current = await getPair(location, lockPath(location));
        if (current?.Session !== id) throw new Error('The Consul state lock was lost.');
        await deleteLockInfo(location, id);
        const response = await request(location, 'PUT', kvPath(lockPath(location)), { release: id, flags: LOCK_FLAG }, Buffer.alloc(0));
        expectStatus(response, [200]);
        if (response.body.toString('utf8').trim() !== 'true') throw new Error('The Consul state lock was lost.');
        await deleteUnusedLock(location);
      } finally {
        delete location.lock;
        await destroySession(location, id);
      }
    };
  }
}

export async function forceUnlockConsulState(location: ConsulStateLocation, id: string): Promise<void> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(id)) {
    throw new Error('Invalid Consul lock ID.');
  }
  const current = await getPair(location, lockPath(location));
  if (current?.Session !== id) throw new Error('The Consul lock ID does not match the current lock.');
  await destroySession(location, id);
  await deleteLockInfo(location, id);
  await deleteUnusedLock(location);
}

async function deleteUnusedLock(location: ConsulStateLocation): Promise<void> {
  const pair = await getPair(location, lockPath(location));
  if (!pair || pair.Session || pair.Flags !== Number(LOCK_FLAG)) return;
  const response = await request(location, 'DELETE', kvPath(lockPath(location)), { cas: String(pair.ModifyIndex) });
  expectStatus(response, [200, 404]);
}

async function deleteLockInfo(location: ConsulStateLocation, id: string): Promise<void> {
  const pair = await getPair(location, lockInfoPath(location));
  if (!pair) return;
  let info: unknown;
  try { info = JSON.parse(Buffer.from(pair.Value ?? '', 'base64').toString('utf8')); } catch { return; }
  if (!isRecord(info) || info.ID !== id) return;
  const response = await request(location, 'PUT', '/v1/txn', {}, Buffer.from(JSON.stringify([{
    KV: { Verb: 'delete-cas', Key: lockInfoPath(location), Index: pair.ModifyIndex },
  }])), 'application/json');
  if (response.status !== 409) expectStatus(response, [200]);
}

async function destroySession(location: ConsulStateLocation, id: string): Promise<void> {
  const response = await request(location, 'PUT', `/v1/session/destroy/${encodeURIComponent(id)}`);
  if (response.status !== 404) expectStatus(response, [200]);
}

async function compareAndSet(location: ConsulStateLocation, value: Buffer, index: number): Promise<void> {
  const response = await request(location, 'PUT', '/v1/txn', {}, Buffer.from(JSON.stringify([{
    KV: { Verb: 'cas', Key: location.path, Value: value.toString('base64'), Index: index },
  }])), 'application/json');
  expectStatus(response, [200]);
  const result: unknown = JSON.parse(response.body.toString('utf8'));
  const first = isRecord(result) && Array.isArray(result.Results) ? result.Results[0] : undefined;
  const pair = isRecord(first) && isRecord(first.KV) ? first.KV : undefined;
  if (!pair || typeof pair.ModifyIndex !== 'number') throw new Error('Consul returned an invalid state transaction.');
  location.modifyIndex = pair.ModifyIndex;
}

async function getPair(location: ConsulStateLocation, key: string): Promise<ConsulPair | undefined> {
  const response = await request(location, 'GET', kvPath(key));
  if (response.status === 404) return undefined;
  expectStatus(response, [200]);
  const data: unknown = JSON.parse(response.body.toString('utf8'));
  const pair = Array.isArray(data) ? data[0] : undefined;
  if (!isRecord(pair) || typeof pair.Key !== 'string' || typeof pair.ModifyIndex !== 'number'
    || (pair.Value !== null && typeof pair.Value !== 'string')) throw new Error('Consul returned an invalid state entry.');
  return {
    Key: pair.Key, Value: pair.Value, ModifyIndex: pair.ModifyIndex, Flags: typeof pair.Flags === 'number' ? pair.Flags : 0,
    ...(typeof pair.Session === 'string' && pair.Session ? { Session: pair.Session } : {}),
  };
}

async function putKey(location: ConsulStateLocation, key: string, value: Buffer): Promise<void> {
  const response = await request(location, 'PUT', kvPath(key), {}, value);
  expectStatus(response, [200]);
  if (response.body.toString('utf8').trim() !== 'true') throw new Error('Consul did not store the state entry.');
}

async function deleteKey(location: ConsulStateLocation, key: string): Promise<void> {
  const response = await request(location, 'DELETE', kvPath(key));
  expectStatus(response, [200, 404]);
}

function parseManifest(pair: ConsulPair, path: string): Manifest | undefined {
  const bytes = Buffer.from(pair.Value ?? '', 'base64');
  if (bytes[0] !== 0x7b) return undefined;
  let data: unknown;
  try { data = JSON.parse(bytes.toString('utf8')); } catch { return undefined; }
  if (!isRecord(data) || data['current-hash'] === undefined) return undefined;
  const hash = data['current-hash'];
  const chunks = data.chunks;
  if (typeof hash !== 'string' || !/^[a-f0-9]{32}$/u.test(hash) || !Array.isArray(chunks) || !chunks.length
    || chunks.some((key, index) => key !== `${path.replace(/\/+$/u, '')}/tfstate.${hash}/${index}`)) {
    throw new Error('Consul returned an invalid state manifest.');
  }
  return { hash, chunks: chunks as string[] };
}

function lockPath(location: ConsulStateLocation): string {
  return `${location.path.replace(/\/+$/u, '')}/.lock`;
}

function lockInfoPath(location: ConsulStateLocation): string {
  return `${location.path.replace(/\/+$/u, '')}/.lockinfo`;
}

function kvPath(key: string): string {
  return '/v1/kv/' + key.split('/').map(encodeURIComponent).join('/');
}

function md5(data: Buffer): string {
  return createHash('md5').update(data).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface ConsulResponse {
  readonly status: number;
  readonly body: Buffer;
}

class ConsulResponseError extends Error {
  constructor(readonly status: number, body: Buffer) {
    super(`Consul returned HTTP ${status}: ${body.toString('utf8').slice(0, 512)}`);
  }
}

function expectStatus(response: ConsulResponse, allowed: readonly number[]): void {
  if (!allowed.includes(response.status)) throw new ConsulResponseError(response.status, response.body);
}

function isSizeError(error: unknown): boolean {
  return error instanceof ConsulResponseError
    && (error.status === 413 || /too large|exceeds.{0,30}(?:limit|size)|request body.{0,20}large/iu.test(error.message));
}

async function request(
  location: ConsulStateLocation,
  method: string,
  path: string,
  query: Readonly<Record<string, string>> = {},
  body?: Buffer,
  contentType = 'application/octet-stream',
): Promise<ConsulResponse> {
  const { address, socketPath, headers, tls, query: defaults } = location.settings;
  const parameters = new URLSearchParams({ ...defaults, ...query });
  const suffix = parameters.size ? '?' + parameters.toString() : '';
  const requestPath = address.pathname.replace(/\/$/u, '') + path + suffix;
  const options: RequestOptions = {
    protocol: address.protocol,
    ...(socketPath ? { socketPath } : { hostname: address.hostname.replace(/^\[|\]$/gu, ''), port: address.port || undefined }),
    path: requestPath, method, ...tls,
    headers: { ...headers, ...(body ? { 'Content-Type': contentType, 'Content-Length': String(body.length) } : {}) },
  };
  return new Promise((resolve, reject) => {
    const send = address.protocol === 'https:' ? httpsRequest : httpRequest;
    const outgoing = send(options, (incoming) => {
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
      incoming.on('error', reject);
      incoming.on('end', () => resolve({ status: incoming.statusCode ?? 0, body: Buffer.concat(chunks) }));
    });
    outgoing.setTimeout(30_000, () => outgoing.destroy(new Error('Consul request timed out.')));
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}
