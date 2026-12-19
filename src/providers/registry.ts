import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, copyFile, cp, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { arch, platform, tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as openpgp from 'openpgp';
import { extractArchive } from '../files/archive.js';
import { credentialForHost, loadTerraformCliConfiguration, providerMethodMatches, type ProviderInstallationMethod, type TerraformCliConfiguration } from './cli-config.js';
import { renderProviderLockFile } from './lock-format.js';
import { findInstalledProvider, normalizeProviderSource, readLockedProviderSelections, type InstalledProvider, type LockedProviderSelection, type ProviderRequirement } from './schema.js';

interface RegistryVersion {
  readonly version: string;
  readonly protocols: readonly string[];
  readonly platforms?: readonly { readonly os: string; readonly arch: string }[];
}

interface ProviderDownload {
  readonly filename: string;
  readonly downloadUrl: string;
  readonly shasum: string;
  readonly shasumsUrl?: string;
  readonly signatureUrl?: string;
  readonly signingKeys: readonly string[];
}

interface InstalledSelection extends LockedProviderSelection {
  readonly installed: InstalledProvider;
}

type ProviderPackageSource =
  | { readonly kind: 'registry'; readonly baseUrl: URL }
  | { readonly kind: 'filesystem-unpacked'; readonly directory: string }
  | { readonly kind: 'filesystem-packed'; readonly archive: string }
  | { readonly kind: 'network-mirror'; readonly baseUrl: URL };

interface AvailableProviderVersion {
  readonly version: string;
  readonly protocols?: readonly string[];
  readonly platforms?: readonly { readonly os: string; readonly arch: string }[];
  readonly packageSource: ProviderPackageSource;
}

interface VersionParts {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
  readonly build: string;
}

interface VersionConstraint {
  readonly operator: '=' | '!=' | '>' | '>=' | '<' | '<=' | '~>';
  readonly version: VersionParts;
  readonly componentCount: number;
}

export interface ProviderInstallOptions {
  readonly directory: string;
  readonly launchDirectory?: string;
  readonly upgrade?: boolean;
  readonly lockfileReadonly?: boolean;
  readonly pluginDirectories?: readonly string[];
}

export interface ProviderMirrorPlatform {
  readonly os: string;
  readonly architecture: string;
}

export interface ProviderMirrorOptions {
  readonly directory: string;
  readonly launchDirectory?: string;
  readonly targetDirectory: string;
  readonly platforms: readonly ProviderMirrorPlatform[];
  readonly lockFile: boolean;
}

export interface ProviderMirrorResult {
  readonly providerCount: number;
  readonly packageCount: number;
}

export interface ProviderLockOptions {
  readonly directory: string;
  readonly launchDirectory?: string;
  readonly platforms: readonly ProviderMirrorPlatform[];
  readonly providers?: readonly string[];
  readonly filesystemMirror?: string;
  readonly networkMirror?: URL;
  readonly enablePluginCache?: boolean;
  readonly upgrade?: boolean;
  readonly installPackages?: boolean;
}

export interface ProviderLockResult {
  readonly providerCount: number;
  readonly packageCount: number;
}

export async function mirrorProviderRequirements(
  requirements: readonly ProviderRequirement[],
  options: ProviderMirrorOptions,
): Promise<ProviderMirrorResult> {
  const directory = resolve(options.directory);
  const targetDirectory = resolve(directory, options.targetDirectory);
  const lockedSelections = options.lockFile
    ? await readLockedProviderSelections(directory)
    : new Map<string, LockedProviderSelection>();
  const bySource = new Map<string, ProviderRequirement>();
  for (const requirement of requirements) {
    const source = normalizeProviderSource(requirement.source);
    if (isBuiltInProvider(source)) continue;
    const previous = bySource.get(source);
    const constraints = [previous?.constraints, requirement.constraints].filter((value): value is string => Boolean(value));
    bySource.set(source, {
      localName: previous?.localName ?? requirement.localName,
      source,
      ...(constraints.length ? { constraints: constraints.join(', ') } : {}),
    });
  }

  await mkdir(targetDirectory, { recursive: true });
  const cliConfiguration = bySource.size > 0
    ? await loadTerraformCliConfiguration(directory, options.launchDirectory ?? process.cwd())
    : undefined;
  const failures: string[] = [];
  let packageCount = 0;
  for (const requirement of bySource.values()) {
    const source = requirement.source;
    const locked = options.lockFile ? lockedSelections.get(source) : undefined;
    let selected: AvailableProviderVersion;
    let host: string;
    let namespace: string;
    let type: string;
    try {
      const versions = await listRegistryVersions(source, cliConfiguration!);
      selected = selectMirrorProviderVersion(versions, requirement.constraints, locked?.version, source);
      [host, namespace, type] = source.split('/') as [string, string, string];
      if (!host || !namespace || !type || selected.packageSource.kind !== 'registry') {
        throw new Error(`Provider ${JSON.stringify(source)} has an invalid origin registry source.`);
      }
    } catch (error) {
      failures.push(`Failed to resolve provider ${source}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    for (const target of options.platforms) {
      let stagingDirectory: string | undefined;
      try {
        if (selected.platforms && !selected.platforms.some((item) => item.os === target.os && item.arch === target.architecture)) {
          throw new Error(`Provider ${JSON.stringify(source)} ${selected.version} is not available for ${target.os}_${target.architecture}.`);
        }
        const providerDirectory = join(targetDirectory, host, namespace, type);
        await mkdir(providerDirectory, { recursive: true });
        const archiveFilename = `terraform-provider-${type}_${selected.version}_${target.os}_${target.architecture}.zip`;
        const destination = join(providerDirectory, archiveFilename);
        stagingDirectory = await mkdtemp(join(providerDirectory, '.mirror-package-'));
        const stagingFilename = join(stagingDirectory, archiveFilename);
        const downloadUrl = new URL(
          `${encodeURIComponent(namespace)}/${encodeURIComponent(type)}/${encodeURIComponent(selected.version)}/download/${encodeURIComponent(target.os)}/${encodeURIComponent(target.architecture)}`,
          selected.packageSource.baseUrl,
        );
        const metadata = parseProviderDownload(await fetchJson(downloadUrl, cliConfiguration), source, selected.version);
        await downloadFile(metadata.downloadUrl, stagingFilename);
        const archiveHash = await hashFile(stagingFilename);
        if (archiveHash !== metadata.shasum.toLowerCase()) {
          throw new Error(`Downloaded provider archive checksum did not match registry metadata for ${source} ${selected.version}.`);
        }
        const checksums = await readAndVerifyChecksums(metadata, cliConfiguration!);
        const manifestHash = checksums.get(metadata.filename);
        if (metadata.shasumsUrl && (!manifestHash || manifestHash !== archiveHash)) {
          throw new Error(`Provider checksum manifest did not contain the expected archive for ${source} ${selected.version}.`);
        }
        if (manifestHash && manifestHash !== metadata.shasum.toLowerCase()) {
          throw new Error(`Registry metadata and checksum manifest disagree for ${source} ${selected.version}.`);
        }
        await rm(destination, { force: true });
        await rename(stagingFilename, destination);
        packageCount += 1;
      } catch (error) {
        failures.push(`Failed to mirror ${source} ${selected.version} for ${target.os}_${target.architecture}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (stagingDirectory) await rm(stagingDirectory, { recursive: true, force: true });
      }
    }
  }

  try {
    await writeProviderMirrorIndexes(targetDirectory);
  } catch (error) {
    failures.push(`Failed to update provider mirror indexes: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (failures.length > 0) throw new Error(failures.join('\n'));
  return { providerCount: bySource.size, packageCount };
}

export async function installProviderRequirements(
  requirements: readonly ProviderRequirement[],
  options: ProviderInstallOptions,
): Promise<void> {
  const directory = resolve(options.directory);
  const existingLocks = await readLockedProviderSelections(directory);
  const updatedLocks = new Map(existingLocks);
  const dataDirectory = process.env.TF_DATA_DIR
    ? resolve(directory, process.env.TF_DATA_DIR)
    : join(directory, '.terraform');
  const uniqueRequirements = new Map<string, ProviderRequirement>();
  for (const requirement of requirements) {
    const source = normalizeProviderSource(requirement.source);
    if (isBuiltInProvider(source)) {
      if (source !== 'terraform.io/builtin/terraform') {
        throw new Error('This Terraform release has no built-in provider named ' + JSON.stringify(source.split('/').at(-1)) + '.');
      }
      if (requirement.constraints) throw new Error('Built-in providers do not support explicit version constraints.');
      continue;
    }
    const previous = uniqueRequirements.get(source);
    const constraints = [previous?.constraints, requirement.constraints].filter((value): value is string => Boolean(value));
    uniqueRequirements.set(source, {
      localName: previous?.localName ?? requirement.localName,
      source,
      ...(constraints.length ? { constraints: constraints.join(', ') } : {}),
    });
  }

  const cliConfiguration = uniqueRequirements.size > 0
    ? await loadTerraformCliConfiguration(directory, options.launchDirectory ?? process.cwd(),
      { ignoreProviderInstallation: !!options.pluginDirectories?.length })
    : undefined;
  const installationConfiguration: TerraformCliConfiguration | undefined = cliConfiguration && options.pluginDirectories?.length
    ? {
      ...cliConfiguration,
      providerInstallation: options.pluginDirectories.filter((path) => path !== '').map((path) => ({
        kind: 'filesystem_mirror', path: resolve(directory, path), include: [], exclude: [],
      })),
      impliedFilesystemMirrors: [],
    }
    : cliConfiguration;

  for (const requirement of uniqueRequirements.values()) {
    const source = normalizeProviderSource(requirement.source);
    const previous = existingLocks.get(source);
    if (options.lockfileReadonly && !previous) {
      throw new Error(`Provider ${JSON.stringify(source)} is not recorded in .terraform.lock.hcl, and -lockfile=readonly prevents adding it.`);
    }
    if (options.lockfileReadonly && options.upgrade) {
      throw new Error('Options -upgrade and -lockfile=readonly cannot be used together.');
    }

    const constraints = requirement.constraints;
    const installedFromLock = !options.upgrade && previous
      ? await findInstalledProvider(directory, source, previous.version)
      : undefined;
    if (previous && installedFromLock && await installedPackageMatchesLock(installedFromLock, previous)) {
      if (constraints && !versionSatisfies(installedFromLock.version, constraints)) {
        throw new Error(`Locked provider ${JSON.stringify(source)} ${installedFromLock.version} does not satisfy ${JSON.stringify(constraints)}.`);
      }
      updatedLocks.set(source, {
        source,
        version: previous.version,
        ...(constraints ? { constraints } : {}),
        hashes: previous.hashes,
      });
      continue;
    }

    for (const path of options.pluginDirectories ?? []) {
      if (!path) continue;
      const absolute = resolve(directory, path);
      try {
        if (!(await stat(absolute)).isDirectory()) throw new Error('not a directory');
      } catch (error) {
        throw new Error(`Cannot search provider directory ${JSON.stringify(path)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const selection = await installFromConfiguredSources(requirement, {
      directory,
      dataDirectory,
      cliConfiguration: installationConfiguration!,
      ...(previous && !options.upgrade ? { locked: previous } : {}),
      ...(constraints ? { constraints } : {}),
    });
    if (previous && !options.upgrade && !packageMatchesLock(selection, previous)) {
      throw new Error(`Provider package ${JSON.stringify(source)} ${selection.version} does not match any checksum in .terraform.lock.hcl.`);
    }
    const hashes = [...new Set([
      ...(previous && !options.upgrade ? previous.hashes : []),
      ...selection.hashes,
    ])].sort();
    updatedLocks.set(source, {
      source,
      version: selection.version,
      ...(constraints ? { constraints } : {}),
      hashes,
    });
  }

  if (!options.lockfileReadonly && uniqueRequirements.size > 0) {
    await writeProviderLockFile(directory, updatedLocks);
  }
}

export async function lockProviderRequirements(
  requirements: readonly ProviderRequirement[],
  options: ProviderLockOptions,
): Promise<ProviderLockResult> {
  const directory = resolve(options.directory);
  if (options.filesystemMirror && options.networkMirror) {
    throw new Error('Options -fs-mirror and -net-mirror cannot be used together.');
  }
  const bySource = new Map<string, ProviderRequirement>();
  for (const requirement of requirements) {
    const source = normalizeProviderSource(requirement.source);
    if (isBuiltInProvider(source)) continue;
    const previous = bySource.get(source);
    const constraints = [previous?.constraints, requirement.constraints].filter((value): value is string => Boolean(value));
    bySource.set(source, {
      localName: previous?.localName ?? requirement.localName,
      source,
      ...(constraints.length ? { constraints: constraints.join(', ') } : {}),
    });
  }

  const requestedSources = options.providers?.length
    ? [...new Set(options.providers.map(normalizeProviderSource))]
    : [...bySource.keys()];
  for (const source of requestedSources) {
    if (!bySource.has(source)) throw new Error(`Provider ${JSON.stringify(source)} is not required by the current configuration.`);
  }
  const oldSelections = await readLockedProviderSelections(directory);
  const updatedSelections = new Map(oldSelections);
  if (requestedSources.length === 0) return { providerCount: 0, packageCount: 0 };

  const baseConfiguration = await loadTerraformCliConfiguration(
    directory, options.launchDirectory ?? process.cwd(), { ignoreProviderInstallation: true },
  );
  const providerInstallation: readonly ProviderInstallationMethod[] = options.filesystemMirror
    ? [{ kind: 'filesystem_mirror', path: resolve(directory, options.filesystemMirror), include: [], exclude: [] }]
    : options.networkMirror
      ? [{ kind: 'network_mirror', url: options.networkMirror, include: [], exclude: [] }]
      : [{ kind: 'direct', include: [], exclude: [] }];
  const cliConfiguration: TerraformCliConfiguration = {
    ...baseConfiguration, providerInstallation, impliedFilesystemMirrors: [],
  };
  const providerCacheDirectory = process.env.TF_PLUGIN_CACHE_DIR
    ? resolve(process.env.TF_PLUGIN_CACHE_DIR)
    : baseConfiguration.pluginCacheDirectory;
  let packageCount = 0;

  for (const source of requestedSources) {
    const requirement = bySource.get(source)!;
    const previous = options.upgrade ? undefined : oldSelections.get(source);
    const [host, namespace, type] = source.split('/');
    if (!host || !namespace || !type) throw new Error(`Provider source ${JSON.stringify(source)} is invalid.`);
    let selectedVersion: string | undefined;
    const hashes = new Set(previous?.hashes ?? []);

    for (const target of options.platforms) {
      const discovered = await discoverAvailableProviderVersions(source, {
        namespace,
        type,
        os: target.os,
        architecture: target.architecture,
        cliConfiguration,
      });
      const selected = selectAvailableProviderVersion(
        discovered.versions,
        requirement.constraints,
        previous?.version,
        target.os,
        target.architecture,
        source,
      );
      if (selectedVersion && selectedVersion !== selected.version) {
        throw new Error(`Provider ${JSON.stringify(source)} selected ${selectedVersion} and ${selected.version} across target platforms; the lock file requires one version for every platform.`);
      }
      selectedVersion = selected.version;

      const cachedDirectory = options.enablePluginCache && providerCacheDirectory
        ? await providerCachePackageDirectory(providerCacheDirectory, source, selected.version, target)
        : undefined;
      if (cachedDirectory) {
        hashes.add(`h1:${await hashDirectory(cachedDirectory)}`);
        packageCount += 1;
        continue;
      }

      const dataDirectory = process.env.TF_DATA_DIR
        ? resolve(directory, process.env.TF_DATA_DIR) : join(directory, '.terraform');
      const providerRoot = join(dataDirectory, 'providers', host, namespace, type);
      if (options.installPackages) await mkdir(providerRoot, { recursive: true });
      const stagingDirectory = await mkdtemp(options.installPackages
        ? join(providerRoot, '.lock-') : join(tmpdir(), 'terraform-provider-lock-'));
      try {
        const archiveFilename = join(stagingDirectory, `terraform-provider-${type}_${selected.version}_${target.os}_${target.architecture}.zip`);
        const stagedPlatform = join(stagingDirectory, `${target.os}_${target.architecture}`);
        const packageHashes = await installProviderPackage(selected, {
          archiveFilename,
          stagedPlatform,
          source,
          type,
          os: target.os,
          architecture: target.architecture,
          cliConfiguration,
        });
        const executable = await findProviderExecutable(stagedPlatform, type, target.os);
        if (!executable) {
          throw new Error(`Provider package ${source} ${selected.version} does not contain a provider executable for ${target.os}_${target.architecture}.`);
        }
        if (options.installPackages) {
          if (process.platform !== 'win32') {
            const executableStat = await stat(executable);
            await chmod(executable, (executableStat.mode & 0o777) | 0o111);
          }
          await installStagedPlatform(stagedPlatform, providerRoot, selected.version, target.os + '_' + target.architecture);
        }
        for (const hash of packageHashes) hashes.add(hash);
        packageCount += 1;
      } finally {
        await rm(stagingDirectory, { recursive: true, force: true });
      }
    }

    if (selectedVersion) {
      updatedSelections.set(source, {
        source,
        version: selectedVersion,
        ...(requirement.constraints ? { constraints: requirement.constraints } : {}),
        hashes: [...hashes].sort(),
      });
    }
  }

  if (packageCount > 0) await writeProviderLockFile(directory, updatedSelections);
  return { providerCount: requestedSources.length, packageCount };
}

export async function installedPackageMatchesLock(
  installed: InstalledProvider,
  selection: LockedProviderSelection,
): Promise<boolean> {
  if (selection.hashes.length === 0) return false;
  const packageHash = await hashDirectory(dirname(installed.executable));
  return selection.hashes.includes(`h1:${packageHash}`);
}

function packageMatchesLock(selection: LockedProviderSelection, lock: LockedProviderSelection): boolean {
  if (lock.hashes.length === 0) return false;
  return lock.hashes.some((hash) => selection.hashes.includes(hash));
}

async function installFromConfiguredSources(
  requirement: ProviderRequirement,
  options: {
    readonly directory: string;
    readonly dataDirectory: string;
    readonly cliConfiguration: TerraformCliConfiguration;
    readonly locked?: LockedProviderSelection;
    readonly constraints?: string;
  },
): Promise<InstalledSelection> {
  const source = normalizeProviderSource(requirement.source);
  const [host, namespace, type] = source.split('/');
  if (!host || !namespace || !type) throw new Error(`Provider source ${JSON.stringify(source)} is invalid.`);
  const os = providerOs();
  const architecture = providerArch();
  const discovered = await discoverAvailableProviderVersions(source, {
    namespace,
    type,
    os,
    architecture,
    cliConfiguration: options.cliConfiguration,
  });
  const selected = selectAvailableProviderVersion(
    discovered.versions,
    options.constraints,
    options.locked?.version,
    os,
    architecture,
    source,
  );
  const archiveDirectory = await mkdtemp(join(tmpdir(), 'terraform-provider-'));
  const archiveFilename = join(archiveDirectory, `terraform-provider-${type}_${selected.version}_${os}_${architecture}.zip`);
  const providerRoot = join(options.dataDirectory, 'providers', host, namespace, type);
  await mkdir(providerRoot, { recursive: true });
  const stagingRoot = await mkdtemp(join(providerRoot, `.install-${selected.version}-`));
  try {
    const stagedPlatform = join(stagingRoot, `${os}_${architecture}`);
    const packageHashes = await installProviderPackage(selected, {
      archiveFilename,
      stagedPlatform,
      source,
      type,
      os,
      architecture,
      cliConfiguration: options.cliConfiguration,
    });
    if (options.locked && !packageMatchesLock({ source, version: selected.version, hashes: packageHashes }, options.locked)) {
      throw new Error(`Provider package ${JSON.stringify(source)} ${selected.version} does not match any checksum in .terraform.lock.hcl.`);
    }

    const executable = await findProviderExecutable(stagedPlatform, type, os);
    if (!executable) throw new Error(`Provider archive for ${source} ${selected.version} does not contain a provider executable.`);
    if (process.platform !== 'win32') {
      const executableStat = await stat(executable);
      await chmod(executable, (executableStat.mode & 0o777) | 0o111);
    }
    const packageHash = await hashDirectory(stagedPlatform);
    const hashes = [...new Set([...packageHashes, `h1:${packageHash}`])].sort();

    await installStagedPlatform(stagedPlatform, providerRoot, selected.version, `${os}_${architecture}`);
    const installed = await findInstalledProvider(options.directory, source, selected.version);
    if (!installed) throw new Error(`Provider ${JSON.stringify(source)} ${selected.version} was installed without an executable for ${os}_${architecture}.`);
    return { source, version: selected.version, hashes: [...new Set(hashes)].sort(), installed };
  } finally {
    await Promise.all([
      rm(archiveDirectory, { recursive: true, force: true }),
      rm(stagingRoot, { recursive: true, force: true }),
    ]);
  }
}

interface ProviderPackageInstallOptions {
  readonly archiveFilename: string;
  readonly stagedPlatform: string;
  readonly source: string;
  readonly type: string;
  readonly os: string;
  readonly architecture: string;
  readonly cliConfiguration: TerraformCliConfiguration;
}

async function discoverAvailableProviderVersions(
  source: string,
  options: {
    readonly namespace: string;
    readonly type: string;
    readonly os: string;
    readonly architecture: string;
    readonly cliConfiguration: TerraformCliConfiguration;
  },
): Promise<{ readonly versions: AvailableProviderVersion[] }> {
  const methods: readonly ProviderInstallationMethod[] = options.cliConfiguration.providerInstallation ?? [
    ...options.cliConfiguration.impliedFilesystemMirrors.map((path) => ({
      kind: 'filesystem_mirror' as const,
      path,
      include: [],
      exclude: [],
    })),
    { kind: 'direct', include: [], exclude: [] },
  ];
  const implicitConfiguration = options.cliConfiguration.providerInstallation === undefined;
  const versions: AvailableProviderVersion[] = [];
  let impliedMirrorContainsProvider = false;
  for (const method of methods) {
    if (!providerMethodMatches(method, source)) continue;
    if (method.kind === 'filesystem_mirror') {
      const mirror = await listFilesystemMirrorVersions(method.path, source, options.type, options.os, options.architecture);
      versions.push(...mirror.versions);
      if (implicitConfiguration && mirror.containsProvider) impliedMirrorContainsProvider = true;
      continue;
    }
    if (method.kind === 'network_mirror') {
      versions.push(...await listNetworkMirrorVersions(method, source, options.namespace, options.type, options.cliConfiguration));
      continue;
    }
    if (implicitConfiguration && impliedMirrorContainsProvider) continue;
    versions.push(...await listRegistryVersions(source, options.cliConfiguration));
  }
  return { versions: deduplicateAvailableVersions(versions) };
}

function deduplicateAvailableVersions(versions: readonly AvailableProviderVersion[]): AvailableProviderVersion[] {
  const unique = new Map<string, AvailableProviderVersion>();
  for (const version of versions) {
    if (!unique.has(version.version)) unique.set(version.version, version);
  }
  return [...unique.values()];
}

async function listRegistryVersions(source: string, cliConfiguration: TerraformCliConfiguration): Promise<AvailableProviderVersion[]> {
  const [host, namespace, type] = source.split('/');
  if (!host || !namespace || !type) throw new Error(`Provider source ${JSON.stringify(source)} is invalid.`);
  const baseUrl = await discoverProviderRegistry(host, cliConfiguration);
  const versionsUrl = new URL(`${encodeURIComponent(namespace)}/${encodeURIComponent(type)}/versions`, baseUrl);
  const versionDocument = asRecord(await fetchJson(versionsUrl, cliConfiguration), `Registry returned invalid versions for ${source}.`);
  const versions = Array.isArray(versionDocument.versions)
    ? versionDocument.versions.map(parseRegistryVersion).filter((item): item is RegistryVersion => item !== undefined)
    : [];
  return versions.map((version) => ({ ...version, packageSource: { kind: 'registry', baseUrl } }));
}

async function listNetworkMirrorVersions(
  method: Extract<ProviderInstallationMethod, { readonly kind: 'network_mirror' }>,
  source: string,
  namespace: string,
  type: string,
  cliConfiguration: TerraformCliConfiguration,
): Promise<AvailableProviderVersion[]> {
  const indexUrl = new URL(`${source}/index.json`, method.url);
  const document = await fetchJsonIfFound(indexUrl, cliConfiguration);
  if (document === undefined) return [];
  const index = asRecord(document, `Network mirror returned invalid versions for ${source}.`);
  const available = asRecord(index.versions, `Network mirror returned invalid versions for ${source}.`);
  const versions: AvailableProviderVersion[] = [];
  for (const [version, metadata] of Object.entries(available)) {
    if (!parseVersion(version)) continue;
    asRecord(metadata, `Network mirror returned invalid version metadata for ${source} ${version}.`);
    versions.push({ version, packageSource: { kind: 'network-mirror', baseUrl: method.url } });
  }
  return versions;
}

async function listFilesystemMirrorVersions(
  mirrorPath: string,
  source: string,
  type: string,
  os: string,
  architecture: string,
): Promise<{ readonly containsProvider: boolean; readonly versions: AvailableProviderVersion[] }> {
  const [host, namespace] = source.split('/');
  if (!host || !namespace) return { containsProvider: false, versions: [] };
  const providerDirectory = join(mirrorPath, host, namespace, type);
  const entries = await readDirectoryOrEmpty(providerDirectory);
  let containsProvider = false;
  const versions: AvailableProviderVersion[] = [];
  for (const entry of entries) {
    if (!parseVersion(entry.name) || !await directoryEntryExists(providerDirectory, entry)) continue;
    const versionDirectory = join(providerDirectory, entry.name);
    const platforms = await readDirectoryOrEmpty(versionDirectory);
    const platformDirectories: typeof platforms = [];
    for (const item of platforms) {
      if (await directoryEntryExists(versionDirectory, item)) platformDirectories.push(item);
    }
    if (platformDirectories.length > 0) containsProvider = true;
    const selectedPlatform = platformDirectories.find((item) => item.name === `${os}_${architecture}`);
    if (selectedPlatform) {
      const packageDirectory = join(versionDirectory, selectedPlatform.name);
      if (await findProviderExecutable(packageDirectory, type, os)) {
        versions.push({ version: entry.name, packageSource: { kind: 'filesystem-unpacked', directory: packageDirectory } });
      }
    }
  }

  for (const entry of entries) {
    if (!await fileEntryExists(providerDirectory, entry)) continue;
    const packageInfo = parseMirrorArchiveFilename(entry.name, type);
    if (!packageInfo) continue;
    containsProvider = true;
    if (packageInfo.os === os && packageInfo.architecture === architecture) {
      versions.push({
        version: packageInfo.version,
        packageSource: { kind: 'filesystem-packed', archive: join(providerDirectory, entry.name) },
      });
    }
  }
  return { containsProvider, versions };
}

function parseMirrorArchiveFilename(filename: string, type: string): { version: string; os: string; architecture: string } | undefined {
  const escapedType = type.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^terraform-provider-${escapedType}_(.+)_([^_]+)_([^_]+)\\.zip$`).exec(filename);
  if (!match?.[1] || !match[2] || !match[3] || !parseVersion(match[1])) return undefined;
  return { version: match[1], os: match[2], architecture: match[3] };
}

async function readDirectoryOrEmpty(directory: string): Promise<import('node:fs').Dirent[]> {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }
}

async function directoryEntryExists(parent: string, entry: import('node:fs').Dirent): Promise<boolean> {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return (await stat(join(parent, entry.name))).isDirectory();
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

async function fileEntryExists(parent: string, entry: import('node:fs').Dirent): Promise<boolean> {
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return (await stat(join(parent, entry.name))).isFile();
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

async function discoverProviderRegistry(host: string, cliConfiguration: TerraformCliConfiguration): Promise<URL> {
  const discoveryUrl = httpsUrl(`https://${host}/.well-known/terraform.json`);
  const discovery = asRecord(await fetchJson(discoveryUrl, cliConfiguration), `Provider registry discovery for ${host} returned invalid JSON.`);
  if (typeof discovery['providers.v1'] !== 'string') {
    throw new Error(`Provider registry ${host} does not advertise a providers.v1 service.`);
  }
  const baseUrl = httpsUrl(discovery['providers.v1'], discoveryUrl);
  if (!baseUrl.pathname.endsWith('/')) baseUrl.pathname += '/';
  return baseUrl;
}

function parseRegistryVersion(value: unknown): RegistryVersion | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.version !== 'string' || !parseVersion(item.version)) return undefined;
  const protocols = Array.isArray(item.protocols) ? item.protocols.filter((entry): entry is string => typeof entry === 'string') : [];
  const platforms = Array.isArray(item.platforms)
    ? item.platforms.flatMap((entry) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return [];
      const platformEntry = entry as Record<string, unknown>;
      return typeof platformEntry.os === 'string' && typeof platformEntry.arch === 'string'
        ? [{ os: platformEntry.os, arch: platformEntry.arch }]
        : [];
    })
    : undefined;
  return { version: item.version, protocols, ...(platforms ? { platforms } : {}) };
}

