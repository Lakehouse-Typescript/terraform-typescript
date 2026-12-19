import { spawn } from 'node:child_process';
import { access, readFile, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { arch, homedir, platform } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { Block, Expression } from '../hcl/ast.js';
import { parseHcl } from '../hcl/parser.js';

export type ProviderInstallationMethod =
  | { readonly kind: 'direct'; readonly include: readonly string[]; readonly exclude: readonly string[] }
  | { readonly kind: 'filesystem_mirror'; readonly path: string; readonly include: readonly string[]; readonly exclude: readonly string[] }
  | { readonly kind: 'network_mirror'; readonly url: URL; readonly include: readonly string[]; readonly exclude: readonly string[] };

export interface TerraformCliConfiguration {
  readonly providerInstallation?: readonly ProviderInstallationMethod[];
  readonly impliedFilesystemMirrors: readonly string[];
  readonly pluginCacheDirectory?: string;
  readonly credentials: ReadonlyMap<string, string>;
  readonly manualCredentialHosts: ReadonlySet<string>;
  readonly credentialsHelper?: { readonly name: string; readonly args: readonly string[] };
}

export async function loadTerraformCliConfiguration(
  directory: string,
  launchDirectory = process.cwd(),
  options: { readonly ignoreProviderInstallation?: boolean } = {},
): Promise<TerraformCliConfiguration> {
  const credentials = await readCredentialsFile();
  const manualCredentialHosts = new Set<string>();
  const filename = process.env.TF_CLI_CONFIG_FILE
    ? resolve(process.env.TF_CLI_CONFIG_FILE)
    : defaultCliConfigurationPath();
  let source: string | undefined;
  try {
    source = await readFile(filename, 'utf8');
  } catch (error) {
    if (!isMissingFile(error) || process.env.TF_CLI_CONFIG_FILE) throw error;
  }

  let providerInstallation: ProviderInstallationMethod[] | undefined;
  let pluginCacheDirectory: string | undefined;
  let credentialsHelper: TerraformCliConfiguration['credentialsHelper'];
  if (source !== undefined) {
    const parsed = parseHcl(source, filename);
    if (parsed.diagnostics.length > 0) {
      throw new Error(parsed.diagnostics.map((diagnostic) => diagnostic.summary).join('; '));
    }
    for (const item of parsed.body.items) {
      if (item.kind !== 'block') continue;
      if (item.type === 'credentials') {
        const host = item.labels[0]?.toLowerCase();
        const token = stringAttribute(item, 'token');
        if (!host || !token) throw new Error(`Credentials block in ${filename} requires a host label and token.`);
        credentials.set(host, token);
        manualCredentialHosts.add(host);
      } else if (item.type === 'credentials_helper') {
        if (credentialsHelper) throw new Error('Only one credentials_helper block is supported in the Terraform CLI configuration.');
        const name = item.labels[0];
        if (!name) throw new Error('The credentials_helper block requires a helper name label.');
        credentialsHelper = {
          name,
          args: stringListAttribute(item, 'args'),
        };
      } else if (item.type === 'provider_installation') {
        if (options.ignoreProviderInstallation) continue;
        if (providerInstallation) throw new Error('Only one provider_installation block is supported in the Terraform CLI configuration.');
        providerInstallation = item.body.items.flatMap((nested) => nested.kind === 'block'
          ? [parseInstallationMethod(nested, filename, directory)]
          : []);
        if (providerInstallation.length === 0) throw new Error('The provider_installation block must contain at least one installation method.');
      }
    }
    const pluginCache = parsed.body.items.find((item) => item.kind === 'attribute' && item.name === 'plugin_cache_dir');
    if (pluginCache?.kind === 'attribute') {
      const configuredPath = literalString(pluginCache.value);
      if (!configuredPath) throw new Error(`plugin_cache_dir in ${filename} requires a string path.`);
      const expanded = expandPath(configuredPath);
      pluginCacheDirectory = isAbsolute(expanded) ? expanded : resolve(directory, expanded);
    }
  }

  return {
    ...(providerInstallation ? { providerInstallation } : {}),
    impliedFilesystemMirrors: providerInstallation || options.ignoreProviderInstallation
      ? []
      : await impliedFilesystemMirrorDirectories(launchDirectory),
    ...(pluginCacheDirectory ? { pluginCacheDirectory } : {}),
    credentials,
    manualCredentialHosts,
    ...(credentialsHelper ? { credentialsHelper } : {}),
  };
}

export async function credentialForHost(
  configuration: TerraformCliConfiguration,
  hostname: string,
): Promise<string | undefined> {
  const host = hostname.toLowerCase();
  const environmentToken = environmentCredential(host);
  if (environmentToken) return environmentToken;
  const configured = configuration.credentials.get(host);
  if (configured) return configured;
  return credentialFromHelper(configuration, host);
}

export async function credentialFromHelper(
  configuration: TerraformCliConfiguration,
  host: string,
): Promise<string | undefined> {
  if (!configuration.credentialsHelper) return undefined;
  const executable = await findCredentialHelper(configuration.credentialsHelper.name);
  const result = await runCredentialHelper(executable, [...configuration.credentialsHelper.args, 'get', host]);
  let response: unknown;
  try {
    response = JSON.parse(result);
  } catch (error) {
    throw new Error(`Credentials helper returned invalid JSON for ${host}.`, { cause: error });
  }
  if (!isRecord(response)) throw new Error(`Credentials helper returned an invalid response for ${host}.`);
  return typeof response.token === 'string' && response.token.length > 0 ? response.token : undefined;
}

export function providerMethodMatches(method: ProviderInstallationMethod, source: string): boolean {
  const include = method.include.length === 0 || method.include.some((pattern) => providerPatternMatches(pattern, source));
  const exclude = method.exclude.some((pattern) => providerPatternMatches(pattern, source));
  return include && !exclude;
}

export function normalizeProviderPattern(pattern: string): string {
  const parts = pattern.split('/');
  if (parts.length === 2) return `registry.terraform.io/${pattern}`;
  if (parts.length === 3) return pattern;
  throw new Error(`Provider installation pattern ${JSON.stringify(pattern)} must contain two or three path segments.`);
}

function parseInstallationMethod(
  block: Block,
  filename: string,
  directory: string,
): ProviderInstallationMethod {
  const include = stringListAttribute(block, 'include').map(normalizeProviderPattern);
  const exclude = stringListAttribute(block, 'exclude').map(normalizeProviderPattern);
  if (block.type === 'direct') return { kind: 'direct', include, exclude };
  if (block.type === 'filesystem_mirror') {
    const configuredPath = stringAttribute(block, 'path');
    if (!configuredPath) throw new Error(`filesystem_mirror in ${filename} requires a path.`);
    const expanded = expandPath(configuredPath);
    return {
      kind: 'filesystem_mirror',
      path: isAbsolute(expanded) ? expanded : resolve(directory, expanded),
      include,
      exclude,
    };
  }
  if (block.type === 'network_mirror') {
    const configuredUrl = stringAttribute(block, 'url');
    if (!configuredUrl) throw new Error(`network_mirror in ${filename} requires a url.`);
    const url = new URL(configuredUrl);
    if (url.protocol !== 'https:' || url.username || url.password || !url.pathname.endsWith('/')) {
      throw new Error(`network_mirror URL ${JSON.stringify(configuredUrl)} must use HTTPS, end with /, and omit embedded credentials.`);
    }
    return { kind: 'network_mirror', url, include, exclude };
  }
  throw new Error(`Provider installation method ${JSON.stringify(block.type)} is not supported.`);
}

function providerPatternMatches(pattern: string, source: string): boolean {
  const expected = normalizeProviderPattern(pattern).toLowerCase().split('/');
  const actual = source.toLowerCase().split('/');
  return expected.length === actual.length
    && expected.every((part, index) => part === '*' || part === actual[index]);
}

function stringAttribute(block: Block, name: string): string | undefined {
  const expression = block.body.items.find((item) => item.kind === 'attribute' && item.name === name);
  if (!expression || expression.kind !== 'attribute') return undefined;
  return literalString(expression.value);
}

function stringListAttribute(block: Block, name: string): string[] {
  const expression = block.body.items.find((item) => item.kind === 'attribute' && item.name === name);
  if (!expression || expression.kind !== 'attribute') return [];
  if (expression.value.kind !== 'tuple') throw new Error(`Argument ${JSON.stringify(name)} in ${block.type} must be a list of strings.`);
  return expression.value.items.map((entry) => {
    const value = literalString(entry);
    if (value === undefined) throw new Error(`Argument ${JSON.stringify(name)} in ${block.type} must contain only strings.`);
    return value;
  });
}

function literalString(expression: Expression): string | undefined {
  if (expression.kind === 'literal' && expression.literalType === 'string') return String(expression.value);
  if (expression.kind === 'group') return literalString(expression.expression);
  return undefined;
}

function expandPath(path: string): string {
  const home = homedir();
  const expandedHome = path === '~' ? home : path.startsWith('~/') || path.startsWith('~\\') ? join(home, path.slice(2)) : path;
  return expandedHome.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_match, braced: string | undefined, simple: string | undefined) =>
    process.env[braced ?? simple ?? ''] ?? '');
}

