import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import ignore from 'ignore';
import { loadConfiguration, type ConfigurationLoadResult } from '../config/loader.js';
import type { Block } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import {
  bundleModuleCalls, bundleModuleInputs, bundleVersionSatisfies, downloadBundlePackage,
  parseBundleSource, resolveBundleRegistryComponent, resolveBundleRegistryModule, selectBundleVersion, type BundleSource,
} from '../modules/installer.js';
import type { TerraformValue } from '../runtime/value.js';
import { readStackConfiguration, removedStackAddress, stackAttribute, staticStackString } from './config.js';

interface BundlePackage {
  readonly source: string;
  readonly local: string;
  readonly meta: Readonly<Record<string, string>>;
}

interface BundleVersion {
  readonly source: string;
  readonly deprecation: unknown;
}

interface BundleRegistry {
  readonly source: string;
  readonly versions: Readonly<Record<string, BundleVersion>>;
}

export interface StackSourceBundle {
  readonly terraform_source_bundle: 1;
  readonly packages?: readonly BundlePackage[];
  readonly registry?: readonly BundleRegistry[];
  readonly components?: readonly BundleRegistry[];
}

export class StackBundleError extends Error {
  constructor(readonly diagnostic: Diagnostic) {
    super(diagnostic.detail ?? diagnostic.summary);
  }
}

export function stackBundleDirectory(directory: string): string {
  const data = process.env.TF_DATA_DIR ? resolve(directory, process.env.TF_DATA_DIR) : join(directory, '.terraform');
  return join(data, 'modules');
}

export async function readStackSourceBundle(directory: string): Promise<StackSourceBundle> {
  const filename = join(stackBundleDirectory(directory), 'terraform-sources.json');
  const data: unknown = JSON.parse(await readFile(filename, 'utf8'));
  if (!isRecord(data) || data.terraform_source_bundle !== 1) throw new Error('Invalid Terraform source bundle manifest.');
  const packages: BundlePackage[] = [];
  if (data.packages !== undefined && !Array.isArray(data.packages)) throw new Error('Invalid source bundle packages.');
  for (const entry of data.packages ?? []) {
    if (!isRecord(entry) || typeof entry.source !== 'string' || typeof entry.local !== 'string'
      || !/^[A-Za-z0-9_-]{43}$/.test(entry.local)) throw new Error('Invalid source bundle package.');
    packages.push({ source: entry.source, local: entry.local, meta: isRecord(entry.meta) ? entry.meta as Record<string, string> : {} });
  }
  const registries = (value: unknown): BundleRegistry[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new Error('Invalid source bundle registry.');
    return value.map((entry: unknown) => {
      if (!isRecord(entry) || typeof entry.source !== 'string' || !isRecord(entry.versions)) {
        throw new Error('Invalid source bundle registry entry.');
      }
      const versions: Record<string, BundleVersion> = {};
      for (const [version, selection] of Object.entries(entry.versions)) {
        if (!isRecord(selection) || typeof selection.source !== 'string') throw new Error('Invalid source bundle version.');
        versions[version] = { source: selection.source, deprecation: selection.deprecation ?? null };
      }
      return { source: entry.source, versions };
    });
  };
  const registry = registries(data.registry);
  const components = registries(data.components);
  return { terraform_source_bundle: 1, ...(packages.length ? { packages } : {}),
    ...(registry.length ? { registry } : {}), ...(components.length ? { components } : {}) };
}

