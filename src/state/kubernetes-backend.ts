import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { homedir, hostname } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Cluster, KubeConfig, User } from '@kubernetes/client-node';
import { parse as parseYaml } from 'yaml';
import { TERRAFORM_CORE_VERSION } from '../version.js';
import { emptyStateSource } from './statefile.js';
import { loadBackendSdk } from './backend-sdk.js';

interface KubernetesSettings {
  readonly namespace: string;
  readonly suffix: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly values: Readonly<Record<string, unknown>>;
  readonly rootDirectory: string;
  readonly identity: string;
  client?: unknown;
}

export interface KubernetesStateLocation {
  readonly settings: KubernetesSettings;
  readonly workspace: string;
  readonly name: string;
  readonly displayName: string;
  lockId?: string;
}

interface KubernetesClient {
  readonly config: KubeConfig;
  readonly server: string;
  readonly tokenFile?: string;
  readonly proxy: boolean;
}

interface Metadata {
  name?: string;
  namespace?: string;
  resourceVersion?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
}

interface Secret {
  apiVersion?: string;
  kind?: string;
  metadata?: Metadata;
  data?: Record<string, string>;
  type?: string;
}

interface Lease {
  apiVersion?: string;
  kind?: string;
  metadata?: Metadata;
  spec?: { holderIdentity?: string };
}

interface List<T> { items?: T[] }

const CHUNK_SIZE = 1_048_576;
const LOCK_ANNOTATION = 'app.terraform.io/lock-info';
const DNS_SUBDOMAIN = /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$/u;

export function createKubernetesStateLocation(
  values: Readonly<Record<string, unknown>>, workspace: string, rootDirectory = process.cwd(),
): KubernetesStateLocation {
  const text = (name: string, environment = '', fallback = ''): string => {
    const value = values[name];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      throw new Error(`The Kubernetes ${name} setting must be a string.`);
    }
    return (value as string | undefined) || (environment ? process.env[environment] : '') || fallback;
  };
  const suffix = text('secret_suffix');
  if (!suffix) throw new Error('The Kubernetes backend requires secret_suffix.');
  if (/-\d+$/u.test(suffix)) throw new Error('Kubernetes secret_suffix must not end with a numeric segment.');
  const namespace = text('namespace', 'KUBE_NAMESPACE', 'default');
  if (namespace.length > 63 || !/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/u.test(namespace)) {
    throw new Error('The Kubernetes namespace must be a valid DNS label.');
  }
  const rawLabels = values.labels ?? {};
  if (!isRecord(rawLabels) || Object.values(rawLabels).some((value) => typeof value !== 'string' && value !== null)) {
    throw new Error('The Kubernetes labels setting must be a map of strings.');
  }
  const labels = Object.fromEntries(Object.entries(rawLabels).map(([key, value]) => [key, value === null ? '' : String(value)]));
  const identity = createHash('sha256').update(JSON.stringify([
    text('host', 'KUBE_HOST'), text('config_path', 'KUBE_CONFIG_PATH'), values.config_paths,
    process.env.KUBE_CONFIG_PATHS, process.env.KUBECONFIG, text('config_context', 'KUBE_CTX'),
    text('config_context_cluster', 'KUBE_CTX_CLUSTER'), values.in_cluster_config, process.env.KUBE_IN_CLUSTER_CONFIG,
    resolve(rootDirectory),
  ])).digest('hex').slice(0, 24);
  const settings: KubernetesSettings = { namespace, suffix, labels, values, rootDirectory, identity };
  return kubernetesStateLocationForWorkspace({ settings, workspace, name: '', displayName: '' }, workspace);
}

export function kubernetesStateLocationForWorkspace(location: KubernetesStateLocation, workspace: string): KubernetesStateLocation {
  const name = `tfstate-${workspace}-${location.settings.suffix}`;
  validateName(name);
  return {
    settings: location.settings, workspace, name,
    displayName: `kubernetes://${location.settings.identity}/${location.settings.namespace}/${name}`,
  };
}

