export interface AzureCloud {
  readonly managementEndpoint: string;
  readonly authorityHost?: string;
  readonly storageSuffix?: string;
  readonly custom: boolean;
}

interface CloudOptions {
  readonly environment?: string;
  readonly metadataHost?: string;
}

const builtInClouds: Readonly<Record<string, AzureCloud>> = {
  public: {
    managementEndpoint: 'https://management.azure.com',
    authorityHost: 'https://login.microsoftonline.com',
    storageSuffix: 'core.windows.net',
    custom: false,
  },
  usgovernment: {
    managementEndpoint: 'https://management.usgovcloudapi.net',
    authorityHost: 'https://login.microsoftonline.us',
    storageSuffix: 'core.usgovcloudapi.net',
    custom: false,
  },
  china: {
    managementEndpoint: 'https://management.chinacloudapi.cn',
    authorityHost: 'https://login.chinacloudapi.cn',
    storageSuffix: 'core.chinacloudapi.cn',
    custom: false,
  },
};

const cloudAliases: Readonly<Record<string, string>> = {
  global: 'public',
  canary: 'public',
  usgovernmentl4: 'usgovernment',
  usgovernmentl5: 'usgovernment',
  dod: 'usgovernment',
};

export async function resolveAzureCloud(options: CloudOptions): Promise<AzureCloud> {
  const metadataHost = options.metadataHost ?? process.env.ARM_METADATA_HOSTNAME ?? process.env.ARM_METADATA_HOST;
  if (!metadataHost) {
    const requested = options.environment ?? process.env.ARM_ENVIRONMENT ?? 'public';
    const lower = requested.toLowerCase();
    const name = Object.hasOwn(cloudAliases, lower) ? cloudAliases[lower]! : lower;
    const cloud = Object.hasOwn(builtInClouds, name) ? builtInClouds[name] : undefined;
    if (!cloud) throw new Error(`Unsupported Azure cloud environment ${JSON.stringify(requested)}.`);
    return cloud;
  }

  const host = metadataEndpoint(metadataHost);
  let response: Response;
  try {
    response = await fetch(`${host}/metadata/endpoints?api-version=2022-09-01`, { signal: AbortSignal.timeout(300_000) });
  } catch (error) {
    throw new Error(`Azure metadata request to ${host} failed.`, { cause: error });
  }
  if (response.status !== 200) throw new Error(`Azure metadata request failed with status ${response.status}.`);
  const body = await response.text();
  let metadata: unknown;
  try {
    metadata = JSON.parse(body.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error('Azure metadata response is not valid JSON.', { cause: error });
  }
  const document = record(metadata);
  if (!text(document?.name)) throw new Error('Azure metadata response is missing name.');
  const management = text(document?.resourceManager);
  if (!management) throw new Error('Azure metadata response is missing resourceManager.');
  if (!text(document?.microsoftGraphResourceId)) throw new Error('Azure metadata response is missing microsoftGraphResourceId.');
  const authority = text(record(document?.authentication)?.loginEndpoint);
  const storage = text(record(document?.suffixes)?.storage);
  return {
    managementEndpoint: httpsEndpoint(management, 'resourceManager'),
    ...(authority ? { authorityHost: httpsEndpoint(authority, 'authentication.loginEndpoint') } : {}),
    ...(storage ? { storageSuffix: storageSuffix(storage) } : {}),
    custom: true,
  };
}

export function azureStorageEndpoint(account: string, cloud: AzureCloud): string {
  if (!cloud.storageSuffix) throw new Error('Azure metadata did not provide a storage DNS suffix.');
  return `https://${account}.blob.${cloud.storageSuffix}`;
}

function metadataEndpoint(host: string): string {
  if (host.includes('://')) throw new Error('Azure metadata_host must be a hostname.');
  let url: URL;
  try { url = new URL(`https://${host}`); }
  catch { throw new Error('Azure metadata_host must be a hostname.'); }
  if (!url.hostname || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Azure metadata_host must be a hostname.');
  }
  return url.origin;
}

function httpsEndpoint(value: string, name: string): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error(`Azure metadata ${name} must be an HTTPS endpoint.`); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error(`Azure metadata ${name} must be an HTTPS endpoint.`);
  }
  return url.href.replace(/\/+$/, '');
}

function storageSuffix(value: string): string {
  if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(value)) throw new Error('Azure metadata storage DNS suffix is invalid.');
  return value;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
