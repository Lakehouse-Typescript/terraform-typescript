import { cliName } from '../cli-name.js';
import { resolve } from 'node:path';
import { loadConfiguration } from '../config/loader.js';
import { loadAutomaticVariableValues, loadVariableFile } from '../config/variables.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import { installModuleTree } from '../modules/installer.js';
import { buildProviderModuleExecutionPlan } from '../modules/planning.js';
import { buildProviderExecutionPlan } from '../operations/provider-planning.js';
import { importProviderResourceState } from '../operations/provider-apply.js';
import { parseVariableOverride, type ExecutionPlan, type ProviderChangeOperation } from '../operations/planning.js';
import { currentWorkspace, localStateLocation } from '../state/local-backend.js';
import { legacyStateLocations, type LegacyStatePaths } from '../state/legacy-paths.js';
import { acquireStateWriteLocks, readStateLocation, writeStateLocation } from '../state/backend.js';
import { assertHcpLocalExecution } from '../state/hcp-backend.js';
import { emptyStateSource, parseStateFile, stateInstances } from '../state/statefile.js';
import type { TerraformValue } from '../runtime/value.js';

interface ImportOptions extends LegacyStatePaths {
  readonly directory: string;
  readonly configurationDirectory: string;
  readonly lock: boolean;
  readonly lockTimeoutMs: number;
  readonly variableArguments: readonly ({ readonly kind: 'assignment'; readonly name: string; readonly value: TerraformValue }
    | { readonly kind: 'file'; readonly filename: string })[];
  readonly positional: readonly string[];
}