export async function readKubernetesState(location: KubernetesStateLocation): Promise<string | undefined> {
  const secrets = await listSecrets(location, labelsFor(location));
  if (!secrets.length) return undefined;
  const chunks = secrets.map((secret) => {
    const value = secret.data?.tfstate;
    if (value === undefined) return undefined;
    return Buffer.from(value, 'base64');
  });
  if (chunks.some((chunk) => chunk === undefined)) return undefined;
  return gunzipSync(Buffer.concat(chunks as Buffer[])).toString('utf8');
}

export async function writeKubernetesState(location: KubernetesStateLocation, source: string): Promise<void> {
  const payload = gzipSync(Buffer.from(source));
  const previous = await listSecrets(location, labelsFor(location));
  const count = Math.ceil(payload.length / CHUNK_SIZE);
  for (let index = 0; index < count; index += 1) {
    const name = secretName(location, index);
    const data = payload.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE).toString('base64');
    const current = await getOptional<Secret>(location, 'secrets', name);
    if (current) {
      assertOwned(current.metadata, location);
      await apiRequest<Secret>(location, 'secrets', 'PUT', name, {
        ...current, data: { ...current.data, tfstate: data },
      });
    } else {
      await apiRequest<Secret>(location, 'secrets', 'POST', undefined, {
        apiVersion: 'v1', kind: 'Secret', type: 'Opaque',
        metadata: { name, namespace: location.settings.namespace, labels: labelsFor(location), annotations: { encoding: 'gzip' } },
        data: { tfstate: data },
      });
    }
  }
  for (const secret of previous.slice(count)) {
    const name = secret.metadata?.name;
    if (name) await deleteOwnedSecret(location, name, secret.metadata);
  }
}

export async function listKubernetesWorkspaces(location: KubernetesStateLocation): Promise<readonly string[]> {
  const result = await apiRequest<List<Secret>>(location, 'secrets', 'GET', undefined, undefined, { labelSelector: 'tfstate=true' });
  const names = new Set<string>();
  for (const secret of result.items ?? []) {
    const labels = secret.metadata?.labels;
    if (labels?.tfstateSecretSuffix === location.settings.suffix && labels.tfstateWorkspace && labels.tfstateWorkspace !== 'default') {
      names.add(labels.tfstateWorkspace);
    }
  }
  return ['default', ...[...names].sort()];
}

export async function deleteKubernetesState(location: KubernetesStateLocation): Promise<void> {
  const secrets = await listSecrets(location, labelsFor(location));
  for (const secret of secrets) {
    const name = secret.metadata?.name;
    if (name) await deleteOwnedSecret(location, name, secret.metadata);
  }
}

export async function deleteKubernetesLease(location: KubernetesStateLocation): Promise<void> {
  const lease = await getOptional<Lease>(location, 'leases', lockName(location));
  if (!lease || lease.spec?.holderIdentity) return;
  assertOwned(lease.metadata, location);
  const version = lease.metadata?.resourceVersion;
  if (!version) return;
  try {
    await apiRequest(location, 'leases', 'DELETE', lockName(location), {
      apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { resourceVersion: version },
    });
  } catch (error) {
    if (!hasStatus(error, 404) && !hasStatus(error, 409)) throw error;
  }
}

export async function initializeKubernetesState(location: KubernetesStateLocation): Promise<void> {
  if (await readKubernetesState(location) !== undefined) return;
  const release = await acquireKubernetesStateLock(location, 'init');
  try {
    if (await readKubernetesState(location) === undefined) {
      await writeKubernetesState(location, emptyStateSource(randomUUID()));
    }
  } finally {
    await release();
  }
}

