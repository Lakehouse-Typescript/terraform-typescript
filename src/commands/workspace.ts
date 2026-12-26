import { cliName } from '../cli-name.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { loadConfiguration } from '../config/loader.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import {
  currentWorkspace,
  isValidWorkspaceName,
  localStateLocation,
  setCurrentWorkspace,
  type LocalStateLocation,
} from '../state/local-backend.js';
import { acquireStateLocationLock, initializeStateLocation, listStateLocationWorkspaces, readStateLocation, writeStateLocation } from '../state/backend.js';
import { isLocalStateLocation } from '../state/legacy-paths.js';
import { deleteGcsState } from '../state/gcs-backend.js';
import { deleteAzureState } from '../state/azure-backend.js';
import { deleteS3State } from '../state/s3-backend.js';
import { deletePgState } from '../state/pg-backend.js';
import { deleteConsulState } from '../state/consul-backend.js';
import { deleteKubernetesLease, deleteKubernetesState } from '../state/kubernetes-backend.js';
import { deleteOciState } from '../state/oci-backend.js';
import { deleteOssState } from '../state/oss-backend.js';
import { deleteCosState } from '../state/cos-backend.js';
import { deleteInmemState } from '../state/inmem-backend.js';
import { deleteHcpWorkspace, ensureHcpWorkspace } from '../state/hcp-backend.js';
import { emptyStateSource, readStateFile } from '../state/statefile.js';

