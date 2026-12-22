import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadConfiguration } from '../config/loader.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import { isTerraformModuleAddress, parseTerraformProviderAddress, terraformModuleDepth } from '../modules/address.js';
import { findVerifiedInstalledProvider, normalizeProviderSource, readLockedProviderVersions } from '../providers/schema.js';
import { startProviderPlugin } from '../providers/process.js';
import { markProviderSensitiveValues, normalizeProviderStateValue, parseProviderProtocolSchema, type ProviderBlockSchema } from '../providers/schema-model.js';
import { terraformValueFromJson } from '../runtime/json-value.js';
import { currentWorkspace, localStateLocation } from '../state/local-backend.js';
import { isLocalStateLocation } from '../state/legacy-paths.js';
import { acquireStateLocationLock, backupStateLocation, readStateLocation, writeStateLocation } from '../state/backend.js';
import { clearStateDependencies, parseStateFile, renderJson, stateInstances, stateResourceAddress, type StateFileV4 } from '../state/statefile.js';
import { moveStateAddress, stateAddressDetails } from '../state/move.js';
import { moveStateModuleAddress } from '../state/module-move.js';
import { parseHclJson, type JsonObject, type JsonValue } from '../hcl/json.js';
import { applySensitiveAttributePaths } from '../state/sensitive-attributes.js';
import { readTerraformDataAttributes } from '../state/terraform-data.js';
import { readTerraformRemoteStateAttributes } from '../state/terraform-remote-state.js';
import { REMOTE_STATE_SCHEMA } from '../operations/remote-state.js';
import { renderStateValues, renderTerraformSensitiveValuesJson, renderTerraformValueJson } from '../state/json-output.js';
import { parseStateShowJson, renderStateShowHuman, type StateShowResourceJson } from '../state/human-output.js';
import type { TerraformValue } from '../runtime/value.js';
import { parseTargetAddress, targetContainsAddress } from '../operations/targeting.js';