export async function importCommand(args: readonly string[] = []): Promise<number> {
  let releaseLock: (() => Promise<void>) | undefined;
  try {
    const options = parseImportOptions(args);
    if (options.positional.length !== 2) throw new Error(`Usage: ${cliName} import [options] ADDRESS ID`);
    const [address, id] = options.positional as [string, string];
    const configuration = await loadConfiguration(options.configurationDirectory);
    if (configuration.diagnostics.length > 0) {
      for (const diagnostic of configuration.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    const stateConfiguration = options.directory === options.configurationDirectory
      ? configuration
      : await loadConfiguration(options.directory);
    if (stateConfiguration.diagnostics.length > 0) {
      for (const diagnostic of stateConfiguration.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    const workspace = await currentWorkspace(options.directory);
    const configured = localStateLocation(options.directory, stateConfiguration, workspace);
    const { input: location, output, backup } = await legacyStateLocations(configured, options.directory, options);
    if (location.hcp) await assertHcpLocalExecution(location.hcp);
    if (options.lock) releaseLock = await acquireStateWriteLocks(location, output, options.lockTimeoutMs, 'import');
    const stateResult = await readStateLocation(location);
    if (stateResult.diagnostics.length > 0 || !stateResult.state) {
      for (const diagnostic of stateResult.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    if (stateInstances(stateResult.state).some((entry) => entry.address === address)) {
      throw new Error(`Resource already managed by Terraform: ${address}. Remove it from state before importing it.`);
    }

    const variables = await loadAutomaticVariableValues(options.configurationDirectory);
    const cliVariableNames = new Set<string>();
    for (const argument of options.variableArguments) {
      if (argument.kind === 'file') {
        for (const [name, value] of await loadVariableFile(resolve(options.configurationDirectory, argument.filename))) {
          variables.set(name, value);
        }
      } else {
        variables.set(argument.name, argument.value);
        cliVariableNames.add(argument.name);
      }
    }

    const empty = parseStateFile(emptyStateSource());
    const emptyState = empty.state!;
    const hasModules = configuration.files.some((file) => (file.parseResult?.body.items ?? []).some((item) =>
      item.kind === 'block' && item.type === 'module'));
    let plan: ExecutionPlan;
    if (hasModules) {
      const installation = await installModuleTree(configuration, {
        directory: options.configurationDirectory,
        variables,
      });
      plan = await buildProviderModuleExecutionPlan({
        directory: options.configurationDirectory,
        workspace,
        stateFile: location.filename,
        installation,
        state: emptyState,
        variables,
        cliVariableNames,
      });
    } else {
      plan = await buildProviderExecutionPlan({
        directory: options.configurationDirectory,
        workspace,
        stateFile: location.filename,
        configuration,
        state: emptyState,
        variables,
        cliVariableNames,
      });
    }
    const operation = (plan.provider_operations ?? []).find((candidate) => providerOperationAddress(candidate) === address);
    if (!operation) {
      throw new Error(`No configured provider-managed resource instance matches address ${JSON.stringify(address)}.`);
    }
    const imported = await importProviderResourceState(options.configurationDirectory, operation, id, stateResult.state);
    await writeStateLocation(output, imported.source, backup);
    process.stdout.write(`Imported ${JSON.stringify(id)} into ${address}.\n`);
    for (const importedAddress of imported.addresses) {
      if (importedAddress !== address) process.stdout.write(`Also imported ${importedAddress}.\n`);
    }
    process.stdout.write(`Import complete! Resources: ${imported.addresses.length} imported.\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error importing resource: ${error instanceof Error ? error.message : String(error)}\n`);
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

function parseImportOptions(args: readonly string[]): ImportOptions {
  let directory = process.cwd();
  let configurationDirectory: string | undefined;
  let lock = true;
  let lockTimeoutMs = 0;
  let statePath: string | undefined;
  let stateOutPath: string | undefined;
  let backupPath: string | undefined;
  const variableArguments: ImportOptions['variableArguments'][number][] = [];
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '-chdir' || argument === '-config') {
      const value = args[index + 1];
      if (!value) throw new Error(`Option ${argument} requires a directory.`);
      if (argument === '-chdir') directory = resolve(value);
      else configurationDirectory = resolve(directory, value);
      index += 1;
    } else if (argument.startsWith('-chdir=')) {
      directory = resolve(argument.slice('-chdir='.length));
    } else if (argument.startsWith('-config=')) {
      configurationDirectory = resolve(directory, argument.slice('-config='.length));
    } else if (argument === '-lock=false') {
      lock = false;
    } else if (argument === '-lock=true') {
      lock = true;
    } else if (argument === '-lock-timeout') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -lock-timeout requires a duration.');
      lockTimeoutMs = parseLockTimeout(value);
      index += 1;
    } else if (argument.startsWith('-lock-timeout=')) {
      lockTimeoutMs = parseLockTimeout(argument.slice('-lock-timeout='.length));
    } else if (['-state', '-state-out', '-backup'].includes(argument) || /^-(?:state|state-out|backup)=/.test(argument)) {
      const separator = argument.indexOf('=');
      const name = separator < 0 ? argument : argument.slice(0, separator);
      const value = separator < 0 ? args[++index] : argument.slice(separator + 1);
      if (value === undefined) throw new Error(`Option ${name} requires a path.`);
      if (name === '-state') statePath = value;
      else if (name === '-state-out') stateOutPath = value;
      else backupPath = value;
    } else if (argument === '-var') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -var requires a name=value assignment.');
      const parsed = parseVariableOverride(value);
      variableArguments.push({ kind: 'assignment', name: parsed.name, value: parsed.value });
      index += 1;
    } else if (argument.startsWith('-var=')) {
      const parsed = parseVariableOverride(argument.slice('-var='.length));
      variableArguments.push({ kind: 'assignment', name: parsed.name, value: parsed.value });
    } else if (argument === '-var-file') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -var-file requires a path.');
      variableArguments.push({ kind: 'file', filename: value });
      index += 1;
    } else if (argument.startsWith('-var-file=')) {
      variableArguments.push({ kind: 'file', filename: argument.slice('-var-file='.length) });
    } else if (argument === '-no-color' || argument === '-input=false' || argument === '-input=true') {
      continue;
    } else if (argument.startsWith('-')) {
      throw new Error(`Option ${JSON.stringify(argument)} is not supported by import.`);
    } else {
      positional.push(argument);
    }
  }
  return {
    directory,
    configurationDirectory: configurationDirectory ?? directory,
    lock,
    lockTimeoutMs,
    variableArguments,
    positional,
    ...(statePath === undefined ? {} : { statePath }),
    ...(stateOutPath === undefined ? {} : { stateOutPath }),
    ...(backupPath === undefined ? {} : { backupPath }),
  };
}

function parseLockTimeout(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value);
  if (!match) throw new Error(`Lock timeout ${JSON.stringify(value)} must use ms, s, m, or h units.`);
  const multiplier = match[2] === 'ms' ? 1 : match[2] === 's' ? 1_000 : match[2] === 'm' ? 60_000 : 3_600_000;
  const result = Number(match[1]) * multiplier;
  if (!Number.isSafeInteger(result)) throw new Error(`Lock timeout ${JSON.stringify(value)} is too large or precise.`);
  return result;
}

function providerOperationAddress(operation: ProviderChangeOperation): string {
  const base = `${operation.module_address ? `${operation.module_address}.` : ''}${operation.type_name}.${operation.resource_name}`;
  if (!operation.instance_key) return base;
  return operation.instance_key.kind === 'number'
    ? `${base}[${operation.instance_key.value}]`
    : `${base}[${JSON.stringify(operation.instance_key.value)}]`;
}
