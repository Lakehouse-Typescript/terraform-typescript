import { posix } from 'node:path';

export interface CloudStatePath {
  readonly prefix: string;
  readonly key: string;
}

export function cloudStatePath(
  values: Readonly<Record<string, unknown>>, defaultPrefix: string, backend: string,
): CloudStatePath {
  const stringSetting = (name: string, fallback: string): string => {
    const value = values[name];
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'string') throw new Error('The ' + backend + ' ' + name + ' setting must be a string.');
    return value;
  };
  const prefix = stringSetting('prefix', defaultPrefix);
  const key = stringSetting('key', 'terraform.tfstate');
  if (prefix.startsWith('/') || prefix.startsWith('./') || prefix.split('/').includes('..')) {
    throw new Error('The ' + backend + ' prefix must be a relative path.');
  }
  if (!key || key.startsWith('/') || key.endsWith('/') || key.split('/').includes('..')) {
    throw new Error('The ' + backend + ' key must be a relative object path.');
  }
  return { prefix, key };
}

export function cloudStateKey(path: CloudStatePath, workspace: string): string {
  return workspace === 'default' ? posix.join(path.prefix, path.key) : posix.join(path.prefix, workspace, path.key);
}

export function cloudWorkspaceNames(keys: readonly string[], path: CloudStatePath): readonly string[] {
  const prefix = path.prefix ? path.prefix.replace(/\/+$/u, '') + '/' : '';
  const names = new Set<string>();
  for (const key of keys) {
    if (!key.startsWith(prefix) || !key.endsWith('/' + path.key)) continue;
    const name = key.slice(prefix.length, -path.key.length - 1);
    if (name && !name.includes('/') && name !== 'default') names.add(name);
  }
  return ['default', ...[...names].sort()];
}

export function cloudString(
  values: Readonly<Record<string, unknown>>, name: string, environment: readonly string[] = [], fallback = '',
): string {
  const value = values[name];
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw new Error('The ' + name + ' setting must be a string.');
  }
  if (typeof value === 'string' && value) return value;
  for (const variable of environment) if (process.env[variable]) return process.env[variable]!;
  return fallback;
}

export function cloudBoolean(values: Readonly<Record<string, unknown>>, name: string, fallback: boolean): boolean {
  const value = values[name];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new Error('The ' + name + ' setting must be a boolean.');
  return value;
}

export function cloudRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
