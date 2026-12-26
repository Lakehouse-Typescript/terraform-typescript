import { cliName } from '../cli-name.js';
import { createHash, randomUUID } from 'node:crypto';
import { credentialForHost, loadTerraformCliConfiguration } from '../providers/cli-config.js';
import { parseStateFile, renderJson } from './statefile.js';

type Tags = readonly string[] | Readonly<Record<string, string>>;

interface HcpSettings {
  readonly hostname: string;
  readonly organization: string;
  readonly token?: string;
  readonly project?: string;
  readonly mapping: 'name' | 'prefix' | 'tags';
  readonly name?: string;
  readonly prefix?: string;
  readonly tags?: Tags;
  readonly cloud: boolean;
}

export interface HcpServiceClient {
  readonly settings: { readonly hostname: string; readonly token?: string };
  connection?: Promise<{ readonly base: URL; readonly token: string }>;
}

interface HcpClient extends HcpServiceClient {
  readonly settings: HcpSettings;
  verifiedNames?: Set<string>;
}

export interface HcpStateLocation {
  readonly workspace: string;
  readonly remoteName: string;
  readonly client: HcpClient;
  lockId?: string;
  uploadFailed?: boolean;
}

export interface HcpApiResource {
  readonly id: string;
  readonly attributes: Record<string, unknown>;
  readonly relationships: Record<string, unknown>;
}

type Resource = HcpApiResource;

export async function hcpExecutionWorkspace(location: HcpStateLocation): Promise<HcpApiResource> {
  return requireWorkspace(location);
}

export async function hcpApiRequest(location: HcpStateLocation, path: string, options: {
  readonly method?: string;
  readonly body?: unknown;
  readonly query?: URLSearchParams;
  readonly allow?: readonly number[];
} = {}): Promise<Response> {
  return api(location.client, path, options);
}

export function createHcpServiceClient(host: string, token?: string): HcpServiceClient {
  return { settings: { hostname: hostname(host), ...(token ? { token } : {}) } };
}

export async function hcpServiceRequest(client: HcpServiceClient, path: string, options: {
  readonly method?: string;
  readonly body?: unknown;
  readonly query?: URLSearchParams;
  readonly allow?: readonly number[];
} = {}): Promise<Response> {
  return api(client, path, options);
}

export async function uploadHcpServiceConfiguration(client: HcpServiceClient, target: string, archive: Blob): Promise<void> {
  const { base } = await connection(client);
  const url = secureUrl(target, base);
  const response = await request(url, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' },
    body: archive, signal: AbortSignal.timeout(15 * 60_000) });
  await discard(response);
  if (!response.ok) throw new Error('HCP Terraform configuration upload failed with HTTP ' + response.status + '.');
}

export async function downloadHcpServiceArtifact(client: HcpServiceClient, path: string, query: URLSearchParams): Promise<Uint8Array> {
  const { base, token } = await connection(client);
  const url = new URL(path, base);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) throw new Error('Invalid HCP Terraform API path.');
  url.search = query.toString();
  const { response } = await followSecureRedirects(url, base.origin, token);
  if (!response.ok) {
    await discard(response);
    throw new Error('HCP Terraform artifact download failed with HTTP ' + response.status + '.');
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function readHcpApiResource(response: Response): Promise<HcpApiResource> {
  return resource(response);
}

export async function uploadHcpConfiguration(location: HcpStateLocation, target: string, archive: Blob): Promise<void> {
  return uploadHcpServiceConfiguration(location.client, target, archive);
}

export async function readHcpRunLog(location: HcpStateLocation, target: string): Promise<string> {
  const { base, token } = await connection(location.client);
  const { response } = await followSecureRedirects(secureUrl(target, base), base.origin, token);
  if (!response.ok) {
    await discard(response);
    throw new Error('HCP Terraform log download failed with HTTP ' + response.status + '.');
  }
  return response.text();
}

export async function readHcpDownload(location: HcpStateLocation, path: string): Promise<string> {
  const { base, token } = await connection(location.client);
  const url = new URL(path, base);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) throw new Error('Invalid HCP Terraform API path.');
  const { response } = await followSecureRedirects(url, base.origin, token);
  if (!response.ok || response.status === 204) {
    await discard(response);
    throw new Error('HCP Terraform plan download failed with HTTP ' + response.status + '.');
  }
  return response.text();
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function hostname(value: string): string {
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]+)?$/i.test(value)) {
    throw new Error('The HCP Terraform hostname must be a hostname with an optional port.');
  }
  const url = new URL('https://' + value);
  if (url.pathname !== '/' || url.username || url.password || url.port === '0'
    || url.hostname.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    throw new Error('Invalid HCP Terraform hostname.');
  }
  return url.host.toLowerCase();
}