function selectAvailableProviderVersion(
  versions: readonly AvailableProviderVersion[],
  constraintText: string | undefined,
  lockedVersion: string | undefined,
  os: string,
  architecture: string,
  source: string,
): AvailableProviderVersion {
  const constraints = parseConstraints(constraintText);
  const compatible = versions.filter((version) => {
    const hasProviderProtocol = version.protocols === undefined
      || version.protocols.some((protocol) => protocol === '5.0' || protocol === '6.0' || protocol === '5' || protocol === '6');
    const hasPlatform = !version.platforms || version.platforms.some((item) => item.os === os && item.arch === architecture);
    const parsed = parseVersion(version.version);
    const prereleaseMatchesConstraint = parsed ? prereleaseAllowed(parsed, constraints) : false;
    return hasProviderProtocol && hasPlatform && prereleaseMatchesConstraint
      && constraints.every((constraint) => satisfiesConstraint(version.version, constraint));
  });
  if (lockedVersion) {
    const locked = compatible.find((version) => version.version === lockedVersion);
    if (!locked) {
      throw new Error(`Locked provider ${JSON.stringify(source)} ${lockedVersion} is unavailable for ${os}_${architecture} or violates ${constraintText ? JSON.stringify(constraintText) : 'the provider protocol requirements'}.`);
    }
    return locked;
  }
  compatible.sort((left, right) => compareVersions(right.version, left.version));
  const selected = compatible[0];
  if (!selected) {
    throw new Error(`No compatible version of provider ${JSON.stringify(source)} is available for ${os}_${architecture}${constraintText ? ` satisfying ${JSON.stringify(constraintText)}` : ''}.`);
  }
  return selected;
}

