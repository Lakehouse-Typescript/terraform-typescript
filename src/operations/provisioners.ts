import { randomInt } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import * as net from 'node:net';
import { basename, join, posix, resolve, win32 } from 'node:path';
import * as tls from 'node:tls';
import type { Duplex } from 'node:stream';
import ssh2 from 'ssh2';
import {
  BaseAgent,
  Client,
  createAgent,
  type AuthenticationType,
  type ClientChannel,
  type ConnectConfig,
  type GetStreamCallback,
  type IdentityCallback,
  type KnownPublicKeys,
  type ParsedKey,
  type SignCallback,
  type SigningRequestOptions,
  type SFTPWrapper,
} from 'ssh2';
import type { Attribute, Block } from '../hcl/ast.js';
import { decodeDynamicValue } from '../providers/dynamic-value.js';
import { verifyHostKeyOrCertificate } from './ssh-host-certificates.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { dynamicType, formatValue, objectValue, type TerraformValue } from '../runtime/value.js';
import { stateInstances, type StateFileV4 } from '../state/statefile.js';
import { readTerraformDataAttributes } from '../state/terraform-data.js';
import type { ExecutionPlan, RemovedProvisionerPlan } from './planning.js';
import { runWinRmScripts, type WinRmConnection } from './winrm.js';

const { utils } = ssh2;

interface ConnectionBase {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly timeoutMilliseconds: number;
}

interface SshConnectionSettings extends ConnectionBase {
  readonly type: 'ssh';
  readonly targetPlatform: 'unix' | 'windows';
  readonly scriptPath?: string;
  readonly connectConfig: TerraformConnectConfig;
  readonly bastion?: BastionConnectionSettings;
  readonly proxy?: ProxyConnectionSettings;
}

interface BastionConnectionSettings {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly connectConfig: TerraformConnectConfig;
}

interface TerraformConnectConfig extends ConnectConfig {
  readonly certificate?: string;
}

interface ProxyConnectionSettings {
  readonly scheme: 'http' | 'https' | 'socks5';
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
}

interface WinRmConnectionSettings extends ConnectionBase {
  readonly type: 'winrm';
  readonly winrm: WinRmConnection;
}

type ConnectionSettings = SshConnectionSettings | WinRmConnectionSettings;

export async function runRemovedProvisioners(
  plan: ExecutionPlan,
  address: string,
  self: TerraformValue,
): Promise<void> {
  const removed = plan.removed_provisioners?.find((item) => item.address === address);
  if (!removed) return;
  const decoded = decodeDynamicValue({ msgpack: Buffer.from(removed.scope, 'base64') }, dynamicType);
  if (decoded.state !== 'known' || decoded.type.kind !== 'object') {
    throw new Error(`Saved expression scope for removed provisioners on ${address} is invalid.`);
  }
  const scope = Object.fromEntries(decoded.value as ReadonlyMap<string, TerraformValue>);
  scope.self = self;
  await executeProvisioners(plan, address, removed.provisioners, removed.connection, scope, 'destroy', 'Removed');
}

export async function runResourceProvisioners(
  plan: ExecutionPlan,
  resourceBlock: Block | undefined,
  resourceScope: string | undefined,
  address: string,
  self: TerraformValue,
  when: 'create' | 'destroy',
): Promise<void> {
  if (!resourceBlock) return;
  const provisioners = resourceBlock.body.items.filter((item): item is Block =>
    item.kind === 'block' && item.type === 'provisioner');
  if (provisioners.length === 0) return;
  if (!resourceScope) throw new Error(`Saved expression scope for provisioners on ${address} is unavailable.`);
  const decoded = decodeDynamicValue({ msgpack: Buffer.from(resourceScope, 'base64') }, dynamicType);
  if (decoded.state !== 'known' || decoded.type.kind !== 'object') {
    throw new Error(`Saved expression scope for provisioners on ${address} is invalid.`);
  }
  const scope = Object.fromEntries(decoded.value as ReadonlyMap<string, TerraformValue>);
  scope.self = self;
  if (when === 'destroy') delete scope.each;
  await executeProvisioners(
    plan,
    address,
    provisioners,
    childBlock(resourceBlock, 'connection'),
    scope,
    when,
    'Resource',
  );
}

export function validateResourceProvisionerConfig(resourceBlock: Block): void {
  let connectionCount = 0;
  const provisioners = resourceBlock.body.items.filter((item): item is Block =>
    item.kind === 'block' && item.type === 'provisioner');
  for (const item of resourceBlock.body.items) {
    if (item.kind !== 'block' || item.type !== 'connection') continue;
    connectionCount += 1;
    if (connectionCount > 1) throw new Error('A resource can contain only one connection block.');
  }
  for (const provisioner of provisioners) validateProvisionerConfig(provisioner, connectionCount > 0);
}

function validateProvisionerConfig(block: Block, hasResourceConnection: boolean): void {
  const type = block.labels[0];
  if (block.labels.length !== 1 || (type !== 'file' && type !== 'local-exec' && type !== 'remote-exec')) {
    throw new Error('Resource provisioners support the file, local-exec, and remote-exec types.');
  }
  const supported = type === 'local-exec'
    ? new Set(['command', 'working_dir', 'interpreter', 'environment', 'quiet', 'when', 'on_failure'])
    : type === 'remote-exec'
      ? new Set(['inline', 'script', 'scripts', 'when', 'on_failure'])
      : new Set(['source', 'content', 'destination', 'when', 'on_failure']);
  const seen = new Set<string>();
  let connectionCount = 0;
  let executionArgumentCount = 0;
  for (const item of block.body.items) {
    if (item.kind === 'block') {
      if (item.type !== 'connection') throw new Error(`Unsupported block ${JSON.stringify(item.type)} in ${type} provisioner.`);
      connectionCount += 1;
      if (connectionCount > 1) throw new Error(`A ${type} provisioner can contain only one connection block.`);
      continue;
    }
    if (!supported.has(item.name)) throw new Error(`Unsupported ${type} provisioner argument ${JSON.stringify(item.name)}.`);
    if (seen.has(item.name)) throw new Error(`${type} provisioner argument ${JSON.stringify(item.name)} is specified more than once.`);
    seen.add(item.name);
    if (['inline', 'script', 'scripts', 'source', 'content'].includes(item.name)) executionArgumentCount += 1;
    if (item.name === 'when' || item.name === 'on_failure') {
      const allowed = item.name === 'when' ? ['create', 'destroy'] : ['continue', 'fail'];
      const value = staticKeyword(item.value);
      if (!value || !allowed.includes(value)) {
        throw new Error(`Resource provisioner ${item.name} must be one of ${allowed.join(' or ')}.`);
      }
    }
  }
  if (type === 'local-exec' && !seen.has('command')) {
    throw new Error('The local-exec provisioner requires the command argument.');
  }
  if (type === 'local-exec' && connectionCount > 0) {
    throw new Error('The local-exec provisioner cannot contain a connection block.');
  }
  if (type === 'remote-exec' && executionArgumentCount !== 1) {
    throw new Error('The remote-exec provisioner requires exactly one of inline, script, or scripts.');
  }
  if (type === 'file' && (executionArgumentCount !== 1 || !seen.has('destination'))) {
    throw new Error('The file provisioner requires exactly one of source or content and a destination.');
  }
  if ((type === 'file' || type === 'remote-exec') && !hasResourceConnection && connectionCount === 0) {
    throw new Error(`The ${type} provisioner requires a connection block on the resource or provisioner.`);
  }
}

