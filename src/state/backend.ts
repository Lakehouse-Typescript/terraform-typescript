import { randomUUID } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { LocalStateLocation } from './local-backend.js';
import { acquireLocalStateLock, isValidWorkspaceName, writeLocalState } from './local-backend.js';
import { acquireS3StateLock, forceUnlockS3State, listS3Workspaces, readS3State, s3StateLocationForWorkspace, writeS3State } from './s3-backend.js';
import { acquireHttpStateLock, forceUnlockHttpState, readHttpState, writeHttpState } from './http-backend.js';
import { acquireGcsStateLock, deleteGcsState, forceUnlockGcsState, gcsStateLocationForWorkspace, listGcsWorkspaces, readGcsState, writeGcsState } from './gcs-backend.js';
import { acquireAzureStateLock, azureStateLocationForWorkspace, deleteAzureState, forceUnlockAzureState, listAzureWorkspaces, readAzureState, writeAzureState } from './azure-backend.js';
import { acquirePgStateLock, initializePgState, listPgWorkspaces, pgStateLocationForWorkspace, readPgState, writePgState } from './pg-backend.js';
import { acquireConsulStateLock, consulStateLocationForWorkspace, forceUnlockConsulState, initializeConsulState,
  listConsulWorkspaces, readConsulState, writeConsulState } from './consul-backend.js';
import { acquireKubernetesStateLock, forceUnlockKubernetesState, initializeKubernetesState, kubernetesStateLocationForWorkspace,
  listKubernetesWorkspaces, readKubernetesState, writeKubernetesState } from './kubernetes-backend.js';
import { acquireCosStateLock, cosStateLocationForWorkspace, forceUnlockCosState, initializeCosState, listCosWorkspaces,
  readCosState, writeCosState } from './cos-backend.js';
import { acquireOssStateLock, forceUnlockOssState, initializeOssState, listOssWorkspaces, ossStateLocationForWorkspace,
  readOssState, writeOssState } from './oss-backend.js';
import { acquireOciStateLock, forceUnlockOciState, initializeOciState, listOciWorkspaces, ociStateLocationForWorkspace,
  readOciState, writeOciState } from './oci-backend.js';
import { acquireInmemStateLock, forceUnlockInmemState, initializeInmemState, inmemStateLocationForWorkspace,
  listInmemWorkspaces, readInmemState, writeInmemState } from './inmem-backend.js';
import { isLocalStateLocation } from './legacy-paths.js';
import { emptyStateSource, parseStateFile, readStateFile } from './statefile.js';
import { acquireHcpStateLock, ensureHcpWorkspace, forceUnlockHcpState, hcpStateDisplayName, hcpStateLocationForWorkspace, listHcpWorkspaces, readHcpState, writeHcpState } from './hcp-backend.js';

