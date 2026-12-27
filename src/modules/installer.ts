import { cliName } from '../cli-name.js';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { extractArchive } from '../files/archive.js';
import type { Block, Expression } from '../hcl/ast.js';
import { loadConfiguration, type ConfigurationLoadResult } from '../config/loader.js';
import { loadAutomaticVariableValues, resolveVariableInput } from '../config/variables.js';
import { staticBoolean } from '../config/validation.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { convertValueToType, parseTypeConstraint } from '../runtime/type-constraints.js';
import { objectValue, type TerraformValue } from '../runtime/value.js';
import { credentialForHost, loadTerraformCliConfiguration, type TerraformCliConfiguration } from '../providers/cli-config.js';
import type { InstanceKey } from '../operations/planning.js';

interface ModuleManifestEntry {
  readonly Key: string;
  readonly Source: string;
  readonly Dir: string;
  readonly Version?: string;
}

interface ModuleManifest {
  readonly Modules: readonly ModuleManifestEntry[];
}

interface ModuleSource {
  readonly kind: 'local' | 'registry' | 'git' | 'archive';
  readonly source: string;
  readonly subdirectory?: string;
  readonly remote?: string;
  readonly query?: URLSearchParams;
  readonly archiveFormat?: 'zip' | 'tar.gz';
}

export type BundleSource =
  | { readonly kind: 'local'; readonly path: string }
  | { readonly kind: 'remote'; readonly address: string; readonly subdirectory?: string }
  | {
      readonly kind: 'registry';
      readonly address: string;
      readonly registry: 'module' | 'component';
      readonly host: string;
      readonly namespace: string;
      readonly name: string;
      readonly system?: string;
      readonly subdirectory?: string;
    };

// Source bundles use package addresses independently of the paths within them.
export function parseBundleSource(value: string, registry: 'module' | 'component'): BundleSource {
  if (!value || value.trim() !== value) throw new Error('A source address must be nonempty and have no surrounding whitespace.');
  if (value.startsWith('./') || value.startsWith('../') || value === '.' || value === '..') {
    if (/[:\\]/.test(value)) throw new Error('Local sources must use relative paths with forward slashes.');
    let canonical = posix.normalize(value).replace(/\/$/, '');
    if (canonical === '.') canonical = './';
    else if (canonical === '..') canonical = '../';
    else if (!canonical.startsWith('../')) canonical = './' + canonical;
    if (canonical !== value) throw new Error('Relative path must be written in canonical form ' + JSON.stringify(canonical) + '.');
    return { kind: 'local', path: canonical };
  }
  const shorthand = /^(github\.com|gitlab\.com)\//.exec(value);
  const gitlabRegistry = shorthand?.[1] === 'gitlab.com' && registry === 'module'
    && !value.includes('?') && splitSubdirectory(value).address.split('/').length === 4;
  if (shorthand && !gitlabRegistry || /^(?:git::|https?:\/\/|ssh:\/\/|git:\/\/)/.test(value)) {
    let expanded = value;
    if (shorthand) {
      const queryStart = value.indexOf('?');
      const path = queryStart < 0 ? value : value.slice(0, queryStart);
      const query = queryStart < 0 ? '' : value.slice(queryStart);
      const parts = path.split('/');
      if (!parts[1] || !parts[2]) throw new Error('A repository shorthand must include an organization and repository.');
      const repository = parts.slice(0, 3).join('/');
      const subpath = parts.slice(parts[3] === '' ? 4 : 3).join('/');
      expanded = 'git::https://' + repository + (repository.endsWith('git') ? '' : '.git')
        + (subpath ? '//' + subpath : '') + query;
    } else if (value.startsWith('ssh://')) {
      throw new Error('SSH repositories must use the git:: source type.');
    }
    const source = parseModuleSource(expanded);
    if (expanded.startsWith('https://') && source.kind === 'git') {
      throw new Error('Git repositories must use the git:: source type.');
    }
    if (source.kind !== 'git' && source.kind !== 'archive' || !source.remote) {
      throw new Error('Invalid remote source ' + JSON.stringify(value) + '.');
    }
    const url = new URL(source.remote);
    if (url.username || url.password || url.hash || url.protocol !== 'https:' && url.protocol !== 'ssh:'
      || source.kind === 'archive' && url.protocol !== 'https:') {
      throw new Error('Remote sources must use an authenticated HTTPS or SSH URL without user information.');
    }
    const query = source.query ?? new URLSearchParams();
    if (source.kind === 'git') {
      if ([...query.keys()].some((key) => key !== 'ref') || query.getAll('ref').length > 1) {
        throw new Error('A Git source may specify only one ref.');
      }
    } else if (query.has('checksum') || query.getAll('archive').length > 1
      || query.has('archive') && !['tgz', 'tar.gz'].includes(query.get('archive') ?? '')
      || !query.has('archive') && !/\.(?:tar\.gz|tgz)$/.test(url.pathname)) {
      throw new Error('An HTTPS source must refer to a gzip-compressed tar archive.');
    }
    let rawQuery = expanded.includes('?') ? expanded.slice(expanded.indexOf('?')) : '';
    if (source.kind === 'archive' && query.has('archive')) {
      if (query.get('archive') === 'tar.gz') query.set('archive', 'tgz');
      query.sort();
      rawQuery = '?' + query.toString();
    }
    const address = (source.kind === 'git' ? 'git::' : '') + source.remote + rawQuery;
    return { kind: 'remote', address, ...(source.subdirectory ? { subdirectory: source.subdirectory } : {}) };
  }
  const { address, subdirectory, query } = splitSubdirectory(value);
  if (value.includes('?') || query.size) throw new Error('Registry sources cannot have a query string.');
  const parts = address.split('/');
  const expected = registry === 'module' ? 3 : 2;
  if (parts.length !== expected && parts.length !== expected + 1) {
    throw new Error('Invalid ' + registry + ' registry source ' + JSON.stringify(value) + '.');
  }
  const host = parts.length === expected + 1 ? parts.shift()! : 'registry.terraform.io';
  if (!/^[A-Za-z0-9.-]+\.[A-Za-z0-9.-]+(?::\d+)?$/.test(host)
    || (registry === 'component' ? ['github.com', 'bitbucket.org', 'gitlab.com'] : ['github.com', 'bitbucket.org']).includes(host.toLowerCase())
    || !parts.every((part) => /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$/.test(part))) {
    throw new Error('Invalid ' + registry + ' registry source ' + JSON.stringify(value) + '.');
  }
  const [namespace, name, system] = parts;
  return { kind: 'registry', registry, address: [host.toLowerCase(), ...parts].join('/'),
    host: host.toLowerCase(), namespace: namespace!, name: name!, ...(system ? { system } : {}),
    ...(subdirectory ? { subdirectory } : {}) };
}

export function bundleVersionSatisfies(version: string, constraint?: string): boolean {
  return versionSatisfies(version, constraint);
}

export function selectBundleVersion(versions: readonly string[], constraint?: string): string {
  return selectModuleVersion(versions, constraint);
}

