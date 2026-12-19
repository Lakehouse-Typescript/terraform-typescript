import { setTimeout as delay } from 'node:timers/promises';
import { terraformCredentialHosts } from '../providers/cli-config.js';
import {
  createHcpServiceClient, downloadHcpServiceArtifact, hcpServiceRequest, uploadHcpServiceConfiguration, type HcpServiceClient,
} from '../state/hcp-backend.js';

export interface StackResource {
  readonly id: string;
  readonly type: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly relationships: Readonly<Record<string, unknown>>;
}

interface StackDocument {
  readonly data: unknown;
  readonly meta: Record<string, unknown>;
}

export function stackRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function stackText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length ? value : undefined;
}

export function stackRelationship(resource: StackResource, name: string): string | undefined {
  const relation = resource.relationships[name];
  return stackRecord(relation) && stackRecord(relation.data) ? stackText(relation.data.id) : undefined;
}

function resource(value: unknown): StackResource {
  if (!stackRecord(value) || !stackText(value.id)) throw new Error('HCP Terraform returned an invalid Stack resource.');
  return { id: value.id as string, type: stackText(value.type) ?? '',
    attributes: stackRecord(value.attributes) ? value.attributes : {},
    relationships: stackRecord(value.relationships) ? value.relationships : {} };
}

export class StackRemote {
  private readonly client: HcpServiceClient;

  static async forEnvironment(): Promise<StackRemote> {
    const configured = process.env.TF_STACKS_HOSTNAME?.trim() || process.env.TF_CLOUD_HOSTNAME?.trim();
    if (configured) return new StackRemote(configured);
    const hosts = await terraformCredentialHosts();
    if (hosts.length > 1) {
      throw new Error('Multiple hostnames found in the Terraform credentials file. Set TF_STACKS_HOSTNAME or TF_CLOUD_HOSTNAME to select a host.');
    }
    return new StackRemote(hosts[0] ?? 'app.terraform.io');
  }

  constructor(hostname = process.env.TF_STACKS_HOSTNAME?.trim() || process.env.TF_CLOUD_HOSTNAME?.trim() || 'app.terraform.io',
    token = process.env.TF_STACKS_TOKEN?.trim()) {
    this.client = createHcpServiceClient(hostname, token);
  }

  async read(path: string, query?: URLSearchParams): Promise<StackResource> {
    return resource((await this.document(path, { ...(query ? { query } : {}) })).data);
  }

  async list(path: string, filters = new URLSearchParams(), size = 100): Promise<StackResource[]> {
    const items: StackResource[] = [];
    const visited = new Set<number>();
    let page = 1;
    while (!visited.has(page)) {
      visited.add(page);
      const query = new URLSearchParams(filters);
      query.set('page[number]', String(page));
      query.set('page[size]', String(size));
      const document = await this.document(path, { query });
      if (!Array.isArray(document.data)) throw new Error('HCP Terraform returned an invalid Stack resource list.');
      items.push(...document.data.map(resource));
      const pagination = stackRecord(document.meta.pagination) ? document.meta.pagination : {};
      const next = pagination['next-page'];
      if (typeof next !== 'number' || next < 1) break;
      if (!Number.isSafeInteger(next) || visited.has(next)) throw new Error('HCP Terraform returned invalid pagination.');
      page = next;
    }
    return items;
  }

  async create(path: string, body?: unknown, query?: URLSearchParams): Promise<StackResource> {
    return resource((await this.document(path, { method: 'POST', ...(body === undefined ? {} : { body }),
      ...(query ? { query } : {}) })).data);
  }

  async action(path: string, query?: URLSearchParams): Promise<void> {
    const response = await this.response(path, { method: 'POST', ...(query ? { query } : {}) });
    await response.text();
  }

  async raw(path: string, query: URLSearchParams): Promise<Uint8Array> {
    return downloadHcpServiceArtifact(this.client, path, query);
  }

  async upload(stackId: string, archive: Blob, speculative: boolean): Promise<StackResource> {
    const configuration = await this.create('stacks/' + encodeURIComponent(stackId) + '/stack-configurations', {
      data: { type: '', attributes: { speculative } },
    });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const document = await this.document('stack-configurations/' + encodeURIComponent(configuration.id) + '/upload-url');
      const target = stackRecord(document.data) ? stackText(document.data['source-upload-url']) : undefined;
      if (target) {
        await uploadHcpServiceConfiguration(this.client, target, archive);
        return configuration;
      }
      await delay(2_000);
    }
    throw new Error('Timed out waiting for the Stack configuration upload URL.');
  }

  async project(organization: string, name: string): Promise<StackResource> {
    const query = new URLSearchParams({ 'filter[names]': name, 'page[number]': '1' });
    const document = await this.document('organizations/' + encodeURIComponent(organization) + '/projects', { query });
    const projects = Array.isArray(document.data) ? document.data.map(resource) : [];
    const found = projects.find((project) => project.attributes.name === name);
    if (!found) throw new Error('Project ' + JSON.stringify(name) + ' was not found in organization ' + JSON.stringify(organization) + '.');
    return found;
  }

  async stack(organization: string, project: string, name: string): Promise<StackResource> {
    const projectId = (await this.project(organization, project)).id;
    const stacks = await this.list('organizations/' + encodeURIComponent(organization) + '/stacks',
      new URLSearchParams({ 'filter[project][id]': projectId, 'search[name]': name }));
    const found = stacks.find((stack) => stack.attributes.name === name);
    if (!found) throw new Error('Stack ' + JSON.stringify(name) + ' was not found in project ' + JSON.stringify(project) + '.');
    return found;
  }

  private async document(path: string, options: {
    readonly method?: string; readonly body?: unknown; readonly query?: URLSearchParams;
  } = {}): Promise<StackDocument> {
    const response = await this.response(path, options);
    const value: unknown = await response.json();
    if (!stackRecord(value) || !('data' in value)) throw new Error('HCP Terraform returned an invalid Stack response.');
    return { data: value.data, meta: stackRecord(value.meta) ? value.meta : {} };
  }

  private async response(path: string, options: {
    readonly method?: string; readonly body?: unknown; readonly query?: URLSearchParams;
  }): Promise<Response> {
    const response = await hcpServiceRequest(this.client, path, { ...options,
      allow: [400, 401, 403, 404, 409, 422, 429, 500, 502, 503, 504] });
    if (response.ok) return response;
    let detail: string | undefined;
    try {
      const value: unknown = await response.json();
      if (stackRecord(value) && Array.isArray(value.errors)) {
        detail = value.errors.flatMap((error) => stackRecord(error) ? [stackText(error.detail) ?? stackText(error.title)].filter(Boolean) : []).join(' ');
      }
    } catch {}
    throw new Error('HCP Terraform Stack request failed with HTTP ' + response.status + '.' + (detail ? ' ' + detail : ''));
  }
}
