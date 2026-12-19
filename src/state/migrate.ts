import { createInterface } from 'node:readline/promises';
import type { LocalStateLocation } from './local-backend.js';
import { ensureHcpWorkspace } from './hcp-backend.js';
import {
  acquireStateLocationLock,
  listStateLocationWorkspaces,
  readStateLocation,
  stateLocationForWorkspace,
  writeStateLocation,
} from './backend.js';

export interface StateMigrationOptions {
  readonly currentWorkspace: string;
  readonly forceCopy: boolean;
  readonly input: boolean;
}

interface WorkspaceMigration {
  readonly source: LocalStateLocation;
  readonly destination: LocalStateLocation;
}

export async function migrateStateLocations(
  source: LocalStateLocation,
  destination: LocalStateLocation,
  options: StateMigrationOptions,
): Promise<number> {
  if (source.filename === destination.filename) return 0;
  const sourceWorkspaces = await listStateLocationWorkspaces(source);
  const destinationSingle = !!destination.http || destination.hcp?.client.settings.mapping === 'name';
  const sourceSingle = !!source.http || source.hcp?.client.settings.mapping === 'name';
  const selectedSource = sourceWorkspaces.includes(options.currentWorkspace) ? options.currentWorkspace
    : sourceWorkspaces.includes('default') ? 'default' : source.workspace;
  const destinationSelected = destinationSingle || destination.hcp ? destination.workspace : 'default';
  const singleLocalSource = sourceWorkspaces.length === 1 && sourceWorkspaces[0] === 'default';
  const workspacePairs = destinationSingle || sourceSingle || (destination.hcp && singleLocalSource)
    ? [[sourceSingle ? source.workspace : selectedSource, destinationSelected] as const]
    : sourceWorkspaces.map((workspace) => [workspace, workspace] as const);
  const migrations = workspacePairs.map(([sourceWorkspace, destinationWorkspace]) => ({
    source: stateLocationForWorkspace(source, sourceWorkspace),
    destination: stateLocationForWorkspace(destination, destinationWorkspace),
  }));

  const initialStates = await Promise.all(migrations.map(({ source: stateLocation }) => readState(stateLocation)));
  const candidates = migrations.filter((_, index) => hasState(initialStates[index]!));
  if (candidates.length === 0) return 0;
  if (!options.forceCopy) await confirmMigration(candidates.length, source, destination, options.input);

  for (const migration of candidates) {
    if (migration.destination.hcp) await ensureHcpWorkspace(migration.destination.hcp, false);
  }

  const lockLocations = new Map<string, LocalStateLocation>();
  for (const migration of candidates) {
    lockLocations.set(migration.source.filename, migration.source);
    lockLocations.set(migration.destination.filename, migration.destination);
  }
  const releases: Array<() => Promise<void>> = [];
  let copied = 0;
  let operationError: unknown;
  try {
    for (const location of [...lockLocations.values()].sort((left, right) => left.filename.localeCompare(right.filename))) {
      releases.push(await acquireStateLocationLock(location, 0, 'state migration'));
    }
    for (const migration of candidates) {
      const sourceState = await readState(migration.source);
      if (!hasState(sourceState)) continue;
      const destinationState = await readState(migration.destination);
      if (hasState(destinationState) && destinationState.state!.lineage === sourceState.state!.lineage
        && destinationState.state!.serial >= sourceState.state!.serial) {
        continue;
      }
      if (sourceState.source.trim() === destinationState.source.trim()) continue;
      await writeStateLocation(migration.destination, sourceState.source);
      copied += 1;
    }
  } catch (error) {
    operationError = error;
  } finally {
    for (const release of releases.reverse()) {
      try {
        await release();
      } catch (error) {
        if (operationError === undefined) operationError = error;
      }
    }
  }
  if (operationError !== undefined) throw operationError;
  return copied;
}

async function readState(location: LocalStateLocation) {
  const result = await readStateLocation(location);
  if (result.diagnostics.length > 0) {
    throw new Error(result.diagnostics.map((diagnostic) => diagnostic.summary).join('\n'));
  }
  if (!result.state) throw new Error(`State at ${JSON.stringify(location.filename)} could not be read.`);
  return result;
}

function hasState(result: Awaited<ReturnType<typeof readState>>): boolean {
  return result.state!.resources.length > 0 || result.state!.outputs.properties.length > 0;
}

async function confirmMigration(
  count: number,
  source: LocalStateLocation,
  destination: LocalStateLocation,
  input: boolean,
): Promise<void> {
  if (!input || !process.stdin.isTTY) {
    throw new Error('State migration needs confirmation. Re-run with -force-copy to confirm migration.');
  }
  process.stdout.write(`Copy ${count} state workspace${count === 1 ? '' : 's'} from ${source.filename} to ${destination.filename}? Type yes to continue: `);
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  let answer: string;
  try {
    answer = await terminal.question('');
  } finally {
    terminal.close();
  }
  if (!['yes', 'y'].includes(answer.trim().toLowerCase())) throw new Error('State migration was declined.');
}