export async function resolveBundleRegistryModule(
  source: Extract<BundleSource, { kind: 'registry' }>, constraint: string | undefined,
  directory: string, launchDirectory: string,
): Promise<{ version: string; source: string }> {
  if (source.registry !== 'module' || !source.system) throw new Error('A module registry source is required.');
  const configuration = await loadTerraformCliConfiguration(directory, launchDirectory);
  const base = await discoverModuleRegistry(source.host, configuration);
  const address = { namespace: source.namespace, name: source.name, system: source.system };
  const versions = await readRegistryModuleVersions(base, address, configuration);
  const version = selectModuleVersion(versions, constraint);
  return { version, source: await registryModuleSource(base, address, version, configuration) };
}

export async function resolveBundleRegistryComponent(
  source: Extract<BundleSource, { kind: 'registry' }>, constraint: string | undefined,
  directory: string, launchDirectory: string,
): Promise<{ version: string; source: string }> {
  if (source.registry !== 'component') throw new Error('A component registry source is required.');
  const configuration = await loadTerraformCliConfiguration(directory, launchDirectory);
  const discovery = secureUrl('https://' + source.host + '/.well-known/terraform.json');
  const document = asRecord(await fetchJson(discovery, configuration), 'Invalid component registry discovery document.');
  if (typeof document['components.v3'] !== 'string') {
    throw new Error('Component registry ' + source.host + ' does not advertise a components.v3 service.');
  }
  const base = secureUrl(document['components.v3'], discovery);
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  const packagePath = encodeURIComponent(source.namespace) + '/' + encodeURIComponent(source.name) + '/';
  const versions: string[] = [];
  let totalPages = 1;
  for (let page = 1; page <= totalPages; page += 1) {
    if (page > 1000) throw new Error('Component registry returned too many version pages.');
    const endpoint = new URL(packagePath + 'versions', base);
    endpoint.searchParams.set('page[number]', String(page));
    endpoint.searchParams.set('page[size]', '50');
    const response = asRecord(await fetchJson(endpoint, configuration), 'Invalid component registry versions response.');
    if (!Array.isArray(response.data)) throw new Error('Invalid component registry versions response.');
    for (const entry of response.data) {
      if (!entry || typeof entry !== 'object') continue;
      const attributes = (entry as Record<string, unknown>).attributes;
      if (attributes && typeof attributes === 'object' && typeof (attributes as Record<string, unknown>).version === 'string') {
        versions.push((attributes as Record<string, unknown>).version as string);
      }
    }
    const metadata = response.meta as { pagination?: { 'total-pages'?: unknown } } | undefined;
    const count = metadata?.pagination?.['total-pages'];
    if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0) totalPages = count;
  }
  const version = selectModuleVersion(versions, constraint);
  const endpoint = new URL(packagePath + encodeURIComponent(version) + '/download', base);
  return { version, source: await registryDownloadSource(endpoint, configuration) };
}

export async function downloadBundlePackage(address: string, destination: string, directory: string, launchDirectory: string): Promise<void> {
  const source = parseModuleSource(address);
  if (source.kind !== 'git' && source.kind !== 'archive') throw new Error('A remote package source is required.');
  const configuration = await loadTerraformCliConfiguration(directory, launchDirectory);
  await installPackage(source, destination, configuration);
  await rm(join(destination, '.git'), { recursive: true, force: true });
}

export function bundleModuleCalls(configuration: ConfigurationLoadResult, inputs: ReadonlyMap<string, TerraformValue>) {
  const scope = constantModuleScope(configuration, inputs);
  const blocks = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .filter((item): item is Block => item.kind === 'block' && item.type === 'module');
  return { scope, calls: blocks.map((block) => ({
    block, source: moduleArgument(block, 'source', scope), version: moduleArgument(block, 'version', scope),
  })) };
}

export function bundleModuleInputs(
  block: Block, child: ConfigurationLoadResult, scope: Readonly<Record<string, TerraformValue>>,
): ReadonlyMap<string, TerraformValue> {
  return moduleInputValues(block, child, scope);
}

export interface ModuleNode {
  readonly address: string;
  readonly name: string;
  readonly source: string;
  readonly callBlock?: Block;
  readonly instanceKey?: InstanceKey;
  readonly eachMode?: 'list' | 'map';
  readonly version?: string;
  readonly versionConstraint?: string;
  readonly directory: string;
  readonly configuration: ConfigurationLoadResult;
  readonly children: readonly ModuleNode[];
}

export interface ModuleInstallationResult {
  readonly root: ModuleNode;
  readonly configurations: readonly ConfigurationLoadResult[];
}

export interface ModuleInstallOptions {
  readonly directory: string;
  readonly launchDirectory?: string;
  readonly upgrade?: boolean;
  readonly variables?: ReadonlyMap<string, TerraformValue>;
  readonly includeSource?: boolean;
  readonly testModules?: readonly TestModuleCall[];
}

export interface TestModuleCall {
  readonly key: string;
  readonly block: Block;
}

export interface TestModuleSelection {
  readonly directory: string;
  readonly manifestPrefix: string;
}

export async function selectInstalledTestModule(
  directory: string,
  manifestPrefix: string,
  source: string,
): Promise<TestModuleSelection> {
  const rootDirectory = resolve(directory);
  const dataDirectory = process.env.TF_DATA_DIR ? resolve(rootDirectory, process.env.TF_DATA_DIR) : join(rootDirectory, '.terraform');
  const entries = await readModulesManifest(join(dataDirectory, 'modules', 'modules.json'));
  const entry = entries.get(manifestPrefix);
  if (!entry || entry.Source !== source) {
    throw new Error(`Test module ${JSON.stringify(manifestPrefix)} is not installed for the current source. Run ${cliName} init.`);
  }
  const moduleDirectory = manifestDirectory(rootDirectory, entry.Dir);
  if (!await isDirectory(moduleDirectory)) throw new Error(`The installed test module ${JSON.stringify(manifestPrefix)} is missing. Run ${cliName} init.`);
  return { directory: moduleDirectory, manifestPrefix };
}

