import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg, { type Client, type ClientConfig } from 'pg';
import { emptyStateSource } from './statefile.js';

interface PgBackendSettings {
  readonly connection: ClientConfig;
  readonly schema: string;
  readonly endpoint: string;
  readonly skipSchema: boolean;
  readonly skipTable: boolean;
  readonly skipIndex: boolean;
  prepared?: Promise<void>;
}

export interface PgStateLocation {
  readonly settings: PgBackendSettings;
  readonly workspace: string;
  readonly displayName: string;
  lock?: { readonly id: string; readonly key: string; readonly client: Client };
}

export function createPgStateLocation(values: Readonly<Record<string, unknown>>, workspace: string): PgStateLocation {
  const stringSetting = (name: string, environment: string, fallback = ''): string => {
    const value = values[name];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      throw new Error(`The PostgreSQL ${name} setting must be a string.`);
    }
    return (value as string | undefined) || process.env[environment] || fallback;
  };
  const booleanSetting = (name: string, environment: string): boolean => {
    const value = values[name] ?? process.env[environment] ?? false;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      if (['1', 't', 'T', 'true', 'TRUE', 'True'].includes(value)) return true;
      if (['0', 'f', 'F', 'false', 'FALSE', 'False'].includes(value)) return false;
    }
    throw new Error(`Invalid value for "${name}".`);
  };
  const schema = stringSetting('schema_name', 'PG_SCHEMA_NAME', 'terraform_remote_state');
  quoteIdentifier(schema);
  const connection = pgConnectionOptions(stringSetting('conn_str', 'PG_CONN_STR'));
  const host = connection.host ?? 'localhost';
  const endpoint = `pg://${encodeURIComponent(host)}:${connection.port ?? 5432}/${encodeURIComponent(connection.database ?? '')}/${encodeURIComponent(schema)}`;
  const settings: PgBackendSettings = {
    connection, schema, endpoint,
    skipSchema: booleanSetting('skip_schema_creation', 'PG_SKIP_SCHEMA_CREATION'),
    skipTable: booleanSetting('skip_table_creation', 'PG_SKIP_TABLE_CREATION'),
    skipIndex: booleanSetting('skip_index_creation', 'PG_SKIP_INDEX_CREATION'),
  };
  return pgStateLocationForWorkspace({ settings, workspace, displayName: '' }, workspace);
}

export function pgStateLocationForWorkspace(location: PgStateLocation, workspace: string): PgStateLocation {
  return { settings: location.settings, workspace, displayName: `${location.settings.endpoint}/${encodeURIComponent(workspace)}` };
}

export async function readPgState(location: PgStateLocation): Promise<string | undefined> {
  return withStateClient(location, async (client) => {
    const result = await client.query<{ data: string | null }>(
      `SELECT data FROM ${statesTable(location)} WHERE name = $1`, [location.workspace]);
    return result.rows[0]?.data ?? undefined;
  });
}

export async function writePgState(location: PgStateLocation, source: string): Promise<void> {
  await withStateClient(location, async (client) => {
    await client.query(`INSERT INTO ${statesTable(location)} (name, data) VALUES ($1, $2)
      ON CONFLICT (name) DO UPDATE SET data = EXCLUDED.data`, [location.workspace, source]);
  });
}

export async function listPgWorkspaces(location: PgStateLocation): Promise<readonly string[]> {
  return withStateClient(location, async (client) => {
    const result = await client.query<{ name: string }>(
      `SELECT name FROM ${statesTable(location)} WHERE name <> 'default' ORDER BY name`);
    return ['default', ...result.rows.map((row) => row.name)];
  });
}

export async function deletePgState(location: PgStateLocation): Promise<void> {
  if (location.workspace === 'default') throw new Error('The default workspace cannot be deleted.');
  await withStateClient(location, async (client) => {
    await client.query(`DELETE FROM ${statesTable(location)} WHERE name = $1`, [location.workspace]);
  });
}

export async function initializePgState(location: PgStateLocation): Promise<void> {
  if (await readPgState(location) !== undefined) return;
  const release = await acquirePgStateLock(location, 'init');
  try {
    if (await readPgState(location) === undefined) await writePgState(location, emptyStateSource(randomUUID()));
  } finally {
    await release();
  }
}