function selectMirrorProviderVersion(
  versions: readonly AvailableProviderVersion[],
  constraintText: string | undefined,
  lockedVersion: string | undefined,
  source: string,
): AvailableProviderVersion {
  const constraints = parseConstraints(constraintText);
  const compatible = versions.filter((version) => {
    const hasProviderProtocol = version.protocols === undefined
      || version.protocols.some((protocol) => protocol === '5.0' || protocol === '6.0' || protocol === '5' || protocol === '6');
    const parsed = parseVersion(version.version);
    return hasProviderProtocol && parsed !== undefined && prereleaseAllowed(parsed, constraints)
      && constraints.every((constraint) => satisfiesConstraint(version.version, constraint));
  });
  if (lockedVersion) {
    const locked = compatible.find((version) => version.version === lockedVersion);
    if (!locked) {
      throw new Error(`Locked provider ${JSON.stringify(source)} ${lockedVersion} is unavailable or violates ${constraintText ? JSON.stringify(constraintText) : 'the provider protocol requirements'}.`);
    }
    return locked;
  }
  compatible.sort((left, right) => compareVersions(right.version, left.version));
  const selected = compatible[0];
  if (!selected) {
    throw new Error(`No compatible version of provider ${JSON.stringify(source)} is available${constraintText ? ` satisfying ${JSON.stringify(constraintText)}` : ''}.`);
  }
  return selected;
}