export async function installModuleTree(
  rootConfiguration: ConfigurationLoadResult,
  options: ModuleInstallOptions,
): Promise<ModuleInstallationResult> {
  const rootDirectory = resolve(options.directory);
  const dataDirectory = process.env.TF_DATA_DIR
    ? resolve(rootDirectory, process.env.TF_DATA_DIR)
    : join(rootDirectory, '.terraform');
  const modulesDirectory = join(dataDirectory, 'modules');
  const manifestFilename = join(modulesDirectory, 'modules.json');
  const previousEntries = await readModulesManifest(manifestFilename);
  let cliConfiguration: Promise<TerraformCliConfiguration> | undefined;
  const loadCliConfiguration = () => cliConfiguration ??= loadTerraformCliConfiguration(
    rootDirectory,
    options.launchDirectory ?? process.cwd(),
  );
  const nextEntries: ModuleManifestEntry[] = [{ Key: '', Source: '', Dir: '.' }];
  const configurations: ConfigurationLoadResult[] = [rootConfiguration];
  const ancestors = new Set([await realpath(rootDirectory)]);
  const rootVariables = options.variables ?? await loadAutomaticVariableValues(rootDirectory);

  const root: ModuleNode = await loadModuleChildren(
    rootConfiguration,
    rootDirectory,
    '',
    ancestors,
    0,
    rootVariables,
  );
  if (options.testModules) {
    for (const call of options.testModules) {
      const separator = call.key.lastIndexOf('.');
      const name = call.key.slice(separator + 1);
      const block: Block = { ...call.block, type: 'module', labels: [name] };
      const synthetic: ConfigurationLoadResult = {
        directory: rootDirectory,
        files: [{
          filename: block.range.filename,
          format: 'hcl',
          diagnostics: [],
          parseResult: { body: { items: [block], range: block.body.range }, diagnostics: [] },
        }],
        diagnostics: [],
      };
      await loadModuleChildren(synthetic, rootDirectory, call.key.slice(0, separator), new Set(), 0, new Map());
    }
  } else {
    const recorded = new Set(nextEntries.map((entry) => entry.Key));
    for (const entry of previousEntries.values()) {
      if (entry.Key.startsWith('test.') && !recorded.has(entry.Key)) nextEntries.push(entry);
    }
  }
  await mkdir(modulesDirectory, { recursive: true });
  await writeModulesManifest(manifestFilename, { Modules: nextEntries });
  return { root, configurations };

  async function loadModuleChildren(
    configuration: ConfigurationLoadResult,
    callerDirectory: string,
    parentAddress: string,
    ancestorDirectories: ReadonlySet<string>,
    depth: number,
    inputValues: ReadonlyMap<string, TerraformValue>,
  ): Promise<ModuleNode> {
    if (depth > 100) throw new Error('Module source nesting exceeds 100 levels.');
    const children: ModuleNode[] = [];
    const moduleBlocks = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
      .filter((item): item is Block => item.kind === 'block' && item.type === 'module');
    const constantScope = constantModuleScope(configuration, inputValues);

    for (const block of moduleBlocks) {
      const name = block.labels[0];
      if (!name || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) {
        throw new Error('Each module block requires a valid module name.');
      }
      const source = moduleArgument(block, 'source', constantScope);
      if (!source) throw new Error(`Module ${JSON.stringify(name)} requires a literal source argument.`);
      const versionConstraint = moduleArgument(block, 'version', constantScope);
      const address = parentAddress ? `${parentAddress}.${name}` : name;
      const parsedSource = parseModuleSource(source);
      const oldEntry = previousEntries.get(address);
      const installed = await resolveModule(parsedSource, {
        address,
        callerDirectory,
        rootDirectory,
        modulesDirectory,
        ...(oldEntry ? { previous: oldEntry } : {}),
        ...(versionConstraint ? { versionConstraint } : {}),
        upgrade: options.upgrade ?? false,
        loadCliConfiguration,
      });
      nextEntries.push({
        Key: address,
        Source: source,
        Dir: relative(rootDirectory, installed.directory).split(sep).join('/') || '.',
        ...(installed.version ? { Version: installed.version } : {}),
      });
      const canonicalDirectory = await realpath(installed.directory);
      if (ancestorDirectories.has(canonicalDirectory)) {
        throw new Error(`Module source cycle detected at ${JSON.stringify(address)}.`);
      }
      const childConfiguration = await loadConfiguration(installed.directory, { checkCoreVersion: true });
      configurations.push(childConfiguration);
      if (childConfiguration.diagnostics.length > 0) {
        const first = childConfiguration.diagnostics[0]!;
        throw new Error(`Module ${JSON.stringify(address)} has invalid configuration: ${first.summary}${first.detail ? `: ${first.detail}` : ''}`);
      }
      const childInputValues = moduleInputValues(block, childConfiguration, constantScope);
      const nextAncestors = new Set(ancestorDirectories);
      nextAncestors.add(canonicalDirectory);
      const childRoot = await loadModuleChildren(
        childConfiguration,
        installed.directory,
        address,
        nextAncestors,
        depth + 1,
        childInputValues,
      );
      children.push({
        ...childRoot,
        name,
        address,
        source,
        callBlock: block,
        ...(installed.version ? { version: installed.version } : {}),
        ...(versionConstraint ? { versionConstraint } : {}),
      });
    }

    return {
      name: parentAddress.split('.').at(-1) ?? '',
      address: parentAddress,
      source: '',
      directory: callerDirectory,
      configuration,
      children,
    };
  }
}

export async function loadInstalledModuleTree(
  rootConfiguration: ConfigurationLoadResult,
  options: Pick<ModuleInstallOptions, 'directory' | 'variables' | 'includeSource'> & {
    readonly moduleDirectory?: string;
    readonly manifestPrefix?: string;
  },
): Promise<ModuleInstallationResult> {
  const rootDirectory = resolve(options.directory);
  const dataDirectory = process.env.TF_DATA_DIR
    ? resolve(rootDirectory, process.env.TF_DATA_DIR)
    : join(rootDirectory, '.terraform');
  const manifestFilename = join(dataDirectory, 'modules', 'modules.json');
  const installedModules = await readModulesManifest(manifestFilename);
  const configurations: ConfigurationLoadResult[] = [rootConfiguration];
  const rootVariables = options.variables ?? await loadAutomaticVariableValues(rootDirectory);
  const moduleDirectory = options.moduleDirectory ?? rootDirectory;
  const ancestors = new Set([await realpath(moduleDirectory)]);
  const root = await loadModuleChildren(rootConfiguration, moduleDirectory, '', ancestors, 0, rootVariables);
  return { root, configurations };

  async function loadModuleChildren(
    configuration: ConfigurationLoadResult,
    callerDirectory: string,
    parentAddress: string,
    ancestorDirectories: ReadonlySet<string>,
    depth: number,
    inputValues: ReadonlyMap<string, TerraformValue>,
  ): Promise<ModuleNode> {
    if (depth > 100) throw new Error('Module source nesting exceeds 100 levels.');
    const children: ModuleNode[] = [];
    const moduleBlocks = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
      .filter((item): item is Block => item.kind === 'block' && item.type === 'module');
    const constantScope = constantModuleScope(configuration, inputValues);

    for (const block of moduleBlocks) {
      const name = block.labels[0];
      if (!name || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) {
        throw new Error('Each module block requires a valid module name.');
      }
      const source = moduleArgument(block, 'source', constantScope);
      if (!source) throw new Error(`Module ${JSON.stringify(name)} requires a literal source argument.`);
      const versionConstraint = moduleArgument(block, 'version', constantScope);
      const address = parentAddress ? `${parentAddress}.${name}` : name;
      const manifestKey = options.manifestPrefix ? `${options.manifestPrefix}.${address}` : address;
      const manifestEntry = installedModules.get(manifestKey);
      if (!manifestEntry || manifestEntry.Source !== source) {
        throw new Error(`Module ${JSON.stringify(address)} is not installed for the current source. Run ${cliName} init to install all modules required by this configuration.`);
      }
      const moduleDirectory = manifestDirectory(rootDirectory, manifestEntry.Dir);
      if (!await isDirectory(moduleDirectory)) {
        throw new Error(`Module ${JSON.stringify(address)} is missing from the installed module directory. Run ${cliName} init to install all modules required by this configuration.`);
      }
      const canonicalDirectory = await realpath(moduleDirectory);
      if (ancestorDirectories.has(canonicalDirectory)) {
        throw new Error(`Module source cycle detected at ${JSON.stringify(address)}.`);
      }
      const childConfiguration = await loadConfiguration(
        moduleDirectory,
        { checkCoreVersion: true, ...(options.includeSource ? { includeSource: true } : {}) },
      );
      if (childConfiguration.diagnostics.length > 0) {
        const first = childConfiguration.diagnostics[0]!;
        throw new Error(`Module ${JSON.stringify(address)} has invalid configuration: ${first.summary}${first.detail ? `: ${first.detail}` : ''}`);
      }
      configurations.push(childConfiguration);
      const childInputValues = moduleInputValues(block, childConfiguration, constantScope);
      const nextAncestors = new Set(ancestorDirectories);
      nextAncestors.add(canonicalDirectory);
      const childRoot = await loadModuleChildren(
        childConfiguration,
        moduleDirectory,
        address,
        nextAncestors,
        depth + 1,
        childInputValues,
      );
      children.push({
        ...childRoot,
        name,
        address,
        source,
        callBlock: block,
        ...(manifestEntry.Version ? { version: manifestEntry.Version } : {}),
        ...(versionConstraint ? { versionConstraint } : {}),
      });
    }

    return {
      name: parentAddress.split('.').at(-1) ?? '',
      address: parentAddress,
      source: '',
      directory: callerDirectory,
      configuration,
      children,
    };
  }
}

