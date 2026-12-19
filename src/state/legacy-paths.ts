import { resolve } from 'node:path';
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

export function legacyStateLocations(configured: LocalStateLocation, directory: string, paths: LegacyStatePaths): {
  readonly input: LocalStateLocation;
  readonly output: LocalStateLocation;
  readonly backup?: string | null;
} {
  if (!isLocalStateLocation(configured)) return { input: configured, output: configured };
  const input = paths.statePath ? { ...configured, filename: resolve(directory, paths.statePath) } : configured;
  const output = paths.stateOutPath ? { ...configured, filename: resolve(directory, paths.stateOutPath) } : input;
  const backup = paths.backupPath === '-' ? null : paths.backupPath ? resolve(directory, paths.backupPath) : undefined;
  return { input, output, ...(backup !== undefined ? { backup } : {}) };
}