export async function resolveInstalledStackSource(
  raw: string, kind: 'module' | 'component', version: string | undefined, parent: string,
  root: string, bundle: StackSourceBundle,
): Promise<{ directory: string; version?: string }> {
  let source: BundleSource;
  try { source = parseBundleSource(raw, kind); } catch (error) {
    throw new StackBundleError({ severity: 'error', summary: 'Invalid source address', detail: errorMessage(error) });
  }
  if (version && source.kind !== 'registry') {
    throw new StackBundleError({ severity: 'error', summary: 'Unsupported version constraints',
      detail: 'Version constraints are supported only for registry sources.' });
  }
  if (source.kind === 'local') {
    const directory = resolve(parent, source.path);
    if (!(await stat(directory).catch(() => undefined))?.isDirectory()) {
      throw new StackBundleError({ severity: 'error', summary: 'Failed to open configuration directory',
        detail: 'open ' + directory + ': no such file or directory' });
    }
    return { directory: await realpath(directory) };
  }
  let selectedVersion: string | undefined;
  if (source.kind === 'registry') {
    const registryAddress = source.address;
    const entry = (kind === 'module' ? bundle.registry : bundle.components)?.find((item) => item.source === registryAddress);
    const available = Object.keys(entry?.versions ?? {}).filter((candidate) => bundleVersionSatisfies(candidate, version));
    if (!available.length) throw incompleteBundle(raw);
    selectedVersion = selectBundleVersion(available, version);
    const selected = entry!.versions[selectedVersion]!;
    const remote = parseBundleSource(selected.source, 'module');
    if (remote.kind !== 'remote') throw incompleteBundle(raw);
    source = { ...remote, ...(source.subdirectory ? { subdirectory: joinSubdirectory(remote.subdirectory, source.subdirectory) } : {}) };
  }
  const address = source.address;
  const entry = bundle.packages?.find((item) => item.source === address);
  if (!entry) throw incompleteBundle(raw);
  const packageDirectory = join(stackBundleDirectory(root), entry.local);
  const directory = resolve(packageDirectory, source.subdirectory ?? '.');
  const actual = await realpath(directory).catch(() => undefined);
  if (!actual || !within(await realpath(stackBundleDirectory(root)), actual)
    || !within(packageDirectory, actual) || !(await stat(actual)).isDirectory()) throw incompleteBundle(raw);
  return { directory: actual, ...(selectedVersion ? { version: selectedVersion } : {}) };
}

function incompleteBundle(source: string): StackBundleError {
  return new StackBundleError({ severity: 'error', summary: 'Incomplete source bundle',
    detail: 'Failed to find local source for ' + source + ': source bundle does not include ' + source
      + '. Run terraform stacks init to fetch dependencies.' });
}

export interface InstallStackSourcesOptions {
  readonly directory: string;
  readonly launchDirectory: string;
  readonly upgrade?: boolean;
}