export async function acquireKubernetesStateLock(
  location: KubernetesStateLocation, operation: string, timeoutMs = 0,
): Promise<() => Promise<void>> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('State lock timeout must be a non-negative duration.');
  if (location.lockId) throw new Error('Kubernetes state is already locked by this operation.');
  const id = randomUUID();
  const info = JSON.stringify({
    ID: id, Operation: operation, Info: '', Who: `${process.env.USER || process.env.USERNAME || 'terraform'}@${hostname()}`,
    Version: TERRAFORM_CORE_VERSION, Created: new Date().toISOString(), Path: location.name,
  });
  const started = Date.now();
  while (true) {
    const lease = await getOptional<Lease>(location, 'leases', lockName(location));
    if (!lease?.spec?.holderIdentity) {
      const body: Lease = lease ? {
        ...lease,
        metadata: { ...lease.metadata, annotations: { ...lease.metadata?.annotations, [LOCK_ANNOTATION]: info } },
        spec: { ...lease.spec, holderIdentity: id },
      } : {
        apiVersion: 'coordination.k8s.io/v1', kind: 'Lease',
        metadata: { name: lockName(location), namespace: location.settings.namespace,
          labels: labelsFor(location), annotations: { [LOCK_ANNOTATION]: info } },
        spec: { holderIdentity: id },
      };
      if (lease) assertOwned(lease.metadata, location);
      try {
        await apiRequest(location, 'leases', lease ? 'PUT' : 'POST', lease ? lockName(location) : undefined, body);
        location.lockId = id;
        let released = false;
        return async () => {
          if (released) return;
          released = true;
          try { await forceUnlockKubernetesState(location, id); }
          finally { delete location.lockId; }
        };
      } catch (error) {
        if (!hasStatus(error, 409)) throw error;
      }
    }
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) throw new Error(`Kubernetes state is locked at ${location.displayName}.`);
    await delay(Math.min(100, remaining));
  }
}

export async function forceUnlockKubernetesState(location: KubernetesStateLocation, id: string): Promise<void> {
  const lease = await getOptional<Lease>(location, 'leases', lockName(location));
  if (!lease?.spec?.holderIdentity) throw new Error('The Kubernetes state is already unlocked.');
  assertOwned(lease.metadata, location);
  if (lease.spec.holderIdentity !== id) throw new Error('The Kubernetes state lock ID does not match.');
  const annotations = { ...lease.metadata?.annotations };
  delete annotations[LOCK_ANNOTATION];
  const spec = { ...lease.spec };
  delete spec.holderIdentity;
  await apiRequest(location, 'leases', 'PUT', lockName(location), {
    ...lease, metadata: { ...lease.metadata, annotations }, spec,
  });
}

function labelsFor(location: KubernetesStateLocation): Record<string, string> {
  return { tfstate: 'true', tfstateSecretSuffix: location.settings.suffix, tfstateWorkspace: location.workspace,
    'app.kubernetes.io/managed-by': 'terraform', ...location.settings.labels };
}

function secretName(location: KubernetesStateLocation, index: number): string {
  const name = index === 0 ? location.name : `${location.name}-part-${index}`;
  validateName(name);
  return name;
}

function lockName(location: KubernetesStateLocation): string {
  const name = `lock-${location.name}`;
  validateName(name);
  return name;
}

function validateName(name: string): void {
  if (name.length > 253 || !DNS_SUBDOMAIN.test(name)) {
    throw new Error(`The Kubernetes state name ${JSON.stringify(name)} must be a DNS subdomain.`);
  }
}

async function listSecrets(location: KubernetesStateLocation, labels: Record<string, string>): Promise<Secret[]> {
  const selector = Object.entries(labels).map(([key, value]) => `${key}=${value}`).join(',');
  const result = await apiRequest<List<Secret>>(location, 'secrets', 'GET', undefined, undefined, { labelSelector: selector });
  const items = result.items ?? [];
  const indexed = items.map((secret) => {
    const name = secret.metadata?.name;
    if (name === location.name) return { secret, index: 0 };
    const prefix = `${location.name}-part-`;
    const suffix = name?.startsWith(prefix) ? name.slice(prefix.length) : '';
    if (!/^[1-9]\d*$/u.test(suffix)) throw new Error('A Kubernetes state secret has an unexpected name.');
    return { secret, index: Number(suffix) };
  }).sort((left, right) => left.index - right.index);
  if (indexed.some((item, index) => item.index !== index)) throw new Error('A Kubernetes state secret part is missing.');
  return indexed.map(({ secret }) => secret);
}

function assertOwned(metadata: Metadata | undefined, location: KubernetesStateLocation): void {
  const labels = metadata?.labels;
  if (labels?.tfstate !== 'true' || labels.tfstateSecretSuffix !== location.settings.suffix
    || labels.tfstateWorkspace !== location.workspace) {
    throw new Error('The Kubernetes resource does not belong to this state.');
  }
}

