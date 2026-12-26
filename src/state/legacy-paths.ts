import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { LocalStateLocation } from './local-backend.js';

export interface LegacyStatePaths {
  readonly statePath?: string;
  readonly stateOutPath?: string;
  readonly backupPath?: string;
}

export function isLocalStateLocation(location: LocalStateLocation): boolean {
  return !location.s3 && !location.http && !location.gcs && !location.azure && !location.pg && !location.consul
    && !location.kubernetes && !location.oci && !location.oss && !location.cos && !location.inmem && !location.hcp;
}

export async function legacyStateLocations(configured: LocalStateLocation, directory: string, paths: LegacyStatePaths): Promise<{
  readonly input: LocalStateLocation;
  readonly output: LocalStateLocation;
  readonly backup?: string | null;
}> {
  if (!isLocalStateLocation(configured)) return { input: configured, output: configured };
  const input = paths.statePath ? { ...configured, filename: resolve(directory, paths.statePath) } : configured;
  const output = paths.stateOutPath ? { ...configured, filename: resolve(directory, paths.stateOutPath) } : input;
  const backup = paths.backupPath === '-' ? null : paths.backupPath ? resolve(directory, paths.backupPath) : undefined;
  if (output === input && !backup) return { input, output, ...(backup === null ? { backup } : {}) };

  // Resolve parent aliases without changing the filenames recorded in saved plans.
  const [source, destination, copy] = await Promise.all([
    entryPath(input.filename), entryPath(output.filename), backup ? entryPath(backup) : backup,
  ]);
  const effectiveBackup = copy === undefined ? destination + '.backup' : copy;
  const inputLock = source + '.lock';
  const outputLock = destination + '.lock';
  if (source === outputLock || destination === inputLock) {
    throw new Error('The state file path must be different from the other state lock path.');
  }
  if (effectiveBackup !== null) {
    const protectedPaths = [source, destination, inputLock, outputLock];
    if (protectedPaths.includes(effectiveBackup) || await aliasesFile(effectiveBackup, [source, destination])) {
      throw new Error('The backup path must be different from the input, output, and state lock paths.');
    }
  }
  return { input, output: source === destination ? input : output, ...(backup !== undefined ? { backup } : {}) };
}

async function entryPath(filename: string): Promise<string> {
  try {
    return join(await realpath(dirname(filename)), basename(filename));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return filename;
    throw error;
  }
}

async function fileIdentity(filename: string): Promise<string | undefined> {
  try {
    const { dev, ino } = await stat(filename, { bigint: true });
    return `${dev}:${ino}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function aliasesFile(filename: string, paths: readonly string[]): Promise<boolean> {
  const identity = await fileIdentity(filename);
  if (identity === undefined) return false;
  return (await Promise.all(paths.map(fileIdentity))).includes(identity);
}
