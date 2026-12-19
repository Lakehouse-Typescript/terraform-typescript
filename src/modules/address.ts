import type { InstanceKey } from '../operations/planning.js';

export interface TerraformProviderAddress {
  readonly source: string;
  readonly moduleAddress?: string;
  readonly alias?: string;
}

export interface TerraformModuleStep {
  readonly name: string;
  readonly key?: InstanceKey;
}

export function parseTerraformModuleAddress(address: string): readonly TerraformModuleStep[] | undefined {
  const segments = splitAddressSegments(address);
  if (segments.length < 2 || segments.length % 2 !== 0) return undefined;
  const steps: TerraformModuleStep[] = [];
  for (let index = 0; index < segments.length; index += 2) {
    if (segments[index] !== 'module') return undefined;
    const match = /^([A-Za-z_][A-Za-z0-9_-]*)(?:\[(\d+|"(?:[^"\\]|\\.)*")\])?$/.exec(segments[index + 1]!);
    if (!match?.[1]) return undefined;
    const rawKey = match[2];
    if (rawKey === undefined) {
      steps.push({ name: match[1] });
      continue;
    }
    if (/^\d+$/.test(rawKey)) {
      const value = Number(rawKey);
      if (!Number.isSafeInteger(value)) return undefined;
      steps.push({ name: match[1], key: { kind: 'number', value } });
    } else {
      try {
        const value: unknown = JSON.parse(rawKey);
        if (typeof value !== 'string') return undefined;
        steps.push({ name: match[1], key: { kind: 'string', value } });
      } catch {
        return undefined;
      }
    }
  }
  return steps;
}

export function formatTerraformModuleAddress(steps: readonly TerraformModuleStep[]): string {
  return steps.map(({ name, key }) => moduleInstanceAddress('module', name, key)).join('.');
}

export function moduleInstanceAddress(
  parentAddress: string,
  name: string,
  key?: InstanceKey,
): string {
  const base = parentAddress ? `${parentAddress}.${name}` : name;
  if (!key) return base;
  return key.kind === 'number' ? `${base}[${key.value}]` : `${base}[${JSON.stringify(key.value)}]`;
}

export function terraformModuleAddress(address: string): string {
  return splitAddressSegments(address).filter(Boolean).map((segment) => `module.${segment}`).join('.');
}

export function parentTerraformModuleAddress(address: string): string | undefined {
  const segments = splitAddressSegments(address);
  if (segments.length < 2 || segments.at(-2) !== 'module') return undefined;
  return segments.slice(0, -2).join('.') || undefined;
}

export function terraformModuleName(address: string): string {
  const segments = splitAddressSegments(address);
  const name = segments.at(-1);
  if (segments.length < 2 || segments.at(-2) !== 'module' || !name) {
    throw new Error(`Module address ${JSON.stringify(address)} is invalid.`);
  }
  const opening = name.indexOf('[');
  return opening < 0 ? name : name.slice(0, opening);
}

export function terraformModuleDepth(address: string): number {
  return splitAddressSegments(address).filter((segment) => segment === 'module').length;
}

export function isTerraformModuleAddress(address: string): boolean {
  return parseTerraformModuleAddress(address) !== undefined;
}

export function parseTerraformProviderAddress(address: string): TerraformProviderAddress | undefined {
  const segments = splitAddressSegments(address);
  const providerIndex = segments.findIndex((segment) => segment.startsWith('provider['));
  if (providerIndex < 0 || segments.length > providerIndex + 2) return undefined;
  const sourceMatch = /^provider\[(.+)\]$/.exec(segments[providerIndex]!);
  if (!sourceMatch?.[1]) return undefined;
  let source: unknown;
  try {
    source = JSON.parse(sourceMatch[1]);
  } catch {
    return undefined;
  }
  if (typeof source !== 'string' || (segments.length === providerIndex + 2
    && !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(segments[providerIndex + 1]!))) return undefined;
  const moduleAddress = segments.slice(0, providerIndex).join('.') || undefined;
  const alias = segments.length === providerIndex + 2 ? segments[providerIndex + 1] : undefined;
  return {
    source,
    ...(moduleAddress ? { moduleAddress } : {}),
    ...(alias ? { alias } : {}),
  };
}

function splitAddressSegments(address: string): string[] {
  const segments: string[] = [];
  let current = '';
  let bracketDepth = 0;
  let inString = false;
  let escaped = false;
  for (const character of address) {
    if (inString) {
      current += character;
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"' && bracketDepth > 0) inString = true;
    if (character === '[') bracketDepth += 1;
    else if (character === ']') bracketDepth -= 1;
    if (character === '.' && bracketDepth === 0) {
      segments.push(current);
      current = '';
    } else {
      current += character;
    }
  }
  if (current) segments.push(current);
  return segments;
}