async function deleteOwnedSecret(location: KubernetesStateLocation, name: string, metadata?: Metadata): Promise<void> {
  assertOwned(metadata, location);
  const version = metadata?.resourceVersion;
  await apiRequest(location, 'secrets', 'DELETE', name, {
    apiVersion: 'v1', kind: 'DeleteOptions', ...(version ? { preconditions: { resourceVersion: version } } : {}),
  });
}

class KubernetesRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function hasStatus(error: unknown, status: number): boolean {
  return error instanceof KubernetesRequestError && error.status === status;
}

async function getOptional<T>(location: KubernetesStateLocation, kind: 'secrets' | 'leases', name: string): Promise<T | undefined> {
  try { return await apiRequest<T>(location, kind, 'GET', name); }
  catch (error) { if (hasStatus(error, 404)) return undefined; throw error; }
}

async function apiRequest<T>(
  location: KubernetesStateLocation, kind: 'secrets' | 'leases', method: string, name?: string,
  body?: unknown, query?: Record<string, string>,
): Promise<T> {
  const settings = location.settings;
  settings.client ??= createClient(settings).catch((error: unknown) => {
    delete settings.client;
    throw error;
  });
  const client = await (settings.client as Promise<KubernetesClient>);
  const api = kind === 'secrets' ? '/api/v1' : '/apis/coordination.k8s.io/v1';
  const path = `${api}/namespaces/${encodeURIComponent(settings.namespace)}/${kind}${name ? '/' + encodeURIComponent(name) : ''}`;
  const url = new URL(client.server.replace(/\/$/u, '') + path);
  if (query) for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': `Terraform/${TERRAFORM_CORE_VERSION}` };
  const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  if (data) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(data.length);
  }
  const options: RequestOptions = { method, headers };
  await client.config.applyToHTTPSOptions(options);
  if (client.tokenFile) {
    (options.headers as Record<string, string>).Authorization = `Bearer ${readFileSync(client.tokenFile, 'utf8').trim()}`;
  }
  if (!client.proxy) options.agent = false;
  return new Promise<T>((resolvePromise, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, options, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        const source = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown;
        try { parsed = source ? JSON.parse(source) as unknown : {}; }
        catch { reject(new Error('The Kubernetes API returned an invalid JSON response.')); return; }
        const status = response.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          const detail = isRecord(parsed) && typeof parsed.message === 'string' ? parsed.message : `HTTP ${status}`;
          reject(new KubernetesRequestError(status, `Kubernetes ${method} ${path}: ${detail}`));
          return;
        }
        resolvePromise(parsed as T);
      });
    });
    request.setTimeout(30_000, () => request.destroy(new Error('The Kubernetes API request timed out.')));
    request.on('error', reject);
    request.end(data);
  });
}