export async function stateCommand(args: readonly string[] = []): Promise<number> {
  const [subcommand, ...parameters] = args;
  if (subcommand !== 'identities' && subcommand !== 'list' && subcommand !== 'pull' && subcommand !== 'push' && subcommand !== 'show'
    && subcommand !== 'rm' && subcommand !== 'mv' && subcommand !== 'replace-provider') {
    process.stderr.write('Usage: terraform-ts state <identities|list|pull|push|show|rm|mv|replace-provider> [ARGS...]\n');
    return 1;
  }
  if (subcommand === 'show' && (parameters.includes('-help') || parameters.includes('--help'))) {
    process.stdout.write(stateShowHelp());
    return 0;
  }

  const root = process.cwd();
  let configuration;
  try {
    configuration = await loadConfiguration(root);
  } catch (error) {
    process.stderr.write(`Error loading configuration: ${errorMessage(error)}\n`);
    return 1;
  }
  if (configuration.diagnostics.length > 0) {
    for (const diagnostic of configuration.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
    return 1;
  }
  if (subcommand === 'identities') return stateIdentitiesCommand(configuration, parameters, root);
  if (subcommand === 'list') return listStateCommand(configuration, parameters, root);
  if (subcommand === 'show') return stateShowCommand(configuration, parameters, root);

  let location;
  try {
    location = localStateLocation(root, configuration, await currentWorkspace(root));
  } catch (error) {
    process.stderr.write(`Error selecting state: ${errorMessage(error)}\n`);
    return 1;
  }
  if (subcommand === 'rm') return removeStateCommand(location, parameters);
  if (subcommand === 'mv') return moveStateCommand(location, parameters);
  if (subcommand === 'push') return pushStateCommand(location, parameters, root);
  if (subcommand === 'replace-provider') return replaceProviderCommand(location, parameters, root);

  const result = await readStateLocation(location);
  if (result.diagnostics.length > 0) {
    for (const diagnostic of result.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
    return 1;
  }
  if (!result.state) return 1;
  if (!result.found) return reportNoStateFile();

  if (subcommand === 'pull') {
    process.stdout.write(`${renderJson(result.state.document)}\n`);
    return 0;
  }
  return 1;
}

interface StateShowOptions {
  readonly address?: string;
  readonly statePath?: string;
  readonly json: boolean;
  readonly help: boolean;
}

interface StateShowModuleJson {
  readonly resources?: readonly StateShowResourceJson[];
  readonly child_modules?: readonly StateShowModuleJson[];
}

async function stateShowCommand(
  configuration: Awaited<ReturnType<typeof loadConfiguration>>,
  args: readonly string[],
  rootDirectory: string,
): Promise<number> {
  let options: StateShowOptions | undefined;
  try {
    const showOptions = parseStateShowOptions(args);
    options = showOptions;
    if (showOptions.help) {
      process.stdout.write(stateShowHelp());
      return 0;
    }
    if (!showOptions.address) throw new Error('Usage: terraform-ts state show [options] ADDRESS');
    const location = showOptions.statePath === undefined
      ? localStateLocation(rootDirectory, configuration, await currentWorkspace(rootDirectory))
      : { workspace: 'default', filename: resolve(rootDirectory, showOptions.statePath) };
    const result = await readStateLocation(location);
    if (result.diagnostics.length > 0) {
      const diagnostics = result.diagnostics.map((diagnostic) => ({
        severity: diagnostic.severity,
        summary: diagnostic.summary,
        ...(diagnostic.detail ? { detail: diagnostic.detail } : {}),
      }));
      if (showOptions.json) process.stdout.write(`${renderStateShowDiagnostics(diagnostics)}\n`);
      else for (const diagnostic of result.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    if (!result.state) return 1;
    if (!result.found) {
      if (showOptions.json) {
        process.stdout.write(`${renderStateShowDiagnostics([{
          severity: 'error',
          summary: 'State file not found',
          detail: 'The state file does not exist. Run "terraform-ts apply" to create state before showing a resource.',
        }])}\n`);
        return 1;
      }
      return reportNoStateFile();
    }

    const entry = stateInstances(result.state).find((instance) =>
      instance.address === showOptions.address && instance.instance.deposed === undefined);
    if (!entry) {
      const detail = 'This command requires an address that references one specific instance. To view available instances, use "terraform-ts state list" and modify the address to reference a single instance.';
      if (showOptions.json) {
        process.stdout.write(`${renderStateShowDiagnostics([{
          severity: 'error',
          summary: 'No instance found for the given address',
          detail,
        }])}\n`);
      } else {
        process.stderr.write(`No instance found for address ${JSON.stringify(showOptions.address)}.\n${detail}\n`);
      }
      return 1;
    }

    const schema = await stateShowProviderSchema(rootDirectory, entry.resource);
    if (schema && entry.instance.schemaVersion !== BigInt(schema.version)) {
      throw new Error(`State for ${entry.address} uses schema version ${entry.instance.schemaVersion}, but the installed provider uses version ${schema.version}. Run "terraform-ts apply" to upgrade the saved state before showing this resource.`);
    }
    const value = schema ? stateShowTypedValue(entry.resource, entry.instance, schema)
      : entry.instance.attributes?.kind === 'object'
        ? readTerraformDataAttributes(entry.instance.attributes, entry.instance.sensitiveAttributes)
        : undefined;
    const renderedResource = stateShowResource(result.state, entry.resource, entry.instance, entry.address, value, !showOptions.json);
    if (showOptions.json) {
      process.stdout.write(`${renderStateShowDiagnostics([], renderedResource)}\n`);
    } else {
      process.stdout.write(renderStateShowHuman(entry.address, renderedResource, schema));
    }
    return 0;
  } catch (error) {
    if (options?.json) {
      process.stdout.write(`${renderStateShowDiagnostics([{
        severity: 'error',
        summary: 'Failed to show state',
        detail: errorMessage(error),
      }])}\n`);
    } else {
      process.stderr.write(`Error showing state: ${errorMessage(error)}\n`);
    }
    return 1;
  }
}

async function stateShowProviderSchema(
  rootDirectory: string,
  resource: ReturnType<typeof stateInstances>[number]['resource'],
): Promise<ProviderBlockSchema | undefined> {
  if (resource.type === 'terraform_data') return undefined;
  if (resource.mode === 'data' && resource.type === 'terraform_remote_state') return REMOTE_STATE_SCHEMA;
  const provider = parseTerraformProviderAddress(resource.provider);
  if (!provider) throw new Error(`State resource ${resource.type}.${resource.name} has an invalid provider address.`);
  const source = normalizeProviderSource(provider.source);
  const lockedVersions = await readLockedProviderVersions(rootDirectory);
  const installed = await findVerifiedInstalledProvider(rootDirectory, source, lockedVersions.get(source));
  if (!installed) {
    throw new Error(`Provider ${JSON.stringify(source)} is not installed. Run "terraform-ts init" to install its schema before showing ${resource.type}.${resource.name}.`);
  }

  const plugin = await startProviderPlugin(installed.executable);
  try {
    const response = await plugin.getProviderSchema();
    reportStateShowProviderDiagnostics(response.diagnostics, source);
    const schema = parseProviderProtocolSchema(response);
    const resourceSchemas = resource.mode === 'data'
      ? schema.dataSources
      : resource.mode === 'ephemeral'
        ? schema.ephemeralResources
        : schema.resources;
    const result = resourceSchemas.get(resource.type);
    if (!result) throw new Error(`Provider ${JSON.stringify(source)} does not define a schema for ${resource.mode} resource ${resource.type}.`);
    return result;
  } finally {
    await plugin.close();
  }
}

function reportStateShowProviderDiagnostics(value: unknown, source: string): void {
  if (!Array.isArray(value)) return;
  const errors: string[] = [];
  for (const item of value) {
    if (!isRecord(item)) throw new Error(`Provider ${JSON.stringify(source)} returned an invalid schema diagnostic.`);
    const severity = typeof item.severity === 'string' ? item.severity.toLowerCase() : 'error';
    const summary = typeof item.summary === 'string' ? item.summary : 'Provider schema diagnostic';
    const detail = typeof item.detail === 'string' ? item.detail : '';
    const message = `${summary}${detail ? `: ${detail}` : ''}`;
    if (severity === 'warning') process.stderr.write(`Warning from provider ${source}: ${message}\n`);
    else errors.push(message);
  }
  if (errors.length > 0) throw new Error(`Provider ${JSON.stringify(source)} returned an error while loading its schema: ${errors.join('\n')}`);
}

function stateShowTypedValue(
  resource: ReturnType<typeof stateInstances>[number]['resource'],
  instance: ReturnType<typeof stateInstances>[number]['instance'],
  schema: ProviderBlockSchema,
): TerraformValue {
  if (instance.attributes?.kind !== 'object') {
    throw new Error(`State for ${resource.type}.${resource.name} has no object attributes.`);
  }
  if (resource.mode === 'data' && resource.type === 'terraform_remote_state') {
    return readTerraformRemoteStateAttributes(instance.attributes, instance.sensitiveAttributes);
  }
  const raw = normalizeProviderStateValue(terraformValueFromJson(instance.attributes), schema.valueType);
  return markProviderSensitiveValues(applySensitiveAttributePaths(raw, instance.sensitiveAttributes), schema);
}

function parseStateShowOptions(args: readonly string[]): StateShowOptions {
  let statePath: string | undefined;
  let json = false;
  let help = false;
  const addresses: string[] = [];
  let parseOptions = true;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (parseOptions && argument === '--') {
      parseOptions = false;
    } else if (parseOptions && (argument === '-help' || argument === '--help')) {
      help = true;
    } else if (parseOptions && argument === '-json') {
      json = true;
    } else if (parseOptions && argument.startsWith('-json=')) {
      const value = argument.slice('-json='.length);
      if (value !== 'true' && value !== 'false') throw new Error('Option -json accepts true or false.');
      json = value === 'true';
    } else if (parseOptions && argument === '-state') {
      const value = args[index + 1];
      if (value === undefined || value === '') throw new Error('Option -state requires a path.');
      statePath = value;
      index += 1;
    } else if (parseOptions && argument.startsWith('-state=')) {
      statePath = argument.slice('-state='.length);
      if (!statePath) throw new Error('Option -state requires a path.');
    } else if (parseOptions && argument === '-no-color') {
      continue;
    } else if (parseOptions && argument.startsWith('-')) {
      throw new Error(`Unknown state show option ${JSON.stringify(argument)}.`);
    } else {
      addresses.push(argument);
    }
  }
  if (addresses.length > 1) throw new Error('The state show command requires exactly one resource instance address.');
  return {
    ...(addresses[0] ? { address: addresses[0] } : {}),
    ...(statePath === undefined ? {} : { statePath }),
    json,
    help,
  };
}

function stateShowHelp(): string {
  return 'Usage: terraform-ts state show [options] ADDRESS\n\nOptions:\n  -state=PATH  Read a local state file\n  -json        Display the resource in machine-readable JSON\n  -no-color    Disable terminal formatting\n';
}

function stateShowResource(
  state: StateFileV4,
  resource: ReturnType<typeof stateInstances>[number]['resource'],
  instance: ReturnType<typeof stateInstances>[number]['instance'],
  address: string,
  value?: TerraformValue,
  human = false,
): StateShowResourceJson {
  const projectedState: StateFileV4 = {
    ...state,
    resources: [{ ...resource, instances: [instance] }],
    outputs: { kind: 'object', properties: [], range: state.document.range },
  };
  const parse = human ? parseStateShowJson : JSON.parse;
  const values = parse(renderStateValues(projectedState)) as { root_module: StateShowModuleJson };
  const match = findStateShowResource(values.root_module, address);
  if (!match) throw new Error('The selected resource instance could not be rendered.');
  if (value) {
    const renderedValues = renderTerraformValueJson(value);
    if (renderedValues === undefined) throw new Error(`State for ${address} contains an unknown root value.`);
    const renderedSensitive = renderTerraformSensitiveValuesJson(value, resource.mode === 'data' && resource.type === 'terraform_remote_state');
    return {
      ...match,
      values: parse(renderedValues) as Record<string, unknown>,
      sensitive_values: renderedSensitive ? JSON.parse(renderedSensitive) as unknown : {},
    };
  }
  return {
    ...match,
    values: match.values ?? {},
    sensitive_values: match.sensitive_values ?? {},
  };
}

function findStateShowResource(module: StateShowModuleJson, address: string): StateShowResourceJson | undefined {
  const resource = module.resources?.find((item) => item.address === address);
  if (resource) return resource;
  for (const child of module.child_modules ?? []) {
    const nested = findStateShowResource(child, address);
    if (nested) return nested;
  }
  return undefined;
}

function renderStateShowDiagnostics(
  diagnostics: readonly { readonly severity: string; readonly summary: string; readonly detail?: string }[],
  resource?: StateShowResourceJson,
): string {
  return JSON.stringify({ format_version: '1.0', ...(resource ? { resource } : {}), diagnostics }, null, 2);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface StateListOptions {
  readonly statePath?: string;
  readonly idFilter: string;
  readonly addresses: readonly string[];
  readonly json?: boolean;
}

async function listStateCommand(
  configuration: Awaited<ReturnType<typeof loadConfiguration>>,
  args: readonly string[],
  rootDirectory: string,
): Promise<number> {
  try {
    const options = parseStateListOptions(args);
    const location = options.statePath === undefined
      ? localStateLocation(rootDirectory, configuration, await currentWorkspace(rootDirectory))
      : { workspace: 'default', filename: resolve(rootDirectory, options.statePath) };
    const result = await readStateLocation(location);
    if (result.diagnostics.length > 0) {
      for (const diagnostic of result.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    if (!result.state) return 1;
    if (!result.found) return reportNoStateFile();

    const allEntries = stateInstances(result.state);
    const selectedAddresses = new Set<string>();
    if (options.addresses.length > 0) {
      for (const address of options.addresses) {
        const matches = stateListAddressMatches(address, allEntries);
        if (matches.length === 0) throw new Error(`No resource instances match address ${JSON.stringify(address)}.`);
        for (const entry of matches) selectedAddresses.add(entry.address);
      }
    }
    const currentEntries = new Map(allEntries.filter((entry) => entry.instance.deposed === undefined)
      .map((entry) => [entry.address, entry]));
    const selected = uniqueStateAddressEntries(allEntries).filter((entry) =>
      (options.addresses.length === 0 || selectedAddresses.has(entry.address))
      && (!options.idFilter || stateResourceId(currentEntries.get(entry.address)?.instance.raw) === options.idFilter));
    selected.sort((left, right) => {
      const leftDepth = left.resource.module ? terraformModuleDepth(left.resource.module) : 0;
      const rightDepth = right.resource.module ? terraformModuleDepth(right.resource.module) : 0;
      return leftDepth - rightDepth || left.address.localeCompare(right.address);
    });
    for (const entry of selected) process.stdout.write(`${entry.address}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error listing state: ${errorMessage(error)}\n`);
    return 1;
  }
}

function parseStateListOptions(args: readonly string[]): StateListOptions {
  return parseStateFilterOptions(args, false);
}

function parseStateFilterOptions(args: readonly string[], allowJson: boolean): StateListOptions {
  let statePath: string | undefined;
  let idFilter = '';
  let json = false;
  const addresses: string[] = [];
  let parseOptions = true;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (parseOptions && argument === '--') {
      parseOptions = false;
    } else if (parseOptions && allowJson && argument === '-json') {
      json = true;
    } else if (parseOptions && (argument === '-state' || argument === '-id')) {
      const value = args[index + 1];
      if (value === undefined) throw new Error(`Option ${argument} requires a value.`);
      if (argument === '-state') statePath = value;
      else idFilter = value;
      index += 1;
    } else if (parseOptions && argument.startsWith('-state=')) {
      statePath = argument.slice('-state='.length);
      if (!statePath) throw new Error('Option -state requires a path.');
    } else if (parseOptions && argument.startsWith('-id=')) {
      idFilter = argument.slice('-id='.length);
    } else if (parseOptions && argument.startsWith('-')) {
      throw new Error(`Unknown state list option ${JSON.stringify(argument)}.`);
    } else {
      parseOptions = false;
      addresses.push(argument);
    }
  }
  return { ...(statePath === undefined ? {} : { statePath }), idFilter, addresses, ...(allowJson ? { json } : {}) };
}

async function stateIdentitiesCommand(
  configuration: Awaited<ReturnType<typeof loadConfiguration>>,
  args: readonly string[],
  rootDirectory: string,
): Promise<number> {
  try {
    if (args.includes('-help') || args.includes('--help')) {
      process.stdout.write('Usage: terraform-ts state identities [options] -json [address...]\n');
      return 0;
    }
    const options = parseStateFilterOptions(args, true);
    if (!options.json) throw new Error('The terraform state identities command requires the -json flag.');
    const location = options.statePath === undefined
      ? localStateLocation(rootDirectory, configuration, await currentWorkspace(rootDirectory))
      : { workspace: 'default', filename: resolve(rootDirectory, options.statePath) };
    const result = await readStateLocation(location);
    if (result.diagnostics.length > 0) {
      for (const diagnostic of result.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    if (!result.state) return 1;
    if (!result.found) return reportNoStateFile();

    const entries = stateInstances(result.state);
    const selectedAddresses = new Set<string>();
    if (options.addresses.length > 0) {
      for (const address of options.addresses) {
        const matches = stateListAddressMatches(address, entries);
        if (matches.length === 0) throw new Error(`No resource instances match address ${JSON.stringify(address)}.`);
        for (const entry of matches) selectedAddresses.add(entry.address);
      }
    }
    const properties: JsonObject['properties'][number][] = [];
    const seenAddresses = new Set<string>();
    for (const entry of entries) {
      if (entry.instance.deposed !== undefined || seenAddresses.has(entry.address)) continue;
      seenAddresses.add(entry.address);
      if (options.addresses.length > 0 && !selectedAddresses.has(entry.address)) continue;
      if (options.idFilter && stateResourceId(entry.instance.raw) !== options.idFilter) continue;
      const identity = stateInstanceIdentity(entry.instance.raw);
      if (!identity) continue;
      properties.push({ key: entry.address, value: identity, range: identity.range });
    }
    const output: JsonObject = {
      kind: 'object',
      properties,
      range: result.state.document.range,
    };
    process.stdout.write(`${renderJson(output)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error listing state identities: ${errorMessage(error)}\n`);
    return 1;
  }
}

function stateInstanceIdentity(instance: JsonObject): JsonValue | undefined {
  const encoded = instance.properties.find((property) => property.key === 'identity')?.value;
  if (!encoded) return undefined;
  if (encoded.kind === 'object' || encoded.kind === 'null') return encoded;
  if (encoded.kind !== 'string') throw new Error('Resource identity JSON must be an object.');
  const parsed = parseHclJson(encoded.value, '<state identity>');
  if (parsed.diagnostics.length > 0) {
    throw new Error(`Failed to unmarshal identity JSON: ${parsed.diagnostics.map((diagnostic) => diagnostic.summary).join('; ')}`);
  }
  if (parsed.value?.kind !== 'object' && parsed.value?.kind !== 'null') {
    throw new Error('Resource identity JSON must be an object.');
  }
  return parsed.value;
}

function stateListAddressMatches(
  address: string,
  entries: ReturnType<typeof stateInstances>,
): ReturnType<typeof stateInstances> {
  if (isTerraformModuleAddress(address)) {
    return entries.filter((entry) => entry.resource.module !== undefined
      && moduleAddressMatches(entry.resource.module, address));
  }
  const details = stateAddressDetails(address);
  const base = `${details.module ? `${details.module}.` : ''}${details.mode === 'data' ? 'data.' : ''}${details.type}.${details.name}`;
  const instanceAddress = details.indexKey === undefined
    ? undefined
    : `${base}[${details.indexKey.kind === 'number' ? details.indexKey.value : JSON.stringify(details.indexKey.value)}]`;
  return entries.filter((entry) => stateResourceAddress(entry.resource) === base
    && (instanceAddress === undefined || entry.address === instanceAddress));
}

function uniqueStateAddressEntries(
  entries: ReturnType<typeof stateInstances>,
): ReturnType<typeof stateInstances>[number][] {
  const unique = new Map<string, ReturnType<typeof stateInstances>[number]>();
  for (const entry of entries) {
    const existing = unique.get(entry.address);
    if (!existing || (existing.instance.deposed !== undefined && entry.instance.deposed === undefined)) {
      unique.set(entry.address, entry);
    }
  }
  return [...unique.values()];
}

interface StateReplaceProviderOptions {
  readonly autoApprove: boolean;
  readonly lock: boolean;
  readonly lockTimeoutMs: number;
  readonly statePath?: string;
  readonly backupFilename?: string;
  readonly providers: readonly [string, string];
}

async function replaceProviderCommand(
  configuredLocation: import('../state/local-backend.js').LocalStateLocation,
  args: readonly string[],
  rootDirectory: string,
): Promise<number> {
  let releaseLock: (() => Promise<void>) | undefined;
  try {
    const options = parseStateReplaceProviderOptions(args, rootDirectory);
    const from = parseProviderSourceArgument(options.providers[0], 'from');
    const to = parseProviderSourceArgument(options.providers[1], 'to');
    let location = configuredLocation;
    if (options.statePath) {
      if (!isLocalStateLocation(location)) {
        throw new Error('The -state option is supported only with local state.');
      }
      location = { ...location, filename: resolve(rootDirectory, options.statePath) };
    }
    if (isLocalStateLocation(location)
      && options.backupFilename && resolve(options.backupFilename) === resolve(location.filename)) {
      throw new Error('The backup path must be different from the state file path.');
    }

    if (options.lock) releaseLock = await acquireStateLocationLock(location, options.lockTimeoutMs, 'state replace-provider');
    const current = await readStateLocation(location);
    if (current.diagnostics.length > 0 || !current.state) {
      for (const diagnostic of current.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    const replacement = replaceProviderInState(current.state, from, to);
    if (!replacement) {
      process.stdout.write('No matching resources found.\n');
      return 0;
    }

    process.stdout.write('Terraform will perform the following actions:\n\n');
    process.stdout.write('  ~ Updating provider:\n');
    process.stdout.write(`    - ${from}\n`);
    process.stdout.write(`    + ${to}\n\n`);
    process.stdout.write(`Changing ${replacement.addresses.length} resources:\n\n`);
    for (const address of replacement.addresses) process.stdout.write(`  ${address}\n`);

    if (!options.autoApprove && !await requestProviderReplacementApproval()) {
      process.stdout.write('Cancelled replacing providers.\n');
      return 0;
    }

    const validated = parseStateFile(replacement.source, location.filename);
    if (validated.diagnostics.length > 0 || !validated.state) {
      for (const diagnostic of validated.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    await backupStateLocation(location, current.source, options.backupFilename, rootDirectory);
    await writeStateLocation(location, replacement.source, options.backupFilename);
    process.stdout.write(`\nSuccessfully replaced provider for ${replacement.addresses.length} resources.\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error replacing provider in state: ${errorMessage(error)}\n`);
    return 1;
  } finally {
    if (releaseLock) {
      try {
        await releaseLock();
      } catch (error) {
        process.stderr.write(`Error releasing state lock: ${errorMessage(error)}\n`);
      }
    }
  }
}

function parseStateReplaceProviderOptions(args: readonly string[], rootDirectory: string): StateReplaceProviderOptions {
  let autoApprove = false;
  let lock = true;
  let lockTimeoutMs = 0;
  let statePath: string | undefined;
  let backupFilename: string | undefined;
  const providers: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '-auto-approve') {
      autoApprove = true;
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
    } else if (argument === '-state' || argument === '-backup') {
      const value = args[index + 1];
      if (!value) throw new Error(`Option ${argument} requires a path.`);
      if (argument === '-state') statePath = value;
      else if (value !== '-') backupFilename = resolve(rootDirectory, value);
      index += 1;
    } else if (argument.startsWith('-state=')) {
      statePath = argument.slice('-state='.length);
      if (!statePath) throw new Error('Option -state requires a path.');
    } else if (argument.startsWith('-backup=')) {
      const value = argument.slice('-backup='.length);
      if (!value) throw new Error('Option -backup requires a path.');
      if (value !== '-') backupFilename = resolve(rootDirectory, value);
    } else if (argument === '-var' || argument === '-var-file') {
      if (!args[index + 1]) throw new Error(`Option ${argument} requires a value.`);
      index += 1;
    } else if (argument.startsWith('-var=') || argument.startsWith('-var-file=')
      || argument === '-ignore-remote-version' || argument === '-no-color') {
      continue;
    } else if (argument.startsWith('-')) {
      throw new Error(`Unknown state replace-provider option ${JSON.stringify(argument)}.`);
    } else {
      providers.push(argument);
    }
  }
  if (providers.length !== 2) {
    throw new Error('Usage: terraform-ts state replace-provider [options] FROM_PROVIDER_FQN TO_PROVIDER_FQN');
  }
  return {
    autoApprove,
    lock,
    lockTimeoutMs,
    ...(statePath === undefined ? {} : { statePath }),
    ...(backupFilename === undefined ? {} : { backupFilename }),
    providers: [providers[0]!, providers[1]!],
  };
}

function parseProviderSourceArgument(value: string, label: 'from' | 'to'): string {
  try {
    return normalizeProviderSource(value);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid "${label}" provider ${JSON.stringify(value)}: ${detail}`);
  }
}

function replaceProviderInState(
  state: StateFileV4,
  from: string,
  to: string,
): { readonly source: string; readonly addresses: readonly string[] } | undefined {
  const addresses: string[] = [];
  const resources = state.resources.map((resource) => {
    const providerAddress = parseTerraformProviderAddress(resource.provider);
    if (!providerAddress) {
      throw new Error(`State resource ${JSON.stringify(stateResourceAddress(resource))} has an invalid provider address.`);
    }
    if (normalizeProviderSource(providerAddress.source) !== from) return resource.raw;
    const nextAddress = `${providerAddress.moduleAddress ? `${providerAddress.moduleAddress}.` : ''}provider[${JSON.stringify(to)}]${providerAddress.alias ? `.${providerAddress.alias}` : ''}`;
    const providerValue = resource.raw.properties.find((property) => property.key === 'provider')?.value;
    addresses.push(stateResourceAddress(resource));
    return replaceJsonProperty(resource.raw, 'provider', {
      kind: 'string',
      value: nextAddress,
      range: providerValue?.range ?? resource.raw.range,
    });
  });
  if (addresses.length === 0) return undefined;
  const resourcesRange = state.document.properties.find((property) => property.key === 'resources')?.value.range
    ?? state.document.range;
  const serialRange = state.document.properties.find((property) => property.key === 'serial')?.value.range
    ?? state.document.range;
  let document = replaceJsonProperty(state.document, 'resources', { kind: 'array', items: resources, range: resourcesRange });
  document = replaceJsonProperty(document, 'serial', { kind: 'number', raw: (state.serial + 1n).toString(), range: serialRange });
  return { source: renderJson(document), addresses };
}

async function requestProviderReplacementApproval(): Promise<boolean> {
  if (!process.stdin.isTTY) {
    throw new Error('State provider replacement requires interactive approval; pass -auto-approve to continue.');
  }
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await terminal.question('\nDo you want to make these changes?\nOnly "yes" will be accepted to continue.\n\nEnter a value: ');
    return answer.trim() === 'yes';
  } finally {
    terminal.close();
  }
}

interface StateRmOptions {
  readonly addresses: readonly string[];
  readonly dryRun: boolean;
  readonly lock: boolean;
  readonly lockTimeoutMs: number;
  readonly backupFilename?: string;
}

async function removeStateCommand(location: import('../state/local-backend.js').LocalStateLocation, args: readonly string[]): Promise<number> {
  const filename = location.filename;
  let releaseLock: (() => Promise<void>) | undefined;
  try {
    const options = parseStateRmOptions(args);
    if (options.addresses.length === 0) throw new Error('Usage: terraform-ts state rm [options] ADDRESS...');
    if (isLocalStateLocation(location) && options.backupFilename && resolve(options.backupFilename) === resolve(filename)) {
      throw new Error('The backup path must be different from the state file path.');
    }
    if (options.lock) releaseLock = await acquireStateLocationLock(location, options.lockTimeoutMs, 'state rm');
    const result = await readStateLocation(location);
    if (result.diagnostics.length > 0 || !result.state) {
      for (const diagnostic of result.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    const selectedAddresses = selectStateAddresses(result.state, options.addresses);
    if (options.dryRun) {
      for (const address of selectedAddresses) process.stdout.write(`Would remove ${address}\n`);
      return 0;
    }
    const updated = removeStateInstances(result.state, selectedAddresses);
    await backupStateLocation(location, result.source, options.backupFilename, process.cwd());
    await writeStateLocation(location, updated, options.backupFilename);
    for (const address of selectedAddresses) process.stdout.write(`Removed ${address} from state.\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error removing state: ${errorMessage(error)}\n`);
    return 1;
  } finally {
    if (releaseLock) {
      try {
        await releaseLock();
      } catch (error) {
        process.stderr.write(`Error releasing state lock: ${errorMessage(error)}\n`);
      }
    }
  }
}

interface StateMvOptions {
  readonly addresses: readonly string[];
  readonly dryRun: boolean;
  readonly lock: boolean;
  readonly lockTimeoutMs: number;
  readonly backupFilename?: string;
}

async function moveStateCommand(location: import('../state/local-backend.js').LocalStateLocation, args: readonly string[]): Promise<number> {
  const filename = location.filename;
  let releaseLock: (() => Promise<void>) | undefined;
  try {
    const options = parseStateMvOptions(args);
    if (options.addresses.length !== 2) throw new Error('Usage: terraform-ts state mv [options] SOURCE DESTINATION');
    if (isLocalStateLocation(location) && options.backupFilename && resolve(options.backupFilename) === resolve(filename)) {
      throw new Error('The backup path must be different from the state file path.');
    }
    if (options.lock) releaseLock = await acquireStateLocationLock(location, options.lockTimeoutMs, 'state mv');
    const result = await readStateLocation(location);
    if (result.diagnostics.length > 0 || !result.state) {
      for (const diagnostic of result.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    const [sourceAddress, destinationAddress] = options.addresses as [string, string];
    const moduleMove = isTerraformModuleAddress(sourceAddress) || isTerraformModuleAddress(destinationAddress);
    const movedModule = moduleMove ? moveStateModuleAddress(result.state, sourceAddress, destinationAddress) : undefined;
    if (moduleMove && !movedModule) throw new Error('The source module does not match any state.');
    const moved = movedModule ?? moveStateAddress(result.state, sourceAddress, destinationAddress);
    const entries = movedModule?.modules ?? moved.moves;
    if (options.dryRun) {
      for (const entry of entries) process.stdout.write(`Would move ${entry.from} to ${entry.to}\n`);
      return 0;
    }
    const parsed = parseStateFile(moved.source, filename);
    if (!parsed.state || parsed.diagnostics.length) throw new Error('Moved state is invalid.');
    const source = clearStateDependencies(parsed.state, movedDependencyMatcher(parsed.state, sourceAddress));
    await backupStateLocation(location, result.source, options.backupFilename, process.cwd());
    await writeStateLocation(location, source, options.backupFilename);
    for (const entry of entries) process.stdout.write(`Moved ${entry.from} to ${entry.to}.\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error moving state: ${errorMessage(error)}\n`);
    return 1;
  } finally {
    if (releaseLock) {
      try {
        await releaseLock();
      } catch (error) {
        process.stderr.write(`Error releasing state lock: ${errorMessage(error)}\n`);
      }
    }
  }
}

function movedDependencyMatcher(state: StateFileV4, source: string): (dependency: string) => boolean {
  const sourceTarget = parseTargetAddress(source);
  const entries = stateInstances(state).filter((entry) => entry.instance.deposed === undefined);
  const byResource = new Map<string, Array<(typeof entries)[number]>>();
  for (const entry of entries) {
    const key = [entry.resource.mode, entry.resource.type, entry.resource.name].join('.');
    const group = byResource.get(key) ?? [];
    group.push(entry);
    byResource.set(key, group);
  }
  const memo = new Map<string, boolean>();
  const affected = (dependency: string, visiting: ReadonlySet<string> = new Set()): boolean => {
    const cached = memo.get(dependency);
    if (cached !== undefined) return cached;
    if (visiting.has(dependency)) return false;
    try {
      const target = parseTargetAddress(dependency);
      if (targetContainsAddress(sourceTarget, dependency) || targetContainsAddress(target, source)) {
        memo.set(dependency, true);
        return true;
      }
      const mode = target.mode === 'resource' ? 'managed' : target.mode;
      const candidates = target.mode === 'module' ? entries
        : byResource.get([mode, target.type, target.name].join('.')) ?? [];
      const next = new Set([...visiting, dependency]);
      const result = candidates.some((entry) => targetContainsAddress(target, entry.address)
        && entry.instance.dependencies.some((nested) => affected(nested, next)));
      memo.set(dependency, result);
      return result;
    } catch {
      return false;
    }
  };
  return (dependency) => affected(dependency);
}

interface StatePushOptions {
  readonly path: string;
  readonly force: boolean;
  readonly lock: boolean;
  readonly lockTimeoutMs: number;
  readonly backupFilename?: string;
}

async function pushStateCommand(
  location: import('../state/local-backend.js').LocalStateLocation,
  args: readonly string[],
  rootDirectory: string,
): Promise<number> {
  let releaseLock: (() => Promise<void>) | undefined;
  try {
    const options = parseStatePushOptions(args);
    if (options.backupFilename && isLocalStateLocation(location)
      && resolve(options.backupFilename) === resolve(location.filename)) {
      throw new Error('The backup path must be different from the state file path.');
    }
    if (options.backupFilename && options.path !== '-'
      && resolve(options.backupFilename) === resolve(options.path)) {
      throw new Error('The backup path must be different from the pushed state file path.');
    }
    const source = await readStateInput(options.path);
    const parsed = parseStateFile(source, options.path === '-' ? 'stdin' : resolve(options.path));
    if (parsed.diagnostics.length > 0 || !parsed.state) {
      for (const diagnostic of parsed.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    if (options.lock) releaseLock = await acquireStateLocationLock(location, options.lockTimeoutMs, 'state push');
    const current = await readStateLocation(location);
    if (current.diagnostics.length > 0 || !current.state) {
      for (const diagnostic of current.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    if (!options.force && current.state.lineage && current.state.lineage !== parsed.state.lineage) {
      throw new Error(`Cannot push state with lineage ${JSON.stringify(parsed.state.lineage)} over remote state with lineage ${JSON.stringify(current.state.lineage)}. Use -force to overwrite it.`);
    }
    if (!options.force && current.state.serial > parsed.state.serial) {
      throw new Error(`Cannot push state serial ${parsed.state.serial} because the destination state has a higher serial (${current.state.serial}). Use -force to overwrite it.`);
    }
    await backupStateLocation(location, current.source, options.backupFilename, rootDirectory);
    await writeStateLocation(location, source, options.backupFilename, options.force);
    process.stdout.write(`State pushed to ${location.filename}.\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error pushing state: ${errorMessage(error)}\n`);
    return 1;
  } finally {
    if (releaseLock) {
      try {
        await releaseLock();
      } catch (error) {
        process.stderr.write(`Error releasing state lock: ${errorMessage(error)}\n`);
      }
    }
  }
}

function parseStatePushOptions(args: readonly string[]): StatePushOptions {
  let path: string | undefined;
  let force = false;
  let lock = true;
  let lockTimeoutMs = 0;
  let backupFilename: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '-force') {
      force = true;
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
    } else if (argument === '-backup') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -backup requires a path.');
      backupFilename = resolve(value);
      index += 1;
    } else if (argument.startsWith('-backup=')) {
      const value = argument.slice('-backup='.length);
      if (!value) throw new Error('Option -backup requires a path.');
      backupFilename = resolve(value);
    } else if (argument === '-') {
      if (path !== undefined) throw new Error('Usage: terraform-ts state push [options] PATH');
      path = argument;
    } else if (argument.startsWith('-')) {
      throw new Error(`Unknown state push option ${JSON.stringify(argument)}.`);
    } else if (path === undefined) {
      path = argument;
    } else {
      throw new Error('Usage: terraform-ts state push [options] PATH');
    }
  }
  if (!path) throw new Error('Usage: terraform-ts state push [options] PATH');
  return { path, force, lock, lockTimeoutMs, ...(backupFilename ? { backupFilename } : {}) };
}

async function readStateInput(path: string): Promise<string> {
  const bytes = path === '-'
    ? await readStandardInput()
    : await readFile(resolve(path));
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new Error('State files must be UTF-8 without a byte order mark.');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('State files must contain valid UTF-8.');
  }
}

async function readStandardInput(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function parseStateRmOptions(args: readonly string[]): StateRmOptions {
  const addresses: string[] = [];
  let dryRun = false;
  let lock = true;
  let lockTimeoutMs = 0;
  let backupFilename: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '-dry-run') {
      dryRun = true;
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
    } else if (argument === '-backup') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -backup requires a path.');
      backupFilename = resolve(value);
      index += 1;
    } else if (argument.startsWith('-backup=')) {
      const value = argument.slice('-backup='.length);
      if (!value) throw new Error('Option -backup requires a path.');
      backupFilename = resolve(value);
    } else if (argument.startsWith('-')) {
      throw new Error(`Unknown state rm option ${JSON.stringify(argument)}.`);
    } else {
      addresses.push(argument);
    }
  }
  return {
    addresses: [...new Set(addresses)],
    dryRun,
    lock,
    lockTimeoutMs,
    ...(backupFilename ? { backupFilename } : {}),
  };
}

function parseStateMvOptions(args: readonly string[]): StateMvOptions {
  const addresses: string[] = [];
  let dryRun = false;
  let lock = true;
  let lockTimeoutMs = 0;
  let backupFilename: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '-dry-run') {
      dryRun = true;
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
    } else if (argument === '-backup') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -backup requires a path.');
      backupFilename = resolve(value);
      index += 1;
    } else if (argument.startsWith('-backup=')) {
      const value = argument.slice('-backup='.length);
      if (!value) throw new Error('Option -backup requires a path.');
      backupFilename = resolve(value);
    } else if (argument.startsWith('-')) {
      throw new Error(`Unknown state mv option ${JSON.stringify(argument)}.`);
    } else {
      addresses.push(argument);
    }
  }
  return { addresses, dryRun, lock, lockTimeoutMs, ...(backupFilename ? { backupFilename } : {}) };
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

function selectStateAddresses(state: StateFileV4, requested: readonly string[]): string[] {
  const entries = stateInstances(state);
  const selected = new Set<string>();
  for (const address of requested) {
    const matches = isTerraformModuleAddress(address)
      ? entries.filter((entry) => entry.resource.module && moduleAddressMatches(entry.resource.module, address))
      : entries.filter((entry) => stateResourceAddress(entry.resource) === address || entry.address === address);
    if (matches.length === 0) throw new Error(`No resource instances match address ${JSON.stringify(address)}.`);
    for (const entry of matches) selected.add(entry.address);
  }
  return [...selected].sort((left, right) => left.localeCompare(right));
}

function moduleAddressMatches(moduleAddress: string, selector: string): boolean {
  return moduleAddress === selector
    || moduleAddress.startsWith(`${selector}.`)
    || moduleAddress.startsWith(`${selector}[`);
}

function removeStateInstances(state: StateFileV4, addresses: readonly string[]): string {
  const selected = new Set(addresses);
  const range = state.document.range;
  const resources: JsonValue[] = [];
  for (const resource of state.resources) {
    const remaining = resource.instances.filter((instance) => !selected.has(stateResourceAddress(resource, instance)));
    if (remaining.length === resource.instances.length) {
      resources.push(resource.raw);
    } else if (remaining.length > 0) {
      resources.push(replaceJsonProperty(resource.raw, 'instances', {
        kind: 'array',
        items: remaining.map((instance) => instance.raw),
        range: resource.raw.range,
      }));
    }
  }
  let updated = replaceJsonProperty(state.document, 'resources', { kind: 'array', items: resources, range });
  updated = replaceJsonProperty(updated, 'serial', { kind: 'number', raw: (state.serial + 1n).toString(), range });
  if (!state.lineage) {
    updated = replaceJsonProperty(updated, 'lineage', { kind: 'string', value: randomUUID(), range });
  }
  return renderJson(updated);
}

function replaceJsonProperty(object: JsonObject, name: string, value: JsonValue): JsonObject {
  let found = false;
  const properties = object.properties.map((property) => {
    if (property.key !== name) return property;
    found = true;
    return { ...property, value };
  });
  if (!found) properties.push({ key: name, value, range: object.range });
  return { ...object, properties };
}

export async function workspaceShowCommand(): Promise<number> {
  try {
    const root = resolve(process.cwd());
    const workspace = await currentWorkspace(root);
    process.stdout.write(`${workspace}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error selecting workspace: ${errorMessage(error)}\n`);
    return 1;
  }
}

function stateResourceId(instance: import('../state/statefile.js').StateInstanceV4['raw'] | undefined): string | undefined {
  if (!instance) return undefined;
  const attributes = instance.properties.find((property) => property.key === 'attributes')?.value;
  if (attributes?.kind !== 'object') return undefined;
  const id = attributes.properties.find((property) => property.key === 'id')?.value;
  return id?.kind === 'string' ? id.value : undefined;
}

function reportNoStateFile(): number {
  process.stderr.write('No state file was found!\nState management commands require a state file. Run this command in a directory where Terraform has been run or use the -state flag to point the command to a specific state file.\n');
  return 1;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
