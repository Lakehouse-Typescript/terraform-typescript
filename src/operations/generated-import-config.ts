import type { Block, Expression } from '../hcl/ast.js';
import { parseHcl } from '../hcl/parser.js';
import { parseHclJson } from '../hcl/json.js';
import { referencesInBody, referencesInExpression } from '../hcl/references.js';
import { isHclIdentifier } from '../hcl/lexer.js';
import type { ConfigurationLoadResult } from '../config/loader.js';
import { collectProviderRequirements, findVerifiedInstalledProvider, normalizeProviderSource, readLockedProviderVersions } from '../providers/schema.js';
import { startProviderPlugin } from '../providers/process.js';
import { evaluateProviderBlock } from '../providers/configuration.js';
import { encodeDynamicValue } from '../providers/dynamic-value.js';
import { markProviderSensitiveValues, normalizeProviderStateValue, parseProviderProtocolSchema, type ProviderAttributeSchema, type ProviderBlockSchema } from '../providers/schema-model.js';
import { terraformValueFromJson } from '../runtime/json-value.js';
import { numberToString, type TerraformNumber } from '../runtime/number.js';
import { isSensitiveMark, nullValue, objectValue, stringValue, tupleValue, withSensitive, type TerraformValue } from '../runtime/value.js';
import { applySensitiveAttributePaths } from '../state/sensitive-attributes.js';
import { stateInstances, parseStateFile, type StateFileV4 } from '../state/statefile.js';
import { collectLocals, collectVariables, resolveLocals, type ProviderChangeOperation } from './planning.js';
import { evaluateImportId, evaluateImportIdentity, optionalAttribute, requiredAttribute, resourceAddress, validateImportBlock } from './import-blocks.js';
import { importProviderResourceState, throwProviderDiagnostics } from './provider-apply.js';
import { targetContainsAddress, type TargetAddress } from './targeting.js';
import { PlanningError } from './planning-error.js';
import { TERRAFORM_CORE_VERSION } from '../version.js';
import { terraformLaunchDirectory } from '../runtime/path-functions.js';

export interface GeneratedImportConfiguration {
  readonly configuration: ConfigurationLoadResult;
  readonly resources: ReadonlyMap<string, { readonly config: string; readonly id?: string }>;
}