function isBuiltInProvider(source: string): boolean {
  const [host, namespace] = source.split('/');
  return host === 'terraform.io' && namespace === 'builtin';
}

async function writeProviderMirrorIndexes(root: string): Promise<void> {
  const providers = new Map<string, Map<string, Map<string, { filename: string; hash: string }>>>();
  for (const host of await readDirectoryOrEmpty(root)) {
    if (!await directoryEntryExists(root, host)) continue;
    const hostDirectory = join(root, host.name);
    for (const namespace of await readDirectoryOrEmpty(hostDirectory)) {
      if (!await directoryEntryExists(hostDirectory, namespace)) continue;
      const namespaceDirectory = join(hostDirectory, namespace.name);
      for (const providerType of await readDirectoryOrEmpty(namespaceDirectory)) {
        if (!await directoryEntryExists(namespaceDirectory, providerType)) continue;
        const providerDirectory = join(namespaceDirectory, providerType.name);
        const byVersion = new Map<string, Map<string, { filename: string; hash: string }>>();
        for (const archive of await readDirectoryOrEmpty(providerDirectory)) {
          if (!await fileEntryExists(providerDirectory, archive)) continue;
          const parsed = parsePackedMirrorArchive(archive.name, providerType.name);
          if (!parsed) continue;
          let platforms = byVersion.get(parsed.version);
          if (!platforms) {
            platforms = new Map();
            byVersion.set(parsed.version, platforms);
          }
          platforms.set(`${parsed.os}_${parsed.architecture}`, {
            filename: archive.name,
            hash: await hashFile(join(providerDirectory, archive.name)),
          });
        }
        if (byVersion.size > 0) providers.set(`${host.name}/${namespace.name}/${providerType.name}`, byVersion);
      }
    }
  }

  for (const [source, versions] of providers) {
    const [host, namespace, type] = source.split('/');
    if (!host || !namespace || !type) continue;
    const providerDirectory = join(root, host, namespace, type);
    const indexVersions: Record<string, Record<string, never>> = {};
    const versionIndexes = new Map<string, Record<string, { url: string; hashes: string[] }>>();
    for (const [version, platforms] of [...versions].sort(([left], [right]) => compareVersions(left, right))) {
      indexVersions[version] = {};
      const archives: Record<string, { url: string; hashes: string[] }> = {};
      for (const [platform, archive] of [...platforms].sort(([left], [right]) => left.localeCompare(right))) {
        archives[platform] = { url: archive.filename, hashes: [`zh:${archive.hash}`] };
      }
      versionIndexes.set(version, archives);
    }
    await writeJsonAtomically(join(providerDirectory, 'index.json'), { versions: indexVersions });
    for (const [version, archives] of versionIndexes) {
      await writeJsonAtomically(join(providerDirectory, `${version}.json`), { archives });
    }
  }
}

