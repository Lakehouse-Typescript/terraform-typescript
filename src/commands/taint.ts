import { cliName } from '../cli-name.js';
import { resolve } from 'node:path';
import { loadConfiguration } from '../config/loader.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import { currentWorkspace, localStateLocation } from '../state/local-backend.js';
import { legacyStateLocations } from '../state/legacy-paths.js';
import { acquireStateWriteLocks, readStateLocation, writeStateLocation } from '../state/backend.js';
import { updateStateInstanceStatus, stateInstances } from '../state/statefile.js';
import { stateAddressDetails } from '../state/move.js';
import { loadAutomaticVariableValues, loadVariableFile } from '../config/variables.js';
import { parseVariableOverride } from '../operations/planning.js';

type TaintVariableArgument =
  | { readonly kind: 'assignment'; readonly value: string }
  | { readonly kind: 'file'; readonly filename: string };

interface TaintOptions {
  readonly address: string;
  readonly allowMissing: boolean;
  readonly lock: boolean;
  readonly lockTimeoutMs: number;
  readonly statePath?: string;
  readonly stateOutPath?: string;
  readonly backupFilename?: string;
  readonly backupEnabled: boolean;
  readonly variableArguments: readonly TaintVariableArgument[];
  readonly help: boolean;
}

export function taintCommand(args: readonly string[] = []): Promise<number> {
  return changeResourceTaint(args, true);
}

export function untaintCommand(args: readonly string[] = []): Promise<number> {
  return changeResourceTaint(args, false);
}

