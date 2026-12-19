import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { TextDecoder } from 'node:util';
import { terraformPathExpand } from './path-functions.js';

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function terraformReadFile(baseDirectory: string, value: string, displayPath: string, base64 = false): string {
  const filename = resolve(baseDirectory, terraformPathExpand(value));
  let contents: Buffer;
  try {
    contents = readFileSync(filename);
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT') {
      throw new Error(`no file exists at ${displayPath}; this function works only with files distributed as part of the configuration source code`);
    }
    throw new Error(`failed to read file at ${displayPath}`);
  }
  if (base64) return contents.toString('base64');
  try {
    return utf8Decoder.decode(contents);
  } catch {
    throw new Error(`contents of ${displayPath} are not valid UTF-8; use the filebase64 function to obtain the Base64 encoded contents`);
  }
}

export function terraformFileExists(baseDirectory: string, value: string, displayPath: string): boolean {
  const filename = resolve(baseDirectory, terraformPathExpand(value));
  let metadata;
  try {
    metadata = statSync(filename);
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT') return false;
    throw new Error(`failed to stat ${displayPath}`);
  }
  if (metadata.isFile()) return true;
  if (metadata.isDirectory()) throw new Error(`${displayPath} is a directory, not a file`);
  throw new Error(`${displayPath} is not a regular file`);
}

export function terraformFileHash(
  baseDirectory: string,
  value: string,
  displayPath: string,
  algorithm: 'md5' | 'sha1' | 'sha256' | 'sha512',
  encoding: 'hex' | 'base64' = 'hex',
): string {
  const filename = resolve(baseDirectory, terraformPathExpand(value));
  let contents: Buffer;
  try {
    contents = readFileSync(filename);
  } catch {
    throw new Error(`failed to read file at ${displayPath}`);
  }
  return createHash(algorithm).update(contents).digest(encoding);
}

export function terraformFileset(
  baseDirectory: string,
  directoryValue: string,
  patternValue: string,
  displayPath: string,
): readonly string[] {
  const directory = isAbsolute(directoryValue) ? resolve(directoryValue) : resolve(baseDirectory, directoryValue);
  const pattern = relative(directory, join(directory, patternValue)).split(sep).filter(Boolean);
  let matchers: RegExp[];
  try {
    matchers = pattern.map((component) => compileTerraformGlob(component));
  } catch (error) {
    throw new Error(`failed to glob pattern ${displayPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const matches = new Set<string>();
  const addMatch = (filename: string): void => {
    let metadata;
    try {
      metadata = statSync(filename);
    } catch {
      throw new Error(`failed to stat a file matched by ${displayPath}`);
    }
    if (metadata.isFile()) matches.add(relative(directory, filename).split(sep).join('/') || '.');
  };
  const visit = (current: string, index: number, ancestors: ReadonlySet<string>): void => {
    if (index === pattern.length) {
      try { lstatSync(current); } catch { return; }
      addMatch(current);
      return;
    }
    const component = pattern[index]!;
    if (component === '..') {
      visit(dirname(current), index + 1, ancestors);
      return;
    }
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { return; }

    const globstar = component === '**';
    if (globstar && index + 1 < pattern.length) visit(current, index + 1, ancestors);

    for (const entry of entries) {
      if (!globstar && !matchers[index]!.test(entry.name)) continue;
      const filename = join(current, entry.name);
      if (index + 1 === pattern.length && !globstar) {
        addMatch(filename);
        continue;
      }
      let metadata;
      try { metadata = entry.isSymbolicLink() ? statSync(filename) : entry; } catch { continue; }
      if (metadata.isDirectory()) {
        let canonical;
        try { canonical = realpathSync(filename); } catch { continue; }
        if (ancestors.has(canonical)) continue;
        visit(filename, globstar ? index : index + 1, new Set([...ancestors, canonical]));
      } else if (globstar && index + 1 === pattern.length && metadata.isFile()) {
        addMatch(filename);
      }
    }
  };

  let canonicalDirectory: string | undefined;
  try { canonicalDirectory = realpathSync(directory); } catch { return []; }
  visit(directory, 0, new Set([canonicalDirectory]));
  return [...matches];
}

function compileTerraformGlob(pattern: string): RegExp {
  let expression = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character === '*') {
      let end = index + 1;
      while (pattern[end] === '*') end += 1;
      const isGlobstar = end - index > 1
        && (index === 0 || pattern[index - 1] === '/')
        && (end === pattern.length || pattern[end] === '/');
      if (isGlobstar && pattern[end] === '/') {
        expression += '(?:[^/]+/)*';
        index = end;
      } else if (isGlobstar) {
        expression += '.*';
        index = end - 1;
      } else {
        expression += '[^/]*';
        index = end - 1;
      }
      continue;
    }
    if (character === '?') {
      expression += '[^/]';
      continue;
    }
    if (character === '[') {
      const close = pattern.indexOf(']', index + 1);
      if (close < 0) throw new Error('unclosed character class');
      let characterClass = pattern.slice(index + 1, close);
      if (!characterClass) throw new Error('empty character class');
      expression += `(?!/)[${characterClass}]`;
      index = close;
      continue;
    }
    if (character === '{') {
      const close = matchingBrace(pattern, index);
      const alternatives = splitAlternatives(pattern.slice(index + 1, close));
      expression += `(?:${alternatives.map((alternative) => compileTerraformGlob(alternative).source.slice(1, -1)).join('|')})`;
      index = close;
      continue;
    }
    if (character === '\\' && index + 1 >= pattern.length) throw new Error('trailing escape');
    if (character === '\\' && index + 1 < pattern.length) {
      index += 1;
      expression += escapeRegex(pattern[index]!);
      continue;
    }
    expression += escapeRegex(character);
  }
  expression += '$';
  return new RegExp(expression, 'u');
}

function matchingBrace(pattern: string, start: number): number {
  let depth = 0;
  for (let index = start; index < pattern.length; index += 1) {
    if (pattern[index] === '{') depth += 1;
    else if (pattern[index] === '}' && --depth === 0) return index;
  }
  throw new Error('unclosed brace alternative');
}

function splitAlternatives(value: string): readonly string[] {
  const alternatives: string[] = [];
  let start = 0;
  let depth = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === '{') depth += 1;
    else if (value[index] === '}') depth -= 1;
    else if (value[index] === ',' && depth === 0) {
      alternatives.push(value.slice(start, index));
      start = index + 1;
    }
  }
  alternatives.push(value.slice(start));
  return alternatives;
}

function escapeRegex(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.]/gu, '\\$&');
}

function filesystemErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}