async function createClient(settings: KubernetesSettings): Promise<KubernetesClient> {
  const { KubeConfig } = await loadBackendSdk('kubernetes', '@kubernetes/client-node', () => import('@kubernetes/client-node'));
  const values = settings.values;
  const text = (name: string, environment: string): string =>
    typeof values[name] === 'string' && values[name] ? values[name] as string : process.env[environment] || '';
  const bool = (name: string, environment: string, fallback: boolean): boolean => {
    const value = values[name] ?? process.env[environment];
    if (value === undefined || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string' && ['1', 't', 'T', 'true', 'TRUE', 'True'].includes(value)) return true;
    if (typeof value === 'string' && ['0', 'f', 'F', 'false', 'FALSE', 'False'].includes(value)) return false;
    throw new Error(`Invalid Kubernetes ${name} setting.`);
  };
  const config = new KubeConfig();
  const clusters: Cluster[] = [];
  const users: User[] = [];
  const contexts: KubeConfig['contexts'] = [];
  const tokenFiles = new Map<string, string>();
  const singlePath = text('config_path', 'KUBE_CONFIG_PATH');
  const configuredPaths = values.config_paths;
  if (configuredPaths !== undefined && configuredPaths !== null
    && (!Array.isArray(configuredPaths) || configuredPaths.some((path) => typeof path !== 'string'))) {
    throw new Error('The Kubernetes config_paths setting must be a list of paths.');
  }
  const pathList = singlePath ? [singlePath] : Array.isArray(configuredPaths) ? configuredPaths as string[]
    : (process.env.KUBE_CONFIG_PATHS || process.env.KUBECONFIG || '').split(delimiter).filter(Boolean);
  const explicitPaths = pathList.length > 0;
  const inCluster = bool('in_cluster_config', 'KUBE_IN_CLUSTER_CONFIG', false) && !explicitPaths;
  let currentContext = '';
  if (inCluster) {
    const host = process.env.KUBERNETES_SERVICE_HOST;
    const port = process.env.KUBERNETES_SERVICE_PORT;
    if (!host || !port) throw new Error('Kubernetes in-cluster configuration requires the service host and port.');
    const serviceAccount = '/var/run/secrets/kubernetes.io/serviceaccount';
    const clusterHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    clusters.push({ name: 'in-cluster', server: `https://${clusterHost}:${port}`, skipTLSVerify: false,
      caFile: join(serviceAccount, 'ca.crt') });
    users.push({ name: 'in-cluster' });
    contexts.push({ name: 'in-cluster', cluster: 'in-cluster', user: 'in-cluster' });
    tokenFiles.set('in-cluster', join(serviceAccount, 'token'));
    currentContext = 'in-cluster';
  } else if (bool('load_config_file', 'KUBE_LOAD_CONFIG_FILE', true)) {
    const paths = explicitPaths ? pathList : [join(homedir(), '.kube', 'config')];
    for (const path of paths) {
      const filename = expandPath(path, settings.rootDirectory);
      if (!existsSync(filename)) continue;
      const raw: unknown = parseYaml(readFileSync(filename, 'utf8'));
      if (!isRecord(raw)) throw new Error('The Kubernetes configuration must be an object.');
      const directory = dirname(filename);
      for (const entry of arrayRecords(raw.clusters)) {
        if (!isRecord(entry.cluster)) continue;
        resolveFileSetting(entry.cluster, 'certificate-authority', directory);
      }
      for (const entry of arrayRecords(raw.users)) {
        if (!isRecord(entry.user)) continue;
        const user = entry.user;
        resolveFileSetting(user, 'client-certificate', directory);
        resolveFileSetting(user, 'client-key', directory);
        if (typeof user['token-file'] === 'string' && typeof entry.name === 'string') {
          if (!tokenFiles.has(entry.name)) tokenFiles.set(entry.name, resolve(directory, user['token-file']));
          delete user['token-file'];
        }
        if (isRecord(user.exec) && typeof user.exec.command === 'string'
          && /[/\\]/u.test(user.exec.command) && !isAbsolute(user.exec.command)) {
          user.exec.command = resolve(directory, user.exec.command);
        }
      }
      const part = new KubeConfig();
      part.loadFromString(JSON.stringify(raw));
      currentContext ||= part.currentContext || '';
      for (const cluster of part.clusters) if (!clusters.some((item) => item.name === cluster.name)) clusters.push(cluster);
      for (const user of part.users) if (!users.some((item) => item.name === user.name)) users.push(user);
      for (const context of part.contexts) if (!contexts.some((item) => item.name === context.name)) contexts.push(context);
    }
  }
  currentContext = text('config_context', 'KUBE_CTX') || currentContext;
  const context = contexts.find((item) => item.name === currentContext);
  if (currentContext && !context) throw new Error('The selected Kubernetes context was not found.');
  const clusterName = text('config_context_cluster', 'KUBE_CTX_CLUSTER') || context?.cluster;
  const userName = text('config_context_auth_info', 'KUBE_CTX_AUTH_INFO') || context?.user;
  const originalCluster = clusters.find((item) => item.name === clusterName);
  const originalUser = users.find((item) => item.name === userName);
  if (clusterName && !originalCluster) throw new Error('The selected Kubernetes cluster was not found.');
  if (userName && !originalUser) throw new Error('The selected Kubernetes user was not found.');
  const server = text('host', 'KUBE_HOST') || originalCluster?.server || 'https://localhost';
  let serverUrl: URL;
  try {
    serverUrl = new URL(server);
    if (!['http:', 'https:'].includes(serverUrl.protocol) || serverUrl.username || serverUrl.password || serverUrl.search || serverUrl.hash) throw new Error();
  } catch { throw new Error('The Kubernetes host must be an HTTP or HTTPS URL.'); }
  const ca = text('cluster_ca_certificate', 'KUBE_CLUSTER_CA_CERT_DATA');
  const cert = text('client_certificate', 'KUBE_CLIENT_CERT_DATA');
  const key = text('client_key', 'KUBE_CLIENT_KEY_DATA');
  const token = text('token', 'KUBE_TOKEN');
  const username = text('username', 'KUBE_USER');
  const password = text('password', 'KUBE_PASSWORD');
  const proxyUrl = text('proxy_url', 'KUBE_PROXY_URL') || originalCluster?.proxyUrl;
  const cluster: Cluster = {
    ...originalCluster, name: 'selected', server: serverUrl.toString().replace(/\/$/u, ''),
    skipTLSVerify: serverUrl.protocol === 'http:' || bool('insecure', 'KUBE_INSECURE', originalCluster?.skipTLSVerify ?? false),
    ...(ca ? { caData: Buffer.from(ca).toString('base64'), caFile: undefined } : {}),
    ...(proxyUrl ? { proxyUrl } : {}),
  } as Cluster;
  const exec = values.exec;
  if (exec !== undefined && exec !== null && !isRecord(exec)) throw new Error('The Kubernetes exec setting must be an object.');
  let execConfig = originalUser?.exec;
  if (isRecord(exec)) {
    if (typeof exec.command !== 'string' || typeof exec.api_version !== 'string') {
      throw new Error('The Kubernetes exec setting requires command and api_version.');
    }
    const env = exec.env ?? {};
    if (!isRecord(env) || Object.values(env).some((value) => typeof value !== 'string')) throw new Error('Invalid Kubernetes exec environment.');
    execConfig = { apiVersion: exec.api_version, command: exec.command, args: exec.args ?? [],
      env: Object.entries(env).map(([name, value]) => ({ name, value })), interactiveMode: 'Never' };
  }
  if (isRecord(execConfig)) {
    const apiVersion = typeof execConfig.apiVersion === 'string' ? execConfig.apiVersion : 'client.authentication.k8s.io/v1beta1';
    const env = Array.isArray(execConfig.env) ? execConfig.env.filter(isRecord) : [];
    const spec: Record<string, unknown> = { interactive: false };
    if (execConfig.provideClusterInfo === true) {
      spec.cluster = { server: cluster.server,
        ...(cluster.tlsServerName ? { 'tls-server-name': cluster.tlsServerName } : {}),
        ...(cluster.skipTLSVerify ? { 'insecure-skip-tls-verify': true } : {}),
        ...(cluster.caData || cluster.caFile ? { 'certificate-authority-data': cluster.caData || readFileSync(cluster.caFile!).toString('base64') } : {}),
        ...(proxyUrl ? { 'proxy-url': proxyUrl } : {}) };
    }
    execConfig = { ...execConfig, env: [...env.filter((entry) => entry.name !== 'KUBERNETES_EXEC_INFO'),
      { name: 'KUBERNETES_EXEC_INFO', value: JSON.stringify({ apiVersion, kind: 'ExecCredential', spec }) }] };
  }
  const user = {
    ...originalUser, name: 'selected',
    ...(cert ? { certData: Buffer.from(cert).toString('base64'), certFile: undefined } : {}),
    ...(key ? { keyData: Buffer.from(key).toString('base64'), keyFile: undefined } : {}),
    ...(isRecord(exec) && !token ? { token: undefined, username: undefined, password: undefined, authProvider: undefined } : {}),
    ...(token ? { token, exec: undefined, authProvider: undefined } : {}),
    ...(username ? { username } : {}), ...(password ? { password } : {}),
    ...(execConfig && !token ? { exec: execConfig } : {}),
  } as User;
  config.loadFromClusterAndUser(cluster, user);
  const tokenFile = token || isRecord(exec) ? undefined : userName ? tokenFiles.get(userName) : undefined;
  return { config, server: cluster.server, ...(tokenFile ? { tokenFile } : {}), proxy: !!proxyUrl };
}

function expandPath(path: string, root: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return resolve(root, path);
}

function resolveFileSetting(value: Record<string, unknown>, key: string, directory: string): void {
  if (typeof value[key] === 'string' && value[key]) value[key] = resolve(directory, value[key] as string);
}

function arrayRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