function staticKeyword(expression: Attribute['value']): string | undefined {
  if (expression.kind === 'variable') return expression.name;
  if (expression.kind === 'literal' && expression.literalType === 'string') return expression.value as string;
  return undefined;
}

async function executeProvisioners(
  plan: ExecutionPlan,
  address: string,
  provisioners: readonly Block[],
  connection: Block | undefined,
  scope: Record<string, TerraformValue>,
  when: 'create' | 'destroy',
  label: string,
): Promise<void> {
  for (const provisioner of provisioners) {
    const type = provisioner.labels[0];
    if (provisionerWhen(provisioner) !== when) continue;
    if (type !== 'file' && type !== 'local-exec' && type !== 'remote-exec') {
      throw new Error(`Unsupported ${label.toLowerCase()} provisioner type ${JSON.stringify(type)}.`);
    }
    try {
      if (type === 'local-exec') await runLocalExec(plan, provisioner, scope);
      else if (type === 'remote-exec') await runRemoteExec(plan, connection, provisioner, scope);
      else await runFileProvisioner(plan, connection, provisioner, scope);
    } catch (error) {
      if (onFailure(provisioner) === 'continue') {
        process.stderr.write(`${label} ${type} provisioner for ${address} failed and will continue: ${errorMessage(error)}\n`);
        continue;
      }
      throw new Error(`${label} ${type} provisioner for ${address} failed: ${errorMessage(error)}`);
    }
  }
}

function provisionerWhen(block: Block): 'create' | 'destroy' {
  const attribute = findAttribute(block, 'when');
  const when = attribute ? staticKeyword(attribute.value) : 'create';
  if (when !== 'create' && when !== 'destroy') throw new Error('Provisioner when must be create or destroy.');
  return when;
}

export function terraformDataSelfValue(state: StateFileV4, address: string): TerraformValue {
  const instance = stateInstances(state).find((entry) => entry.address === address && !entry.instance.deposed)?.instance;
  if (instance?.attributes?.kind !== 'object') return objectValue(new Map());
  return readTerraformDataAttributes(instance.attributes, instance.sensitiveAttributes);
}

export async function runPlainRemovedProvisioners(plan: ExecutionPlan, state: StateFileV4): Promise<void> {
  if (!plan.removed_provisioners?.length) return;
  const provisioners = new Map(plan.removed_provisioners.map((item) => [item.address, item]));
  const pending = new Map((plan.terraform_data_operations ?? [])
    .filter((operation) => operation.action === 'delete')
    .map((operation, index) => [
      terraformDataOperationAddress(operation),
      { operation, index },
    ]));
  const ordered: string[] = [];
  while (pending.size > 0) {
    const ready = [...pending].filter(([address]) => ![...pending].some(([otherAddress, { operation }]) =>
      otherAddress !== address && operation.dependencies.includes(address)))
      .sort((left, right) => left[1].index - right[1].index);
    if (ready.length === 0) {
      throw new Error(`Resource dependency cycle includes ${JSON.stringify(pending.keys().next().value)}.`);
    }
    for (const [address] of ready) {
      pending.delete(address);
      ordered.push(address);
    }
  }
  for (const address of ordered) {
    if (!provisioners.has(address)) continue;
    if (stateInstances(state).find((entry) => entry.address === address && !entry.instance.deposed)?.instance.status === 'tainted') continue;
    await runRemovedProvisioners(plan, address, terraformDataSelfValue(state, address));
  }
}

async function runLocalExec(
  plan: ExecutionPlan,
  provisioner: Block,
  scope: Readonly<Record<string, TerraformValue>>,
): Promise<void> {
  const command = evaluateString(provisioner, 'command', scope, true)!;
  if (command.length === 0) throw new Error('The local-exec command must be a non-empty string.');
  const workingDirectory = evaluateString(provisioner, 'working_dir', scope, false);
  const environment = evaluateEnvironment(provisioner, scope);
  const interpreter = evaluateStringList(provisioner, 'interpreter', scope);
  const quiet = evaluateBoolean(provisioner, 'quiet', scope) ?? false;
  const executable = interpreter?.[0]
    ?? (process.platform === 'win32' ? process.env.ComSpec ?? 'cmd.exe' : '/bin/sh');
  const arguments_ = interpreter
    ? [...interpreter.slice(1), command]
    : process.platform === 'win32' ? ['/C', command] : ['-c', command];
  process.stdout.write(quiet
    ? 'local-exec: Executing: Suppressed by quiet=true\n'
    : `local-exec: Executing: ${JSON.stringify([executable, ...arguments_])}\n`);
  const child = spawn(executable, arguments_, {
    cwd: workingDirectory ? resolve(plan.directory, workingDirectory) : plan.directory,
    env: { ...process.env, ...environment },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk: Buffer) => process.stdout.write(chunk));
  child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
  await new Promise<void>((resolvePromise, rejectPromise) => {
    child.once('error', rejectPromise);
    child.once('close', (code, signal) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(signal ? `The local command ended after ${signal}.` : `The local command exited with status ${code ?? 'unknown'}.`));
    });
  });
}

async function runRemoteExec(
  plan: ExecutionPlan,
  defaultConnection: Block | undefined,
  provisioner: Block,
  scope: Readonly<Record<string, TerraformValue>>,
): Promise<void> {
  const provisionerConnection = childBlock(provisioner, 'connection');
  const connection = connectionSettings(defaultConnection, provisionerConnection, scope, plan.directory);
  const scripts = await remoteScripts(plan, provisioner, scope);
  if (connection.type === 'winrm') {
    await runWinRmScripts(connection.winrm, scripts);
    return;
  }
  const routeFactory = connection.bastion
    ? () => openBastionRoute(connection.bastion!, connection.host, connection.port, connection.proxy)
    : connection.proxy
      ? () => openProxyRoute(connection.proxy!, connection.host, connection.port)
      : undefined;
  const sshConnection = await connectSshWithRetry(
    connection.connectConfig,
    connection.host,
    connection.timeoutMilliseconds,
    routeFactory,
  );
  const client = sshConnection.client;
  let sftp: SFTPWrapper | undefined;
  try {
    sftp = await openSftp(client);
    for (const content of scripts) {
      const random = randomInt(100_000_000, 1_000_000_000).toString();
      const defaultPath = connection.targetPlatform === 'windows'
        ? `C:/windows/temp/terraform_${random}.cmd`
        : `/tmp/terraform_${random}.sh`;
      const remotePath = (connection.scriptPath ?? defaultPath).replaceAll('%RAND%', random);
      const script = connection.targetPlatform === 'unix' ? `#!/bin/sh\n${content}` : content;
      await writeRemoteFile(sftp, remotePath, script);
      try {
        const command = connection.targetPlatform === 'windows'
          ? `cmd.exe /C ${quoteWindows(remotePath)}`
          : `/bin/sh ${quoteShell(remotePath)}`;
        await executeSsh(client, command);
      } finally {
        await unlinkRemoteFile(sftp, remotePath).catch(() => undefined);
      }
    }
  } finally {
    sftp?.end();
    sshConnection.close();
  }
}

