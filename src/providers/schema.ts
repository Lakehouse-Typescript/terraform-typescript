import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir, platform, arch } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { loadConfiguration, type ConfigurationLoadResult } from '../config/loader.js';
import { installModuleTree } from '../modules/installer.js';
import type { Block, Expression } from '../hcl/ast.js';
import { parseHcl } from '../hcl/parser.js';
import { startProviderPlugin } from './process.js';
import { builtinTerraformProviderSchema } from './builtin-terraform-schema.js';
import { hashDirectory } from './package-hash.js';

export const builtinTerraformProviderSource = 'terraform.io/builtin/terraform';

export function configurationUsesBuiltinTerraformProvider(configuration: ConfigurationLoadResult): boolean {
  const usesProvider = (items: readonly import('../hcl/ast.js').BodyItem[]): boolean => items.some((item) =>
    item.kind === 'block' && ((item.type === 'resource' && item.labels[0] === 'terraform_data')
      || (item.type === 'data' && item.labels[0] === 'terraform_remote_state')
      || usesProvider(item.body.items)));
  return configuration.files.some((file) => usesProvider(file.parseResult?.body.items ?? []));
}

export interface ProviderRequirement {
  readonly localName: string;
  readonly source: string;
  readonly constraints?: string;
}

export interface LockedProviderSelection {
  readonly source: string;
  readonly version: string;
  readonly constraints?: string;
  readonly hashes: readonly string[];
}

export interface InstalledProvider {
  readonly source: string;
  readonly version: string;
  readonly executable: string;
}