export async function acquirePgStateLock(location: PgStateLocation, _operation: string, timeoutMs = 0): Promise<() => Promise<void>> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('State lock timeout must be a non-negative duration.');
  if (location.lock) throw new Error('PostgreSQL state is already locked by this operation.');
  await prepareSchema(location.settings);
  const client = await connect(location.settings.connection);
  const started = Date.now();
  try {
    while (true) {
      const key = await tryLockWorkspace(client, location);
      if (key !== undefined) {
        const id = randomUUID();
        location.lock = { id, key, client };
        let released = false;
        return async () => {
          if (released) return;
          released = true;
          delete location.lock;
          try {
            const result = await client.query<{ unlocked: boolean }>('SELECT pg_advisory_unlock($1::bigint) AS unlocked', [key]);
            if (!result.rows[0]?.unlocked) throw new Error('The PostgreSQL state lock was lost.');
          } finally {
            await client.end();
          }
        };
      }
      const remaining = timeoutMs - (Date.now() - started);
      if (remaining <= 0) throw new Error(`PostgreSQL state is locked at ${location.displayName}.`);
      await delay(Math.min(100, remaining));
    }
  } catch (error) {
    await client.end().catch(() => undefined);
    throw error;
  }
}

async function tryLockWorkspace(client: Client, location: PgStateLocation): Promise<string | undefined> {
  const rows = await client.query<{ id: string }>(`SELECT id FROM ${statesTable(location)} WHERE name = $1`, [location.workspace]);
  const id = rows.rows[0]?.id;
  if (id !== undefined) {
    if (!await tryAdvisoryLock(client, id)) return undefined;
    if (!await tryAdvisoryLock(client, '-1')) {
      await client.query('SELECT pg_advisory_unlock($1::bigint)', [id]);
      return undefined;
    }
    await client.query('SELECT pg_advisory_unlock(-1::bigint)');
    return id;
  }
  if (!await tryAdvisoryLock(client, '-1')) return undefined;
  const current = await client.query<{ id: string }>(`SELECT id FROM ${statesTable(location)} WHERE name = $1`, [location.workspace]);
  const currentId = current.rows[0]?.id;
  if (currentId === undefined) return '-1';
  const acquired = await tryAdvisoryLock(client, currentId);
  await client.query('SELECT pg_advisory_unlock(-1::bigint)');
  return acquired ? currentId : undefined;
}

async function tryAdvisoryLock(client: Client, key: string): Promise<boolean> {
  const result = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS locked', [key]);
  return result.rows[0]?.locked === true;
}

async function withStateClient<T>(location: PgStateLocation, operation: (client: Client) => Promise<T>): Promise<T> {
  await prepareSchema(location.settings);
  if (location.lock) return operation(location.lock.client);
  const client = await connect(location.settings.connection);
  try {
    return await operation(client);
  } finally {
    await client.end();
  }
}