async function runFileProvisioner(
  plan: ExecutionPlan,
  defaultConnection: Block | undefined,
  provisioner: Block,
  scope: Readonly<Record<string, TerraformValue>>,
): Promise<void> {
  const sourceAttribute = findAttribute(provisioner, 'source');
  const contentAttribute = findAttribute(provisioner, 'content');
  if (Boolean(sourceAttribute) === Boolean(contentAttribute)) {
    throw new Error('The file provisioner requires exactly one of source or content.');
  }
  const destination = evaluateString(provisioner, 'destination', scope, true)!;
  if (!destination) throw new Error('The file provisioner destination must be non-empty.');
  const connectionBlock = childBlock(provisioner, 'connection');
  const connection = connectionSettings(defaultConnection, connectionBlock, scope, plan.directory);
  if (contentAttribute) {
    const content = evaluateString(provisioner, 'content', scope, true)!;
    await uploadFileEntries(connection, [{ kind: 'file', destination, contents: Buffer.from(content) }]);
    return;
  }
  const source = evaluateString(provisioner, 'source', scope, true)!;
  if (!source) throw new Error('The file provisioner source must be non-empty.');
  const localSource = resolve(plan.directory, source);
  const sourceInfo = await stat(localSource);
  const entries: FileUploadEntry[] = [];
  if (sourceInfo.isDirectory()) {
    const contentsOnly = /[\\/]$/.test(source);
    const destinationRoot = contentsOnly ? destination : remoteJoin(connection, destination, basename(localSource));
    entries.push({ kind: 'directory', destination: destinationRoot });
    await collectDirectoryUploads(localSource, destinationRoot, entries);
  } else {
    const directoryDestination = /[\\/]$/.test(destination)
      || await remotePathIsDirectory(connection, destination);
    entries.push({
      kind: 'file',
      localPath: localSource,
      destination: directoryDestination ? remoteJoin(connection, destination, basename(localSource)) : destination,
      ...(connection.type === 'winrm' && !/[\\/]$/.test(destination) && !directoryDestination
        ? { appendBasenameIfDirectory: basename(localSource) }
        : {}),
    });
  }
  await uploadFileEntries(connection, entries);
}

interface FileUploadEntry {
  readonly kind: 'file' | 'directory';
  readonly destination: string;
  readonly localPath?: string;
  readonly contents?: Buffer;
  readonly appendBasenameIfDirectory?: string;
}

async function collectDirectoryUploads(
  localDirectory: string,
  remoteDirectory: string,
  entries: FileUploadEntry[],
  ancestors = new Set<string>(),
): Promise<void> {
  const canonical = await realpath(localDirectory);
  if (ancestors.has(canonical)) throw new Error(`The source directory ${JSON.stringify(localDirectory)} contains a symlink cycle.`);
  const nextAncestors = new Set(ancestors);
  nextAncestors.add(canonical);
  for (const entry of await readdir(localDirectory, { withFileTypes: true })) {
    const localPath = join(localDirectory, entry.name);
    const remotePath = posix.join(remoteDirectory.replaceAll('\\', '/'), entry.name);
    const entryInfo = await stat(localPath);
    if (entryInfo.isDirectory()) {
      entries.push({ kind: 'directory', destination: remotePath });
      await collectDirectoryUploads(localPath, remotePath, entries, nextAncestors);
    } else if (entryInfo.isFile()) {
      entries.push({ kind: 'file', localPath, destination: remotePath });
    } else {
      throw new Error(`The file provisioner cannot upload ${JSON.stringify(localPath)}.`);
    }
  }
}

async function uploadFileEntries(connection: ConnectionSettings, entries: readonly FileUploadEntry[]): Promise<void> {
  if (connection.type === 'winrm') {
    const scripts = entries.map((entry) => {
      if (entry.kind === 'directory') {
        return [
          `$destination = ${powershellQuote(entry.destination)}`,
          'if (-not [IO.Path]::IsPathRooted($destination)) { $destination = Join-Path $HOME $destination }',
          '[IO.Directory]::CreateDirectory($destination) | Out-Null',
        ].join('; ');
      }
      return readUploadContents(entry).then((contents) => [
        `$destination = ${powershellQuote(entry.destination)}`,
        'if (-not [IO.Path]::IsPathRooted($destination)) { $destination = Join-Path $HOME $destination }',
        ...(entry.appendBasenameIfDirectory
          ? [`if (Test-Path -LiteralPath $destination -PathType Container) { $destination = Join-Path $destination ${powershellQuote(entry.appendBasenameIfDirectory)} }`]
          : []),
        '$parent = [IO.Path]::GetDirectoryName($destination)',
        'if ($parent) { [IO.Directory]::CreateDirectory($parent) | Out-Null }',
        `$bytes = [Convert]::FromBase64String(${powershellQuote(contents.toString('base64'))})`,
        '[IO.File]::WriteAllBytes($destination, $bytes)',
      ].join('; '));
    });
    await runWinRmScripts(connection.winrm, await Promise.all(scripts));
    return;
  }

  const routeFactory = connection.bastion
    ? () => openBastionRoute(connection.bastion!, connection.host, connection.port, connection.proxy)
    : connection.proxy
      ? () => openProxyRoute(connection.proxy!, connection.host, connection.port)
      : undefined;
  const sshConnection = await connectSshWithRetry(
    connection.connectConfig,
    connection.host,
    connection.timeoutMilliseconds,
    routeFactory,
  );
  let sftp: SFTPWrapper | undefined;
  try {
    sftp = await openSftp(sshConnection.client);
    for (const entry of entries) {
      if (entry.kind === 'directory') {
        await makeRemoteDirectory(sftp, entry.destination);
      } else if (entry.localPath) {
        await fastPut(sftp, entry.localPath, entry.destination);
      } else {
        await writeRemoteFile(sftp, entry.destination, entry.contents ?? Buffer.alloc(0));
      }
    }
  } finally {
    sftp?.end();
    sshConnection.close();
  }
}

async function readUploadContents(entry: FileUploadEntry): Promise<Buffer> {
  if (entry.contents) return entry.contents;
  if (entry.localPath) return readFile(entry.localPath);
  throw new Error('A file provisioner upload is missing its source contents.');
}

function remoteJoin(connection: ConnectionSettings, ...paths: string[]): string {
  return connection.type === 'winrm'
    ? win32.join(...paths)
    : posix.join(...paths.map((path) => path.replaceAll('\\', '/')));
}