function defaultCliConfigurationPath(): string {
  if (platform() === 'win32') return join(process.env.APPDATA ?? homedir(), 'terraform.rc');
  return join(homedir(), '.terraformrc');
}

async function impliedFilesystemMirrorDirectories(directory: string): Promise<string[]> {
  const home = homedir();
  const candidates = platform() === 'win32'
    ? [
      join(process.env.APPDATA ?? home, 'terraform.d', 'plugins'),
      join(process.env.APPDATA ?? home, 'HashiCorp', 'Terraform', 'plugins'),
    ]
    : platform() === 'darwin'
      ? [
        join(home, '.terraform.d', 'plugins'),
        join(home, 'Library', 'Application Support', 'io.terraform', 'plugins'),
        '/Library/Application Support/io.terraform/plugins',
      ]
      : process.env.XDG_DATA_HOME
        ? [join(home, '.terraform.d', 'plugins'), join(process.env.XDG_DATA_HOME, 'terraform', 'plugins')]
        : [
          join(home, '.terraform.d', 'plugins'),
          join(home, '.local', 'share', 'terraform', 'plugins'),
          '/usr/local/share/terraform/plugins',
          '/usr/share/terraform/plugins',
        ];
  candidates.push(join(directory, 'terraform.d', 'plugins'));
  const existing: string[] = [];
  for (const candidate of new Set(candidates)) {
    try {
      if ((await stat(candidate)).isDirectory()) existing.push(candidate);
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
  }
  return existing;
}

export function credentialsFilePath(): string {
  const directory = platform() === 'win32'
    ? join(process.env.APPDATA ?? homedir(), 'terraform.d')
    : join(homedir(), '.terraform.d');
  return join(directory, 'credentials.tfrc.json');
}

export async function terraformCredentialHosts(): Promise<readonly string[]> {
  return [...(await readCredentialsFile()).keys()];
}

async function readCredentialsFile(): Promise<Map<string, string>> {
  const filename = credentialsFilePath();
  try {
    const document = JSON.parse(await readFile(filename, 'utf8')) as unknown;
    if (!isRecord(document) || !isRecord(document.credentials)) throw new Error('Credential file must contain a credentials object.');
    const credentials = new Map<string, string>();
    for (const [host, value] of Object.entries(document.credentials)) {
      if (isRecord(value) && typeof value.token === 'string' && value.token.length > 0) credentials.set(host.toLowerCase(), value.token);
    }
    return credentials;
  } catch (error) {
    if (isMissingFile(error)) return new Map();
    throw new Error(`Unable to load Terraform credentials from ${filename}.`, { cause: error });
  }
}

function environmentCredential(hostname: string): string | undefined {
  let token: string | undefined;
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith('TF_TOKEN_') || !value) continue;
    const encodedHost = name.slice('TF_TOKEN_'.length);
    const host = encodedHost.replace(/__/g, '\0').replace(/_/g, '.').replace(/\0/g, '-').toLowerCase();
    if (host === hostname) token = value;
  }
  return token;
}

