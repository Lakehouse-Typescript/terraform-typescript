import { TERRAFORM_CORE_VERSION } from '../version.js';
import { createHash, randomUUID } from 'node:crypto';
import { request as httpRequest, type RequestOptions as HttpRequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { hostname } from 'node:os';

export interface HttpBackendOptions {
  readonly address: string;
  readonly updateMethod?: string;
  readonly lockAddress?: string;
  readonly unlockAddress?: string;
  readonly lockMethod?: string;
  readonly unlockMethod?: string;
  readonly username?: string;
  readonly password?: string;
  readonly skipCertVerification?: boolean;
  readonly retryMax?: number;
  readonly retryWaitMin?: number;
  readonly retryWaitMax?: number;
  readonly clientCaCertificatePem?: string;
  readonly clientCertificatePem?: string;
  readonly clientPrivateKeyPem?: string;
}

export interface HttpStateLocation {
  readonly address: URL;
  readonly updateMethod: string;
  readonly lockAddress?: URL;
  readonly unlockAddress?: URL;
  readonly lockMethod: string;
  readonly unlockMethod: string;
  readonly username: string;
  readonly password: string;
  readonly skipCertVerification: boolean;
  readonly retryMax: number;
  readonly retryWaitMin: number;
  readonly retryWaitMax: number;
  readonly clientCaCertificatePem?: string;
  readonly clientCertificatePem?: string;
  readonly clientPrivateKeyPem?: string;
  lockId?: string | undefined;
  lockInfo?: Record<string, unknown> | undefined;
}

interface HttpResponse {
  readonly status: number;
  readonly headers: import('node:http').IncomingHttpHeaders;
  readonly body: Buffer;
}

export function createHttpStateLocation(options: HttpBackendOptions, workspace: string): HttpStateLocation {
  if (workspace !== 'default') throw new Error('The HTTP backend does not support named workspaces.');
  const address = parseUrl(required(options.address, 'address'), 'address');
  const lockAddress = options.lockAddress ? parseUrl(options.lockAddress, 'lock_address') : undefined;
  const unlockAddress = options.unlockAddress ? parseUrl(options.unlockAddress, 'unlock_address') : undefined;
  if (!!options.clientCertificatePem !== !!options.clientPrivateKeyPem) {
    throw new Error('The HTTP backend requires both client_certificate_pem and client_private_key_pem for mTLS.');
  }
  return {
    address,
    updateMethod: options.updateMethod || 'POST',
    ...(lockAddress ? { lockAddress } : {}),
    ...(unlockAddress ? { unlockAddress } : {}),
    lockMethod: options.lockMethod || 'LOCK',
    unlockMethod: options.unlockMethod || 'UNLOCK',
    username: options.username ?? '',
    password: options.password ?? '',
    skipCertVerification: options.skipCertVerification ?? false,
    retryMax: nonNegative(options.retryMax ?? 2, 'retry_max'),
    retryWaitMin: nonNegative(options.retryWaitMin ?? 1, 'retry_wait_min'),
    retryWaitMax: nonNegative(options.retryWaitMax ?? 30, 'retry_wait_max'),
    ...(options.clientCaCertificatePem ? { clientCaCertificatePem: options.clientCaCertificatePem } : {}),
    ...(options.clientCertificatePem ? { clientCertificatePem: options.clientCertificatePem } : {}),
    ...(options.clientPrivateKeyPem ? { clientPrivateKeyPem: options.clientPrivateKeyPem } : {}),
  };
}

export async function readHttpState(location: HttpStateLocation): Promise<string | undefined> {
  const response = await sendWithRetry(location, 'GET', location.address);
  if (response.status === 200) return response.body.length === 0 ? undefined : response.body.toString('utf8');
  if (response.status === 204 || response.status === 404) return undefined;
  if (response.status === 401) throw new Error('HTTP remote state endpoint requires auth.');
  if (response.status === 403) throw new Error('HTTP remote state endpoint rejected the configured credentials.');
  if (response.status === 500) throw new Error('HTTP remote state endpoint returned an internal server error.');
  throw new Error(`HTTP remote state endpoint returned status ${response.status} for GET.`);
}

export async function writeHttpState(location: HttpStateLocation, source: string): Promise<void> {
  const target = new URL(location.address);
  if (location.lockId) target.searchParams.set('ID', location.lockId);
  const response = await sendWithRetry(location, location.updateMethod, target, Buffer.from(source, 'utf8'));
  if ([200, 201, 204].includes(response.status)) return;
  throw new Error(`HTTP remote state update returned status ${response.status}.`);
}

export async function forceUnlockHttpState(location: HttpStateLocation, lockId: string): Promise<void> {
  if (!location.unlockAddress) throw new Error('The HTTP backend does not configure an unlock_address.');
  const body = Buffer.from(JSON.stringify({ ID: lockId }), 'utf8');
  const response = await sendWithRetry(location, location.unlockMethod, location.unlockAddress, body);
  if (response.status !== 200) throw new Error(`HTTP remote state unlock returned status ${response.status}.`);
}

export async function acquireHttpStateLock(
  location: HttpStateLocation,
  operation: string,
  timeoutMs = 0,
): Promise<() => Promise<void>> {
  if (!location.lockAddress) return async () => undefined;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('State lock timeout must be a non-negative duration.');
  const id = randomUUID();
  const info: Record<string, unknown> = {
    ID: id,
    Operation: operation,
    Info: '',
    Who: `${process.env.USER || process.env.USERNAME || 'terraform'}@${hostname()}`,
    Version: TERRAFORM_CORE_VERSION,
    Created: new Date().toISOString(),
    Path: location.address.toString(),
    Line: 0,
  };
  const body = Buffer.from(JSON.stringify(info), 'utf8');
  const startedAt = Date.now();
  while (true) {
    const response = await sendWithRetry(location, location.lockMethod, location.lockAddress, body);
    if (response.status === 200) {
      location.lockId = id;
      location.lockInfo = info;
      break;
    }
    if (response.status === 401) throw new Error('HTTP remote state endpoint requires auth.');
    if (response.status === 403) throw new Error('HTTP remote state endpoint rejected the configured credentials.');
    if (response.status !== 409 && response.status !== 423) {
      throw new Error(`HTTP remote state lock returned status ${response.status}.`);
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed >= timeoutMs) {
      const holder = parseLockInfo(response.body);
      const holderId = holder?.ID;
      throw new Error(`HTTP remote state is locked${typeof holderId === 'string' ? ` by lock ${holderId}` : ''}.`);
    }
    await delay(Math.min(100, Math.max(1, timeoutMs - elapsed)));
  }

  return async () => {
    if (!location.unlockAddress) return;
    const currentId = location.lockId;
    if (!currentId) return;
    const unlockBody = Buffer.from(JSON.stringify(location.lockInfo), 'utf8');
    const response = await sendWithRetry(location, location.unlockMethod, location.unlockAddress, unlockBody);
    if (response.status !== 200) throw new Error(`HTTP remote state unlock returned status ${response.status}.`);
    location.lockId = undefined;
    location.lockInfo = undefined;
  };
}

async function sendWithRetry(
  location: HttpStateLocation,
  method: string,
  url: URL,
  body?: Buffer,
): Promise<HttpResponse> {
  let attempt = 0;
  while (true) {
    try {
      const response = await sendOnce(location, method, url, body);
      if (!isRetryableStatus(response.status) || attempt >= location.retryMax) return response;
    } catch (error) {
      if (attempt >= location.retryMax) throw error;
    }
    const waitSeconds = Math.min(location.retryWaitMax, location.retryWaitMin * (2 ** attempt));
    await delay(Math.max(0, waitSeconds * 1000));
    attempt += 1;
  }
}

function sendOnce(location: HttpStateLocation, method: string, url: URL, body?: Buffer): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (location.username) {
      headers.Authorization = `Basic ${Buffer.from(`${location.username}:${location.password}`).toString('base64')}`;
    } else if (url.username || url.password) {
      headers.Authorization = `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64')}`;
    }
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(body.length);
      headers['Content-MD5'] = createHash('md5').update(body).digest('base64');
    }
    const requestOptions: HttpRequestOptions = {
      protocol: url.protocol,
      hostname: url.hostname,
      ...(url.port ? { port: Number(url.port) } : {}),
      path: `${url.pathname}${url.search}`,
      method,
      headers,
      ...(url.protocol === 'https:' ? {
        rejectUnauthorized: !location.skipCertVerification,
        ...(location.clientCaCertificatePem ? { ca: location.clientCaCertificatePem } : {}),
        ...(location.clientCertificatePem ? { cert: location.clientCertificatePem } : {}),
        ...(location.clientPrivateKeyPem ? { key: location.clientPrivateKeyPem } : {}),
      } : {}),
    };
    const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const request = transport(requestOptions, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks),
      }));
      response.on('error', reject);
    });
    request.setTimeout(30_000, () => request.destroy(new Error('HTTP remote state request timed out.')));
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

function parseLockInfo(source: Buffer): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(source.toString('utf8'));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function parseUrl(value: string, name: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`The HTTP backend ${name} must be a valid URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`The HTTP backend ${name} must use HTTP or HTTPS.`);
  }
  return url;
}

function required(value: string, name: string): string {
  if (!value.trim()) throw new Error(`The HTTP backend requires ${name}.`);
  return value;
}

function nonNegative(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) throw new Error(`The HTTP backend ${name} must be a non-negative integer.`);
  return value;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