async function remotePathIsDirectory(connection: ConnectionSettings, path: string): Promise<boolean> {
  if (connection.type === 'winrm') return false;
  const routeFactory = connection.bastion
    ? () => openBastionRoute(connection.bastion!, connection.host, connection.port, connection.proxy)
    : connection.proxy
      ? () => openProxyRoute(connection.proxy!, connection.host, connection.port)
      : undefined;
  const sshConnection = await connectSshWithRetry(
    connection.connectConfig,
    connection.host,
    connection.timeoutMilliseconds,
    routeFactory,
  );
  try {
    const sftp = await openSftp(sshConnection.client);
    try {
      const attributes = await remoteStat(sftp, path);
      return (attributes.mode & 0o170000) === 0o040000;
    } catch {
      return false;
    } finally {
      sftp.end();
    }
  } finally {
    sshConnection.close();
  }
}

function remoteStat(sftp: SFTPWrapper, path: string): Promise<{ readonly mode: number }> {
  return new Promise((resolvePromise, rejectPromise) => {
    sftp.stat(path, (error, attributes) => error ? rejectPromise(error) : resolvePromise(attributes));
  });
}

async function makeRemoteDirectory(sftp: SFTPWrapper, path: string): Promise<void> {
  const normalized = path.replaceAll('\\', '/');
  const drive = /^([A-Za-z]:)\//.exec(normalized)?.[1];
  const root = drive ? `${drive}/` : posix.parse(normalized).root;
  const segments = normalized.slice(root.length).split('/').filter(Boolean);
  let current = root;
  for (const segment of segments) {
    current = posix.join(current || '.', segment);
    try {
      const attributes = await remoteStat(sftp, current);
      if ((attributes.mode & 0o170000) !== 0o040000) {
        throw new Error(`Remote file provisioner path ${JSON.stringify(current)} is not a directory.`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('is not a directory')) throw error;
      await new Promise<void>((resolvePromise, rejectPromise) => {
        sftp.mkdir(current, (mkdirError) => mkdirError ? rejectPromise(mkdirError) : resolvePromise());
      });
    }
  }
}

function fastPut(sftp: SFTPWrapper, localPath: string, remotePath: string): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    sftp.fastPut(localPath, remotePath, (error) => error ? rejectPromise(error) : resolvePromise());
  });
}

function powershellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

async function remoteScripts(
  plan: ExecutionPlan,
  provisioner: Block,
  scope: Readonly<Record<string, TerraformValue>>,
): Promise<readonly string[]> {
  const inline = evaluateStringList(provisioner, 'inline', scope);
  if (inline) {
    if (inline.some((line) => line.length === 0)) throw new Error('Remote-exec inline commands must be non-empty strings.');
    return [inline.join('\n')];
  }
  const script = evaluateString(provisioner, 'script', scope, false);
  const scripts = evaluateStringList(provisioner, 'scripts', scope);
  if (script === '') throw new Error('Remote-exec script path must be a non-empty string.');
  if (scripts?.some((path) => path.length === 0)) throw new Error('Remote-exec script paths must be non-empty strings.');
  const paths = script ? [script] : scripts;
  if (!paths) throw new Error('Remote-exec requires inline, script, or scripts.');
  return Promise.all(paths.map((path) => readFile(resolve(plan.directory, path), 'utf8')));
}

function connectionSettings(
  defaultBlock: Block | undefined,
  specificBlock: Block | undefined,
  scope: Readonly<Record<string, TerraformValue>>,
  directory: string,
): ConnectionSettings {
  const values = new Map<string, TerraformValue>();
  for (const block of [defaultBlock, specificBlock]) {
    if (!block) continue;
    for (const item of block.body.items) {
      if (item.kind !== 'attribute') throw new Error(`Unsupported nested ${JSON.stringify(item.type)} block in connection settings.`);
      values.set(item.name, known(evaluateExpression(item.value, { scope }), `connection.${item.name}`));
    }
  }
  const supported = new Set([
    'type', 'host', 'port', 'user', 'password', 'private_key', 'certificate', 'agent', 'agent_identity',
    'host_key', 'timeout', 'script_path', 'target_platform', 'https', 'insecure', 'use_ntlm', 'cacert',
    'bastion_host', 'bastion_port', 'bastion_user', 'bastion_password', 'bastion_private_key',
    'bastion_certificate', 'bastion_host_key', 'proxy_scheme', 'proxy_host', 'proxy_port',
    'proxy_user_name', 'proxy_user_password',
  ]);
  for (const name of values.keys()) {
    if (!supported.has(name)) throw new Error(`Connection argument ${JSON.stringify(name)} is not supported yet.`);
  }
  const type = stringSetting(values, 'type', 'ssh');
  if (type !== 'ssh' && type !== 'winrm') throw new Error(`Remote-exec connection type ${JSON.stringify(type)} is not supported yet.`);
  const host = stringSetting(values, 'host');
  if (!host) throw new Error('Remote-exec connection requires host.');
  const httpsEnabled = type === 'winrm' && booleanSetting(values, 'https', false);
  const port = numberSetting(values, 'port', type === 'ssh' ? 22 : httpsEnabled ? 5986 : 5985);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error(`${type === 'ssh' ? 'SSH' : 'WinRM'} connection port must be between 1 and 65535.`);
  const timeoutMilliseconds = durationMilliseconds(stringSetting(values, 'timeout'), 300_000);
  const scriptPath = stringSetting(values, 'script_path');
  if (type === 'winrm') {
    const username = stringSetting(values, 'user') || 'Administrator';
    const caCert = stringSetting(values, 'cacert');
    const insecure = booleanSetting(values, 'insecure', false);
    const useNtlm = booleanSetting(values, 'use_ntlm', false);
    const winrm: WinRmConnection = {
      host,
      port,
      username,
      password: stringSetting(values, 'password'),
      timeoutMilliseconds,
      scriptPath: scriptPath || 'C:/Temp/terraform_%RAND%.cmd',
      https: httpsEnabled,
      insecure,
      caCert,
      useNtlm,
    };
    return { type, host, port, username, timeoutMilliseconds, winrm };
  }
  const targetPlatform = stringSetting(values, 'target_platform') || 'unix';
  if (targetPlatform !== 'unix' && targetPlatform !== 'windows') {
    throw new Error('SSH target_platform must be unix or windows.');
  }
  const agentSetting = values.get('agent');
  if (agentSetting && agentSetting.type.kind !== 'bool') throw new Error('SSH connection argument "agent" must be a boolean.');
  const agentEnabled = agentSetting ? agentSetting.value === true : Boolean(process.env.SSH_AUTH_SOCK);
  const agentSocket = agentEnabled ? process.env.SSH_AUTH_SOCK : undefined;
  if (agentEnabled && !agentSocket) {
    throw new Error('SSH agent authentication was requested, but SSH_AUTH_SOCK is not set.');
  }
  const agentIdentity = stringSetting(values, 'agent_identity');
  const agent = agentSocket
    ? agentIdentity
      ? new PrioritizedAgent(createAgent(agentSocket), agentIdentity, directory)
      : agentSocket
    : undefined;
  const privateKey = stringSetting(values, 'private_key');
  const certificate = stringSetting(values, 'certificate');
  if (certificate && !privateKey) throw new Error('SSH certificates require a private_key connection argument.');
  const hostKey = stringSetting(values, 'host_key');
  const username = stringSetting(values, 'user') || 'root';
  const password = stringSetting(values, 'password');
  const connectConfig = sshConnectConfig({
    host, port, username, password, privateKey, certificate, agent, hostKey, timeoutMilliseconds,
  });
  const bastionHost = stringSetting(values, 'bastion_host');
  let bastion: BastionConnectionSettings | undefined;
  if (bastionHost) {
    const bastionPort = numberSetting(values, 'bastion_port', port);
    if (!Number.isSafeInteger(bastionPort) || bastionPort < 1 || bastionPort > 65535) {
      throw new Error('SSH bastion port must be between 1 and 65535.');
    }
    const bastionUsername = stringSetting(values, 'bastion_user') || username;
    const bastionPassword = stringSetting(values, 'bastion_password') || password;
    const bastionPrivateKey = stringSetting(values, 'bastion_private_key') || privateKey;
    const bastionCertificate = stringSetting(values, 'bastion_certificate') || certificate;
    if (bastionCertificate && !bastionPrivateKey) throw new Error('SSH bastion certificates require a bastion_private_key or private_key connection argument.');
    const bastionHostKey = stringSetting(values, 'bastion_host_key');
    bastion = {
      host: bastionHost,
      port: bastionPort,
      username: bastionUsername,
      connectConfig: sshConnectConfig({
        host: bastionHost,
        port: bastionPort,
        username: bastionUsername,
        password: bastionPassword,
        privateKey: bastionPrivateKey,
        certificate: bastionCertificate,
        agent,
        hostKey: bastionHostKey,
        timeoutMilliseconds,
      }),
    };
  }
  const proxyHost = stringSetting(values, 'proxy_host');
  let proxy: ProxyConnectionSettings | undefined;
  if (proxyHost) {
    const proxyPort = numberSetting(values, 'proxy_port', 0);
    if (!Number.isSafeInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) {
      throw new Error('SSH proxy_port must be between 1 and 65535 when proxy_host is set.');
    }
    const proxyScheme = stringSetting(values, 'proxy_scheme', 'http') || 'http';
    if (proxyScheme !== 'http' && proxyScheme !== 'https' && proxyScheme !== 'socks5') {
      throw new Error('SSH proxy_scheme must be http, https, or socks5.');
    }
    proxy = {
      scheme: proxyScheme,
      host: proxyHost,
      port: proxyPort,
      username: stringSetting(values, 'proxy_user_name'),
      password: stringSetting(values, 'proxy_user_password'),
    };
  }
  return {
    type,
    host,
    port,
    username,
    targetPlatform,
    timeoutMilliseconds,
    ...(scriptPath ? { scriptPath } : {}),
    connectConfig,
    ...(bastion ? { bastion } : {}),
    ...(proxy ? { proxy } : {}),
  };
}