export async function generateImportConfiguration(options: {
  readonly configuration: ConfigurationLoadResult;
  readonly state: StateFileV4;
  readonly directory: string;
  readonly workspace: string;
  readonly variables: ReadonlyMap<string, TerraformValue>;
  readonly cliVariableNames: ReadonlySet<string>;
  readonly targets: readonly TargetAddress[];
}): Promise<GeneratedImportConfiguration> {
  const items = options.configuration.files.flatMap((file) => file.parseResult?.body.items ?? []);
  const blocks = items.filter((item): item is Block => item.kind === 'block');
  const configured = new Set(blocks.filter((block) => block.type === 'resource').map((block) => `${block.labels[0]}.${block.labels[1]}`));
  const resources = new Map<string, { config: string; id?: string }>();
  const imports = blocks.filter((block) => block.type === 'import');
  const candidates: Array<{ readonly block: Block; readonly address: string; readonly type: string; readonly name: string }> = [];
  for (const block of imports) {
    validateImportBlock(block);
    const expression = requiredAttribute(block, 'to').value;
    if (expression.kind !== 'traversal' || expression.root === 'module' || expression.root === 'data') continue;
    const nameStep = expression.steps[0];
    if (nameStep?.kind !== 'attribute') continue;
    const type = expression.root;
    const name = nameStep.name;
    const address = `${type}.${name}`;
    if (configured.has(address) || stateInstances(options.state).some((entry) => entry.address === address)) continue;
    if (options.targets.length && !options.targets.some((target) => targetContainsAddress(target, address))) continue;
    if (optionalAttribute(block, 'for_each') || expression.steps.length !== 1) {
      throw new PlanningError('Config generation requires a root resource without count or for_each.', block);
    }
    if (candidates.some((candidate) => candidate.address === address)) throw new PlanningError(`Import target ${address} is declared more than once.`, block);
    candidates.push({ block, address, type, name });
  }
  if (!candidates.length) return { configuration: options.configuration, resources };

  const variables = collectVariables(items, options.variables, false, options.cliVariableNames);
  const scope: Record<string, TerraformValue> = {
    var: objectValue(variables),
    terraform: objectValue(new Map([['workspace', stringValue(options.workspace)]])),
    path: objectValue(new Map([
      ['module', stringValue('.')], ['root', stringValue('.')], ['cwd', stringValue(terraformLaunchDirectory())],
    ])),
  };
  const localExpressions = collectLocals(items);
  const providerBlocks = blocks.filter((block) => block.type === 'provider');
  const requirements = collectProviderRequirements(options.configuration);
  const locked = await readLockedProviderVersions(options.directory);
  for (const candidate of candidates) {
    const { block, address, type, name } = candidate;
    const providerAttribute = optionalAttribute(block, 'provider');
    let localName = type.split('_')[0]!;
    let alias: string | undefined;
    if (providerAttribute) {
      const expression = providerAttribute.value;
      if (expression.kind !== 'traversal' || expression.steps.length > 1
        || expression.steps.some((step) => step.kind !== 'attribute')) throw new PlanningError('The import provider must be a provider reference.', providerAttribute);
      localName = expression.root;
      const step = expression.steps[0];
      if (step?.kind === 'attribute') alias = step.name;
    } else {
      const matching = requirements.filter((requirement) => requirement.localName === localName || requirement.source.split('/').at(-1) === localName);
      if (matching.length === 1) localName = matching[0]!.localName;
    }
    const providerBlock = providerBlocks.find((provider) => {
      const configuredAlias = provider.body.items.find((item) => item.kind === 'attribute' && item.name === 'alias');
      const value = configuredAlias?.kind === 'attribute' && configuredAlias.value.kind === 'literal' ? String(configuredAlias.value.value) : undefined;
      return provider.labels[0] === localName && value === alias;
    });
    const neededLocals = new Map<string, Expression>();
    const addLocal = (local: string): void => {
      if (neededLocals.has(local)) return;
      const expression = localExpressions.get(local);
      if (!expression) return;
      neededLocals.set(local, expression);
      for (const reference of referencesInExpression(expression)) {
        if (reference.root === 'local' && reference.steps[0]?.kind === 'attribute') addLocal(reference.steps[0].name);
      }
    };
    for (const item of [block, ...(providerBlock ? [providerBlock] : [])]) for (const reference of referencesInBody(item)) {
      if (reference.root === 'local' && reference.steps[0]?.kind === 'attribute') addLocal(reference.steps[0].name);
    }
    scope.local = objectValue(resolveLocals(neededLocals, scope, true));
    const idAttribute = optionalAttribute(block, 'id');
    const identityAttribute = optionalAttribute(block, 'identity');
    if (!!idAttribute === !!identityAttribute) throw new PlanningError('An import block must specify exactly one of id or identity.', block);
    const id = idAttribute ? evaluateImportId(idAttribute, scope) : undefined;
    const identifier = id ?? { identity: evaluateImportIdentity(identityAttribute!, scope) };
    let config: string;
    if (type === 'terraform_data') {
      if (id === undefined) throw new PlanningError('terraform_data does not support identity imports.', identityAttribute);
      config = `resource "${type}" "${name}" {\n  input            = null\n  triggers_replace = null\n}`;
    } else {
      const requirement = requirements.find((item) => item.localName === localName);
      const source = requirement?.source ?? normalizeProviderSource(`hashicorp/${localName}`);
      const installed = await findVerifiedInstalledProvider(options.directory, source, locked.get(source));
      if (!installed) throw new PlanningError(`Provider ${JSON.stringify(source)} is not installed for this platform.`, block);
      const connection = await startProviderPlugin(installed.executable);
      let protocol: 5 | 6;
      let schema: ReturnType<typeof parseProviderProtocolSchema>;
      try {
        protocol = connection.protocolVersion;
        const response = await connection.getProviderSchema();
        throwProviderDiagnostics(response.diagnostics, source);
        schema = parseProviderProtocolSchema(response);
      } finally {
        await connection.close();
      }
      const resourceSchema = schema.resources.get(type);
      if (!resourceSchema) throw new PlanningError(`Provider ${JSON.stringify(source)} does not define resource ${JSON.stringify(type)}.`, block);
      const providerValue = evaluateProviderBlock(providerBlock, schema.provider, scope, { role: 'provider' });
      const providerConfig = Buffer.from(encodeDynamicValue(providerValue, schema.provider.valueType).msgpack ?? []).toString('base64');
      const operation: ProviderChangeOperation = {
        source, provider_version: installed.version, protocol_version: protocol, provider_local_name: localName,
        ...(alias ? { provider_alias: alias } : {}), provider_config_explicit: !!providerBlock,
        type_name: type, resource_name: name, action: 'create', schema_version: resourceSchema.version,
        provider_config: providerConfig, resource_config: '', prior_state: '', planned_state: '',
        prior_private: '', planned_private: '', dependencies: [],
      };
      const imported = await importProviderResourceState(options.directory, operation, identifier, options.state, true);
      if (imported.addresses.length !== 1 || imported.addresses[0] !== address) {
        throw new PlanningError(`Provider imported additional resources for ${address}. Configure those resources explicitly.`, block);
      }
      const parsed = parseStateFile(imported.source);
      const instance = parsed.state && stateInstances(parsed.state).find((entry) => entry.address === address)?.instance;
      if (!instance?.attributes) throw new PlanningError(`Imported state for ${address} is unavailable.`, block);
      const value = applySensitiveAttributePaths(imported.generatedConfig ?? normalizeProviderStateValue(
        terraformValueFromJson(instance.attributes), resourceSchema.valueType), instance.sensitiveAttributes);
      const providerReference = alias || localName !== type.split('_')[0] ? `${localName}${alias ? `.${alias}` : ''}` : undefined;
      config = renderImportedResource(type, name, markProviderSensitiveValues(value, resourceSchema), resourceSchema, providerReference);
    }
    resources.set(address, { config, ...(id !== undefined ? { id } : {}) });
  }
  const source = [...resources.values()].map((resource) => resource.config).join('\n\n') + '\n';
  const parsed = parseHcl(source, '<generated import configuration>');
  if (parsed.diagnostics.length) throw new PlanningError('Generated import configuration could not be parsed.', undefined, parsed.diagnostics);
  return {
    configuration: { ...options.configuration, files: [...options.configuration.files, {
      filename: '<generated import configuration>', format: 'hcl', parseResult: parsed, diagnostics: [],
    }] },
    resources,
  };
}