export async function workspaceCommand(args: readonly string[] = []): Promise<number> {
  const [subcommand, ...parameters] = args;
  if (!['list', 'new', 'select', 'delete'].includes(subcommand ?? '')) {
    process.stderr.write(`Usage: ${cliName} workspace <list|new|select|delete|show> [NAME]\n`);
    return 1;
  }

  const root = resolve(process.cwd());
  let configuration;
  try {
    configuration = await loadConfiguration(root);
  } catch (error) {
    process.stderr.write(`Error loading configuration: ${message(error)}\n`);
    return 1;
  }
  if (configuration.diagnostics.length) {
    for (const diagnostic of configuration.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
    return 1;
  }

  try {
    const selected = await currentWorkspace(root);
    const selectedLocation = localStateLocation(root, configuration, selected);
    const names = new Set(await listStateLocationWorkspaces(selectedLocation));

    if (subcommand === 'list') {
      for (const name of [...names].sort((left, right) => left === 'default' ? -1 : right === 'default' ? 1 : left.localeCompare(right))) {
        process.stdout.write(`${name === selected ? '* ' : '  '}${name}\n`);
      }
      return 0;
    }

    if (subcommand === 'select') {
      const options = parseWorkspaceSelectOptions(parameters);
      const { name } = options;
      if (name === selected) return 0;
      const location = localStateLocation(root, configuration, name);
      if (!names.has(name) && (name !== 'default' || selectedLocation.hcp)) {
        if (!options.orCreate) {
          process.stderr.write(`Workspace ${JSON.stringify(name)} does not exist.\n`);
          return 1;
        }
        await createWorkspaceLocation(location);
        await setCurrentWorkspace(root, name);
        process.stdout.write(`Created and switched to workspace ${JSON.stringify(name)}.\n`);
        return 0;
      }
      await setCurrentWorkspace(root, name);
      process.stdout.write(`Switched to workspace ${JSON.stringify(name)}.\n`);
      return 0;
    }

    if (subcommand === 'new') {
      const options = parseWorkspaceNewOptions(parameters);
      const { name } = options;
      if (names.has(name) || name === 'default') {
        process.stderr.write(`Workspace ${JSON.stringify(name)} already exists.\n`);
        return 1;
      }
      const location = localStateLocation(root, configuration, name);
      let seed: string | undefined;
      if (options.statePath !== undefined) {
        const source = await readStateFile(resolve(root, options.statePath));
        if (source.diagnostics.length > 0) {
          for (const diagnostic of source.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
          return 1;
        }
        if (!source.found) throw new Error(`State file ${JSON.stringify(options.statePath)} does not exist.`);
        seed = source.source;
      }
      await createWorkspaceLocation(location, options, seed);
      if (options.select) await setCurrentWorkspace(root, name);
      process.stdout.write(options.select
        ? `Created and switched to workspace ${JSON.stringify(name)}.\n`
        : `Created workspace ${JSON.stringify(name)}.\n`);
      return 0;
    }

    const { name, force } = parseWorkspaceDeleteOptions(parameters);
    const location = localStateLocation(root, configuration, name);

    if (name === 'default') {
      process.stderr.write('The default workspace cannot be deleted.\n');
      return 1;
    }
    if (name === selected) {
      process.stderr.write(`Workspace ${JSON.stringify(name)} is currently selected.\n`);
      return 1;
    }
    if (!names.has(name)) {
      process.stderr.write(`Workspace ${JSON.stringify(name)} does not exist.\n`);
      return 1;
    }
    await deleteWorkspaceLocation(location, force);
    process.stdout.write(`Deleted workspace ${JSON.stringify(name)}.\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error managing workspace: ${message(error)}\n`);
    return 1;
  }
}

async function deleteWorkspaceLocation(location: LocalStateLocation, force: boolean): Promise<void> {
  const local = isLocalStateLocation(location);
  // HCP, Azure and in-memory deletion use their own backend checks.
  const release = location.hcp || location.azure || location.inmem
    ? undefined : await acquireStateLocationLock(location, 0, 'workspace delete');
  try {
    const files = local ? await localWorkspaceFiles(location) : undefined;
    const state = await readStateLocation(location);
    if (state.diagnostics.length) throw new Error(state.diagnostics.map(formatDiagnostic).join('\n'));
    if (!force && (state.state!.resources.length || state.state!.outputs.properties.length)) {
      throw new Error(`Workspace ${JSON.stringify(location.workspace)} contains state. Use -force to remove its state.`);
    }
    if (files) {
      for (const file of files) await unlink(file);
    } else if (location.hcp) await deleteHcpWorkspace(location.hcp, force);
    else if (location.azure) await deleteAzureState(location.azure);
    else if (location.inmem) deleteInmemState(location.inmem);
    else if (location.s3) await deleteS3State(location.s3);
    else if (location.gcs) await deleteGcsState(location.gcs);
    else if (location.pg) await deletePgState(location.pg);
    else if (location.consul) await deleteConsulState(location.consul);
    else if (location.kubernetes) await deleteKubernetesState(location.kubernetes);
    else if (location.oci) await deleteOciState(location.oci);
    else if (location.oss) await deleteOssState(location.oss);
    else if (location.cos) await deleteCosState(location.cos);
    else throw new Error('The backend does not support workspace deletion.');
  } finally {
    await release?.();
  }
  // An arriving writer may already own a new lock. Never remove the directory recursively.
  if (local) await rmdir(dirname(location.filename));
  if (location.kubernetes) await deleteKubernetesLease(location.kubernetes);
}

async function localWorkspaceFiles(location: LocalStateLocation): Promise<string[]> {
  const directory = dirname(location.filename);
  const state = basename(location.filename);
  const backup = state + '.backup';
  const files = new Set<string>();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === state + '.lock') continue;
    const path = join(directory, entry.name);
    if (path === location.defaultFilename) {
      throw new Error(`Cannot delete workspace ${JSON.stringify(location.workspace)} because it shares the default state path.`);
    }
    if (!entry.isFile() || (entry.name !== state && entry.name !== backup)) {
      throw new Error(`Cannot delete workspace ${JSON.stringify(location.workspace)}. Move ${JSON.stringify(path)} out of the workspace first.`);
    }
    files.add(entry.name);
  }
  // Remove the current state last so a backup removal failure leaves it intact.
  return [backup, state].filter((name) => files.has(name)).map((name) => join(directory, name));
}

async function createWorkspaceLocation(
  location: LocalStateLocation,
  options: { readonly lock: boolean; readonly lockTimeoutMs: number } = { lock: true, lockTimeoutMs: 0 },
  seed?: string,
): Promise<void> {
  const local = isLocalStateLocation(location);
  const directory = dirname(location.filename);
  if (local) {
    // Reserve the name even if another creator listed the same workspaces.
    await mkdir(dirname(directory), { recursive: true });
    try {
      await mkdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw new Error(`Workspace ${JSON.stringify(location.workspace)} already exists.`);
    }
  } else {
    if (location.hcp) await ensureHcpWorkspace(location.hcp, true);
    else await initializeStateLocation(location);
    if (seed === undefined) return;
  }

  try {
    const release = options.lock || location.hcp
      ? await acquireStateLocationLock(location, options.lockTimeoutMs, 'workspace new') : undefined;
    try {
      if (local) {
        const current = await readStateLocation(location);
        if (current.diagnostics.length) throw new Error(current.diagnostics.map(formatDiagnostic).join('\n'));
        if (current.found) throw new Error(`Workspace ${JSON.stringify(location.workspace)} already exists.`);
      }
      await writeStateLocation(location, seed ?? emptyStateSource(randomUUID()), null);
    } finally {
      await release?.();
    }
  } catch (error) {
    // Only undo our reservation if no state or concurrent writer remains.
    if (local) await rmdir(directory).catch(() => undefined);
    throw error;
  }
}

