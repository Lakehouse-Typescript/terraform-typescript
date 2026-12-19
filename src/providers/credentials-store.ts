import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  credentialFromHelper, credentialsFilePath, findCredentialHelper, runCredentialHelper,
  type TerraformCliConfiguration,
} from './cli-config.js';

export interface CredentialLocation {
  readonly kind: 'file' | 'helper';
  readonly description: string;
}

export async function credentialLocation(
  configuration: TerraformCliConfiguration,
  host: string,
): Promise<CredentialLocation> {
  if (configuration.manualCredentialHosts.has(host)) {
    throw new Error(`Credentials for ${host} are configured in the CLI configuration. Update that configuration directly.`);
  }
  if (!configuration.credentials.has(host) && configuration.credentialsHelper) {
    return { kind: 'helper', description: `${configuration.credentialsHelper.name} credentials helper` };
  }
  return { kind: 'file', description: credentialsFilePath() };
}

export async function removeStoredCredential(configuration: TerraformCliConfiguration, host: string): Promise<boolean> {
  const location = await credentialLocation(configuration, host);
  if (location.kind === 'helper') {
    if (!await credentialFromHelper(configuration, host)) return false;
    await updateHelper(configuration, host);
    return true;
  }
  if (!configuration.credentials.has(host)) return false;
  return updateFile(host);
}

export async function storeCredential(configuration: TerraformCliConfiguration, host: string, token: string): Promise<void> {
  if (!token.trim()) throw new Error('The API token must have a value.');
  const location = await credentialLocation(configuration, host);
  if (location.kind === 'helper') await updateHelper(configuration, host, token);
  else await updateFile(host, token);
}

async function updateHelper(configuration: TerraformCliConfiguration, host: string, token?: string): Promise<void> {
  const helper = configuration.credentialsHelper;
  if (!helper) throw new Error('No credentials helper is configured.');
  const executable = await findCredentialHelper(helper.name);
  await runCredentialHelper(executable, [...helper.args, token === undefined ? 'forget' : 'store', host],
    token === undefined ? undefined : JSON.stringify({ token }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function missingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

async function updateFile(host: string, token?: string): Promise<boolean> {
  const filename = credentialsFilePath();
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 });
  const lockname = `${filename}.lock`;
  let lock: Awaited<ReturnType<typeof open>> | undefined;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      lock = await open(lockname, 'wx', 0o600);
      break;
    } catch (error) {
      if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST')) throw error;
      await delay(50);
    }
  }
  if (!lock) throw new Error(`Could not acquire the credentials file lock ${lockname}.`);
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    let document: Record<string, unknown> = { credentials: {} };
    try {
      const parsed: unknown = JSON.parse(await readFile(filename, 'utf8'));
      if (!isRecord(parsed) || !isRecord(parsed.credentials)) throw new Error('Invalid credentials file.');
      document = parsed;
    } catch (error) {
      if (!missingFile(error)) throw new Error(`Unable to read credentials from ${filename}.`, { cause: error });
    }
    const credentials = { ...document.credentials as Record<string, unknown> };
    const matching = Object.keys(credentials).filter((name) => name.toLowerCase() === host);
    if (token === undefined && matching.length === 0) return false;
    for (const name of matching) delete credentials[name];
    if (token !== undefined) {
      Object.defineProperty(credentials, host, { value: { token }, enumerable: true, configurable: true, writable: true });
    }
    await writeFile(temporary, JSON.stringify({ ...document, credentials }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, filename);
    return true;
  } finally {
    await unlink(temporary).catch(() => {});
    await lock.close();
    await unlink(lockname).catch(() => {});
  }
}