export function renderImportedResource(type: string, name: string, value: TerraformValue, schema: ProviderBlockSchema, provider?: string): string {
  const lines = renderBlockContents(value, schema, 2, provider);
  return [`resource "${type}" "${name}" {`, ...lines, '}'].join('\n');
}

function renderBlockContents(value: TerraformValue, schema: ProviderBlockSchema, indent: number, provider?: string): string[] {
  const values = value.state === 'known' && (value.type.kind === 'object' || value.type.kind === 'map')
    ? value.value as ReadonlyMap<string, TerraformValue> : new Map<string, TerraformValue>();
  const attributes = [...schema.attributes.values()].sort((a, b) => compareNames(a.name, b.name))
    .filter((attribute) => !attribute.deprecated && (attribute.required || attribute.optional) && !(attribute.name === 'id' && attribute.computed && attribute.optional)
      && !(attribute.computed && values.get(attribute.name)?.state === 'null'));
  const width = Math.max(provider ? 'provider'.length : 0, ...attributes.map((attribute) => attribute.name.length));
  const pad = ' '.repeat(indent);
  const lines = provider ? [`${pad}${'provider'.padEnd(width)} = ${provider}`] : [];
  lines.push(...attributes.map((attribute) => {
    const child = values.get(attribute.name);
    const sensitive = attribute.sensitive || !!child && isSensitiveMark(child);
    const empty = attribute.nestedMode === 'list' || attribute.nestedMode === 'set' ? '[]'
      : attribute.nestedMode === 'single' || attribute.nestedMode === 'map' ? '{}' : 'null';
    const rendered = sensitive ? `${empty} # sensitive` : attribute.writeOnly ? 'null' : renderAttributeValue(child, attribute, indent);
    return `${pad}${attribute.name.padEnd(width)} = ${rendered}`;
  }));
  for (const [name, block] of [...schema.nestedBlocks].sort(([a], [b]) => a.localeCompare(b))) {
    const child = values.get(name);
    if (!child || child.state !== 'known' || isSensitiveMark(child)) continue;
    const entries: Array<{ readonly value: TerraformValue; readonly label?: string }> = block.mode === 'map'
      ? [...child.value as ReadonlyMap<string, TerraformValue>].sort(([a], [b]) => a.localeCompare(b)).map(([label, value]) => ({ label, value }))
      : block.mode === 'list' || block.mode === 'set' ? (child.value as readonly TerraformValue[]).map((value) => ({ value })) : [{ value: child }];
    for (const entry of entries) {
      if (lines.length) lines.push('');
      lines.push(`${pad}${name}${entry.label === undefined ? '' : ` ${hclString(entry.label)}`} {`,
        ...renderBlockContents(entry.value, block.schema, indent + 2), `${pad}}`);
    }
  }
  return lines;
}