function sshConnectConfig(settings: {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  readonly privateKey: string;
  readonly certificate: string;
  readonly agent: string | BaseAgent | undefined;
  readonly hostKey: string;
  readonly timeoutMilliseconds: number;
}): TerraformConnectConfig {
  const authHandler: AuthenticationType[] = ['none'];
  if (settings.privateKey) authHandler.push('publickey');
  if (settings.password) authHandler.push('password', 'keyboard-interactive');
  if (settings.agent) authHandler.push('agent');
  return {
    host: settings.host,
    port: settings.port,
    username: settings.username,
    readyTimeout: Math.max(1, Math.min(settings.timeoutMilliseconds, 20_000)),
    authHandler,
    tryKeyboard: Boolean(settings.password),
    agentForward: Boolean(settings.agent),
    ...(settings.password ? { password: settings.password } : {}),
    ...(settings.privateKey ? { privateKey: settings.privateKey } : {}),
    ...(settings.certificate ? { certificate: settings.certificate } : {}),
    ...(settings.agent ? { agent: settings.agent } : {}),
    ...(settings.hostKey?.startsWith('SHA256:') ? { hostHash: 'sha256' } : {}),
    ...(settings.hostKey ? { hostVerifier: hostKeyVerifier(settings.hostKey, settings.host) } : {}),
  };
}

class PrioritizedAgent extends BaseAgent {
  private identityKey: Promise<Buffer | undefined> | undefined;

  constructor(
    private readonly delegate: BaseAgent,
    private readonly identity: string,
    private readonly directory: string,
  ) {
    super();
  }

  getIdentities(callback: IdentityCallback): void {
    this.delegate.getIdentities((error, keys) => {
      if (error) {
        callback(error);
        return;
      }
      if (!keys) {
        callback(new Error('The SSH agent returned no identity list.'));
        return;
      }
      void this.getIdentityKey().then(
        (identityKey) => callback(null, prioritizeAgentKeys(keys, identityKey, this.identity)),
        (identityError: Error) => callback(identityError),
      );
    });
  }

  sign(pubKey: ParsedKey | Buffer | string, data: Buffer, options: SigningRequestOptions, callback?: SignCallback): void;
  sign(pubKey: ParsedKey | Buffer | string, data: Buffer, callback: SignCallback): void;
  sign(
    pubKey: ParsedKey | Buffer | string,
    data: Buffer,
    optionsOrCallback: SigningRequestOptions | SignCallback,
    callback?: SignCallback,
  ): void {
    if (typeof optionsOrCallback === 'function') this.delegate.sign(pubKey, data, optionsOrCallback);
    else this.delegate.sign(pubKey, data, optionsOrCallback, callback);
  }

  override getStream(callback: GetStreamCallback): void {
    if (!this.delegate.getStream) {
      callback(new Error('The configured SSH agent does not support forwarding.'));
      return;
    }
    this.delegate.getStream(callback);
  }

  private getIdentityKey(): Promise<Buffer | undefined> {
    this.identityKey ??= identityPublicKey(this.identity, this.directory);
    return this.identityKey;
  }
}

async function identityPublicKey(identity: string, directory: string): Promise<Buffer | undefined> {
  const path = resolve(directory, identity);
  const paths = identity.endsWith('.pub') ? [path] : [path, `${path}.pub`];
  for (const candidate of paths) {
    let content: Buffer;
    try {
      content = await readFile(candidate);
    } catch {
      continue;
    }
    const parsed = utils.parseKey(content);
    const key = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!(key instanceof Error) && key) return key.getPublicSSH();
  }
  return undefined;
}

function prioritizeAgentKeys(
  keys: KnownPublicKeys,
  identityKey: Buffer | undefined,
  identity: string,
): KnownPublicKeys {
  return keys
    .map((key, index) => {
      const details = agentKeyDetails(key);
      const exactMatch = (identityKey !== undefined && details.key?.equals(identityKey))
        || details.comment === identity;
      const partialMatch = !exactMatch && details.comment.endsWith(identity);
      return { key, index, rank: exactMatch ? 0 : partialMatch ? 1 : 2 };
    })
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ key }) => key);
}