async function changeResourceTaint(args: readonly string[], tainted: boolean): Promise<number> {
  const operation = tainted ? 'taint' : 'untaint';
  const rootDirectory = process.cwd();
  let releaseLock: (() => Promise<void>) | undefined;
  try {
    const options = parseTaintOptions(args, operation, rootDirectory);
    if (options.help) {
      process.stdout.write(taintHelp(operation));
      return 0;
    }
    const details = stateAddressDetails(options.address);
    if (details.mode !== 'managed') {
      throw new Error(`Resource instance ${options.address} cannot be ${tainted ? 'tainted' : 'untainted'}.`);
    }
    const address = stateAddress(details);
    const configuration = await loadConfiguration(rootDirectory);
    if (configuration.diagnostics.length > 0) {
      for (const diagnostic of configuration.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    await loadAutomaticVariableValues(rootDirectory);
    for (const variableArgument of options.variableArguments) {
      if (variableArgument.kind === 'assignment') parseVariableOverride(variableArgument.value);
      else await loadVariableFile(resolve(rootDirectory, variableArgument.filename));
    }

    const workspace = await currentWorkspace(rootDirectory);
    const configuredLocation = localStateLocation(rootDirectory, configuration, workspace);
    const { input: stateLocation, output: outputLocation, backup } = await legacyStateLocations(configuredLocation, rootDirectory, {
      ...(options.statePath === undefined ? {} : { statePath: options.statePath }),
      ...(options.stateOutPath === undefined ? {} : { stateOutPath: options.stateOutPath }),
      backupPath: options.backupEnabled ? options.backupFilename ?? '' : '-',
    });

    if (options.lock) releaseLock = await acquireStateWriteLocks(stateLocation, outputLocation, options.lockTimeoutMs, operation);
    const result = await readStateLocation(stateLocation);
    if (result.diagnostics.length > 0) {
      for (const diagnostic of result.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    const state = result.state!;
    const matchingInstances = stateInstances(state).filter((entry) => entry.address === address);
    const current = matchingInstances.find((entry) => entry.instance.deposed === undefined);
    if (!current) {
      if (matchingInstances.some((entry) => entry.instance.deposed !== undefined)) {
        throw new Error(`Resource instance ${address} is currently part-way through a create_before_destroy replacement action. Run "${cliName} apply" to complete its replacement before changing its taint.`);
      }
      if (options.allowMissing) {
        process.stderr.write(`Warning: No such resource instance\n\nResource instance ${address} was not found, but this is not an error because -allow-missing was set.\n`);
        return 0;
      }
      if (state.resources.length === 0) {
        throw new Error('The state currently contains no resource instances whatsoever. This may occur if the configuration has never been applied or if it has recently been destroyed.');
      }
      throw new Error(`There is no resource instance in the state with the address ${address}. If the resource configuration has just been added, run "${cliName} apply" once to create the corresponding instance before changing its taint.`);
    }
    if (!tainted && current.instance.status !== 'tainted') {
      throw new Error(`Resource instance ${address} is not currently tainted, and so it cannot be untainted.`);
    }

    const updated = updateStateInstanceStatus(state, address, tainted ? 'tainted' : 'ready');
    await writeStateLocation(outputLocation, updated, backup);
    process.stdout.write(tainted
      ? `Resource instance ${address} has been marked as tainted.\n`
      : `Resource instance ${address} has been successfully untainted.\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error ${operation}ing resource state: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    if (releaseLock) {
      try {
        await releaseLock();
      } catch (error) {
        process.stderr.write(`Error releasing state lock: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
  }
}

function parseTaintOptions(args: readonly string[], operation: 'taint' | 'untaint', rootDirectory: string): TaintOptions {
  let allowMissing = false;
  let lock = true;
  let lockTimeoutMs = 0;
  let statePath: string | undefined;
  let stateOutPath: string | undefined;
  let backupFilename: string | undefined;
  let backupEnabled = true;
  const variableArguments: TaintVariableArgument[] = [];
  let help = false;
  const addresses: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '-allow-missing') {
      allowMissing = true;
    } else if (argument.startsWith('-allow-missing=')) {
      const value = argument.slice('-allow-missing='.length);
      if (value !== 'true' && value !== 'false') throw new Error('Option -allow-missing accepts true or false.');
      allowMissing = value === 'true';
    } else if (argument === '-lock') {
      lock = true;
    } else if (argument.startsWith('-lock=')) {
      const value = argument.slice('-lock='.length);
      if (value !== 'true' && value !== 'false') throw new Error('Option -lock accepts true or false.');
      lock = value === 'true';
    } else if (argument === '-lock-timeout') {
      const value = args[index + 1];
      if (value === undefined) throw new Error('Option -lock-timeout requires a duration.');
      lockTimeoutMs = parseLockTimeout(value);
      index += 1;
    } else if (argument.startsWith('-lock-timeout=')) {
      lockTimeoutMs = parseLockTimeout(argument.slice('-lock-timeout='.length));
    } else if (argument === '-state' || argument === '-state-out' || argument === '-backup') {
      const value = args[index + 1];
      if (value === undefined || value === '') throw new Error(`Option ${argument} requires a path.`);
      if (argument === '-state') statePath = value;
      else if (argument === '-state-out') stateOutPath = value;
      else if (value === '-') backupEnabled = false;
      else {
        backupEnabled = true;
        backupFilename = resolve(rootDirectory, value);
      }
      index += 1;
    } else if (argument.startsWith('-state=')) {
      statePath = argument.slice('-state='.length);
      if (!statePath) throw new Error('Option -state requires a path.');
    } else if (argument.startsWith('-state-out=')) {
      stateOutPath = argument.slice('-state-out='.length);
      if (!stateOutPath) throw new Error('Option -state-out requires a path.');
    } else if (argument.startsWith('-backup=')) {
      const value = argument.slice('-backup='.length);
      if (!value) throw new Error('Option -backup requires a path.');
      backupEnabled = value !== '-';
      backupFilename = value === '-' ? undefined : resolve(rootDirectory, value);
    } else if (argument === '-var') {
      const value = args[index + 1];
      if (value === undefined) throw new Error('Option -var requires a name=value assignment.');
      variableArguments.push({ kind: 'assignment', value });
      index += 1;
    } else if (argument.startsWith('-var=')) {
      variableArguments.push({ kind: 'assignment', value: argument.slice('-var='.length) });
    } else if (argument === '-var-file') {
      if (args[index + 1] === undefined || args[index + 1] === '') throw new Error(`Option ${argument} requires a path.`);
      variableArguments.push({ kind: 'file', filename: args[index + 1]! });
      index += 1;
    } else if (argument.startsWith('-var-file=')) {
      const filename = argument.slice('-var-file='.length);
      if (!filename) throw new Error('Option -var-file requires a path.');
      variableArguments.push({ kind: 'file', filename });
    } else if (argument === '-ignore-remote-version' || argument === '-no-color') {
      continue;
    } else if (argument === '-help' || argument === '--help') {
      help = true;
    } else if (argument.startsWith('-')) {
      throw new Error(`Unknown ${operation} option ${JSON.stringify(argument)}.`);
    } else {
      addresses.push(argument);
    }
  }
  if (!help && addresses.length !== 1) throw new Error(`Usage: ${cliName} ${operation} [options] ADDRESS`);
  return {
    address: addresses[0] ?? '',
    allowMissing,
    lock,
    lockTimeoutMs,
    ...(statePath === undefined ? {} : { statePath }),
    ...(stateOutPath === undefined ? {} : { stateOutPath }),
    ...(backupFilename === undefined ? {} : { backupFilename }),
    backupEnabled,
    variableArguments,
    help,
  };
}

function taintHelp(operation: 'taint' | 'untaint'): string {
  const description = operation === 'taint'
    ? 'Mark a resource instance for replacement in a future plan.'
    : 'Remove the tainted status from a resource instance.';
  return [
    `Usage: ${cliName} ${operation} [options] ADDRESS`,
    '',
    description,
    '',
    'Options:',
    '  -allow-missing          Succeed when the addressed resource is missing',
    '  -lock=false             Skip state locking',
    '  -lock-timeout=DURATION  Retry acquiring a state lock for this duration',
    '  -var NAME=VALUE         Set a root module variable',
    '  -var-file=PATH          Load variable values from a file',
    '  -state=PATH             Read the legacy local state file',
    '  -state-out=PATH         Write the legacy local state file',
    '  -backup=PATH            Set the state backup path, or - to disable backups',
    '  -ignore-remote-version  Allow an older remote Terraform version',
    '  -no-color               Disable terminal formatting',
    '  -help                   Show this help',
    '',
  ].join('\n');
}

function stateAddress(details: ReturnType<typeof stateAddressDetails>): string {
  const base = `${details.module ? `${details.module}.` : ''}${details.mode === 'data' ? 'data.' : ''}${details.type}.${details.name}`;
  if (details.indexKey === undefined) return base;
  return `${base}[${details.indexKey.kind === 'number' ? details.indexKey.value : JSON.stringify(details.indexKey.value)}]`;
}

function parseLockTimeout(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value);
  if (!match) throw new Error(`Lock timeout ${JSON.stringify(value)} must use ms, s, m, or h units.`);
  const amount = Number(match[1]);
  const multiplier = match[2] === 'ms' ? 1 : match[2] === 's' ? 1000 : match[2] === 'm' ? 60_000 : 3_600_000;
  const timeout = amount * multiplier;
  if (!Number.isSafeInteger(timeout)) throw new Error(`Lock timeout ${JSON.stringify(value)} is too large or precise.`);
  return timeout;
}
