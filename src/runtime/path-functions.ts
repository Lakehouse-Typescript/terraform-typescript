import { homedir } from 'node:os';
import { basename as pathBasename, dirname as pathDirname, join, normalize, parse, relative, resolve, sep } from 'node:path';

const launchDirectory = process.cwd();

export function terraformLaunchDirectory(): string {
  return launchDirectory;
}

export function terraformModulePath(rootDirectory: string, moduleDirectory: string): string {
  return relative(resolve(rootDirectory), resolve(moduleDirectory)).split(sep).join('/') || '.';
}

export function terraformAbsolutePath(value: string): string {
  return resolve(value).split(sep).join('/');
}

export function terraformBasename(value: string): string {
  return pathBasename(value) || (value ? sep : '.');
}

export function terraformDirname(value: string): string {
  const result = normalize(pathDirname(value + '_'));
  return result.length > parse(result).root.length && result.endsWith(sep) ? result.slice(0, -1) : result;
}

export function terraformPathExpand(value: string): string {
  if (!value.startsWith('~')) return value;
  if (value.length > 1 && value[1] !== '/' && value[1] !== '\\') {
    throw new Error('cannot expand user-specific home dir');
  }
  return join(homedir(), value.slice(1));
}