function agentKeyDetails(value: KnownPublicKeys[number]): { readonly key?: Buffer; readonly comment: string } {
  let keyValue: ParsedKey | Buffer | string;
  let comment = '';
  if (typeof value === 'string' || Buffer.isBuffer(value)) {
    keyValue = value;
  } else if ('pubKey' in value) {
    const entry = value.pubKey;
    if (entry && typeof entry === 'object' && !Buffer.isBuffer(entry) && 'pubKey' in entry) {
      keyValue = entry.pubKey;
      comment = entry.comment ?? '';
    } else {
      keyValue = entry as ParsedKey | Buffer | string;
    }
  } else {
    keyValue = value;
  }
  const parsed = utils.parseKey(keyValue);
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (key instanceof Error || !key) return { comment };
  return { key: key.getPublicSSH(), comment: comment || key.comment };
}

function booleanSetting(values: ReadonlyMap<string, TerraformValue>, name: string, fallback: boolean): boolean {
  const value = values.get(name);
  if (!value) return fallback;
  if (value.type.kind !== 'bool') throw new Error(`Connection argument ${JSON.stringify(name)} must be a boolean.`);
  return value.value as boolean;
}

function hostKeyVerifier(expected: string, hostname: string): NonNullable<ConnectConfig['hostVerifier']> {
  if (expected.startsWith('SHA256:')) {
    return (key: string): boolean => {
      const fingerprint = `SHA256:${Buffer.from(key, 'hex').toString('base64').replace(/=+$/, '')}`;
      return fingerprint === expected;
    };
  }
  const parsedExpected = utils.parseKey(expected);
  if (parsedExpected instanceof Error) throw new Error('SSH host_key must be a public key or SHA256 fingerprint.');
  return (key: Buffer): boolean => {
    const parsedActual = utils.parseKey(key);
    if (!(parsedActual instanceof Error) && parsedActual.getPublicSSH().equals(parsedExpected.getPublicSSH())) return true;
    return verifyHostKeyOrCertificate(key, parsedExpected, hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname);
  };
}

function openSftp(client: Client): Promise<SFTPWrapper> {
  return new Promise((resolvePromise, rejectPromise) => {
    client.sftp((error, sftp) => error ? rejectPromise(error) : resolvePromise(sftp));
  });
}

function connectSsh(config: ConnectConfig, host: string): Promise<Client> {
  return new Promise((resolvePromise, rejectPromise) => {
    const client = new Client();
    let settled = false;
    client.once('ready', () => {
      settled = true;
      resolvePromise(client);
    });
    client.once('error', (error) => {
      if (!settled) {
        settled = true;
        client.end();
        rejectPromise(new Error(`Unable to connect to ${host} over SSH: ${error.message}`));
      }
    });
    client.once('close', () => {
      if (settled) return;
      settled = true;
      rejectPromise(new Error(`The SSH connection to ${host} closed before authentication completed.`));
    });
    client.connect(config);
  });
}

interface SshRoute {
  readonly sock: Duplex;
  close(): void;
}

interface SshClientConnection {
  readonly client: Client;
  close(): void;
}

async function openBastionRoute(
  bastion: BastionConnectionSettings,
  targetHost: string,
  targetPort: number,
  proxy?: ProxyConnectionSettings,
): Promise<SshRoute> {
  const proxySocket = proxy ? await openProxySocket(proxy, bastion.host, bastion.port) : undefined;
  let bastionClient: Client | undefined;
  try {
    const connectedBastion = await connectSsh({
      ...bastion.connectConfig,
      ...(proxySocket ? { sock: proxySocket } : {}),
    }, `${bastion.host}:${bastion.port}`);
    bastionClient = connectedBastion;
    const sock = await new Promise<ClientChannel>((resolvePromise, rejectPromise) => {
      connectedBastion.forwardOut('127.0.0.1', 0, targetHost, targetPort, (error, channel) => {
        if (error) rejectPromise(error);
        else resolvePromise(channel);
      });
    });
    return {
      sock,
      close: () => {
        sock.end();
        connectedBastion.end();
        proxySocket?.destroy();
      },
    };
  } catch (error) {
    bastionClient?.end();
    proxySocket?.destroy();
    throw error;
  }
}

async function openProxyRoute(
  proxy: ProxyConnectionSettings,
  targetHost: string,
  targetPort: number,
): Promise<SshRoute> {
  const sock = await openProxySocket(proxy, targetHost, targetPort);
  return { sock, close: () => sock.destroy() };
}

async function openProxySocket(
  proxy: ProxyConnectionSettings,
  targetHost: string,
  targetPort: number,
): Promise<Duplex> {
  const tcpSocket = await connectTcp(proxy.host, proxy.port);
  let socket: Duplex = tcpSocket;
  try {
    if (proxy.scheme === 'https') socket = await tlsProxySocket(tcpSocket, proxy.host);
    if (proxy.scheme === 'socks5') await socks5Connect(socket, targetHost, targetPort, proxy.username, proxy.password);
    else await httpConnect(socket, targetHost, targetPort, proxy.username, proxy.password);
    clearSocketTimeout(socket);
    if (socket !== tcpSocket) tcpSocket.setTimeout(0);
    return socket;
  } catch (error) {
    socket.destroy();
    if (socket !== tcpSocket) tcpSocket.destroy();
    throw error;
  }
}

const PROXY_TIMEOUT_MILLISECONDS = 15_000;

function connectTcp(host: string, port: number): Promise<net.Socket> {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => socket.destroy(new Error(`Proxy connection to ${host}:${port} timed out.`)), PROXY_TIMEOUT_MILLISECONDS);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.setTimeout(PROXY_TIMEOUT_MILLISECONDS, () => socket.destroy(new Error('Proxy connection handshake timed out.')));
      resolvePromise(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
  });
}

function tlsProxySocket(socket: net.Socket, host: string): Promise<tls.TLSSocket> {
  return new Promise((resolvePromise, rejectPromise) => {
    const secureSocket = tls.connect({
      socket,
      ...(net.isIP(host) === 0 ? { servername: host } : {}),
    });
    secureSocket.setTimeout(PROXY_TIMEOUT_MILLISECONDS, () => secureSocket.destroy(new Error('HTTPS proxy TLS handshake timed out.')));
    secureSocket.once('secureConnect', () => resolvePromise(secureSocket));
    secureSocket.once('error', rejectPromise);
  });
}

async function httpConnect(
  socket: Duplex,
  targetHost: string,
  targetPort: number,
  username: string,
  password: string,
): Promise<void> {
  const target = formatHostPort(targetHost, targetPort);
  const headers = [
    `CONNECT ${target} HTTP/1.1`,
    `Host: ${target}`,
    'Proxy-Connection: Keep-Alive',
  ];
  if (username !== '' || password !== '') {
    const credentials = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
    headers.push(`Proxy-Authorization: Basic ${credentials}`);
  }
  headers.push('', '');
  const reader = new BufferedSocketReader(socket);
  try {
    await writeSocket(socket, Buffer.from(headers.join('\r\n'), 'latin1'));
    const response = (await reader.readUntil(Buffer.from('\r\n\r\n'), 32_768)).toString('latin1');
    const status = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/.exec(response)?.[1];
    if (status !== '200') throw new Error(`SSH HTTP proxy connection failed with HTTP ${status ?? 'unknown'}.`);
  } finally {
    reader.detach();
  }
}