export async function readStateLocation(location: LocalStateLocation) {
  if (location.inmem) {
    const source = readInmemState(location.inmem);
    const actual = source ?? emptyStateSource();
    const parsed = parseStateFile(actual, location.filename);
    return { ...(parsed.state ? { state: parsed.state } : {}), source: actual, found: true, diagnostics: parsed.diagnostics };
  }
  if (location.cos) {
    const source = await readCosState(location.cos);
    const actual = source ?? emptyStateSource();
    const parsed = parseStateFile(actual, location.filename);
    return { ...(parsed.state ? { state: parsed.state } : {}), source: actual, found: source !== undefined, diagnostics: parsed.diagnostics };
  }
  if (location.oss) {
    const source = await readOssState(location.oss);
    const actual = source ?? emptyStateSource();
    const parsed = parseStateFile(actual, location.filename);
    return { ...(parsed.state ? { state: parsed.state } : {}), source: actual, found: source !== undefined, diagnostics: parsed.diagnostics };
  }
  if (location.oci) {
    const source = await readOciState(location.oci);
    const actual = source ?? emptyStateSource();
    const parsed = parseStateFile(actual, location.filename);
    return { ...(parsed.state ? { state: parsed.state } : {}), source: actual, found: source !== undefined, diagnostics: parsed.diagnostics };
  }
  if (location.kubernetes) {
    const source = await readKubernetesState(location.kubernetes);
    const actual = source ?? emptyStateSource();
    const parsed = parseStateFile(actual, location.filename);
    return { ...(parsed.state ? { state: parsed.state } : {}), source: actual, found: source !== undefined, diagnostics: parsed.diagnostics };
  }
  if (location.consul) {
    const source = await readConsulState(location.consul);
    const actual = source ?? emptyStateSource();
    const parsed = parseStateFile(actual, location.filename);
    return { ...(parsed.state ? { state: parsed.state } : {}), source: actual, found: source !== undefined, diagnostics: parsed.diagnostics };
  }
  if (location.pg) {
    const source = await readPgState(location.pg);
    const actual = source ?? emptyStateSource();
    const parsed = parseStateFile(actual, location.filename);
    return { ...(parsed.state ? { state: parsed.state } : {}), source: actual, found: source !== undefined, diagnostics: parsed.diagnostics };
  }
  if (location.hcp) {
    const source = await readHcpState(location.hcp);
    const actual = source ?? emptyStateSource();
    const parsed = parseStateFile(actual, location.filename);
    return { ...(parsed.state ? { state: parsed.state } : {}), source: actual, found: source !== undefined, diagnostics: parsed.diagnostics };
  }
  if (location.s3) return readS3Location(location);
  if (location.gcs) return readGcsLocation(location);
  if (location.azure) {
    const source = await readAzureState(location.azure);
    const actual = source ?? emptyStateSource();
    const parsed = parseStateFile(actual, location.filename);
    return { ...(parsed.state ? { state: parsed.state } : {}), source: actual, found: source !== undefined, diagnostics: parsed.diagnostics };
  }
  if (location.http) {
    const source = await readHttpState(location.http);
    const actual = source ?? emptyStateSource();
    const parsed = parseStateFile(actual, location.filename);
    return { ...(parsed.state ? { state: parsed.state } : {}), source: actual, found: source !== undefined, diagnostics: parsed.diagnostics };
  }
  return readStateFile(location.filename);
}

async function readS3Location(location: LocalStateLocation) {
  const source = await readS3State(location.s3!);
  const actual = source ?? emptyStateSource();
  const parsed = parseStateFile(actual, location.filename);
  return { ...(parsed.state ? { state: parsed.state } : {}), source: actual, found: source !== undefined, diagnostics: parsed.diagnostics };
}

async function readGcsLocation(location: LocalStateLocation) {
  const source = await readGcsState(location.gcs!);
  const actual = source ?? emptyStateSource();
  const parsed = parseStateFile(actual, location.filename);
  return { ...(parsed.state ? { state: parsed.state } : {}), source: actual, found: source !== undefined, diagnostics: parsed.diagnostics };
}

export async function writeStateLocation(
  location: LocalStateLocation,
  source: string,
  backupFilename?: string | null,
  force = false,
): Promise<void> {
  if (location.hcp) return writeHcpState(location.hcp, `${source.trim()}\n`, force);
  if (location.s3) return writeS3State(location.s3, `${source.trim()}\n`);
  if (location.http) return writeHttpState(location.http, `${source.trim()}\n`);
  if (location.gcs) return writeGcsState(location.gcs, `${source.trim()}\n`);
  if (location.azure) return writeAzureState(location.azure, `${source.trim()}\n`);
  if (location.pg) return writePgState(location.pg, `${source.trim()}\n`);
  if (location.consul) return writeConsulState(location.consul, `${source.trim()}\n`);
  if (location.kubernetes) return writeKubernetesState(location.kubernetes, `${source.trim()}\n`);
  if (location.cos) return writeCosState(location.cos, `${source.trim()}\n`);
  if (location.oss) return writeOssState(location.oss, `${source.trim()}\n`);
  if (location.oci) return writeOciState(location.oci, `${source.trim()}\n`);
  if (location.inmem) return writeInmemState(location.inmem, `${source.trim()}\n`);
  return writeLocalState(location.filename, source, backupFilename);
}