async function prepareSchema(settings: PgBackendSettings): Promise<void> {
  settings.prepared ??= (async () => {
    if (settings.skipSchema && settings.skipTable && settings.skipIndex) return;
    const client = await connect(settings.connection);
    const schema = quoteIdentifier(settings.schema);
    try {
      if (!settings.skipSchema) {
        const result = await client.query('SELECT 1 FROM information_schema.schemata WHERE schema_name = $1', [settings.schema]);
        if (!result.rowCount) await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
      }
      if (!settings.skipTable) {
        await client.query('CREATE SEQUENCE IF NOT EXISTS public.global_states_id_seq AS bigint');
        await client.query(`CREATE TABLE IF NOT EXISTS ${schema}.states (
          id bigint NOT NULL DEFAULT nextval('public.global_states_id_seq') PRIMARY KEY,
          name text UNIQUE, data text)`);
      }
      if (!settings.skipIndex) await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS states_by_name ON ${schema}.states (name)`);
    } finally {
      await client.end();
    }
  })().catch((error: unknown) => {
    delete settings.prepared;
    throw error;
  });
  await settings.prepared;
}

function statesTable(location: PgStateLocation): string {
  return `${quoteIdentifier(location.settings.schema)}.states`;
}

function quoteIdentifier(value: string): string {
  if (!value || value.includes('\0')) throw new Error('The PostgreSQL schema name must be a nonempty identifier.');
  return `"${value.replaceAll('"', '""')}"`;
}

async function connect(options: ClientConfig): Promise<Client> {
  const client = new pg.Client(options);
  client.on('error', () => undefined);
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.end().catch(() => undefined);
    throw error;
  }
}

function pgConnectionOptions(source: string): ClientConfig {
  const values = parseConnectionString(source);
  const setting = (key: string, environment: string, fallback = ''): string =>
    values[key] || process.env[environment] || fallback;
  const host = setting('host', 'PGHOST', 'localhost');
  let user = setting('user', 'PGUSER');
  if (!user) {
    try { user = userInfo().username; }
    catch { user = process.env.USER || process.env.USERNAME || ''; }
  }
  const portText = setting('port', 'PGPORT', '5432');
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid PostgreSQL port.');
  }
  const timeoutText = setting('connect_timeout', 'PGCONNECT_TIMEOUT', '0');
  const timeout = Number(timeoutText);
  if (!/^\d+$/.test(timeoutText) || !Number.isSafeInteger(timeout) || timeout > 2_147_483) {
    throw new Error('Invalid PostgreSQL connection timeout.');
  }
  const password = setting('password', 'PGPASSWORD');
  const applicationName = setting('application_name', 'PGAPPNAME');
  const options = setting('options', 'PGOPTIONS');
  return {
    host, port, user, database: setting('dbname', 'PGDATABASE', user),
    ...(password ? { password } : {}),
    ...(applicationName ? { application_name: applicationName } : {}),
    ...(options ? { options } : {}),
    ...(timeout ? { connectionTimeoutMillis: timeout * 1000 } : {}),
    ssl: host.startsWith('/') ? false : pgTlsOptions(values),
  };
}

function pgTlsOptions(values: Readonly<Record<string, string>>): ClientConfig['ssl'] {
  const mode = values.sslmode || process.env.PGSSLMODE || 'require';
  if (mode === 'disable') return false;
  if (!['require', 'verify-ca', 'verify-full'].includes(mode)) {
    throw new Error('The PostgreSQL sslmode must be require, verify-ca, verify-full, or disable.');
  }
  let root = values.sslrootcert || process.env.PGSSLROOTCERT;
  if (mode === 'require' && root && !existsSync(root)) root = undefined;
  const verify = mode !== 'require' || !!root;
  const cert = values.sslcert || process.env.PGSSLCERT || join(homedir(), '.postgresql', 'postgresql.crt');
  const key = values.sslkey || process.env.PGSSLKEY || join(homedir(), '.postgresql', 'postgresql.key');
  return {
    rejectUnauthorized: verify,
    ...(root ? { ca: readFileSync(root) } : {}),
    ...(verify && mode !== 'verify-full' ? { checkServerIdentity: () => undefined } : {}),
    ...(existsSync(cert) ? { cert: readFileSync(cert), key: readFileSync(key) } : {}),
  };
}

function parseConnectionString(source: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!source) return result;
  if (/^postgres(?:ql)?:\/\//u.test(source)) {
    try {
      const emptyHost = source.includes('@/'); 
      const url = new URL(emptyHost ? source.replace('@/', '@localhost/') : source);
      if (url.username) result.user = decodeURIComponent(url.username);
      if (url.password) result.password = decodeURIComponent(url.password);
      if (url.hostname && !emptyHost) result.host = decodeURIComponent(url.hostname.replace(/^\[|\]$/gu, ''));
      if (url.port) result.port = url.port;
      if (url.pathname.length > 1) result.dbname = decodeURIComponent(url.pathname.slice(1));
      for (const [key, value] of url.searchParams) if (value) result[key] = value;
      return result;
    } catch {
      throw new Error('Invalid PostgreSQL connection string.');
    }
  }
  let index = 0;
  const whitespace = (character: string | undefined): boolean => character !== undefined && /\s/u.test(character);
  while (index < source.length) {
    while (whitespace(source[index])) index += 1;
    if (index === source.length) break;
    const start = index;
    while (index < source.length && !whitespace(source[index]) && source[index] !== '=') index += 1;
    const key = source.slice(start, index);
    while (whitespace(source[index])) index += 1;
    if (!key || source[index++] !== '=') throw new Error('Invalid PostgreSQL connection string.');
    while (whitespace(source[index])) index += 1;
    const quoted = source[index] === "'";
    if (quoted) index += 1;
    let value = '';
    let closed = !quoted;
    while (index < source.length) {
      const character = source[index++]!;
      if (quoted && character === "'") { closed = true; break; }
      if (!quoted && whitespace(character)) break;
      if (character === '\\') {
        if (index >= source.length) throw new Error('Invalid PostgreSQL connection string.');
        value += source[index++]!;
      } else value += character;
    }
    if (!closed) throw new Error('Invalid PostgreSQL connection string.');
    result[key] = value;
  }
  return result;
}