function parseWorkspaceDeleteOptions(args: readonly string[]): { readonly name: string; readonly force: boolean } {
  let force = false;
  const names: string[] = [];
  for (const argument of args) {
    if (argument === '-force' || argument === '-force=true') force = true;
    else if (argument === '-force=false') force = false;
    else if (argument === '-no-color') continue;
    else if (argument.startsWith('-')) throw new Error(`Unknown workspace delete option ${JSON.stringify(argument)}.`);
    else names.push(argument);
  }
  if (names.length !== 1 || !isValidWorkspaceName(names[0]!)) {
    throw new Error(`Usage: ${cliName} workspace delete NAME`);
  }
  return { name: names[0]!, force };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseWorkspaceSelectOptions(args: readonly string[]): { readonly name: string; readonly orCreate: boolean } {
  let orCreate = false;
  const names: string[] = [];
  for (const argument of args) {
    if (argument === '-or-create') {
      orCreate = true;
    } else if (argument.startsWith('-or-create=')) {
      const value = argument.slice('-or-create='.length);
      if (value !== 'true' && value !== 'false') throw new Error('Option -or-create accepts true or false.');
      orCreate = value === 'true';
    } else if (argument.startsWith('-')) {
      throw new Error(`Unknown workspace select option ${JSON.stringify(argument)}.`);
    } else {
      names.push(argument);
    }
  }
  if (names.length !== 1 || !isValidWorkspaceName(names[0]!)) {
    throw new Error(`Usage: ${cliName} workspace select [-or-create] NAME`);
  }
  return { name: names[0]!, orCreate };
}

function parseWorkspaceNewOptions(args: readonly string[]): {
  readonly name: string;
  readonly select: boolean;
  readonly lock: boolean;
  readonly lockTimeoutMs: number;
  readonly statePath?: string;
} {
  let select = true;
  let lock = true;
  let lockTimeoutMs = 0;
  let statePath: string | undefined;
  const names: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '-no-select') {
      select = false;
    } else if (argument === '-no-color') {
      continue;
    } else if (argument === '-lock') {
      lock = true;
    } else if (argument.startsWith('-lock=')) {
      const value = argument.slice('-lock='.length);
      if (value !== 'true' && value !== 'false') throw new Error('Option -lock accepts true or false.');
      lock = value === 'true';
    } else if (argument === '-lock-timeout') {
      const value = args[index + 1];
      if (value === undefined) throw new Error('Option -lock-timeout requires a duration.');
      lockTimeoutMs = parseWorkspaceLockTimeout(value);
      index += 1;
    } else if (argument.startsWith('-lock-timeout=')) {
      lockTimeoutMs = parseWorkspaceLockTimeout(argument.slice('-lock-timeout='.length));
    } else if (argument === '-state') {
      const value = args[index + 1];
      if (value === undefined || value === '') throw new Error('Option -state requires a path.');
      statePath = value;
      index += 1;
    } else if (argument.startsWith('-state=')) {
      statePath = argument.slice('-state='.length);
      if (!statePath) throw new Error('Option -state requires a path.');
    } else if (argument.startsWith('-')) {
      throw new Error(`Unknown workspace new option ${JSON.stringify(argument)}.`);
    } else {
      names.push(argument);
    }
  }
  if (names.length !== 1 || !isValidWorkspaceName(names[0]!)) {
    throw new Error(`Usage: ${cliName} workspace new [options] NAME`);
  }
  return {
    name: names[0]!,
    select,
    lock,
    lockTimeoutMs,
    ...(statePath === undefined ? {} : { statePath }),
  };
}

function parseWorkspaceLockTimeout(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value);
  if (!match) throw new Error(`Lock timeout ${JSON.stringify(value)} must use ms, s, m, or h units.`);
  const amount = Number(match[1]);
  const multiplier = match[2] === 'ms' ? 1 : match[2] === 's' ? 1000 : match[2] === 'm' ? 60_000 : 3_600_000;
  const timeout = amount * multiplier;
  if (!Number.isSafeInteger(timeout)) throw new Error(`Lock timeout ${JSON.stringify(value)} is too large or precise.`);
  return timeout;
}