async function resolveModule(
  source: ModuleSource,
  options: {
    readonly address: string;
    readonly callerDirectory: string;
    readonly rootDirectory: string;
    readonly modulesDirectory: string;
    readonly previous?: ModuleManifestEntry;
    readonly versionConstraint?: string;
    readonly upgrade: boolean;
    readonly loadCliConfiguration: () => Promise<TerraformCliConfiguration>;
  },
): Promise<{ directory: string; version?: string }> {
  if (source.kind === 'local') {
    if (options.versionConstraint) throw new Error(`Local module ${JSON.stringify(options.address)} does not accept a version constraint.`);
    const localDirectory = resolve(options.callerDirectory, source.source);
    const metadata = await stat(localDirectory).catch(() => undefined);
    if (!metadata?.isDirectory()) throw new Error(`Local module path ${JSON.stringify(source.source)} for ${options.address} is not a directory.`);
    return { directory: await realpath(localDirectory) };
  }
  if (source.kind === 'registry' && !options.upgrade && options.previous?.Source === source.source
    && options.previous.Version && versionSatisfies(options.previous.Version, options.versionConstraint)) {
    const cached = manifestDirectory(options.rootDirectory, options.previous.Dir);
    if (isWithin(options.modulesDirectory, cached) && await isDirectory(cached)) {
      return { directory: cached, version: options.previous.Version };
    }
  }
  if (source.kind !== 'registry' && options.versionConstraint) {
    throw new Error(`Module ${JSON.stringify(options.address)} uses a version constraint with a non-registry source.`);
  }
  if (source.kind !== 'registry' && !options.upgrade
    && options.previous?.Source === source.source) {
    const cached = manifestDirectory(options.rootDirectory, options.previous.Dir);
    if (isWithin(options.modulesDirectory, cached) && await isDirectory(cached)) return { directory: cached };
  }

  const target = join(options.modulesDirectory, ...options.address.split('.'));
  const stagingParent = dirname(target);
  await mkdir(stagingParent, { recursive: true });
  const stagingDirectory = await mkdtemp(join(stagingParent, '.module-install-'));
  try {
    let version: string | undefined;
    let installedSource = source;
    if (source.kind === 'registry') {
      const registry = parseRegistryAddress(source.source);
      const cliConfiguration = await options.loadCliConfiguration();
      const base = await discoverModuleRegistry(registry.host, cliConfiguration);
      const versions = await readRegistryModuleVersions(base, registry, cliConfiguration);
      const selected = selectModuleVersion(versions, options.versionConstraint);
      const downloadUrl = await registryModuleSource(base, registry, selected, cliConfiguration);
      installedSource = parseModuleSource(downloadUrl);
      await installPackage(installedSource, stagingDirectory, cliConfiguration);
      version = selected;
    } else {
      await installPackage(source, stagingDirectory);
    }
    const relativeSubdirectory = await resolveExtractedSubdirectory(stagingDirectory, installedSource);
    if (!await isDirectory(relativeSubdirectory)) {
      throw new Error(`Module source for ${JSON.stringify(options.address)} does not contain directory ${installedSource.subdirectory ?? '.'}.`);
    }
    await replaceDirectory(stagingDirectory, target);
    const installedDirectory = join(target, relative(stagingDirectory, relativeSubdirectory));
    return { directory: installedDirectory, ...(version ? { version } : {}) };
  } finally {
    await rm(stagingDirectory, { recursive: true, force: true });
  }
}