function parsePackedMirrorArchive(
  filename: string,
  providerType: string,
): { version: string; os: string; architecture: string } | undefined {
  const prefix = `terraform-provider-${providerType}_`;
  if (!filename.startsWith(prefix) || !filename.endsWith('.zip')) return undefined;
  const platformAndVersion = filename.slice(prefix.length, -'.zip'.length);
  const architectureSeparator = platformAndVersion.lastIndexOf('_');
  const osSeparator = platformAndVersion.lastIndexOf('_', architectureSeparator - 1);
  if (architectureSeparator < 0 || osSeparator < 0) return undefined;
  const version = platformAndVersion.slice(0, osSeparator);
  const os = platformAndVersion.slice(osSeparator + 1, architectureSeparator);
  const architecture = platformAndVersion.slice(architectureSeparator + 1);
  if (!parseVersion(version) || !os || !architecture) return undefined;
  return { version, os, architecture };
}

async function writeJsonAtomically(filename: string, value: unknown): Promise<void> {
  const directory = dirname(filename);
  const stagingDirectory = await mkdtemp(join(directory, '.mirror-index-'));
  const stagingFilename = join(stagingDirectory, 'index.json');
  try {
    await writeFile(stagingFilename, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await rm(filename, { force: true });
    await rename(stagingFilename, filename);
  } finally {
    await rm(stagingDirectory, { recursive: true, force: true });
  }
}

async function installProviderPackage(
  selected: AvailableProviderVersion,
  options: ProviderPackageInstallOptions,
): Promise<string[]> {
  if (selected.packageSource.kind === 'filesystem-unpacked') {
    await cp(selected.packageSource.directory, options.stagedPlatform, { recursive: true, dereference: true, errorOnExist: true, force: false });
    return [`h1:${await hashDirectory(options.stagedPlatform)}`];
  }

  let hashes: string[] = [];
  if (selected.packageSource.kind === 'filesystem-packed') {
    await copyFile(selected.packageSource.archive, options.archiveFilename);
  } else if (selected.packageSource.kind === 'network-mirror') {
    const metadataUrl = new URL(
      `${options.source}/${encodeURIComponent(selected.version)}.json`,
      selected.packageSource.baseUrl,
    );
    const document = asRecord(await fetchJson(metadataUrl, options.cliConfiguration), `Network mirror returned invalid download information for ${options.source} ${selected.version}.`);
    const archives = asRecord(document.archives, `Network mirror returned invalid archives for ${options.source} ${selected.version}.`);
    const platform = archives[`${options.os}_${options.architecture}`];
    const archive = asRecord(platform, `Network mirror has no package for ${options.source} ${selected.version} on ${options.os}_${options.architecture}.`);
    if (typeof archive.url !== 'string') throw new Error(`Network mirror returned no archive URL for ${options.source} ${selected.version}.`);
    const archiveUrl = httpsUrl(archive.url, metadataUrl);
    const expectedHashes = parseProviderArchiveHashes(archive.hashes, options.source, selected.version);
    await downloadFile(archiveUrl.href, options.archiveFilename);
    await extractArchive(options.archiveFilename, options.stagedPlatform, { format: 'zip' });
    const archiveHash = await hashFile(options.archiveFilename);
    const packageHash = await hashDirectory(options.stagedPlatform);
    verifyProviderArchiveHashes(expectedHashes, archiveHash, packageHash, options.source, selected.version);
    hashes = [...expectedHashes, `zh:${archiveHash}`, `h1:${packageHash}`];
    return [...new Set(hashes)].sort();
  } else {
    const [, namespace, providerType] = options.source.split('/');
    if (!namespace || !providerType) throw new Error(`Provider source ${JSON.stringify(options.source)} is invalid.`);
    const downloadUrl = new URL(
      `${encodeURIComponent(namespace)}/${encodeURIComponent(providerType)}/${encodeURIComponent(selected.version)}/download/${encodeURIComponent(options.os)}/${encodeURIComponent(options.architecture)}`,
      selected.packageSource.baseUrl,
    );
    const metadata = parseProviderDownload(
      await fetchJson(downloadUrl, options.cliConfiguration),
      options.source,
      selected.version,
    );
    await downloadFile(metadata.downloadUrl, options.archiveFilename);
    const archiveHash = await hashFile(options.archiveFilename);
    if (archiveHash !== metadata.shasum.toLowerCase()) {
      throw new Error(`Downloaded provider archive checksum did not match registry metadata for ${options.source} ${selected.version}.`);
    }

    const checksums = await readAndVerifyChecksums(metadata, options.cliConfiguration);
    const manifestHash = checksums.get(metadata.filename);
    if (metadata.shasumsUrl && (!manifestHash || manifestHash !== archiveHash)) {
      throw new Error(`Provider checksum manifest did not contain the expected archive for ${options.source} ${selected.version}.`);
    }
    if (manifestHash && manifestHash !== metadata.shasum.toLowerCase()) {
      throw new Error(`Registry metadata and checksum manifest disagree for ${options.source} ${selected.version}.`);
    }
    await extractArchive(options.archiveFilename, options.stagedPlatform, { format: 'zip' });
    const packageHash = await hashDirectory(options.stagedPlatform);
    hashes = [
      ...[...checksums.values()].map((checksum) => `zh:${checksum}`),
      `zh:${archiveHash}`,
      `h1:${packageHash}`,
    ];
    return [...new Set(hashes)].sort();
  }

  await extractArchive(options.archiveFilename, options.stagedPlatform, { format: 'zip' });
  const archiveHash = await hashFile(options.archiveFilename);
  const packageHash = await hashDirectory(options.stagedPlatform);
  return [`zh:${archiveHash}`, `h1:${packageHash}`];
}

function parseProviderArchiveHashes(value: unknown, source: string, version: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((hash) => typeof hash !== 'string')) {
    throw new Error(`Network mirror returned invalid checksums for ${source} ${version}.`);
  }
  const hashes = value as string[];
  if (hashes.some((hash) => !/^zh:[a-fA-F0-9]{64}$/.test(hash) && !/^h1:[A-Za-z0-9+/]+={0,2}$/.test(hash))) {
    throw new Error(`Network mirror returned an unsupported checksum for ${source} ${version}.`);
  }
  return [...new Set(hashes.map((hash) => hash.startsWith('zh:') ? hash.toLowerCase() : hash))];
}