export async function acquireStateLocationLock(
  location: LocalStateLocation,
  timeoutMs = 0,
  operation = 'state operation',
): Promise<() => Promise<void>> {
  if (location.hcp) return acquireHcpStateLock(location.hcp, operation, timeoutMs);
  if (location.s3) return acquireS3StateLock(location.s3, operation, timeoutMs);
  if (location.http) return acquireHttpStateLock(location.http, operation, timeoutMs);
  if (location.gcs) return acquireGcsStateLock(location.gcs, operation, timeoutMs);
  if (location.azure) return acquireAzureStateLock(location.azure, operation, timeoutMs);
  if (location.pg) return acquirePgStateLock(location.pg, operation, timeoutMs);
  if (location.consul) return acquireConsulStateLock(location.consul, operation, timeoutMs);
  if (location.kubernetes) return acquireKubernetesStateLock(location.kubernetes, operation, timeoutMs);
  if (location.cos) return acquireCosStateLock(location.cos, operation, timeoutMs);
  if (location.oss) return acquireOssStateLock(location.oss, operation, timeoutMs);
  if (location.oci) return acquireOciStateLock(location.oci, operation, timeoutMs);
  if (location.inmem) return acquireInmemStateLock(location.inmem, operation, timeoutMs);
  return acquireLocalStateLock(location.filename, timeoutMs, operation);
}

export async function forceUnlockStateLocation(location: LocalStateLocation, lockId: string): Promise<void> {
  if (location.hcp) return forceUnlockHcpState(location.hcp, lockId);
  if (location.s3) return forceUnlockS3State(location.s3, lockId);
  if (location.http) return forceUnlockHttpState(location.http, lockId);
  if (location.gcs) return forceUnlockGcsState(location.gcs, lockId);
  if (location.azure) return forceUnlockAzureState(location.azure, lockId);
  if (location.pg) throw new Error('PostgreSQL state locks are released by their owning database session.');
  if (location.consul) return forceUnlockConsulState(location.consul, lockId);
  if (location.kubernetes) return forceUnlockKubernetesState(location.kubernetes, lockId);
  if (location.cos) return forceUnlockCosState(location.cos, lockId);
  if (location.oss) return forceUnlockOssState(location.oss, lockId);
  if (location.oci) return forceUnlockOciState(location.oci, lockId);
  if (location.inmem) return forceUnlockInmemState(location.inmem, lockId);
  throw new Error('Local state locks cannot be force-unlocked by another process.');
}

export async function backupStateLocation(
  location: LocalStateLocation,
  source: string,
  backupFilename?: string,
  rootDirectory = process.cwd(),
): Promise<void> {
  if (isLocalStateLocation(location)) return;
  const filename = resolve(backupFilename ?? join(rootDirectory, 'terraform.tfstate.backup'));
  await mkdir(dirname(filename), { recursive: true });
  await writeFile(filename, `${source.trim()}\n`, 'utf8');
}