function validName(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(value);
}

export function createHcpStateLocation(
  values: Readonly<Record<string, unknown>>,
  workspace: string,
  cloud: boolean,
): HcpStateLocation {
  const host = hostname(string(values.hostname) ?? (cloud ? string(process.env.TF_CLOUD_HOSTNAME) : undefined) ?? 'app.terraform.io');
  const organization = string(values.organization) ?? (cloud ? process.env.TF_CLOUD_ORGANIZATION : undefined);
  if (!organization || !validName(organization)) throw new Error('The HCP Terraform backend requires a valid organization name.');
  const workspaces = values.workspaces === undefined ? {} : values.workspaces;
  if (!record(workspaces)) throw new Error('The HCP Terraform workspaces setting must be an object.');
  const name = string(workspaces.name);
  const prefix = string(workspaces.prefix);
  const rawTags = workspaces.tags;
  let tags: Tags | undefined;
  if (rawTags !== undefined && rawTags !== null) {
    if (!cloud) throw new Error('The remote backend uses workspaces.name or workspaces.prefix.');
    if (Array.isArray(rawTags) && rawTags.every((tag) => typeof tag === 'string' && tag.length > 0) && rawTags.length) {
      tags = rawTags as string[];
    } else if (record(rawTags) && Object.keys(rawTags).length
      && Object.values(rawTags).every((tag) => typeof tag === 'string')) {
      tags = rawTags as Record<string, string>;
    } else throw new Error('HCP Terraform workspace tags must be a nonempty list of strings or a string map.');
  }
  if (Number(!!name) + Number(!!prefix) + Number(!!tags) > 1) {
    throw new Error('Configure only one HCP Terraform workspace mapping.');
  }
  if (prefix && cloud) throw new Error('The cloud backend uses workspaces.name or workspaces.tags.');
  if (!name && !prefix && !tags) {
    const selected = cloud ? process.env.TF_WORKSPACE : undefined;
    if (!selected || selected === 'default') throw new Error('Configure an HCP Terraform workspace name or tags.');
    const project = string(workspaces.project) ?? string(process.env.TF_CLOUD_PROJECT);
    const settings: HcpSettings = { hostname: host, organization, mapping: 'name', name: selected, cloud,
      ...(project ? { project } : {}),
      ...(string(values.token) ? { token: string(values.token)! } : {}) };
    return hcpStateLocationForWorkspace({ workspace: selected, remoteName: selected, client: { settings } }, selected);
  }
  if (!cloud && !name && !prefix) throw new Error('The remote backend requires a workspace name or prefix.');
  const project = string(workspaces.project) ?? (cloud ? process.env.TF_CLOUD_PROJECT : undefined);
  const token = string(values.token);
  const settings: HcpSettings = { hostname: host, organization, cloud,
    mapping: name ? 'name' : prefix ? 'prefix' : 'tags',
    ...(name ? { name } : {}), ...(prefix ? { prefix } : {}), ...(tags ? { tags } : {}),
    ...(project ? { project } : {}), ...(token ? { token } : {}) };
  if (cloud && name && process.env.TF_WORKSPACE && process.env.TF_WORKSPACE !== name) {
    throw new Error('TF_WORKSPACE must match the configured HCP Terraform workspace name.');
  }
  const selected = cloud && name && workspace === 'default' ? name : workspace;
  return hcpStateLocationForWorkspace({ workspace: selected, remoteName: '', client: { settings } }, selected);
}