async function installPackage(
  source: ModuleSource,
  stagingDirectory: string,
  cliConfiguration?: TerraformCliConfiguration,
): Promise<void> {
  if (source.kind === 'git') {
    await installGitRepository(source, stagingDirectory);
    return;
  }
  if (source.kind !== 'archive') throw new Error(`Unsupported module distribution source ${JSON.stringify(source.source)}.`);
  const archiveFormat = source.archiveFormat ?? inferArchiveFormat(source.remote ?? source.source, source.query);
  if (!archiveFormat) {
    const redirected = await resolveHttpModuleSource(source, cliConfiguration);
    await installPackage(redirected, stagingDirectory, cliConfiguration);
    return;
  }
  const format = archiveFormat;
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'terraform-module-'));
  const archiveFilename = join(temporaryDirectory, format === 'zip' ? 'package.zip' : 'package.tar.gz');
  try {
    await downloadRemoteArchive(remoteHttpUrl(source), archiveFilename, cliConfiguration);
    await extractArchive(archiveFilename, stagingDirectory, {
      format,
    });
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function installGitRepository(source: ModuleSource, destination: string): Promise<void> {
  const remote = source.remote;
  if (!remote) throw new Error(`Git module source ${JSON.stringify(source.source)} has no repository URL.`);
  const query = source.query ?? new URLSearchParams();
  const ref = query.get('ref');
  const depthText = query.get('depth');
  const depth = depthText === null ? undefined : Number(depthText);
  if (depthText !== null && (!Number.isSafeInteger(depth) || depth! < 1)) {
    throw new Error(`Git module source ${JSON.stringify(source.source)} has an invalid depth.`);
  }
  if (query.has('ref') && !query.get('ref')?.trim()) {
    throw new Error(`Git module source ${JSON.stringify(source.source)} has an empty ref.`);
  }
  if (query.has('submodules') && !['true', 'false'].includes(query.get('submodules') ?? '')) {
    throw new Error(`Git module source ${JSON.stringify(source.source)} has an invalid submodules value.`);
  }
  for (const key of query.keys()) {
    if (!['ref', 'depth', 'submodules'].includes(key)) {
      throw new Error(`Git module source query parameter ${JSON.stringify(key)} is not supported.`);
    }
  }
  if (ref?.startsWith('-') || ref?.includes('\0')) throw new Error(`Git module source ${JSON.stringify(source.source)} has an invalid ref.`);
  await runGit(['init', '--quiet'], destination);
  await runGit(['remote', 'add', 'origin', remote], destination);
  const fetchArgs = ['fetch', '--quiet'];
  if (depth !== undefined) fetchArgs.push('--depth', String(depth));
  fetchArgs.push('origin', ref ?? 'HEAD');
  await runGit(fetchArgs, destination);
  await runGit(['checkout', '--quiet', '--detach', 'FETCH_HEAD'], destination);
  if (query.get('submodules') === 'true') await runGit(['submodule', 'update', '--init', '--recursive'], destination);
}

async function runGit(arguments_: readonly string[], cwd: string): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn('git', [...arguments_], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr.resume();
    child.once('error', (error) => reject(new Error('Git is required to install this module source.', { cause: error })));
    child.once('close', (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error('Git could not install the module source.'));
    });
  });
}

function parseModuleSource(value: string): ModuleSource {
  if (value.startsWith('./') || value.startsWith('../') || isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) {
    return { kind: 'local', source: value };
  }
  if (value.startsWith('github.com/')) return parseGitHubShorthand(value);
  if (value.startsWith('git::')) return parseRemotePackage(value.slice('git::'.length), 'git', value);
  if (value.startsWith('git@') || value.startsWith('ssh://') || value.startsWith('git://')) return parseRemotePackage(value, 'git', value);
  if (/^https?:\/\//.test(value)) {
    const parsed = parseRemotePackage(value, 'archive', value);
    if (parsed.remote?.toLowerCase().endsWith('.git')) return { ...parsed, kind: 'git' };
    return parsed;
  }
  const registry = parseRegistryAddress(value, true);
  return { kind: 'registry', source: registry.source };
}

function parseGitHubShorthand(value: string): ModuleSource {
  const { address, subdirectory, query } = splitSubdirectory(value);
  const parts = address.split('/');
  if (parts.length !== 3 || parts[0] !== 'github.com' || !parts[1] || !parts[2]) {
    throw new Error(`GitHub module source ${JSON.stringify(value)} must identify an owner and repository.`);
  }
  return {
    kind: 'git',
    source: value,
    remote: `https://github.com/${parts[1]}/${parts[2]}.git`,
    ...(subdirectory ? { subdirectory } : {}),
    query,
  };
}

function parseRemotePackage(value: string, kind: 'git' | 'archive', original: string): ModuleSource {
  const { address, subdirectory, query } = splitSubdirectory(value);
  const parsedKind = kind === 'archive' && (address.toLowerCase().endsWith('.git') || address.startsWith('git@') || address.startsWith('ssh://'))
    ? 'git'
    : kind;
  const source: ModuleSource = {
    kind: parsedKind,
    source: original,
    remote: address,
    ...(subdirectory ? { subdirectory } : {}),
    query,
  };
  return source;
}

function splitSubdirectory(value: string): { address: string; subdirectory?: string; query: URLSearchParams } {
  const queryStart = value.indexOf('?');
  const pathname = queryStart < 0 ? value : value.slice(0, queryStart);
  const query = new URLSearchParams(queryStart < 0 ? '' : value.slice(queryStart + 1));
  let delimiter = -1;
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(pathname);
  if (scheme) {
    const authorityStart = scheme[0].length;
    const pathStart = pathname.indexOf('/', authorityStart);
    if (pathStart >= 0) delimiter = pathname.indexOf('//', pathStart);
  } else {
    delimiter = pathname.indexOf('//');
  }
  if (delimiter < 0) return { address: pathname, query };
  const address = pathname.slice(0, delimiter);
  const rawSubdirectory = pathname.slice(delimiter + 2);
  const subdirectory = decodeURIComponent(rawSubdirectory);
  if (subdirectory.includes('\\') || subdirectory.includes('\0') || subdirectory.startsWith('/')
    || subdirectory.split('/').some((part) => part === '..' || part === '.')) {
    throw new Error(`Module source has an unsafe subdirectory ${JSON.stringify(rawSubdirectory)}.`);
  }
  return { address, ...(subdirectory ? { subdirectory } : {}), query };
}

function parseRegistryAddress(value: string, allowShorthand = false): { source: string; host: string; namespace: string; name: string; system: string } {
  const parts = value.split('/');
  let host = 'registry.terraform.io';
  let namespace: string | undefined;
  let name: string | undefined;
  let system: string | undefined;
  if (parts.length === 3 && allowShorthand) {
    namespace = parts[0];
    name = parts[1];
    system = parts[2];
  } else if (parts.length === 4) {
    host = parts[0]!;
    namespace = parts[1]!;
    name = parts[2]!;
    system = parts[3]!;
  } else if (parts.length === 3 && !allowShorthand) {
    namespace = parts[0];
    name = parts[1];
    system = parts[2];
  }
  if (!host || !namespace || !name || !system
    || ![host, namespace, name, system].every((part) => /^[A-Za-z0-9._:-]+$/.test(part) && part !== '.' && part !== '..')) {
    throw new Error(`Module source ${JSON.stringify(value)} is not a valid registry address or supported source URL.`);
  }
  return { source: parts.length === 3 ? `${namespace}/${name}/${system}` : `${host}/${namespace}/${name}/${system}`, host, namespace, name, system };
}

function moduleArgument(block: Block, name: string, scope: Readonly<Record<string, TerraformValue>>): string | undefined {
  const item = block.body.items.find((entry) => entry.kind === 'attribute' && entry.name === name);
  if (item?.kind !== 'attribute') return undefined;
  return constantStringValue(item.value, scope, `Module ${JSON.stringify(block.labels[0] ?? '')} argument ${JSON.stringify(name)}`);
}