export async function providersSchemaCommand(args: readonly string[] = []): Promise<number> {
  try {
    const options = parseSchemaOptions(args);
    if (!options.json) {
      process.stderr.write('The providers schema command requires -json.\n');
      return 1;
    }

    const configuration = await loadConfiguration(options.directory);
    if (configuration.diagnostics.length > 0) {
      for (const diagnostic of configuration.diagnostics) {
        process.stderr.write(`${diagnostic.summary}${diagnostic.detail ? `: ${diagnostic.detail}` : ''}\n`);
      }
      return 1;
    }

    const moduleTree = await installModuleTree(configuration, { directory: options.directory });
    const requirements = moduleTree.configurations.flatMap(collectProviderRequirements);
    const lockedVersions = await readLockedProviderVersions(options.directory);
    const providerSchemas: Record<string, unknown> = {};
    const sources = new Set(requirements.map((item) => item.source));
    if (moduleTree.configurations.some(configurationUsesBuiltinTerraformProvider)) sources.add(builtinTerraformProviderSource);
    for (const source of [...sources].sort()) {
      if (source === builtinTerraformProviderSource) {
        providerSchemas[source] = builtinTerraformProviderSchema;
        continue;
      }
      const installed = await findVerifiedInstalledProvider(options.directory, source, lockedVersions.get(source));
      if (!installed) throw new Error(`Provider ${JSON.stringify(source)} has no installed executable for ${providerOs()}_${providerArch()}.`);
      const plugin = await startProviderPlugin(installed.executable);
      try {
        const response = await plugin.getProviderSchema();
        reportProviderDiagnostics(response.diagnostics, source);
        if (hasProviderErrors(response.diagnostics)) throw new Error(`Provider ${JSON.stringify(source)} returned an error while loading its schema.`);
        let identities: Record<string, unknown> = {};
        try {
          identities = await plugin.getResourceIdentitySchemas();
          reportProviderDiagnostics(identities.diagnostics, source);
          if (hasProviderErrors(identities.diagnostics)) throw new Error(`Provider ${JSON.stringify(source)} returned an error while loading identity schemas.`);
        } catch (error) {
          if (!(error instanceof Error) || !((error as Error & { code?: unknown }).code === 12 || /UNIMPLEMENTED/.test(error.message))) throw error;
        }
        providerSchemas[source] = providerSchemaRepresentation(response, plugin.protocolVersion, identities);
      } finally {
        await plugin.close();
      }
    }

    process.stdout.write(`${JSON.stringify({ format_version: '1.0', provider_schemas: providerSchemas }, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error reading provider schemas: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function parseSchemaOptions(args: readonly string[]): { directory: string; json: boolean } {
  let directory = process.cwd();
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '-json') {
      json = true;
    } else if (argument === '-chdir') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -chdir requires a directory.');
      directory = resolve(value);
      index += 1;
    } else if (argument.startsWith('-chdir=')) {
      directory = resolve(argument.slice('-chdir='.length));
    } else if (argument === '-no-color') {
      continue;
    } else if (argument === '-var' || argument === '-var-file') {
      if (!args[index + 1]) throw new Error(`Option ${argument} requires a value.`);
      index += 1;
    } else if (argument.startsWith('-var=') || argument.startsWith('-var-file=')) {
      continue;
    } else {
      throw new Error(`Unknown providers schema option ${JSON.stringify(argument)}.`);
    }
  }
  return { directory, json };
}

export function collectProviderRequirements(configuration: ConfigurationLoadResult): ProviderRequirement[] {
  const declared = new Map<string, { source: string; constraints?: string }>();
  const usedLocals = new Set<string>();
  const resourceTypePrefixes = new Set<string>();

  for (const file of configuration.files) {
    for (const item of file.parseResult?.body.items ?? []) {
      if (item.kind !== 'block') continue;
      if (item.type === 'terraform') collectRequiredProviders(item, declared);
      if (item.type === 'provider' && item.labels[0]) usedLocals.add(item.labels[0]);
      if (item.type === 'resource' || item.type === 'data' || item.type === 'ephemeral' || item.type === 'action') {
        const resourceType = item.labels[0];
        if (resourceType && resourceType !== 'terraform_data' && !(item.type === 'data' && resourceType === 'terraform_remote_state')) {
          resourceTypePrefixes.add(resourceType.split('_', 1)[0]!);
        }
      }
      if (item.type === 'check') {
        for (const nested of item.body.items) {
          if (nested.kind === 'block' && nested.type === 'data' && nested.labels[0] && nested.labels[0] !== 'terraform_remote_state') {
            resourceTypePrefixes.add(nested.labels[0].split('_', 1)[0]!);
          }
        }
      }
    }
  }

  for (const [localName, requirement] of declared) {
    const providerType = requirement.source.split('/').at(-1)!;
    if (resourceTypePrefixes.has(localName) || resourceTypePrefixes.has(providerType)) usedLocals.add(localName);
  }

  const requirements = new Map<string, ProviderRequirement>();
  for (const [localName, requirement] of declared) {
    requirements.set(localName, {
      localName,
      source: normalizeProviderSource(requirement.source),
      ...(requirement.constraints ? { constraints: requirement.constraints } : {}),
    });
  }
  for (const localName of usedLocals) {
    const requirement = declared.get(localName);
    requirements.set(localName, {
      localName,
      source: normalizeProviderSource(requirement?.source ?? `hashicorp/${localName}`),
      ...(requirement?.constraints ? { constraints: requirement.constraints } : {}),
    });
  }
  for (const prefix of resourceTypePrefixes) {
    if ([...requirements.values()].some((item) => item.localName === prefix || item.source.split('/').at(-1) === prefix)) continue;
    requirements.set(prefix, { localName: prefix, source: normalizeProviderSource(`hashicorp/${prefix}`) });
  }
  return [...requirements.values()].sort((left, right) => left.source.localeCompare(right.source));
}

export function declaredProviderSources(blocks: readonly Block[]): ReadonlyMap<string, string> {
  const declared = new Map<string, { source: string; constraints?: string }>();
  for (const block of blocks) if (block.type === 'terraform') collectRequiredProviders(block, declared);
  return new Map([...declared].map(([name, requirement]) => [name, normalizeProviderSource(requirement.source)]));
}

function collectRequiredProviders(terraform: Block, result: Map<string, { source: string; constraints?: string }>): void {
  for (const item of terraform.body.items) {
    if (item.kind === 'attribute' && item.name === 'required_providers' && item.value.kind === 'object') {
      for (const entry of item.value.items) {
        const name = expressionKey(entry.key);
        if (name) result.set(name, providerRequirementFromExpression(entry.value, name));
      }
    }
    if (item.kind === 'block' && item.type === 'required_providers') {
      for (const attribute of item.body.items) {
        if (attribute.kind === 'attribute') result.set(attribute.name, providerRequirementFromExpression(attribute.value, attribute.name));
      }
    }
  }
}

function providerRequirementFromExpression(expression: Expression, localName: string): { source: string; constraints?: string } {
  if (expression.kind === 'object') {
    let source: string | undefined;
    let constraints: string | undefined;
    for (const entry of expression.items) {
      const key = expressionKey(entry.key);
      if (key === 'source') source = literalString(entry.value);
      if (key === 'version') constraints = literalString(entry.value);
    }
    return { source: source ?? `hashicorp/${localName}`, ...(constraints ? { constraints } : {}) };
  }
  const constraints = literalString(expression);
  return { source: `hashicorp/${localName}`, ...(constraints ? { constraints } : {}) };
}

function literalString(expression: Expression): string | undefined {
  if (expression.kind === 'literal' && expression.literalType === 'string') return String(expression.value);
  if (expression.kind === 'group') return literalString(expression.expression);
  return undefined;
}

function expressionKey(expression: Expression): string | undefined {
  if (expression.kind === 'literal' && expression.literalType === 'string') return String(expression.value);
  if (expression.kind === 'variable') return expression.name;
  if (expression.kind === 'traversal' && expression.steps.length === 0) return expression.root;
  if (expression.kind === 'group') return expressionKey(expression.expression);
  return undefined;
}

export function normalizeProviderSource(source: string): string {
  const parts = source.split('/');
  if (parts.length === 2) parts.unshift('registry.terraform.io');
  if (parts.length === 3
    && parts.every((part) => part !== '.' && part !== '..' && /^[A-Za-z0-9._:-]+$/.test(part))) {
    return parts.join('/');
  }
  throw new Error(`Provider source ${JSON.stringify(source)} must contain a namespace and type.`);
}

export async function readLockedProviderVersions(directory: string): Promise<Map<string, string>> {
  return new Map([...(await readLockedProviderSelections(directory))].map(([source, selection]) => [source, selection.version]));
}

export async function readLockedProviderSelections(directory: string): Promise<Map<string, LockedProviderSelection>> {
  const filename = join(directory, '.terraform.lock.hcl');
  let source: string;
  try {
    source = await readFile(filename, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return new Map();
    throw error;
  }
  return parseLockedProviderSelections(source);
}

export function parseLockedProviderSelections(source: string): Map<string, LockedProviderSelection> {
  const parsed = parseHcl(source, '.terraform.lock.hcl');
  if (parsed.diagnostics.length > 0) {
    throw new Error('Could not parse .terraform.lock.hcl. Run terraform init to rebuild the provider dependency selections.');
  }
  const selections = new Map<string, LockedProviderSelection>();
  for (const item of parsed.body.items) {
    if (item.kind !== 'block' || item.type !== 'provider' || !item.labels[0]) continue;
    const attributes = new Map(item.body.items.filter((entry) => entry.kind === 'attribute').map((entry) => [entry.name, entry.value]));
    const version = attributes.get('version');
    if (!version || version.kind !== 'literal' || version.literalType !== 'string') {
      throw new Error(`Provider lock entry ${JSON.stringify(item.labels[0])} has no valid version.`);
    }
    const constraints = attributes.get('constraints');
    const hashes = attributes.get('hashes');
    if (constraints && (constraints.kind !== 'literal' || constraints.literalType !== 'string')) {
      throw new Error(`Provider lock entry ${JSON.stringify(item.labels[0])} has invalid constraints.`);
    }
    if (hashes && hashes.kind !== 'tuple') throw new Error(`Provider lock entry ${JSON.stringify(item.labels[0])} has invalid hashes.`);
    if (hashes?.kind === 'tuple' && hashes.items.some((value) => value.kind !== 'literal' || value.literalType !== 'string')) {
      throw new Error(`Provider lock entry ${JSON.stringify(item.labels[0])} has invalid hashes.`);
    }
    const hashValues = hashes?.kind === 'tuple'
      ? hashes.items.flatMap((value) => value.kind === 'literal' && value.literalType === 'string' ? [String(value.value)] : [])
      : [];
    const source = normalizeProviderSource(item.labels[0]);
    if (selections.has(source)) throw new Error(`Provider lock file contains more than one selection for ${JSON.stringify(source)}.`);
    selections.set(source, {
      source,
      version: String(version.value),
      ...(constraints?.kind === 'literal' && constraints.literalType === 'string' ? { constraints: String(constraints.value) } : {}),
      hashes: hashValues,
    });
  }
  return selections;
}

export async function findVerifiedInstalledProvider(
  directory: string, source: string, expectedVersion?: string,
): Promise<InstalledProvider | undefined> {
  source = normalizeProviderSource(source);
  const selection = (await readLockedProviderSelections(directory)).get(source);
  if (!selection) {
    if (!await findInstalledProvider(directory, source, expectedVersion, true)) return undefined;
    throw new Error(`Provider ${JSON.stringify(source)} has no dependency lock entry. Run init to install and lock it.`);
  }
  if (expectedVersion && selection.version !== expectedVersion) {
    throw new Error(`Provider ${JSON.stringify(source)} is locked to ${selection.version}, but ${expectedVersion} is required. Run init to update the dependency selection.`);
  }
  const installed = await findInstalledProvider(directory, source, selection.version, true);
  if (!installed) return undefined;
  const actual = `h1:${await hashDirectory(dirname(installed.executable))}`;
  if (!selection.hashes.includes(actual)) {
    throw new Error(`Installed provider ${JSON.stringify(source)} ${selection.version} does not match .terraform.lock.hcl. Run init to reinstall it.`);
  }
  return installed;
}

export async function findInstalledProvider(
  directory: string, source: string, lockedVersion?: string, projectOnly = false,
): Promise<InstalledProvider | undefined> {
  source = normalizeProviderSource(source);
  const platformDirectory = `${providerOs()}_${providerArch()}`;
  const sourcePath = source.split('/');
  const roots = [
    join(resolve(directory, process.env.TF_DATA_DIR ?? '.terraform'), 'providers'),
    ...(!projectOnly && process.env.TF_PLUGIN_CACHE_DIR ? [resolve(process.env.TF_PLUGIN_CACHE_DIR)] : []),
    ...(!projectOnly ? [join(homedir(), '.terraform.d', 'plugins')] : []),
  ];
  const versions: InstalledProvider[] = [];
  for (const root of roots) {
    const providerRoot = join(root, ...sourcePath);
    let versionEntries;
    try {
      versionEntries = await readdir(providerRoot, { withFileTypes: true });
    } catch (error) {
      if (isMissingFile(error)) continue;
      throw error;
    }
    for (const versionEntry of versionEntries) {
      if (lockedVersion && versionEntry.name !== lockedVersion) continue;
      if (!versionEntry.isDirectory()) {
        if (!versionEntry.isSymbolicLink()) continue;
        try {
          if (!(await stat(join(providerRoot, versionEntry.name))).isDirectory()) continue;
        } catch (error) {
          if (isMissingFile(error)) continue;
          throw error;
        }
      }
      const platformRoot = join(providerRoot, versionEntry.name, platformDirectory);
      let files;
      try {
        files = await readdir(platformRoot, { withFileTypes: true });
      } catch (error) {
        if (isMissingFile(error)) continue;
        throw error;
      }
      const prefix = `terraform-provider-${sourcePath[2]}`;
      for (const file of files) {
        if ((!file.isFile() && !file.isSymbolicLink()) || !file.name.startsWith(prefix) || file.name.endsWith('.sha256')) continue;
        if (process.platform === 'win32' && !file.name.endsWith('.exe')) continue;
        const executable = join(platformRoot, file.name);
        try {
          const metadata = await stat(executable);
          if (!metadata.isFile() || process.platform !== 'win32' && (metadata.mode & 0o111) === 0) continue;
        } catch (error) {
          if (isMissingFile(error)) continue;
          throw error;
        }
        versions.push({ source, version: versionEntry.name, executable });
      }
    }
  }
  versions.sort((left, right) => compareVersions(right.version, left.version));
  return versions[0];
}

function providerOs(): string {
  const value = platform();
  if (value === 'win32') return 'windows';
  if (value === 'darwin') return 'darwin';
  return value;
}

function providerArch(): string {
  const value = arch();
  if (value === 'x64') return 'amd64';
  if (value === 'ia32') return '386';
  return value;
}

function compareVersions(left: string, right: string): number {
  const leftParts = versionParts(left);
  const rightParts = versionParts(right);
  if (!leftParts || !rightParts) return left.localeCompare(right);
  for (const index of [0, 1, 2] as const) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  const leftPre = leftParts[3] ?? '';
  const rightPre = rightParts[3] ?? '';
  if (!leftPre && rightPre) return 1;
  if (leftPre && !rightPre) return -1;
  return leftPre.localeCompare(rightPre);
}

function versionParts(value: string): [number, number, number, string] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.+)?$/.exec(value);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? ''];
}

export function providerSchemaRepresentation(
  response: Record<string, unknown>, protocolVersion: 5 | 6, identities: Record<string, unknown>,
): Record<string, unknown> {
  const provider = response.provider;
  if (!provider || typeof provider !== 'object') throw new Error('Provider schema response has no provider schema.');
  const result: Record<string, unknown> = {
    provider: schemaRepresentation(provider),
  };
  for (const name of ['resource_schemas', 'data_source_schemas', 'list_resource_schemas', ...(protocolVersion === 6 ? ['ephemeral_resource_schemas'] : [])]) {
    const schemas = schemaMap(response[name]);
    if (Object.keys(schemas).length) result[name] = schemas;
  }
  const functions = functionMap(response.functions);
  if (Object.keys(functions).length) result.functions = functions;
  const identitySchemas: Record<string, unknown> = {};
  if (identities.identity_schemas && typeof identities.identity_schemas === 'object') {
    for (const [name, value] of Object.entries(identities.identity_schemas)) {
      const schema = asRecord(value, 'Provider returned an invalid identity schema.');
      const attributes: Record<string, unknown> = {};
      for (const item of Array.isArray(schema.identity_attributes) ? schema.identity_attributes : []) {
        const attribute = asRecord(item, 'Provider returned an invalid identity attribute.');
        if (typeof attribute.name !== 'string') throw new Error('Provider identity attribute has no name.');
        const entry: Record<string, unknown> = { type: bytesType(attribute.type) };
        addString(entry, 'description', attribute.description);
        if (attribute.required_for_import === true) entry.required_for_import = true;
        if (attribute.optional_for_import === true) entry.optional_for_import = true;
        attributes[attribute.name] = entry;
      }
      identitySchemas[name] = { version: longNumber(schema.version), ...(Object.keys(attributes).length ? { attributes } : {}) };
    }
  }
  if (Object.keys(identitySchemas).length) result.resource_identity_schemas = identitySchemas;
  if (response.action_schemas && typeof response.action_schemas === 'object') {
    const actions: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(response.action_schemas)) {
      const schema = asRecord(asRecord(value, 'Provider returned an invalid action schema.').schema, 'Provider action has no schema.');
      actions[name] = { block: blockRepresentation(schema.block) };
    }
    if (Object.keys(actions).length > 0) result.action_schemas = actions;
  }
  return result;
}

function schemaMap(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const result: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(value)) result[name] = schemaRepresentation(schema);
  return result;
}

function schemaRepresentation(value: unknown): Record<string, unknown> {
  const schema = asRecord(value, 'Provider returned an invalid schema.');
  return {
    version: longNumber(schema.version),
    block: blockRepresentation(schema.block),
  };
}

function blockRepresentation(value: unknown): Record<string, unknown> {
  const block = asRecord(value, 'Provider schema has an invalid block.');
  const attributes = Array.isArray(block.attributes) ? block.attributes : [];
  const blocks = Array.isArray(block.block_types) ? block.block_types : [];
  const attributeMap: Record<string, unknown> = {};
  const blockMap: Record<string, unknown> = {};
  for (const value of attributes) {
    const attribute = asRecord(value, 'Provider schema has an invalid attribute.');
    if (typeof attribute.name !== 'string') throw new Error('Provider schema attribute has no name.');
    attributeMap[attribute.name] = attributeRepresentation(attribute);
  }
  for (const value of blocks) {
    const nested = asRecord(value, 'Provider schema has an invalid nested block.');
    if (typeof nested.type_name !== 'string') throw new Error('Provider schema nested block has no name.');
    const mode = enumName(nested.nesting);
    const blockType: Record<string, unknown> = {
      nesting_mode: mode,
      block: blockRepresentation(nested.block),
    };
    if (longNumber(nested.min_items) > 0) blockType.min_items = longNumber(nested.min_items);
    if (longNumber(nested.max_items) > 0) blockType.max_items = longNumber(nested.max_items);
    blockMap[nested.type_name] = blockType;
  }
  const result: Record<string, unknown> = {
    ...(Object.keys(attributeMap).length ? { attributes: attributeMap } : {}),
    ...(Object.keys(blockMap).length ? { block_types: blockMap } : {}),
  };
  addString(result, 'description', block.description);
  addDescriptionKind(result, block.description_kind);
  addString(result, 'deprecation_message', block.deprecation_message);
  if (block.deprecated === true) result.deprecated = true;
  if (block.computed === true) result.computed = true;
  return result;
}

function attributeRepresentation(value: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { type: attributeType(value) };
  addString(result, 'description', value.description);
  addDescriptionKind(result, value.description_kind);
  addString(result, 'deprecation_message', value.deprecation_message);
  for (const flag of ['required', 'optional', 'computed', 'sensitive', 'deprecated', 'write_only']) {
    if (value[flag] === true) result[flag] = true;
  }
  return result;
}

function attributeType(attribute: Record<string, unknown>): unknown {
  if (attribute.nested_type && typeof attribute.nested_type === 'object') {
    const nested = asRecord(attribute.nested_type, 'Provider schema has an invalid nested attribute type.');
    const attributes = Array.isArray(nested.attributes) ? nested.attributes : [];
    const objectAttributes: Record<string, unknown> = {};
    for (const item of attributes) {
      const child = asRecord(item, 'Provider schema has an invalid nested attribute.');
      if (typeof child.name !== 'string') throw new Error('Provider nested attribute has no name.');
      objectAttributes[child.name] = attributeType(child);
    }
    const objectType: unknown = ['object', objectAttributes];
    const nesting = enumName(nested.nesting);
    if (nesting === 'list' || nesting === 'set' || nesting === 'map') return [nesting, objectType];
    return objectType;
  }
  const encoded = attribute.type;
  const bytes = Buffer.isBuffer(encoded) ? encoded : encoded instanceof Uint8Array ? Buffer.from(encoded) : undefined;
  if (!bytes) throw new Error('Provider schema attribute has no type constraint.');
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch (error) {
    throw new Error('Provider schema contains an invalid type constraint.', { cause: error });
  }
}

function functionMap(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const result: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value)) {
    const definition = asRecord(item, 'Provider returned an invalid function definition.');
    const functionSchema: Record<string, unknown> = {};
    addString(functionSchema, 'summary', definition.summary);
    addString(functionSchema, 'description', definition.description);
    addString(functionSchema, 'deprecation_message', definition.deprecation_message);
    if (enumName(definition.description_kind) === 'markdown') functionSchema.description_kind = 'markdown';
    const returnType = definition.return;
    if (returnType && typeof returnType === 'object') {
      functionSchema.return_type = bytesType(asRecord(returnType, 'Provider returned an invalid function return type.').type);
    }
    if (Array.isArray(definition.parameters) && definition.parameters.length) {
      functionSchema.parameters = definition.parameters.map((parameter) => functionParameter(parameter));
    }
    if (definition.variadic_parameter && typeof definition.variadic_parameter === 'object') {
      functionSchema.variadic_parameter = functionParameter(definition.variadic_parameter);
    }
    result[name] = functionSchema;
  }
  return result;
}

function functionParameter(value: unknown): Record<string, unknown> {
  const parameter = asRecord(value, 'Provider returned an invalid function parameter.');
  const result: Record<string, unknown> = { type: bytesType(parameter.type) };
  if (parameter.allow_null_value === true) result.is_nullable = true;
  addString(result, 'name', parameter.name);
  addString(result, 'description', parameter.description);
  return result;
}

function bytesType(value: unknown): unknown {
  const bytes = Buffer.isBuffer(value) ? value : value instanceof Uint8Array ? Buffer.from(value) : undefined;
  if (!bytes) throw new Error('Provider function schema has no type constraint.');
  return JSON.parse(bytes.toString('utf8')) as unknown;
}

function enumName(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase() : 'single';
}

function addString(target: Record<string, unknown>, key: string, value: unknown): void {
  if (typeof value === 'string' && value.length > 0) target[key] = value;
}

function addDescriptionKind(target: Record<string, unknown>, value: unknown): void {
  const kind = enumName(value);
  if (kind === 'plain' || kind === 'markdown') target.description_kind = kind;
}

function longNumber(value: unknown): number {
  const result = typeof value === 'number' ? value : Number(value ?? 0);
  if (!Number.isSafeInteger(result)) throw new Error('Provider schema contains an integer outside the safe range.');
  return result;
}

function reportProviderDiagnostics(value: unknown, source: string): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    const diagnostic = asRecord(item, 'Provider returned an invalid diagnostic.');
    const severity = typeof diagnostic.severity === 'string' ? diagnostic.severity.toLowerCase() : 'error';
    if (severity !== 'warning') continue;
    const summary = typeof diagnostic.summary === 'string' ? diagnostic.summary : 'Provider schema warning';
    const detail = typeof diagnostic.detail === 'string' ? diagnostic.detail : '';
    process.stderr.write(`Warning from provider ${source}: ${summary}${detail ? `: ${detail}` : ''}\n`);
  }
}

function hasProviderErrors(value: unknown): boolean {
  return Array.isArray(value) && value.some((item) => {
    if (typeof item !== 'object' || item === null) return true;
    const severity = (item as Record<string, unknown>).severity;
    return typeof severity !== 'string' || severity.toLowerCase() !== 'warning';
  });
}

function asRecord(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