export function hcpStateLocationForWorkspace(location: HcpStateLocation, workspace: string): HcpStateLocation {
  const { settings } = location.client;
  if (!validName(workspace)) throw new Error('HCP Terraform workspace names may contain letters, numbers, hyphens and underscores.');
  let remoteName: string;
  if (settings.mapping === 'name') {
    remoteName = settings.name!;
    const expected = settings.cloud ? remoteName : 'default';
    if (workspace !== expected) throw new Error('This HCP Terraform configuration maps a single workspace.');
  } else {
    remoteName = settings.mapping === 'prefix' ? settings.prefix + workspace : workspace;
  }
  if (!validName(remoteName)) throw new Error('The configured HCP Terraform workspace name is invalid.');
  return { workspace, remoteName, client: location.client };
}

export function hcpStateDisplayName(location: HcpStateLocation): string {
  return 'hcp://' + location.client.settings.hostname + '/' + encodeURIComponent(location.client.settings.organization)
    + '/' + encodeURIComponent(location.remoteName);
}

function secureUrl(value: string, base: URL): URL {
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('HCP Terraform services must use HTTPS.');
  return url;
}

async function discard(response: Response): Promise<void> {
  try { await response.body?.cancel(); } catch {}
}

async function request(url: URL, options: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, { ...options, redirect: options.redirect ?? 'error', signal: options.signal ?? AbortSignal.timeout(30_000) });
  } catch {
    throw new Error('The HCP Terraform request failed. Check the hostname and network connection.');
  }
}

async function followSecureRedirects(url: URL, authorizedOrigin: string, token: string): Promise<{ response: Response; url: URL }> {
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const response = await request(url, { redirect: 'manual',
      headers: url.origin === authorizedOrigin ? { authorization: 'Bearer ' + token } : {} });
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, url };
    const target = response.headers.get('location');
    await discard(response);
    if (!target) throw new Error('HCP Terraform returned a redirect without a location.');
    url = secureUrl(target, url);
  }
  throw new Error('HCP Terraform exceeded the redirect limit.');
}

async function connection(client: HcpServiceClient): Promise<{ readonly base: URL; readonly token: string }> {
  if (!client.connection) {
    client.connection = (async () => {
      const { hostname: host, token: configured } = client.settings;
      const cli = await loadTerraformCliConfiguration(process.cwd(), process.cwd(), { ignoreProviderInstallation: true });
      const token = configured ?? await credentialForHost(cli, host);
      if (!token) throw new Error('No HCP Terraform credential is configured for ' + host + `. Run ${cliName} login ` + host + '.');
      const discovery = new URL('https://' + host + '/.well-known/terraform.json');
      const { response, url } = await followSecureRedirects(discovery, discovery.origin, token);
      if (!response.ok) throw new Error('HCP Terraform service discovery failed with HTTP ' + response.status + '.');
      const document: unknown = await response.json();
      if (!record(document) || !string(document['tfe.v2'])) throw new Error('The host does not provide the HCP Terraform API.');
      const base = secureUrl(document['tfe.v2'] as string, url);
      if (!base.pathname.endsWith('/')) base.pathname += '/';
      return { base, token };
    })().catch((error: unknown) => { delete client.connection; throw error; });
  }
  return client.connection;
}

