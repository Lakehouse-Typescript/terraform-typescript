import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { emptyStateSource } from './statefile.js';

interface InmemState {
  source?: string;
}

export interface InmemStateLocation {
  readonly workspace: string;
  readonly displayName: string;
}

const states = new Map<string, InmemState>();
const locks = new Map<string, string>();

export function createInmemStateLocation(
  settings: Readonly<Record<string, unknown>>, workspace: string,
): InmemStateLocation {
  const lockId = settings.lock_id;
  if (lockId !== undefined && lockId !== null && typeof lockId !== 'string') {
    throw new Error('The in-memory backend lock_id must be a string.');
  }
  if (!states.has('default')) {
    states.set('default', {});
    if (typeof lockId === 'string') locks.set('default', lockId);
  }
  return { workspace, displayName: 'inmem://' + workspace };
}

export function inmemStateLocationForWorkspace(_location: InmemStateLocation, workspace: string): InmemStateLocation {
  return { workspace, displayName: 'inmem://' + workspace };
}

export function initializeInmemState(location: InmemStateLocation): void {
  if (states.has(location.workspace)) return;
  if (locks.has(location.workspace)) throw new Error('The in-memory state is locked at ' + location.displayName + '.');
  states.set(location.workspace, { source: emptyStateSource(randomUUID()) });
}

export function readInmemState(location: InmemStateLocation): string | undefined {
  initializeInmemState(location);
  return states.get(location.workspace)?.source;
}

export function writeInmemState(location: InmemStateLocation, source: string): void {
  initializeInmemState(location);
  states.get(location.workspace)!.source = source;
}

export function listInmemWorkspaces(): readonly string[] {
  return [...states.keys()].sort();
}

export function deleteInmemState(location: InmemStateLocation): void {
  if (!location.workspace || location.workspace === 'default') throw new Error('The default workspace cannot be deleted.');
  if (locks.has(location.workspace)) throw new Error('The in-memory state is locked at ' + location.displayName + '.');
  states.delete(location.workspace);
}

export async function acquireInmemStateLock(
  location: InmemStateLocation, _operation: string, timeoutMs = 0,
): Promise<() => Promise<void>> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('State lock timeout must be a non-negative duration.');
  initializeInmemState(location);
  const id = randomUUID();
  const started = Date.now();
  while (locks.has(location.workspace)) {
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) throw new Error('The in-memory state is locked at ' + location.displayName + '.');
    await delay(Math.min(50, remaining));
  }
  locks.set(location.workspace, id);
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    if (locks.get(location.workspace) === id) locks.delete(location.workspace);
  };
}

export function forceUnlockInmemState(location: InmemStateLocation, id: string): void {
  const lock = locks.get(location.workspace);
  if (lock === undefined) throw new Error('The in-memory state is not locked.');
  if (lock !== id) throw new Error('The in-memory state lock ID does not match.');
  locks.delete(location.workspace);
}