export async function installStackSources(options: InstallStackSourcesOptions): Promise<StackSourceBundle> {
  const root = resolve(options.directory);
  const destination = stackBundleDirectory(root);
  await mkdir(destination, { recursive: true });
  const packages = new Map<string, BundlePackage>();
  const registries = new Map<string, Map<string, BundleVersion>>();
  const components = new Map<string, Map<string, BundleVersion>>();
  const selections = new Map<string, { version: string; source: string }>();
  const visiting = new Set<string>();

  async function materialize(raw: string, kind: 'module' | 'component', version: string | undefined, parent: string, packageRoot?: string) {
    let source: BundleSource;
    try { source = parseBundleSource(raw, kind); } catch (error) {
      throw new StackBundleError({ severity: 'error', summary: 'Invalid source address', detail: errorMessage(error) });
    }
    if (source.kind === 'local') {
      if (version) throw new StackBundleError({ severity: 'error', summary: 'Invalid version constraint',
        detail: 'Local sources do not support version constraints.' });
      const directory = resolve(parent, source.path);
      const metadata = await stat(directory).catch(() => undefined);
      if (!metadata?.isDirectory()) throw new StackBundleError({ severity: 'error', summary: 'Failed to read configuration directory',
        detail: 'Could not open configuration directory ' + raw + ': no such file or directory.' });
      const canonical = await realpath(directory);
      if (packageRoot && !within(packageRoot, canonical)) throw new StackBundleError({
        severity: 'error', summary: 'Invalid local source', detail: 'A local source cannot leave its remote package.' });
      return { directory: canonical, ...(packageRoot ? { packageRoot } : {}) };
    }
    if (source.kind === 'remote' && version) throw new StackBundleError({ severity: 'error', summary: 'Invalid version constraint',
      detail: 'Only registry sources support version constraints.' });
    let remote: Extract<BundleSource, { kind: 'remote' }>;
    if (source.kind === 'registry') {
      const current = kind === 'module' ? registries : components;
      let versions = current.get(source.address);
      if (!versions) { versions = new Map(); current.set(source.address, versions); }
      const key = JSON.stringify([kind, source.address, version ?? '']);
      let selection = selections.get(key);
      if (!selection) {
        try {
          selection = kind === 'module'
            ? await resolveBundleRegistryModule(source, version, root, options.launchDirectory)
            : await resolveBundleRegistryComponent(source, version, root, options.launchDirectory);
        } catch (error) {
          throw new StackBundleError({ severity: 'error', summary: 'Cannot resolve ' + kind + ' registry package',
            detail: 'Error resolving ' + kind + ' registry source ' + source.address + ': ' + errorMessage(error) });
        }
        selections.set(key, selection);
      }
      const selected = parseBundleSource(selection.source, 'module');
      if (selected.kind !== 'remote') throw new Error('A registry must return a remote source address.');
      versions.set(selection.version, { source: formatRemote(selected), deprecation: versions.get(selection.version)?.deprecation ?? null });
      remote = { ...selected, ...(source.subdirectory ? { subdirectory: joinSubdirectory(selected.subdirectory, source.subdirectory) } : {}) };
    } else remote = source;

    let entry = packages.get(remote.address);
    if (!entry) {
      const staging = await mkdtemp(join(destination, '.package-'));
      try {
        await downloadBundlePackage(remote.address, staging, root, options.launchDirectory);
        const local = await preparePackage(staging);
        const target = join(destination, local);
        const existing = await lstat(target).catch(() => undefined);
        if (existing && !existing.isDirectory()) throw new Error('The source bundle contains an invalid package path.');
        if (!existing) await rename(staging, target);
        entry = { source: remote.address, local, meta: {} };
        packages.set(remote.address, entry);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }
    const packageDirectory = join(destination, entry.local);
    const directory = resolve(packageDirectory, remote.subdirectory ?? '.');
    const metadata = await stat(directory).catch(() => undefined);
    if (!metadata?.isDirectory() || !within(packageDirectory, await realpath(directory))) {
      throw new StackBundleError({ severity: 'error', summary: 'Invalid source subdirectory',
        detail: 'The source package does not contain ' + (remote.subdirectory ?? '.') + '.' });
    }
    return { directory: await realpath(directory), packageRoot: await realpath(packageDirectory) };
  }

  async function visit(directory: string, kind: 'stack' | 'module', packageRoot?: string,
    inputs: ReadonlyMap<string, TerraformValue> = new Map(), configuration?: ConfigurationLoadResult): Promise<void> {
    const canonical = await realpath(directory);
    if (visiting.has(canonical)) throw new StackBundleError({ severity: 'error', summary: 'Source cycle detected',
      detail: 'A source refers to a directory that is already being loaded.' });
    visiting.add(canonical);
    try {
      if (kind === 'stack') {
        const config = await readStackConfiguration(directory);
        const error = config.diagnostics.find((diagnostic) => diagnostic.severity === 'error');
        if (error) throw new StackBundleError(error);
        for (const block of config.blocks) {
          if (block.type !== 'component' && block.type !== 'stack' && block.type !== 'removed') continue;
          const source = staticAttribute(block, 'source');
          if (!source) continue;
          const version = staticAttribute(block, 'version');
          const childKind = block.type === 'stack' || block.type === 'removed' && removedStackAddress(block)?.kind === 'stack'
            ? 'stack' : 'module';
          const child = await materialize(source, childKind === 'module' ? 'module' : 'component', version, directory, packageRoot);
          await visit(child.directory, childKind, child.packageRoot);
        }
      } else {
        const config = configuration ?? await loadConfiguration(directory);
        const error = config.files.flatMap((file) => file.diagnostics).find((diagnostic) => diagnostic.severity === 'error');
        if (error) throw new StackBundleError(error);
        const { scope, calls } = bundleModuleCalls(config, inputs);
        for (const call of calls) {
          if (!call.source) throw new StackBundleError({ severity: 'error', summary: 'Missing module source',
            detail: 'A module source is required.', range: call.block.range });
          const child = await materialize(call.source, 'module', call.version, directory, packageRoot);
          const childConfig = await loadConfiguration(child.directory);
          await visit(child.directory, 'module', child.packageRoot, bundleModuleInputs(call.block, childConfig, scope), childConfig);
        }
      }
    } finally { visiting.delete(canonical); }
  }

  await visit(root, 'stack');
  const entries = (map: Map<string, Map<string, BundleVersion>>): BundleRegistry[] => [...map]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([source, versions]) => ({ source, versions: Object.fromEntries([...versions].sort(([a], [b]) => a.localeCompare(b))) }));
  const result: StackSourceBundle = { terraform_source_bundle: 1,
    ...(packages.size ? { packages: [...packages.values()].sort((a, b) => a.source.localeCompare(b.source)) } : {}),
    ...(registries.size ? { registry: entries(registries) } : {}),
    ...(components.size ? { components: entries(components) } : {}) };
  const filename = join(destination, 'terraform-sources.json');
  const temporary = filename + '.tmp-' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    await rename(temporary, filename);
  } finally { await rm(temporary, { force: true }); }
  return result;
}