function constantModuleScope(
  configuration: ConfigurationLoadResult,
  inputValues: ReadonlyMap<string, TerraformValue>,
): Readonly<Record<string, TerraformValue>> {
  const variables = new Map<string, TerraformValue>();
  const defaults = new Map<string, { readonly expression: Expression; readonly type?: Expression }>();
  const localExpressions = new Map<string, Expression>();
  for (const item of configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])) {
    if (item.kind !== 'block') continue;
    if (item.type === 'variable' && item.labels[0] && hasConstantAttribute(item)) {
      const fallback = item.body.items.find((entry) => entry.kind === 'attribute' && entry.name === 'default');
      const type = item.body.items.find((entry) => entry.kind === 'attribute' && entry.name === 'type');
      const typeExpression = type?.kind === 'attribute' ? type.value : undefined;
      if (fallback?.kind === 'attribute') defaults.set(item.labels[0], {
        expression: fallback.value, ...(typeExpression ? { type: typeExpression } : {}),
      });
      const supplied = inputValues.get(item.labels[0]);
      if (supplied) {
        const value = resolveVariableInput(supplied, typeExpression, item.labels[0]);
        variables.set(item.labels[0], typeExpression ? convertValueToType(value, parseTypeConstraint(typeExpression)) : value);
      }
    }
    if (item.type === 'locals') {
      for (const attribute of item.body.items) {
        if (attribute.kind === 'attribute') localExpressions.set(attribute.name, attribute.value);
      }
    }
  }

  for (const [name, { expression, type }] of defaults) {
    if (variables.has(name)) continue;
    try {
      const value = evaluateExpression(expression, { scope: { var: objectValue(variables) } });
      variables.set(name, type ? convertValueToType(value, parseTypeConstraint(type)) : value);
    } catch {
      // An unused constant default does not affect module source resolution.
    }
  }

  const locals = new Map<string, TerraformValue>();
  for (let pass = 0; pass < localExpressions.size; pass += 1) {
    let changed = false;
    const scope = { var: objectValue(variables), local: objectValue(locals) };
    for (const [name, expression] of localExpressions) {
      if (locals.has(name)) continue;
      try {
        const value = evaluateExpression(expression, { scope });
        if (value.state === 'unknown') continue;
        locals.set(name, value);
        changed = true;
      } catch {
        // Resolve forward references on a later pass when their dependencies are available.
      }
    }
    if (!changed) break;
  }
  return { var: objectValue(variables), local: objectValue(locals) };
}

function moduleInputValues(
  call: Block,
  childConfiguration: ConfigurationLoadResult,
  callerScope: Readonly<Record<string, TerraformValue>>,
): Map<string, TerraformValue> {
  const constantNames = new Set(childConfiguration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .filter((item): item is Block => item.kind === 'block' && item.type === 'variable' && Boolean(item.labels[0]) && hasConstantAttribute(item))
    .map((item) => item.labels[0]!));
  const values = new Map<string, TerraformValue>();
  for (const item of call.body.items) {
    if (item.kind !== 'attribute' || !constantNames.has(item.name)) continue;
    values.set(item.name, evaluateExpression(item.value, { scope: callerScope }));
  }
  return values;
}

function hasConstantAttribute(block: Block): boolean {
  const attribute = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'const');
  if (attribute?.kind !== 'attribute') return false;
  try {
    return staticBoolean(attribute.value);
  } catch {
    return false;
  }
}

function constantStringValue(
  expression: Expression,
  scope: Readonly<Record<string, TerraformValue>>,
  description: string,
): string {
  const value = evaluateExpression(expression, { scope });
  if (value.state !== 'known' || value.type.kind !== 'string' || typeof value.value !== 'string'
    || value.sensitive || value.ephemeral) {
    throw new Error(`${description} must resolve to a known, non-sensitive string.`);
  }
  return value.value;
}

async function discoverModuleRegistry(host: string, cliConfiguration: TerraformCliConfiguration): Promise<URL> {
  const discoveryUrl = secureUrl(`https://${host}/.well-known/terraform.json`);
  const document = asRecord(await fetchJson(discoveryUrl, cliConfiguration), `Module registry discovery for ${host} returned invalid JSON.`);
  if (typeof document['modules.v1'] !== 'string') throw new Error(`Module registry ${host} does not advertise a modules.v1 service.`);
  const base = secureUrl(document['modules.v1'], discoveryUrl);
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  return base;
}

async function readRegistryModuleVersions(
  base: URL,
  address: { readonly namespace: string; readonly name: string; readonly system: string },
  cliConfiguration: TerraformCliConfiguration,
): Promise<string[]> {
  const endpoint = new URL(`${encodeURIComponent(address.namespace)}/${encodeURIComponent(address.name)}/${encodeURIComponent(address.system)}/versions`, base);
  const document = asRecord(await fetchJson(endpoint, cliConfiguration), `Module registry returned invalid versions for ${address.namespace}/${address.name}/${address.system}.`);
  if (!Array.isArray(document.modules) || !document.modules[0] || typeof document.modules[0] !== 'object') return [];
  const module = document.modules[0] as Record<string, unknown>;
  if (!Array.isArray(module.versions)) return [];
  return module.versions.flatMap((entry) => typeof entry === 'object' && entry !== null
    && typeof (entry as Record<string, unknown>).version === 'string'
    ? [(entry as Record<string, unknown>).version as string]
    : []);
}

async function registryModuleSource(
  base: URL,
  address: { readonly namespace: string; readonly name: string; readonly system: string },
  version: string,
  cliConfiguration: TerraformCliConfiguration,
): Promise<string> {
  const endpoint = new URL(
    `${encodeURIComponent(address.namespace)}/${encodeURIComponent(address.name)}/${encodeURIComponent(address.system)}/${encodeURIComponent(version)}/download`,
    base,
  );
  return registryDownloadSource(endpoint, cliConfiguration);
}

async function registryDownloadSource(endpoint: URL, cliConfiguration: TerraformCliConfiguration): Promise<string> {
  const authorization = await authorizationForUrl(endpoint.href, cliConfiguration);
  const response = await fetchResponse(endpoint.href, { ...(authorization ? { authorization } : {}) });
  const source = response.headers.get('x-terraform-get');
  discardResponse(response);
  if (!source) throw new Error(`Module registry download endpoint ${displayModuleUrl(endpoint.href)} did not provide X-Terraform-Get.`);
  if (/^(git::|github\.com\/|git@|ssh:\/\/|git:\/\/)/.test(source)) return source;
  return new URL(source, endpoint).href;
}

async function downloadRemoteArchive(
  url: string,
  filename: string,
  cliConfiguration?: TerraformCliConfiguration,
): Promise<void> {
  const authorization = cliConfiguration ? await authorizationForUrl(url, cliConfiguration) : undefined;
  const response = await fetchResponse(url, {
    signal: AbortSignal.timeout(15 * 60_000),
    allowHttp: true,
    ...(authorization ? { authorization } : {}),
  });
  if (!response.body) throw new Error(`Module source ${displayModuleUrl(url)} returned an empty archive.`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(filename, { flags: 'wx' }));
}

