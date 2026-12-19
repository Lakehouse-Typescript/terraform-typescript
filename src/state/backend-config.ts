import { TERRAFORM_CORE_VERSION } from '../version.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface SavedBackendConfiguration {
  readonly type: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly declared?: Readonly<Record<string, unknown>>;
}

export function backendConfigurationFile(rootDirectory: string): string {
  return join(process.env.TF_DATA_DIR ?? join(rootDirectory, '.terraform'), 'terraform.tfstate');
}

export function readSavedBackendConfiguration(rootDirectory: string): SavedBackendConfiguration | undefined {
  let source: string;
  try {
    source = readFileSync(backendConfigurationFile(rootDirectory), 'utf8');
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
  const parsed: unknown = JSON.parse(source);
  if (!isRecord(parsed) || !isRecord(parsed.backend) || typeof parsed.backend.type !== 'string'
    || !isRecord(parsed.backend.config)) {
    throw new Error('The initialized backend configuration file is malformed. Run init with -reconfigure to create it again.');
  }
  return {
    type: parsed.backend.type,
    config: parsed.backend.config,
    ...(isRecord(parsed.declared_backend_config) ? { declared: parsed.declared_backend_config } : {}),
  };
}

export async function writeSavedBackendConfiguration(
  rootDirectory: string,
  backend: SavedBackendConfiguration,
): Promise<void> {
  const filename = backendConfigurationFile(rootDirectory);
  await mkdir(dirname(filename), { recursive: true });
  const config = sortRecord(backend.config);
  const prior = readBackendState(filename);
  const source = {
    version: 3,
    terraform_version: TERRAFORM_CORE_VERSION,
    serial: prior?.serial ?? 1,
    lineage: prior?.lineage ?? randomUUID(),
    modules: prior?.modules ?? [{ path: ['root'], outputs: {}, resources: {}, depends_on: [] }],
    backend: {
      type: backend.type,
      config,
      hash: createHash('sha256').update(JSON.stringify({ type: backend.type, config })).digest().readUInt32BE(0),
    },
    ...(backend.declared ? { declared_backend_config: sortRecord(backend.declared) } : {}),
  };
  await writeFile(filename, `${JSON.stringify(source, null, 2)}\n`, 'utf8');
}

function readBackendState(filename: string): { serial?: number; lineage?: string; modules?: readonly unknown[] } | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filename, 'utf8'));
    if (!isRecord(parsed)) return undefined;
    return {
      ...(typeof parsed.serial === 'number' ? { serial: parsed.serial } : {}),
      ...(typeof parsed.lineage === 'string' ? { lineage: parsed.lineage } : {}),
      ...(Array.isArray(parsed.modules) ? { modules: parsed.modules } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function readBackendConfigFile(filename: string): Promise<Record<string, unknown>> {
  const absolute = resolve(filename);
  const source = await readFile(absolute, 'utf8');
  if (absolute.endsWith('.json')) {
    const parsed: unknown = JSON.parse(source);
    if (!isRecord(parsed)) throw new Error(`Backend configuration ${absolute} must contain a JSON object.`);
    return parsed;
  }
  const { parseHcl } = await import('../hcl/parser.js');
  const parsed = parseHcl(source, absolute);
  if (parsed.diagnostics.length) {
    const { formatDiagnostic } = await import('../hcl/diagnostic.js');
    throw new Error(parsed.diagnostics.map(formatDiagnostic).join('\n'));
  }
  const values: Record<string, unknown> = {};
  for (const item of parsed.body.items) {
    if (item.kind !== 'attribute') throw new Error(`Backend configuration ${absolute} can contain only top-level attributes.`);
    values[item.name] = expressionValue(item.value);
  }
  return values;
}

export async function parseBackendConfigAssignment(assignment: string): Promise<[string, unknown]> {
  const separator = assignment.indexOf('=');
  if (separator <= 0) throw new Error(`Backend configuration ${JSON.stringify(assignment)} must use KEY=VALUE syntax.`);
  const name = assignment.slice(0, separator).trim();
  const expression = assignment.slice(separator + 1).trim();
  if (!name || !expression) throw new Error(`Backend configuration ${JSON.stringify(assignment)} must use KEY=VALUE syntax.`);
  const { parseHclExpression } = await import('../hcl/parser.js');
  const parsed = parseHclExpression(expression, `-backend-config=${name}`);
  if (parsed.diagnostics.length || !parsed.expression) return [name, expression];
  try {
    return [name, expressionValue(parsed.expression, true)];
  } catch {
    return [name, expression];
  }
}

export function expressionValue(expression: import('../hcl/ast.js').Expression, allowIdentifier = false): unknown {
  if (expression.kind === 'literal') return expression.value;
  if (expression.kind === 'variable' && allowIdentifier) return expression.name;
  if (expression.kind === 'tuple') return expression.items.map((item) => expressionValue(item));
  if (expression.kind === 'object') {
    const value: Record<string, unknown> = {};
    for (const item of expression.items) {
      const key = expressionValue(item.key, true);
      if (typeof key !== 'string' && typeof key !== 'number') {
        throw new Error('Backend configuration object keys must be strings or numbers.');
      }
      value[String(key)] = expressionValue(item.value);
    }
    return value;
  }
  throw new Error('Backend configuration values must be constant literals, tuples, or objects.');
}

function sortRecord(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => [key, isRecord(value) ? sortRecord(value) : Array.isArray(value) ? value : value]));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