async function socks5Connect(
  socket: Duplex,
  targetHost: string,
  targetPort: number,
  username: string,
  password: string,
): Promise<void> {
  const reader = new BufferedSocketReader(socket);
  try {
    const hasCredentials = username !== '' || password !== '';
    await writeSocket(socket, Buffer.from(hasCredentials ? [5, 2, 0, 2] : [5, 1, 0]));
    const greeting = await reader.readExactly(2);
    if (greeting[0] !== 5) throw new Error('The SOCKS5 proxy returned an invalid greeting.');
    if (greeting[1] === 2) {
      if (!hasCredentials) throw new Error('The SOCKS5 proxy selected unsupported authentication method 2.');
      const userBytes = Buffer.from(username, 'utf8');
      const passwordBytes = Buffer.from(password, 'utf8');
      if (userBytes.length > 255 || passwordBytes.length > 255) throw new Error('SOCKS5 proxy credentials must each fit within 255 bytes.');
      await writeSocket(socket, Buffer.concat([Buffer.from([1, userBytes.length]), userBytes, Buffer.from([passwordBytes.length]), passwordBytes]));
      const authentication = await reader.readExactly(2);
      if (authentication[0] !== 1 || authentication[1] !== 0) throw new Error('SOCKS5 proxy authentication failed.');
    } else if (greeting[1] !== 0) {
      throw new Error(`The SOCKS5 proxy selected unsupported authentication method ${greeting[1]}.`);
    }

    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) throw new Error('SOCKS5 target port must be between 1 and 65535.');
    const address = socksAddress(targetHost);
    await writeSocket(socket, Buffer.concat([Buffer.from([5, 1, 0]), address, Buffer.from([targetPort >>> 8, targetPort & 0xff])]));
    const response = await reader.readExactly(4);
    if (response[0] !== 5) throw new Error('The SOCKS5 proxy returned an invalid connection response.');
    if (response[1] !== 0) throw new Error(`SOCKS5 proxy connection failed with status ${response[1]}.`);
    if (response[3] === 1) await reader.readExactly(4);
    else if (response[3] === 4) await reader.readExactly(16);
    else if (response[3] === 3) {
      const length = (await reader.readExactly(1))[0]!;
      await reader.readExactly(length);
    } else throw new Error(`The SOCKS5 proxy returned unsupported address type ${response[3]}.`);
    await reader.readExactly(2);
  } finally {
    reader.detach();
  }
}

function socksAddress(host: string): Buffer {
  const normalized = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const ipVersion = net.isIP(normalized);
  if (ipVersion === 4) return Buffer.from([1, ...normalized.split('.').map(Number)]);
  if (ipVersion === 6 && !normalized.includes('%')) return Buffer.concat([Buffer.from([4]), ipv6Bytes(normalized)]);
  if (normalized.includes('%')) throw new Error('SOCKS5 proxy connections do not support IPv6 zone identifiers.');
  const domain = Buffer.from(normalized, 'utf8');
  if (domain.length > 255) throw new Error('SOCKS5 target host names must fit within 255 bytes.');
  return Buffer.concat([Buffer.from([3, domain.length]), domain]);
}

function ipv6Bytes(address: string): Buffer {
  const [leftText, rightText, ...extra] = address.split('::');
  if (extra.length > 0) throw new Error('The SSH target contains an invalid IPv6 address.');
  const parseWords = (part: string): string[] => {
    if (!part) return [];
    const words = part.split(':');
    const last = words.at(-1)!;
    if (last.includes('.')) {
      const octets = last.split('.').map(Number);
      if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
        throw new Error('The SSH target contains an invalid IPv6 address.');
      }
      words.splice(-1, 1, ((octets[0]! << 8) | octets[1]!).toString(16), ((octets[2]! << 8) | octets[3]!).toString(16));
    }
    return words;
  };
  const left = parseWords(leftText!);
  const right = parseWords(rightText ?? '');
  const zeros = address.includes('::') ? 8 - left.length - right.length : 0;
  const words = [...left, ...Array.from({ length: zeros }, () => '0'), ...right];
  if (words.length !== 8 || words.some((word) => !/^[0-9a-f]{1,4}$/i.test(word))) {
    throw new Error('The SSH target contains an invalid IPv6 address.');
  }
  const bytes = Buffer.alloc(16);
  words.forEach((word, index) => bytes.writeUInt16BE(Number.parseInt(word, 16), index * 2));
  return bytes;
}