function verifyProviderArchiveHashes(
  hashes: readonly string[],
  archiveHash: string,
  packageHash: string,
  source: string,
  version: string,
): void {
  if (hashes.length === 0) return;
  const expectedH1 = hashes.find((hash) => hash.startsWith('h1:'));
  const expectedZh = hashes.find((hash) => hash.startsWith('zh:'));
  if (!expectedH1 && !expectedZh) {
    throw new Error(`Network mirror supplied no supported checksum for ${source} ${version}.`);
  }
  if (expectedH1 && expectedH1 !== `h1:${packageHash}`) {
    throw new Error(`Provider package checksum did not match network mirror metadata for ${source} ${version}.`);
  }
  if (!expectedH1 && expectedZh !== `zh:${archiveHash}`) {
    throw new Error(`Provider archive checksum did not match network mirror metadata for ${source} ${version}.`);
  }
}

function parseProviderDownload(value: unknown, source: string, version: string): ProviderDownload {
  const item = asRecord(value, `Registry returned invalid download information for ${source} ${version}.`);
  for (const field of ['filename', 'download_url', 'shasum'] as const) {
    if (typeof item[field] !== 'string') throw new Error(`Registry download information for ${source} ${version} has no ${field}.`);
  }
  const filename = item.filename as string;
  if (filename !== posix.basename(filename) || /[\\/\0]/.test(filename) || filename === '.' || filename === '..') {
    throw new Error(`Registry returned an unsafe archive filename for ${source} ${version}.`);
  }
  const shasum = item.shasum as string;
  if (!/^[a-fA-F0-9]{64}$/.test(shasum)) throw new Error(`Registry returned an invalid SHA-256 checksum for ${source} ${version}.`);
  const signingKeys = extractSigningKeys(item.signing_keys);
  if (typeof item.shasums_signature_url === 'string' && typeof item.shasums_url !== 'string') {
    throw new Error(`Registry supplied a checksum signature without a checksum manifest for ${source} ${version}.`);
  }
  return {
    filename,
    downloadUrl: httpsUrl(item.download_url as string).href,
    shasum,
    ...(typeof item.shasums_url === 'string' ? { shasumsUrl: httpsUrl(item.shasums_url).href } : {}),
    ...(typeof item.shasums_signature_url === 'string' ? { signatureUrl: httpsUrl(item.shasums_signature_url).href } : {}),
    signingKeys,
  };
}

