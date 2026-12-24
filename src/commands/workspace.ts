import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { loadConfiguration } from '../config/loader.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import {
  currentWorkspace,
  isValidWorkspaceName,
  localStateLocation,
  type LocalStateLocation,
} from '../state/local-backend.js';
import { acquireStateLocationLock, initializeStateLocation, listStateLocationWorkspaces, readStateLocation, writeStateLocation } from '../state/backend.js';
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
    process.stderr.write('Usage: terraform-ts workspace <list|new|select|delete|show> [NAME]\n');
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
        await selectWorkspace(root, name);
        process.stdout.write(`Created and switched to workspace ${JSON.stringify(name)}.\n`);
        return 0;
      }
      await selectWorkspace(root, name);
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
      await createWorkspaceLocation(location);
      if (options.statePath !== undefined) {
        const source = await readStateFile(resolve(root, options.statePath));
        if (source.diagnostics.length > 0) {
          for (const diagnostic of source.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
          return 1;
        }
        let releaseLock: (() => Promise<void>) | undefined;
        try {
          if (options.lock || location.hcp) releaseLock = await acquireStateLocationLock(location, options.lockTimeoutMs, 'workspace new');
          await writeStateLocation(location, source.source, null);
        } finally {
          if (releaseLock) await releaseLock();
        }
      }
      if (options.select) await selectWorkspace(root, name);
      process.stdout.write(options.select
        ? `Created and switched to workspace ${JSON.stringify(name)}.\n`
        : `Created workspace ${JSON.stringify(name)}.\n`);
      return 0;
    }

    const name = parameters.find((item) => !item.startsWith('-'));
    if (!name || !isValidWorkspaceName(name)) {
      process.stderr.write(`Usage: terraform-ts workspace ${subcommand} NAME\n`);
      return 1;
    }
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
    const state = await readStateLocation(location);
    if (state.diagnostics.length) {
      for (const diagnostic of state.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    const selectedState = state.state!;
    const populated = selectedState.resources.length > 0 || selectedState.outputs.properties.length > 0;
    if (populated && !parameters.includes('-force')) {
      process.stderr.write(`Workspace ${JSON.stringify(name)} contains state. Use -force to remove its state.\n`);
      return 1;
    }
    if (location.hcp) {
      await deleteHcpWorkspace(location.hcp, parameters.includes('-force'));
    } else if (location.azure) {
      await deleteAzureState(location.azure);
    } else if (location.inmem) {
      deleteInmemState(location.inmem);
    } else if (location.s3 || location.gcs || location.pg || location.consul || location.kubernetes || location.oci || location.oss || location.cos) {
      const release = await acquireStateLocationLock(location, 0, 'workspace delete');
      try {
        const current = await readStateLocation(location);
        if (current.diagnostics.length) throw new Error('The workspace state could not be read.');
        const currentState = current.state!;
        if ((currentState.resources.length || currentState.outputs.properties.length) && !parameters.includes('-force')) {
          throw new Error(`Workspace ${JSON.stringify(name)} contains state. Use -force to remove its state.`);
        }
        if (location.s3) await deleteS3State(location.s3);
        if (location.gcs) await deleteGcsState(location.gcs);
        if (location.pg) await deletePgState(location.pg);
        if (location.consul) await deleteConsulState(location.consul);
        if (location.kubernetes) await deleteKubernetesState(location.kubernetes);
        if (location.oci) await deleteOciState(location.oci);
        if (location.oss) await deleteOssState(location.oss);
        if (location.cos) await deleteCosState(location.cos);
      } finally {
        await release();
      }
      if (location.kubernetes) await deleteKubernetesLease(location.kubernetes);
    } else {
      await rm(dirname(location.filename), { recursive: true, force: true });
    }
    process.stdout.write(`Deleted workspace ${JSON.stringify(name)}.\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error managing workspace: ${message(error)}\n`);
    return 1;
  }
}

async function selectWorkspace(root: string, name: string): Promise<void> {
  const dataDirectory = resolve(process.env.TF_DATA_DIR ?? join(root, '.terraform'));
  await mkdir(dataDirectory, { recursive: true });
  await writeFile(join(dataDirectory, 'environment'), `${name}\n`, 'utf8');
}

async function createWorkspaceLocation(location: LocalStateLocation): Promise<void> {
  if (location.hcp) await ensureHcpWorkspace(location.hcp, true);
  else if (location.s3 || location.gcs || location.azure || location.pg || location.consul || location.kubernetes || location.oci || location.oss || location.cos || location.inmem) await initializeStateLocation(location);
  else {
    await mkdir(dirname(location.filename), { recursive: true });
    const current = await readStateLocation(location);
    if (current.diagnostics.length > 0) throw new Error(current.diagnostics.map((diagnostic) => diagnostic.summary).join('; '));
    if (!current.found) await writeStateLocation(location, emptyStateSource(randomUUID()), null);
  }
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
    throw new Error('Usage: terraform-ts workspace select [-or-create] NAME');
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
    throw new Error('Usage: terraform-ts workspace new [options] NAME');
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