export async function listStateLocationWorkspaces(location: LocalStateLocation): Promise<readonly string[]> {
  if (location.hcp) return listHcpWorkspaces(location.hcp);
  if (location.http) return ['default'];
  if (location.s3) return ['default', ...[...await listS3Workspaces(location.s3.options)].sort()];
  if (location.gcs) return ['default', ...[...await listGcsWorkspaces(location.gcs)].sort()];
  if (location.azure) return ['default', ...[...await listAzureWorkspaces(location.azure)].sort()];
  if (location.pg) return listPgWorkspaces(location.pg);
  if (location.consul) return listConsulWorkspaces(location.consul);
  if (location.kubernetes) return listKubernetesWorkspaces(location.kubernetes);
  if (location.cos) return listCosWorkspaces(location.cos);
  if (location.oss) return listOssWorkspaces(location.oss);
  if (location.oci) return listOciWorkspaces(location.oci);
  if (location.inmem) return listInmemWorkspaces();
  const names = new Set<string>(['default']);
  if (!location.workspaceDirectory) return [...names];
  try {
    for (const entry of await readdir(location.workspaceDirectory, { withFileTypes: true })) {
      if (entry.isDirectory() && isValidWorkspaceName(entry.name)) names.add(entry.name);
    }
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
  return [...names].sort((left, right) => left === 'default' ? -1 : right === 'default' ? 1 : left.localeCompare(right));
}

export function stateLocationForWorkspace(location: LocalStateLocation, workspace: string): LocalStateLocation {
  if (!isValidWorkspaceName(workspace)) throw new Error(`Workspace name ${JSON.stringify(workspace)} is not a valid path segment.`);
  if (location.hcp) {
    const hcp = hcpStateLocationForWorkspace(location.hcp, workspace);
    return { ...location, workspace, filename: hcpStateDisplayName(hcp), hcp };
  }
  if (location.http) {
    if (workspace !== 'default') throw new Error('The HTTP backend does not support named workspaces.');
    return { ...location, workspace };
  }
  if (location.s3) {
    const s3 = s3StateLocationForWorkspace(location.s3, workspace);
    return { ...location, workspace, filename: `s3://${s3.bucket}/${s3.key}`, s3 };
  }
  if (location.gcs) {
    const gcs = gcsStateLocationForWorkspace(location.gcs, workspace);
    return { ...location, workspace, filename: `gs://${gcs.bucket}/${gcs.objectName}`, gcs };
  }
  if (location.azure) {
    const azure = azureStateLocationForWorkspace(location.azure, workspace);
    return { ...location, workspace, filename: azure.displayName, azure };
  }
  if (location.pg) {
    const pg = pgStateLocationForWorkspace(location.pg, workspace);
    return { ...location, workspace, filename: pg.displayName, pg };
  }
  if (location.consul) {
    const consul = consulStateLocationForWorkspace(location.consul, workspace);
    return { ...location, workspace, filename: consul.displayName, consul };
  }
  if (location.kubernetes) {
    const kubernetes = kubernetesStateLocationForWorkspace(location.kubernetes, workspace);
    return { ...location, workspace, filename: kubernetes.displayName, kubernetes };
  }
  if (location.cos) {
    const cos = cosStateLocationForWorkspace(location.cos, workspace);
    return { ...location, workspace, filename: cos.displayName, cos };
  }
  if (location.oss) {
    const oss = ossStateLocationForWorkspace(location.oss, workspace);
    return { ...location, workspace, filename: oss.displayName, oss };
  }
  if (location.oci) {
    const oci = ociStateLocationForWorkspace(location.oci, workspace);
    return { ...location, workspace, filename: oci.displayName, oci };
  }
  if (location.inmem) {
    const inmem = inmemStateLocationForWorkspace(location.inmem, workspace);
    return { ...location, workspace, filename: inmem.displayName, inmem };
  }
  if (!location.defaultFilename || !location.workspaceDirectory) {
    throw new Error('Local state location does not include workspace paths.');
  }
  return {
    ...location,
    workspace,
    filename: workspace === 'default'
      ? location.defaultFilename
      : join(location.workspaceDirectory, workspace, 'terraform.tfstate'),
  };
}

export async function initializeStateLocation(location: LocalStateLocation): Promise<void> {
  if (location.inmem) return initializeInmemState(location.inmem);
  if (location.kubernetes) return initializeKubernetesState(location.kubernetes);
  if (location.oci) return initializeOciState(location.oci);
  if (location.cos) return initializeCosState(location.cos);
  if (location.oss) return initializeOssState(location.oss);
  if (location.consul) return initializeConsulState(location.consul, location.workspace);
  if (location.pg) return initializePgState(location.pg);
  if (location.hcp) {
    await ensureHcpWorkspace(location.hcp, false);
    return;
  }
  if (location.http) {
    await readHttpState(location.http);
    return;
  }
  if (location.gcs) {
    const source = await readGcsState(location.gcs);
    if (source !== undefined) return;
    const release = await acquireStateLocationLock(location, 0, 'init');
    try {
      const current = await readGcsState(location.gcs);
      if (current === undefined) await writeGcsState(location.gcs, emptyStateSource(randomUUID()));
    } finally {
      await release();
    }
    return;
  }
  if (location.azure) {
    if (await readAzureState(location.azure) !== undefined) return;
    const release = await acquireStateLocationLock(location, 0, 'init');
    try {
      if (await readAzureState(location.azure) === undefined) {
        await writeAzureState(location.azure, emptyStateSource(randomUUID()));
      }
    } finally {
      await release();
    }
    return;
  }
  if (!location.s3) return;
  const source = await readS3State(location.s3);
  if (source !== undefined) return;
  const release = await acquireStateLocationLock(location, 0, 'init');
  try {
    const current = await readS3State(location.s3);
    if (current === undefined) await writeS3State(location.s3, emptyStateSource(randomUUID()));
  } finally {
    await release();
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