function extractSigningKeys(value: unknown): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
  const publicKeys = (value as Record<string, unknown>).gpg_public_keys;
  if (!Array.isArray(publicKeys)) return [];
  return publicKeys.flatMap((item) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return [];
    const armor = (item as Record<string, unknown>).ascii_armor;
    return typeof armor === 'string' && armor.includes('BEGIN PGP PUBLIC KEY BLOCK') ? [armor] : [];
  });
}

async function readAndVerifyChecksums(
  metadata: ProviderDownload,
  cliConfiguration: TerraformCliConfiguration,
): Promise<Map<string, string>> {
  if (!metadata.shasumsUrl) return new Map([[metadata.filename, metadata.shasum.toLowerCase()]]);
  const authorization = await authorizationForUrl(metadata.shasumsUrl, cliConfiguration);
  const response = await fetchResponse(metadata.shasumsUrl, {
    ...(authorization ? { authorization } : {}),
  });
  const contents = await response.text();
  const checksums = new Map<string, string>();
  for (const line of contents.split(/\r?\n/)) {
    const match = /^([a-fA-F0-9]{64})[ \t]+\*?(.+?)\s*$/.exec(line);
    if (match?.[1] && match[2]) checksums.set(posix.basename(match[2]), match[1].toLowerCase());
  }
  if (!checksums.size) throw new Error('Provider checksum manifest contains no SHA-256 entries.');
  if (metadata.signatureUrl) await verifyChecksumSignature(contents, metadata.signatureUrl, metadata.signingKeys, cliConfiguration);
  return checksums;
}

async function verifyChecksumSignature(
  contents: string,
  signatureUrl: string,
  keyArmors: readonly string[],
  cliConfiguration: TerraformCliConfiguration,
): Promise<void> {
  if (keyArmors.length === 0) throw new Error('Provider registry supplied a checksum signature without any public signing keys.');
  const authorization = await authorizationForUrl(signatureUrl, cliConfiguration);
  const response = await fetchResponse(signatureUrl, {
    ...(authorization ? { authorization } : {}),
  });
  const signatureBytes = new Uint8Array(await response.arrayBuffer());
  const signatureText = new TextDecoder().decode(signatureBytes);
  const signature = signatureText.includes('BEGIN PGP SIGNATURE')
    ? await openpgp.readSignature({ armoredSignature: signatureText })
    : await openpgp.readSignature({ binarySignature: signatureBytes });
  const verificationKeys = await Promise.all(keyArmors.map((armoredKey) => openpgp.readKey({ armoredKey })));
  const message = await openpgp.createMessage({ binary: new TextEncoder().encode(contents) });
  const result = await openpgp.verify({ message, signature, verificationKeys });
  let verified = false;
  for (const item of result.signatures) {
    try {
      await item.verified;
      verified = true;
    } catch {
      // Another advertised registry key may be the signer.
    }
  }
  if (!verified) throw new Error('Provider checksum manifest signature could not be verified with the registry signing keys.');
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
    throw new Error(`Registry endpoint ${url.href} returned invalid JSON.`, { cause: error });
  }
}

async function fetchJsonIfFound(url: URL, cliConfiguration: TerraformCliConfiguration): Promise<unknown | undefined> {
  try {
    return await fetchJson(url, cliConfiguration);
  } catch (error) {
    if (error instanceof HttpStatusError && error.status === 404) return undefined;
    throw error;
  }
}

class HttpStatusError extends Error {
  constructor(readonly status: number, url: string) {
    super(`Registry request to ${displayUrl(url)} failed with HTTP ${status}.`);
    this.name = 'HttpStatusError';
  }
}

async function authorizationForUrl(url: string, cliConfiguration: TerraformCliConfiguration): Promise<string | undefined> {
  const token = await credentialForHost(cliConfiguration, new URL(url).host);
  return token ? `Bearer ${token}` : undefined;
}

async function fetchResponse(url: string, init: RequestInit & { readonly authorization?: string } = {}): Promise<Response> {
  let current = httpsUrl(url);
  const initialOrigin = current.origin;
  let authorizationAllowed = true;
  const { authorization, ...requestInit } = init;
  const headers = new Headers(requestInit.headers);
  const signal = init.signal ?? AbortSignal.timeout(60_000);
  for (let redirects = 0; redirects <= 10; redirects += 1) {
    if (current.origin !== initialOrigin) authorizationAllowed = false;
    if (authorizationAllowed && authorization) headers.set('authorization', authorization);
    else headers.delete('authorization');
    const response = await fetch(current, { ...requestInit, headers, redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error(`Registry redirect from ${displayUrl(current.href)} has no location.`);
      current = httpsUrl(location, current);
      continue;
    }
    if (!response.ok) throw new HttpStatusError(response.status, current.href);
    return response;
  }
  throw new Error(`Registry request to ${displayUrl(url)} exceeded the redirect limit.`);
}

function httpsUrl(value: string, base?: URL): URL {
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error(`Provider registry URLs must use HTTPS without embedded credentials: ${displayUrl(url.href)}`);
  }
  return url;
}