function staticAttribute(block: Block, name: string): string | undefined {
  const item = stackAttribute(block, name);
  if (!item) return undefined;
  const value = staticStackString(item.value);
  if (value !== undefined) return value;
  throw new StackBundleError({ severity: 'error', summary: 'Invalid source configuration',
    detail: 'The ' + name + ' argument must be a static string.', range: item.range });
}

function formatRemote(source: Extract<BundleSource, { kind: 'remote' }>): string {
  if (!source.subdirectory) return source.address;
  const query = source.address.indexOf('?');
  return (query < 0 ? source.address : source.address.slice(0, query)) + '//' + source.subdirectory
    + (query < 0 ? '' : source.address.slice(query));
}

function joinSubdirectory(first: string | undefined, second: string): string {
  return first ? first + '/' + second : second;
}

async function preparePackage(root: string): Promise<string> {
  const ignoreFile = await readFile(join(root, '.terraformignore'), 'utf8').catch((error: unknown) => {
    if (isMissingFile(error)) return undefined;
    throw error;
  });
  const rules = ignore().add(ignoreFile === undefined ? ['**/.terraform/*', '!**/.terraform/modules/', '**/.git/'] : ignoreFile);
  const canonicalRoot = await realpath(root);
  const files: string[] = [];
  async function walk(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const name = relative(root, path).split(sep).join('/');
      if (rules.ignores(name + (entry.isDirectory() ? '/' : ''))) {
        await rm(path, { recursive: true, force: true });
        continue;
      }
      const actual = await realpath(path);
      if (!within(canonicalRoot, actual)) throw new Error('A source package contains a link outside its root.');
      if (entry.isDirectory()) await walk(path);
      else {
        const metadata = await stat(path);
        if (!metadata.isFile()) throw new Error('A source package contains an unsupported file.');
        if (name.includes('\n')) throw new Error('A source package contains an invalid file name.');
        files.push(name);
      }
    }
  }
  await walk(root);
  files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const hash = createHash('sha256');
  for (const file of files) {
    const fileHash = createHash('sha256');
    for await (const chunk of createReadStream(join(root, file))) fileHash.update(chunk);
    hash.update(fileHash.digest('hex') + '  ' + file + '\n');
  }
  return hash.digest('base64url');
}

function within(root: string, path: string): boolean {
  const child = relative(root, path);
  return child === '' || child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