async function api(client: HcpServiceClient, path: string, options: {
  readonly method?: string;
  readonly body?: unknown;
  readonly query?: URLSearchParams;
  readonly allow?: readonly number[];
} = {}): Promise<Response> {
  const { base, token } = await connection(client);
  const url = new URL(path, base);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) throw new Error('Invalid HCP Terraform API path.');
  if (options.query) url.search = options.query.toString();
  const response = await request(url, {
    method: options.method ?? 'GET',
    headers: { accept: 'application/vnd.api+json', authorization: 'Bearer ' + token,
      ...(options.body === undefined ? {} : { 'content-type': 'application/vnd.api+json' }) },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  if (!response.ok && !options.allow?.includes(response.status)) {
    await discard(response);
    throw new Error('HCP Terraform API ' + (options.method ?? 'GET') + ' failed with HTTP ' + response.status + '.');
  }
  return response;
}

async function resource(response: Response): Promise<Resource> {
  const document: unknown = await response.json();
  if (!record(document) || !record(document.data) || !string(document.data.id)) {
    throw new Error('HCP Terraform returned an invalid resource.');
  }
  return { id: document.data.id as string, attributes: record(document.data.attributes) ? document.data.attributes : {},
    relationships: record(document.data.relationships) ? document.data.relationships : {} };
}

function organizationPath(client: HcpClient): string {
  return 'organizations/' + encodeURIComponent(client.settings.organization);
}

async function workspaceResource(location: HcpStateLocation): Promise<Resource | undefined> {
  const response = await api(location.client, organizationPath(location.client) + '/workspaces/' + encodeURIComponent(location.remoteName),
    { allow: [404] });
  return response.status === 404 ? undefined : resource(response);
}

async function requireWorkspace(location: HcpStateLocation): Promise<Resource> {
  const workspace = await workspaceResource(location);
  if (!workspace) throw new Error('HCP Terraform workspace ' + JSON.stringify(location.remoteName) + ' does not exist or is inaccessible.');
  if (location.client.settings.mapping === 'tags' && !location.client.verifiedNames?.has(location.remoteName)) {
    if (!(await listHcpWorkspaces(location)).includes(location.remoteName)) {
      throw new Error('HCP Terraform workspace ' + JSON.stringify(location.remoteName) + ' does not match the configured tags or project.');
    }
    (location.client.verifiedNames ??= new Set()).add(location.remoteName);
  }
  return workspace;
}

async function projectId(client: HcpClient, create: boolean): Promise<string | undefined> {
  const project = client.settings.project;
  if (!project) return undefined;
  const pages = new Set<number>();
  let page = 1;
  while (!pages.has(page)) {
    pages.add(page);
    const query = new URLSearchParams({ 'page[size]': '100', 'page[number]': String(page) });
    const response = await api(client, organizationPath(client) + '/projects', { query });
    const document: unknown = await response.json();
    if (!record(document) || !Array.isArray(document.data)) throw new Error('HCP Terraform returned an invalid project list.');
    for (const item of document.data) {
      if (record(item) && record(item.attributes) && item.attributes.name === project && string(item.id)) return item.id as string;
    }
    const pagination = record(document.meta) && record(document.meta.pagination) ? document.meta.pagination : {};
    const next = pagination['next-page'];
    if (typeof next !== 'number' || next < 1) break;
    page = next;
  }
  if (!create) return undefined;
  const created = await api(client, organizationPath(client) + '/projects', {
    method: 'POST', body: { data: { type: 'projects', attributes: { name: project } } },
  });
  return (await resource(created)).id;
}

export async function ensureHcpWorkspace(location: HcpStateLocation, create: boolean): Promise<void> {
  const existing = await workspaceResource(location);
  if (existing) {
    if (create) throw new Error('HCP Terraform workspace ' + JSON.stringify(location.remoteName) + ' already exists.');
    const { settings } = location.client;
    if (settings.mapping === 'tags' && !(await listHcpWorkspaces(location)).includes(location.remoteName)) {
      if (settings.project) {
        const project = await projectId(location.client, false);
        const relation = existing.relationships.project;
        if (!project || !record(relation) || !record(relation.data) || relation.data.id !== project) {
          throw new Error('The HCP Terraform workspace belongs to a different project.');
        }
      }
      const path = 'workspaces/' + encodeURIComponent(existing.id) + '/relationships/';
      const tags = settings.tags!;
      const data = Array.isArray(tags)
        ? tags.map((name) => ({ type: 'tags', attributes: { name } }))
        : Object.entries(tags).map(([key, value]) => ({ type: 'tag-bindings', attributes: { key, value } }));
      const response = await api(location.client, path + (Array.isArray(tags) ? 'tags' : 'tag-bindings'), { method: 'POST', body: { data } });
      await discard(response);
    }
    return;
  }
  const { settings } = location.client;
  const project = await projectId(location.client, true);
  const tagBindings = settings.tags && !Array.isArray(settings.tags)
    ? Object.entries(settings.tags).map(([key, value]) => ({ type: 'tag-bindings', attributes: { key, value } })) : undefined;
  const attributes = { name: location.remoteName };
  const relationships = { ...(project ? { project: { data: { type: 'projects', id: project } } } : {}),
    ...(settings.tags && Array.isArray(settings.tags)
      ? { tags: { data: settings.tags.map((name) => ({ type: 'tags', attributes: { name } })) } } : {}),
    ...(tagBindings ? { 'tag-bindings': { data: tagBindings } } : {}) };
  const response = await api(location.client, organizationPath(location.client) + '/workspaces', {
    method: 'POST', body: { data: { type: 'workspaces', attributes, ...(Object.keys(relationships).length ? { relationships } : {}) } },
  });
  await discard(response);
}

export async function listHcpWorkspaces(location: HcpStateLocation): Promise<readonly string[]> {
  const { client } = location;
  const { settings } = client;
  if (settings.mapping === 'name') return [settings.cloud ? settings.name! : 'default'];
  const query = new URLSearchParams({ 'page[size]': '100' });
  const project = await projectId(client, false);
  if (settings.project && !project) return [];
  if (project) query.set('filter[project][id]', project);
  if (settings.tags && Array.isArray(settings.tags)) query.set('search[tags]', settings.tags.join(','));
  else if (settings.tags) {
    Object.entries(settings.tags).forEach(([key, value], index) => {
      query.set('filter[tagged][' + index + '][key]', key);
      query.set('filter[tagged][' + index + '][value]', value);
    });
  }
  const names = new Set<string>();
  const pages = new Set<number>();
  let page = 1;
  while (!pages.has(page)) {
    pages.add(page);
    query.set('page[number]', String(page));
    const response = await api(client, organizationPath(client) + '/workspaces', { query });
    const document: unknown = await response.json();
    if (!record(document) || !Array.isArray(document.data)) throw new Error('HCP Terraform returned an invalid workspace list.');
    for (const item of document.data) {
      if (!record(item) || !record(item.attributes)) continue;
      const name = string(item.attributes.name);
      if (!name) continue;
      if (settings.mapping === 'prefix') {
        if (name.startsWith(settings.prefix!) && validName(name.slice(settings.prefix!.length))) names.add(name.slice(settings.prefix!.length));
      } else if (validName(name)) names.add(name);
    }
    const pagination = record(document.meta) && record(document.meta.pagination) ? document.meta.pagination : {};
    const next = pagination['next-page'];
    if (typeof next !== 'number' || next < 1) break;
    page = next;
  }
  return [...names].sort();
}

export async function assertHcpLocalExecution(location: HcpStateLocation): Promise<void> {
  const workspace = await requireWorkspace(location);
  const mode = workspace.attributes['execution-mode'];
  if (mode !== 'local') {
    throw new Error('HCP Terraform workspace ' + JSON.stringify(location.remoteName)
      + ' must use Local execution mode to run this command.');
  }
}

export async function readHcpState(location: HcpStateLocation): Promise<string | undefined> {
  const workspace = await requireWorkspace(location);
  if (record(workspace.attributes.permissions) && workspace.attributes.permissions['can-read-state-versions'] === false) {
    throw new Error('HCP Terraform permission to read state versions is required.');
  }
  const response = await api(location.client, 'workspaces/' + encodeURIComponent(workspace.id) + '/current-state-version', { allow: [404] });
  if (response.status === 404) {
    const current = workspace.relationships['current-state-version'];
    if (record(current) && record(current.data)) throw new Error('HCP Terraform could not read the current state version.');
    return undefined;
  }
  const version = await resource(response);
  const download = string(version.attributes['hosted-state-download-url']);
  if (!download) throw new Error('HCP Terraform did not return a state download URL.');
  const { base, token } = await connection(location.client);
  const url = secureUrl(download, base);
  const { response: result } = await followSecureRedirects(url, base.origin, token);
  if (!result.ok) throw new Error('HCP Terraform state download failed with HTTP ' + result.status + '.');
  return result.text();
}

export async function writeHcpState(location: HcpStateLocation, source: string, force = false): Promise<void> {
  if (!location.lockId) throw new Error('HCP Terraform state writes require a workspace lock.');
  const parsed = parseStateFile(source);
  const state = parsed.state!;
  if (parsed.diagnostics.length || state.serial > BigInt(Number.MAX_SAFE_INTEGER) || !state.lineage) {
    throw new Error('The state file must contain a valid serial and lineage.');
  }
  const workspace = await requireWorkspace(location);
  const bytes = Buffer.from(source);
  const attributes = { serial: Number(state.serial), lineage: state.lineage, md5: createHash('md5').update(bytes).digest('hex'),
    ...(force ? { force: true } : {}),
    state: bytes.toString('base64'),
    'json-state-outputs': Buffer.from(renderJson(state.outputs, 0)).toString('base64') };
  try {
    const response = await api(location.client, 'workspaces/' + encodeURIComponent(workspace.id) + '/state-versions', {
      method: 'POST', body: { data: { type: 'state-versions', attributes } },
    });
    await discard(response);
  } catch (error) {
    location.uploadFailed = true;
    throw new Error('State upload failed. The workspace remains locked to protect the latest state. '
      + (error instanceof Error ? error.message : String(error)), { cause: error });
  }
}

export async function acquireHcpStateLock(location: HcpStateLocation, operation: string, timeoutMs: number): Promise<() => Promise<void>> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('State lock timeout must be a non-negative duration.');
  if (location.lockId) throw new Error('The HCP Terraform workspace is already locked by this operation.');
  const workspace = await requireWorkspace(location);
  const path = 'workspaces/' + encodeURIComponent(workspace.id) + '/actions/';
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const response = await api(location.client, path + 'lock', {
      method: 'POST', body: { reason: 'Locked by Terraform (' + operation + ')' }, allow: [409],
    });
    if (response.status !== 409) {
      await discard(response);
      break;
    }
    await discard(response);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('HCP Terraform workspace is locked. Lock ID: '
      + location.client.settings.organization + '/' + location.remoteName + '.');
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, remaining)));
  }
  const lockId = randomUUID();
  location.lockId = lockId;
  return async () => {
    if (location.lockId !== lockId) return;
    if (location.uploadFailed) return;
    const until = Date.now() + 30_000;
    while (true) {
      const response = await api(location.client, path + 'unlock', { method: 'POST', allow: [409, 422, 503] });
      if (response.ok) {
        await discard(response);
        break;
      }
      const detail = await response.text();
      if (response.status !== 503 && !detail.toLowerCase().includes('latest state version is still pending')) {
        throw new Error('HCP Terraform workspace unlock failed with HTTP ' + response.status + '.');
      }
      if (Date.now() >= until) throw new Error('HCP Terraform workspace could not be unlocked while state is pending.');
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    delete location.lockId;
  };
}

export async function forceUnlockHcpState(location: HcpStateLocation, lockId: string): Promise<void> {
  const expected = location.client.settings.organization + '/' + location.remoteName;
  if (lockId !== expected) throw new Error('The HCP Terraform lock ID must match ' + JSON.stringify(expected) + '.');
  const workspace = await requireWorkspace(location);
  const response = await api(location.client, 'workspaces/' + encodeURIComponent(workspace.id) + '/actions/force-unlock', { method: 'POST' });
  await discard(response);
}

export async function deleteHcpWorkspace(location: HcpStateLocation, force: boolean): Promise<void> {
  const workspace = await requireWorkspace(location);
  const path = 'workspaces/' + encodeURIComponent(workspace.id);
  const response = await api(location.client, force ? path : path + '/actions/safe-delete', { method: force ? 'DELETE' : 'POST' });
  await discard(response);
}