async function downloadFile(url: string, filename: string): Promise<void> {
  const response = await fetchResponse(url, { signal: AbortSignal.timeout(15 * 60_000) });
  if (!response.body) throw new Error(`Provider download at ${displayUrl(url)} has no response body.`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(filename, { flags: 'wx' }));
}

function displayUrl(value: string | URL): string {
  const url = new URL(value);
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.href;
}

async function findProviderExecutable(directory: string, providerType: string, targetOs = providerOs()): Promise<string | undefined> {
  const entries = await readdir(directory, { withFileTypes: true });
  const prefix = `terraform-provider-${providerType}`;
  for (const entry of entries) {
    if (!entry.name.startsWith(prefix) || (targetOs === 'windows' ? !entry.name.endsWith('.exe') : entry.name.endsWith('.exe'))) continue;
    const filename = join(directory, entry.name);
    try {
      if ((await stat(filename)).isFile()) return filename;
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
  }
  return undefined;
}

async function providerCachePackageDirectory(
  cacheDirectory: string,
  source: string,
  version: string,
  target: ProviderMirrorPlatform,
): Promise<string | undefined> {
  const [host, namespace, type] = source.split('/');
  if (!host || !namespace || !type) return undefined;
  const packageDirectory = join(cacheDirectory, host, namespace, type, version, `${target.os}_${target.architecture}`);
  try {
    if (!(await stat(packageDirectory)).isDirectory()) return undefined;
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }
  return await findProviderExecutable(packageDirectory, type, target.os) ? packageDirectory : undefined;
}

async function installStagedPlatform(stagedPlatform: string, providerRoot: string, version: string, platformDirectory: string): Promise<void> {
  const versionDirectory = join(providerRoot, version);
  const target = join(versionDirectory, platformDirectory);
  await mkdir(versionDirectory, { recursive: true });
  const backup = `${target}.old-${process.pid}-${Date.now()}`;
  let backedUp = false;
  try {
    try {
      await rename(target, backup);
      backedUp = true;
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
    await rename(stagedPlatform, target);
    if (backedUp) await rm(backup, { recursive: true, force: true });
  } catch (error) {
    if (backedUp) {
      try {
        await rename(backup, target);
      } catch {
        // Keep the original installation at the backup path if rollback is blocked.
      }
    }
    throw error;
  }
}

async function hashFile(filename: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function hashDirectory(directory: string): Promise<string> {
  const files: string[] = [];
  async function walk(current: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const filename = join(current, entry.name);
      if (entry.isDirectory()) await walk(filename);
      else if (entry.isFile()) files.push(filename);
      else throw new Error(`Provider package contains an unsupported filesystem entry at ${filename}.`);
    }
  }
  await walk(directory);
  files.sort((left, right) => Buffer.compare(
    Buffer.from(relative(directory, left).split(sep).join('/')),
    Buffer.from(relative(directory, right).split(sep).join('/')),
  ));
  const records: string[] = [];
  for (const filename of files) {
    const digest = await hashFile(filename);
    const name = relative(directory, filename).split(sep).join('/');
    records.push(`${digest}  ${name}\n`);
  }
  return createHash('sha256').update(records.join('')).digest('base64');
}

async function writeProviderLockFile(directory: string, selections: ReadonlyMap<string, LockedProviderSelection>): Promise<void> {
  const filename = join(directory, '.terraform.lock.hcl');
  const temporary = filename + '.tmp-' + process.pid + '-' + Date.now();
  await writeFile(temporary, renderProviderLockFile(selections), { encoding: 'utf8', flag: 'wx' });
  try {
    await rename(temporary, filename);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function parseConstraints(value: string | undefined): VersionConstraint[] {
  if (!value?.trim()) return [];
  const constraints: VersionConstraint[] = [];
  const pattern = /^\s*(?:(~>|>=|<=|!=|=|>|<)\s*)?(\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\s*$/;
  for (const part of value.split(',')) {
    const match = pattern.exec(part);
    if (!match?.[2]) throw new Error(`Invalid provider version constraint ${JSON.stringify(value)}.`);
    const operator = (match[1] ?? '=') as VersionConstraint['operator'];
    const versionText = match[2]!;
    const version = parseVersion(/^\d+(?:[-+]|$)/.test(versionText) ? versionText.replace(/^(\d+)/, '$1.0') : versionText);
    if (!version) throw new Error(`Invalid provider version constraint ${JSON.stringify(value)}.`);
    constraints.push({ operator, version, componentCount: (versionText.split(/[+-]/, 1)[0] ?? '').split('.').length });
  }
  return constraints;
}

export function versionSatisfies(version: string, constraintsText: string): boolean {
  const candidate = parseVersion(version);
  if (!candidate) return false;
  const constraints = parseConstraints(constraintsText);
  return prereleaseAllowed(candidate, constraints) && constraints.every((constraint) => satisfiesConstraint(version, constraint));
}

function prereleaseAllowed(version: VersionParts, constraints: readonly VersionConstraint[]): boolean {
  if (!version.prerelease.length) return true;
  return constraints.some((constraint) => constraint.version.prerelease.length > 0
    && constraint.version.major === version.major
    && constraint.version.minor === version.minor
    && constraint.version.patch === version.patch);
}

function satisfiesConstraint(versionText: string, constraint: VersionConstraint): boolean {
  const candidate = parseVersion(versionText);
  if (!candidate) return false;
  const compared = compareVersionParts(candidate, constraint.version);
  switch (constraint.operator) {
    case '=': return compared === 0;
    case '!=': return compared !== 0;
    case '>': return compared > 0;
    case '>=': return compared >= 0;
    case '<': return compared < 0;
    case '<=': return compared <= 0;
    case '~>': {
      const lowerBound = compared >= 0;
      const upper = constraint.componentCount <= 2
        ? { major: constraint.version.major + 1, minor: 0, patch: 0, prerelease: [], build: '' }
        : { major: constraint.version.major, minor: constraint.version.minor + 1, patch: 0, prerelease: [], build: '' };
      return lowerBound && compareVersionParts(candidate, upper) < 0;
    }
  }
}

function parseVersion(value: string): VersionParts | undefined {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(value);
  if (!match) return undefined;
  const prerelease = (match[4] ?? '').split('.').filter(Boolean).map((part) => /^\d+$/.test(part) ? Number(part) : part);
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3] ?? '0'),
    prerelease,
    build: match[5] ?? '',
  };
}

function compareVersions(left: string, right: string): number {
  const leftParsed = parseVersion(left);
  const rightParsed = parseVersion(right);
  if (!leftParsed || !rightParsed) return left.localeCompare(right);
  return compareVersionParts(leftParsed, rightParsed);
}

function compareVersionParts(left: VersionParts, right: VersionParts): number {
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

function providerOs(): string {
  const value = platform();
  if (value === 'win32') return 'windows';
  if (value === 'darwin') return 'darwin';
  return value;
}

function providerArch(): string {
  const value = arch();
  if (value === 'x64') return 'amd64';
  if (value === 'ia32') return '386';
  return value;
}

function asRecord(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