export async function findCredentialHelper(name: string): Promise<string> {
  const executableName = `terraform-credentials-${name}`;
  const suffix = platform() === 'win32' ? '.exe' : '';
  for (const directory of globalPluginDirectories()) {
    const candidate = join(directory, `${executableName}${suffix}`);
    try {
      await access(candidate, platform() === 'win32' ? constants.F_OK : constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  throw new Error(`Credentials helper ${JSON.stringify(executableName)} was not found in Terraform's global plugin directories.`);
}

function globalPluginDirectories(): string[] {
  const root = platform() === 'win32'
    ? join(process.env.APPDATA ?? homedir(), 'terraform.d', 'plugins')
    : join(homedir(), '.terraform.d', 'plugins');
  const os = platform() === 'win32' ? 'windows' : platform() === 'darwin' ? 'darwin' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  return [root, join(root, `${os}_${architecture}`)];
}

export function runCredentialHelper(executable: string, args: readonly string[], input?: string): Promise<string> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(executable, [...args], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    const chunks: Buffer[] = [];
    let length = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > 1024 * 1024) {
        child.kill();
        reject(new Error('Credentials helper response exceeded 1 MiB.'));
        return;
      }
      chunks.push(chunk);
    });
    child.once('error', () => reject(new Error('Unable to start the configured credentials helper.')));
    child.once('close', (code) => {
      if (code !== 0) reject(new Error('The configured credentials helper exited unsuccessfully.'));
      else resolveResult(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