function renderAttributeValue(value: TerraformValue | undefined, attribute: ProviderAttributeSchema, indent: number): string {
  if (!value || value.state !== 'known' || isSensitiveMark(value)) return 'null';
  if (attribute.optional && value.type.kind === 'string' && value.value === '') return 'null';
  if (attribute.nestedAttributes) return renderLiteral(filterNestedAttribute(value, attribute), indent);
  if (value.type.kind === 'string') {
    const source = value.value as string;
    if (/^\s*[\[{]/.test(source)) {
      try {
        const parsed = parseHclJson(source);
        if (!parsed.diagnostics.length && parsed.value && (parsed.value.kind === 'object' || parsed.value.kind === 'array')) {
          JSON.parse(source);
          return `jsonencode(${renderLiteral(terraformValueFromJson(parsed.value), indent)})`;
        }
      } catch { /* Keep strings that are not valid JSON as strings. */ }
    }
  }
  return renderLiteral(value, indent);
}

function filterNestedAttribute(value: TerraformValue, attribute: ProviderAttributeSchema): TerraformValue {
  if (value.state !== 'known' || isSensitiveMark(value) || !attribute.nestedAttributes) return value;
  const filterObject = (item: TerraformValue): TerraformValue => {
    if (item.state !== 'known' || (item.type.kind !== 'object' && item.type.kind !== 'map')) return item;
    const values = item.value as ReadonlyMap<string, TerraformValue>;
    return objectValue(new Map([...attribute.nestedAttributes!].sort(([a], [b]) => compareNames(a, b))
      .filter(([name, child]) => !child.deprecated && (child.required || child.optional) && !(child.computed && values.get(name)?.state === 'null'))
      .map(([name, child]) => {
        const original = values.get(name);
        const result = !original || child.writeOnly ? nullValue()
          : child.sensitive ? withSensitive(original, true) : filterNestedAttribute(original, child);
        return [name, result] as const;
      })));
  };
  if (attribute.nestedMode === 'map' && (value.type.kind === 'map' || value.type.kind === 'object')) {
    return objectValue(new Map([...(value.value as ReadonlyMap<string, TerraformValue>)].map(([key, item]) => [key, filterObject(item)])));
  }
  if ((attribute.nestedMode === 'list' || attribute.nestedMode === 'set') && Array.isArray(value.value)) {
    return tupleValue((value.value as readonly TerraformValue[]).map(filterObject));
  }
  return filterObject(value);
}

function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function renderConfigLiteral(value: TerraformValue, indent: number): string {
  return renderLiteral(value, indent);
}

function renderLiteral(value: TerraformValue, indent: number): string {
  if (value.state !== 'known' || isSensitiveMark(value)) return 'null';
  switch (value.type.kind) {
    case 'string': return hclString(value.value as string);
    case 'number': return numberToString(value.value as TerraformNumber);
    case 'bool': return String(value.value);
    case 'tuple': case 'list': case 'set':
      return `[${(value.value as readonly TerraformValue[]).map((item) => renderLiteral(item, indent)).join(', ')}]`;
    case 'object': case 'map': {
      const entries = [...value.value as ReadonlyMap<string, TerraformValue>].sort(([a], [b]) => compareNames(a, b));
      if (!entries.length) return '{}';
      const pad = ' '.repeat(indent);
      const keys = entries.map(([key]) => isHclIdentifier(key) ? key : hclString(key));
      const width = Math.max(...keys.map((key) => key.length));
      return `{\n${entries.map(([, child], index) => `${pad}  ${keys[index]!.padEnd(width)} = ${renderLiteral(child, indent + 2)}`).join('\n')}\n${pad}}`;
    }
    default: return 'null';
  }
}

function hclString(value: string): string {
  return JSON.stringify(value).replace(/\$\{/g, () => '$${').replace(/%\{/g, () => '%%{')
    .replace(/\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/g, (escape) => escape === '\\b' ? '\\u0008' : escape === '\\f' ? '\\u000c' : escape);
}