function formatHostPort(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${formattedHost}:${port}`;
}

function writeSocket(socket: Duplex, data: Buffer): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    socket.write(data, (error?: Error | null) => error ? rejectPromise(error) : resolvePromise());
  });
}

function clearSocketTimeout(socket: Duplex): void {
  (socket as net.Socket).setTimeout(0);
}

class BufferedSocketReader {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private error: Error | undefined;
  private readonly waiters: (() => void)[] = [];

  private readonly onData = (chunk: Buffer | string): void => {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.buffer = this.buffer.length === 0 ? data : Buffer.concat([this.buffer, data]);
    this.wakeWaiters();
  };

  private readonly onError = (error: Error): void => {
    this.error = error;
    this.wakeWaiters();
  };

  private readonly onEnd = (): void => {
    this.error ??= new Error('The proxy closed the connection during its handshake.');
    this.wakeWaiters();
  };

  constructor(private readonly socket: Duplex) {
    socket.on('data', this.onData);
    socket.once('error', this.onError);
    socket.once('end', this.onEnd);
    socket.once('close', this.onEnd);
  }

  async readExactly(length: number): Promise<Buffer> {
    while (this.buffer.length < length) {
      if (this.error) throw this.error;
      await new Promise<void>((resolvePromise) => this.waiters.push(resolvePromise));
    }
    return this.take(length);
  }

  async readUntil(delimiter: Buffer, maximumLength: number): Promise<Buffer> {
    while (true) {
      const index = this.buffer.indexOf(delimiter);
      if (index >= 0) {
        const length = index + delimiter.length;
        if (length > maximumLength) throw new Error('The proxy handshake response exceeded the maximum header size.');
        return this.take(length);
      }
      if (this.buffer.length > maximumLength) throw new Error('The proxy handshake response exceeded the maximum header size.');
      if (this.error) throw this.error;
      await new Promise<void>((resolvePromise) => this.waiters.push(resolvePromise));
    }
  }

  detach(): void {
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('error', this.onError);
    this.socket.removeListener('end', this.onEnd);
    this.socket.removeListener('close', this.onEnd);
    this.socket.pause();
    if (this.buffer.length > 0) this.socket.unshift(this.buffer);
  }

  private take(length: number): Buffer {
    const result = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return result;
  }

  private wakeWaiters(): void {
    for (const waiter of this.waiters.splice(0)) waiter();
  }
}

async function connectSshWithRetry(
  config: ConnectConfig,
  host: string,
  timeoutMilliseconds: number,
  routeFactory?: () => Promise<SshRoute>,
): Promise<SshClientConnection> {
  const deadline = Date.now() + timeoutMilliseconds;
  let delayMilliseconds = 0;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    let route: SshRoute | undefined;
    try {
      route = await routeFactory?.();
      const client = await connectSsh({
        ...config,
        ...(route ? { sock: route.sock } : {}),
        readyTimeout: Math.max(1, Math.min(20_000, remaining)),
      }, host);
      return {
        client,
        close: () => {
          client.end();
          route?.close();
        },
      };
    } catch (error) {
      route?.close();
      lastError = error;
      const afterAttempt = deadline - Date.now();
      if (afterAttempt <= 0) break;
      delayMilliseconds = delayMilliseconds === 0 ? 1_000 : Math.min(delayMilliseconds * 2, 20_000);
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, Math.min(delayMilliseconds, afterAttempt)));
    }
  }
  throw new Error(`SSH connection to ${host} timed out after ${timeoutMilliseconds}ms: ${errorMessage(lastError)}`);
}

function writeRemoteFile(sftp: SFTPWrapper, path: string, contents: string | Buffer): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    sftp.writeFile(path, contents, (error) => error ? rejectPromise(error) : resolvePromise());
  });
}

function unlinkRemoteFile(sftp: SFTPWrapper, path: string): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    sftp.unlink(path, (error) => error ? rejectPromise(error) : resolvePromise());
  });
}

function executeSsh(client: Client, command: string): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    client.exec(command, (error, channel: ClientChannel) => {
      if (error) {
        rejectPromise(error);
        return;
      }
      let exitCode: number | null | undefined;
      let signal: string | undefined;
      channel.on('data', (chunk: Buffer) => process.stdout.write(chunk));
      channel.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk));
      channel.on('exit', (code: number | null, signalName?: string) => {
        exitCode = code;
        signal = signalName;
      });
      channel.on('close', () => {
        if ((exitCode ?? 0) === 0 && !signal) resolvePromise();
        else rejectPromise(new Error(signal ? `The remote command ended after ${signal}.` : `The remote command exited with status ${exitCode ?? 'unknown'}.`));
      });
    });
  });
}

function evaluateEnvironment(block: Block, scope: Readonly<Record<string, TerraformValue>>): Record<string, string> {
  const attribute = findAttribute(block, 'environment');
  if (!attribute) return {};
  const value = known(evaluateExpression(attribute.value, { scope }), 'local-exec.environment');
  if (value.type.kind !== 'object' && value.type.kind !== 'map') throw new Error('local-exec.environment must be an object or map.');
  const environment: Record<string, string> = {};
  for (const [name, item] of value.value as ReadonlyMap<string, TerraformValue>) {
    if (item.state !== 'known' || item.type.kind !== 'string') throw new Error(`local-exec.environment.${name} must be a known string.`);
    environment[name] = item.value as string;
  }
  return environment;
}

function evaluateString(
  block: Block,
  name: string,
  scope: Readonly<Record<string, TerraformValue>>,
  required: boolean,
): string | undefined {
  const attribute = findAttribute(block, name);
  if (!attribute) {
    if (required) throw new Error(`Provisioner requires the ${JSON.stringify(name)} argument.`);
    return undefined;
  }
  const value = known(evaluateExpression(attribute.value, { scope }), name);
  if (value.type.kind !== 'string') throw new Error(`Provisioner argument ${JSON.stringify(name)} must be a string.`);
  return value.value as string;
}

function evaluateStringList(
  block: Block,
  name: string,
  scope: Readonly<Record<string, TerraformValue>>,
): string[] | undefined {
  const attribute = findAttribute(block, name);
  if (!attribute) return undefined;
  const value = known(evaluateExpression(attribute.value, { scope }), name);
  if (value.type.kind !== 'tuple' && value.type.kind !== 'list' && value.type.kind !== 'set') {
    throw new Error(`Provisioner argument ${JSON.stringify(name)} must be a list of strings.`);
  }
  const items = value.value as readonly TerraformValue[];
  if (items.some((item) => item.state !== 'known' || item.type.kind !== 'string')) {
    throw new Error(`Provisioner argument ${JSON.stringify(name)} must contain only known strings.`);
  }
  return items.map((item) => item.value as string);
}

function evaluateBoolean(block: Block, name: string, scope: Readonly<Record<string, TerraformValue>>): boolean | undefined {
  const attribute = findAttribute(block, name);
  if (!attribute) return undefined;
  const value = known(evaluateExpression(attribute.value, { scope }), name);
  if (value.type.kind !== 'bool') throw new Error(`Provisioner argument ${JSON.stringify(name)} must be a boolean.`);
  return value.value as boolean;
}

function onFailure(block: Block): 'continue' | 'fail' {
  const attribute = findAttribute(block, 'on_failure');
  if (!attribute) return 'fail';
  return staticKeyword(attribute.value) === 'continue' ? 'continue' : 'fail';
}

function stringSetting(values: ReadonlyMap<string, TerraformValue>, name: string, fallback = ''): string {
  const value = values.get(name);
  if (!value) return fallback;
  if (value.type.kind !== 'string') throw new Error(`SSH connection argument ${JSON.stringify(name)} must be a string.`);
  return value.value as string;
}

function numberSetting(values: ReadonlyMap<string, TerraformValue>, name: string, fallback: number): number {
  const value = values.get(name);
  if (!value) return fallback;
  if (value.type.kind !== 'number') throw new Error(`SSH connection argument ${JSON.stringify(name)} must be a number.`);
  return Number(formatValue(value));
}

function durationMilliseconds(value: string, fallback: number): number {
  if (!value) return fallback;
  let offset = 0;
  let sign = 1;
  if (value[0] === '-') {
    sign = -1;
    offset = 1;
  } else if (value[0] === '+') {
    offset = 1;
  }
  let total = 0;
  const units: Readonly<Record<string, number>> = {
    ns: 0.000001,
    us: 0.001,
    'µs': 0.001,
    'μs': 0.001,
    ms: 1,
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
  };
  const partPattern = /^(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)/;
  while (offset < value.length) {
    const part = partPattern.exec(value.slice(offset));
    if (!part) return fallback;
    total += Number(part[1]) * units[part[2]!]!;
    if (!Number.isFinite(total) || total > Number.MAX_SAFE_INTEGER) return fallback;
    offset += part[0].length;
  }
  return sign * total;
}

function findAttribute(block: Block, name: string): Attribute | undefined {
  return block.body.items.find((item): item is Attribute => item.kind === 'attribute' && item.name === name);
}

function childBlock(block: Block, type: string): Block | undefined {
  return block.body.items.find((item): item is Block => item.kind === 'block' && item.type === type);
}

function known(value: TerraformValue, name: string): TerraformValue {
  if (value.state !== 'known') throw new Error(`Provisioner value ${JSON.stringify(name)} is not known at apply time.`);
  return value;
}

function quoteShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function quoteWindows(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function terraformDataOperationAddress(operation: NonNullable<ExecutionPlan['terraform_data_operations']>[number]): string {
  const base = `${operation.module_address ? `${operation.module_address}.` : ''}terraform_data.${operation.resource_name}`;
  if (!operation.instance_key) return base;
  return operation.instance_key.kind === 'number'
    ? `${base}[${operation.instance_key.value}]`
    : `${base}[${JSON.stringify(operation.instance_key.value)}]`;
}