async function resolveHttpModuleSource(source: ModuleSource, cliConfiguration?: TerraformCliConfiguration): Promise<ModuleSource> {
  const requestUrl = remoteHttpUrl(source, true);
  const authorization = cliConfiguration ? await authorizationForUrl(requestUrl, cliConfiguration) : undefined;
  const response = await fetchResponse(requestUrl, {
    headers: { accept: 'text/html, application/json, */*' },
    allowHttp: true,
    ...(authorization ? { authorization } : {}),
  });
  const header = response.headers.get('x-terraform-get');
  if (header !== null) discardResponse(response);
  const address = header ?? terraformGetMeta(await readLimitedResponseText(response, 1024 * 1024));
  if (!address) throw new Error(`Module URL ${displayModuleUrl(requestUrl)} did not provide a Terraform module source.`);
  if (/^(git::|github\.com\/|git@|ssh:\/\/|git:\/\/)/.test(address)) return parseModuleSource(address);
  return parseModuleSource(new URL(address, requestUrl).href);
}

async function readLimitedResponseText(response: Response, maximumBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let result = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return result + decoder.decode();
      size += chunk.value.byteLength;
      if (size > maximumBytes) throw new Error(`Module source response exceeds ${maximumBytes} bytes.`);
      result += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function terraformGetMeta(html: string): string | undefined {
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attributes = new Map<string, string>();
    for (const attribute of match[0].matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      const key = attribute[1]?.toLowerCase();
      const value = attribute[2] ?? attribute[3] ?? attribute[4];
      if (key && value !== undefined) attributes.set(key, decodeHtmlEntities(value));
    }
    if (attributes.get('name')?.toLowerCase() === 'terraform-get') return attributes.get('content');
  }
  return undefined;
}

function decodeHtmlEntities(value: string): string {
  return value.replace(/&(?:amp|quot|apos|lt|gt|#\d+|#x[\da-f]+);/gi, (entity) => {
    const named: Record<string, string> = { '&amp;': '&', '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>' };
    const lower = entity.toLowerCase();
    if (named[lower]) return named[lower];
    const numeric = /^&#(?:x([\da-f]+)|(\d+));$/i.exec(entity);
    if (!numeric) return entity;
    const codePoint = numeric[1] ? Number.parseInt(numeric[1], 16) : Number(numeric[2]);
    return Number.isFinite(codePoint) && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
  });
}

function remoteHttpUrl(source: ModuleSource, terraformGet = false): string {
  const url = new URL(source.remote ?? source.source);
  for (const [key, value] of source.query ?? []) {
    if (key !== 'archive') url.searchParams.append(key, value);
  }
  if (terraformGet) url.searchParams.set('terraform-get', '1');
  return url.href;
}

async function fetchJson(url: URL, cliConfiguration?: TerraformCliConfiguration): Promise<unknown> {
  const authorization = cliConfiguration ? await authorizationForUrl(url.href, cliConfiguration) : undefined;
  const response = await fetchResponse(url.href, {
    headers: { accept: 'application/json' },
    ...(authorization ? { authorization } : {}),
  });
  try {
    return await response.json() as unknown;
  } catch (error) {
    throw new Error(`Module registry endpoint ${displayModuleUrl(url)} returned invalid JSON.`, { cause: error });
  }
}

function discardResponse(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

async function fetchResponse(
  url: string,
  options: RequestInit & { readonly allowHttp?: boolean; readonly authorization?: string } = {},
): Promise<Response> {
  const { allowHttp = false, authorization, ...requestOptions } = options;
  let current = secureUrl(url, undefined, allowHttp);
  const initialOrigin = current.origin;
  let authorizationAllowed = current.protocol === 'https:';
  const headers = new Headers(requestOptions.headers);
  const signal = requestOptions.signal ?? AbortSignal.timeout(60_000);
  for (let redirects = 0; redirects <= 10; redirects += 1) {
    if (current.origin !== initialOrigin || current.protocol !== 'https:') authorizationAllowed = false;
    if (authorizationAllowed && authorization) headers.set('authorization', authorization);
    else headers.delete('authorization');
    const response = await fetch(current, { ...requestOptions, headers, redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      discardResponse(response);
      if (!location) throw new Error(`Module source redirect from ${displayModuleUrl(current)} has no location.`);
      current = secureUrl(location, current, allowHttp);
      continue;
    }
    if (!response.ok && response.status !== 204) {
      discardResponse(response);
      throw new Error(`Module source request to ${displayModuleUrl(current)} failed with HTTP ${response.status}.`);
    }
    return response;
  }
  throw new Error(`Module source request to ${displayModuleUrl(url)} exceeded the redirect limit.`);
}

function secureUrl(value: string, base?: URL, allowHttp = false): URL {
  const url = new URL(value, base);
  const allowedProtocol = url.protocol === 'https:' || (allowHttp && url.protocol === 'http:');
  if (!allowedProtocol || url.username || url.password) {
    throw new Error(`Module registry URLs must use HTTPS without embedded credentials: ${displayModuleUrl(url)}`);
  }
  return url;
}

async function authorizationForUrl(url: string, cliConfiguration: TerraformCliConfiguration): Promise<string | undefined> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') return undefined;
  const token = await credentialForHost(cliConfiguration, parsed.host);
  return token ? `Bearer ${token}` : undefined;
}

function displayModuleUrl(value: string | URL): string {
  const url = new URL(value);
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.href;
}

function inferArchiveFormat(url: string, query?: URLSearchParams): 'zip' | 'tar.gz' | undefined {
  const requested = query?.get('archive')?.toLowerCase();
  if (requested === 'zip' || requested === 'tar.gz' || requested === 'tgz' || requested === 'tar') {
    return requested === 'zip' ? 'zip' : 'tar.gz';
  }
  if (requested === 'false' || requested === '') return undefined;
  const pathname = new URL(url).pathname.toLowerCase();
  if (pathname.endsWith('.zip')) return 'zip';
  if (pathname.endsWith('.tar.gz') || pathname.endsWith('.tgz') || pathname.endsWith('/tarball') || pathname.endsWith('/zipball')) return 'tar.gz';
  return undefined;
}

async function resolveExtractedSubdirectory(stagingDirectory: string, source: ModuleSource): Promise<string> {
  if (!source.subdirectory) return stagingDirectory;
  const root = resolve(stagingDirectory);
  let current = root;
  for (const segment of source.subdirectory.split('/')) {
    const pattern = globSegmentPattern(segment);
    if (pattern) {
      const candidates = (await readdir(current, { withFileTypes: true }))
        .filter((entry) => pattern.test(entry.name))
        .map((entry) => join(current, entry.name));
      if (candidates.length !== 1) {
        throw new Error(`Module subdirectory pattern ${JSON.stringify(segment)} matched ${candidates.length} entries; expected one.`);
      }
      current = candidates[0]!;
    } else {
      current = join(current, segment);
    }
    if (!current.startsWith(`${root}${sep}`)) {
      throw new Error(`Module subdirectory ${JSON.stringify(source.subdirectory)} escapes its archive.`);
    }
  }
  return current;
}

function globSegmentPattern(value: string): RegExp | undefined {
  if (!/[?*[]/.test(value)) return undefined;
  let pattern = '^';
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (character === '*') {
      pattern += '.*';
    } else if (character === '?') {
      pattern += '.';
    } else if (character === '[') {
      const end = value.indexOf(']', index + 1);
      if (end < 0) throw new Error(`Module subdirectory pattern ${JSON.stringify(value)} has an unclosed character range.`);
      const range = value.slice(index + 1, end);
      if (!range) throw new Error(`Module subdirectory pattern ${JSON.stringify(value)} has an empty character range.`);
      pattern += `[${range.startsWith('!') ? `^${range.slice(1)}` : range}]`;
      index = end;
    } else {
      pattern += character.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    }
  }
  return new RegExp(`${pattern}$`);
}

async function replaceDirectory(stagingDirectory: string, targetDirectory: string): Promise<void> {
  await mkdir(dirname(targetDirectory), { recursive: true });
  const backup = `${targetDirectory}.old-${process.pid}-${randomUUID()}`;
  let backedUp = false;
  try {
    try {
      await rename(targetDirectory, backup);
      backedUp = true;
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
    await rename(stagingDirectory, targetDirectory);
    if (backedUp) await rm(backup, { recursive: true, force: true });
  } catch (error) {
    if (backedUp) {
      try {
        await rename(backup, targetDirectory);
      } catch {
        // The previous module remains available at its backup path if rollback is blocked.
      }
    }
    throw error;
  }
}

async function readModulesManifest(filename: string): Promise<Map<string, ModuleManifestEntry>> {
  let source: string;
  try {
    source = await readFile(filename, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return new Map();
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch (error) {
    throw new Error(`Could not parse ${filename}. Run ${cliName} init to rebuild the module cache manifest.`, { cause: error });
  }
  const root = asRecord(parsed, `Module cache manifest ${filename} must contain an object.`);
  if (!Array.isArray(root.Modules)) throw new Error(`Module cache manifest ${filename} has no Modules list.`);
  const entries = new Map<string, ModuleManifestEntry>();
  for (const value of root.Modules) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const item = value as Record<string, unknown>;
    if (typeof item.Key !== 'string' || typeof item.Source !== 'string' || typeof item.Dir !== 'string') continue;
    entries.set(item.Key, {
      Key: item.Key,
      Source: item.Source,
      Dir: item.Dir,
      ...(typeof item.Version === 'string' ? { Version: item.Version } : {}),
    });
  }
  return entries;
}

async function writeModulesManifest(filename: string, manifest: ModuleManifest): Promise<void> {
  const temporary = `${filename}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  try {
    await rename(temporary, filename);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function manifestDirectory(rootDirectory: string, directory: string): string {
  return resolve(rootDirectory, directory);
}

function isWithin(directory: string, candidate: string): boolean {
  const path = relative(resolve(directory), resolve(candidate));
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}

async function isDirectory(directory: string): Promise<boolean> {
  try {
    return (await stat(directory)).isDirectory();
  } catch {
    return false;
  }
}

function versionSatisfies(candidate: string, constraintText: string | undefined): boolean {
  const parsedCandidate = parseSemanticVersion(candidate);
  if (!parsedCandidate) return false;
  const constraints = parseVersionConstraints(constraintText);
  if (parsedCandidate.prerelease.length && !constraints.some((item) => item.version.prerelease.length
    && item.version.major === parsedCandidate.major
    && item.version.minor === parsedCandidate.minor
    && item.version.patch === parsedCandidate.patch)) return false;
  return constraints.every((constraint) => satisfiesVersionConstraint(parsedCandidate, constraint));
}

function selectModuleVersion(versions: readonly string[], constraintText: string | undefined): string {
  const candidates = versions.filter((version) => versionSatisfies(version, constraintText));
  candidates.sort((left, right) => compareSemanticVersions(right, left));
  const result = candidates[0];
  if (!result) throw new Error(`Module registry has no version satisfying ${constraintText ? JSON.stringify(constraintText) : 'the unconstrained requirement'}.`);
  return result;
}

interface SemanticVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
}

interface SemanticConstraint {
  readonly operator: '=' | '!=' | '>' | '>=' | '<' | '<=' | '~>';
  readonly version: SemanticVersion;
  readonly componentCount: number;
}

function parseVersionConstraints(value: string | undefined): SemanticConstraint[] {
  if (!value?.trim()) return [];
  const result: SemanticConstraint[] = [];
  const pattern = /(~>|>=|<=|!=|=|>|<)\s*(\d+(?:\.\d+){1,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/g;
  let remaining = value;
  for (const match of value.matchAll(pattern)) {
    const versionText = match[2]!;
    const version = parseSemanticVersion(versionText);
    if (!version) throw new Error(`Invalid module version constraint ${JSON.stringify(value)}.`);
    result.push({
      operator: match[1] as SemanticConstraint['operator'],
      version,
      componentCount: (versionText.split(/[+-]/, 1)[0] ?? '').split('.').length,
    });
    remaining = remaining.replace(match[0], ' ');
  }
  if (!result.length || /[^\s,]/.test(remaining)) throw new Error(`Invalid module version constraint ${JSON.stringify(value)}.`);
  return result;
}

function parseSemanticVersion(value: string): SemanticVersion | undefined {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3] ?? '0'),
    prerelease: (match[4] ?? '').split('.').filter(Boolean).map((part) => /^\d+$/.test(part) ? Number(part) : part),
  };
}

function satisfiesVersionConstraint(candidate: SemanticVersion, constraint: SemanticConstraint): boolean {
  const comparison = compareSemanticParts(candidate, constraint.version);
  switch (constraint.operator) {
    case '=': return comparison === 0;
    case '!=': return comparison !== 0;
    case '>': return comparison > 0;
    case '>=': return comparison >= 0;
    case '<': return comparison < 0;
    case '<=': return comparison <= 0;
    case '~>': {
      const upper = constraint.componentCount === 2
        ? { major: constraint.version.major + 1, minor: 0, patch: 0, prerelease: [] }
        : { major: constraint.version.major, minor: constraint.version.minor + 1, patch: 0, prerelease: [] };
      return comparison >= 0 && compareSemanticParts(candidate, upper) < 0;
    }
  }
}

function compareSemanticVersions(left: string, right: string): number {
  const leftVersion = parseSemanticVersion(left);
  const rightVersion = parseSemanticVersion(right);
  return leftVersion && rightVersion ? compareSemanticParts(leftVersion, rightVersion) : left.localeCompare(right);
}

function compareSemanticParts(left: SemanticVersion, right: SemanticVersion): number {
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] - right[key];
  }
  if (!left.prerelease.length && right.prerelease.length) return 1;
  if (left.prerelease.length && !right.prerelease.length) return -1;
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index += 1) {
    const leftPart = left.prerelease[index];
    const rightPart = right.prerelease[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;
    if (typeof leftPart === 'number' && typeof rightPart === 'number') return leftPart - rightPart;
    if (typeof leftPart === 'number') return -1;
    if (typeof rightPart === 'number') return 1;
    return leftPart.localeCompare(rightPart);
  }
  return 0;
}

function asRecord(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
