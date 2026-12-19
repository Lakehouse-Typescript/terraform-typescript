import type { Attribute, Block, Expression } from '../hcl/ast.js';
import { decodeProviderJsonBlocks } from '../config/json-model.js';
import { referencesInExpression } from '../hcl/references.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { toJsonText } from '../runtime/value.js';
import { normalizeProviderSource } from '../providers/schema.js';
import type { ProviderBlockSchema, ProviderProtocolSchema } from '../providers/schema-model.js';
import { parseStateFile, type StateFileV4 } from '../state/statefile.js';
import type { ExecutionPlan, PlanConfigurationModuleSnapshot } from './planning.js';

interface ProviderRequirementSnapshot {
  readonly source: string;
  readonly version?: string;
}

export function renderConfigurationJson(
  root: PlanConfigurationModuleSnapshot,
  plan: ExecutionPlan,
  schemaVersions: ReadonlyMap<string, number> = new Map(),
  providerSchemas: ReadonlyMap<string, ProviderProtocolSchema> = new Map(),
): string {
  const requirements = providerRequirements(root);
  const providerConfigs = new Map<string, string>();
  collectProviderConfigs(root, requirements, providerConfigs, providerSchemas);
  const stateResources = configurationStateResources(plan);
  for (const [address, version] of schemaVersions) stateResources.set(address, version);
  return objectJson([
    ['root_module', renderModule(root, plan, stateResources, requirements, providerSchemas)],
    ...(providerConfigs.size ? [['provider_config', objectJson([...providerConfigs].sort(([a], [b]) => a.localeCompare(b)))] as const] : []),
  ]);
}

function renderModule(
  module: PlanConfigurationModuleSnapshot,
  plan: ExecutionPlan,
  stateResources: ReadonlyMap<string, number>,
  requirements: ReadonlyMap<string, ProviderRequirementSnapshot>,
  schemas: ReadonlyMap<string, ProviderProtocolSchema>,
): string {
  const outputs = module.blocks.filter((block) => block.type === 'output')
    .flatMap((block) => block.labels[0] ? [[block.labels[0], renderOutput(block)] as const] : []);
  const variables = module.blocks.filter((block) => block.type === 'variable')
    .flatMap((block) => block.labels[0] ? [[block.labels[0], renderVariable(block)] as const] : []);
  const resources = module.blocks.filter((block) => ['resource', 'data', 'ephemeral'].includes(block.type))
    .sort((a, b) => compareText(configurationResourceAddress(a), configurationResourceAddress(b)))
    .flatMap((block) => block.labels.length >= 2 ? [renderResource(block, module, plan, stateResources, requirements, schemas)] : []);
  const actions = module.blocks.filter((block) => block.type === 'action' && block.labels.length === 2)
    .sort((a, b) => compareText(a.labels.join('.'), b.labels.join('.')))
    .map((block) => renderAction(block, module.address));
  const moduleCalls = module.blocks.filter((block) => block.type === 'module')
    .flatMap((block) => block.labels[0] ? [[block.labels[0], renderModuleCall(block, module, plan, stateResources, requirements, schemas)] as const] : []);
  return objectJson([
    ...(outputs.length ? [['outputs', objectJson(outputs)] as const] : []),
    ...(resources.length ? [['resources', arrayJson(resources)] as const] : []),
    ...(actions.length ? [['actions', arrayJson(actions)] as const] : []),
    ...(moduleCalls.length ? [['module_calls', objectJson(moduleCalls)] as const] : []),
    ...(variables.length ? [['variables', objectJson(variables)] as const] : []),
  ]);
}

function configurationResourceAddress(block: Block): string {
  return (block.type === 'resource' ? '' : `${block.type}.`) + block.labels.join('.');
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function renderAction(block: Block, moduleAddress: string): string {
  const type = block.labels[0]!;
  const name = block.labels[1]!;
  const count = attribute(block, 'count');
  const forEach = attribute(block, 'for_each');
  return objectJson([
    ['address', JSON.stringify(`action.${type}.${name}`)],
    ['type', JSON.stringify(type)], ['name', JSON.stringify(name)],
    ['provider_config_key', JSON.stringify(providerConfigurationAddress(block, type).key(moduleAddress))],
    ...optionalExpression('count_expression', count),
    ...optionalExpression('for_each_expression', forEach),
  ]);
}

function renderOutput(block: Block): string {
  const value = attribute(block, 'value');
  const sensitive = attribute(block, 'sensitive');
  const description = attribute(block, 'description');
  const dependsOn = attribute(block, 'depends_on');
  return objectJson([
    ...(value ? [['expression', expressionJson(value)] as const] : []),
    ...(literalBoolean(sensitive) ? [['sensitive', 'true'] as const] : []),
    ...(literalString(description) ? [['description', JSON.stringify(literalString(description))] as const] : []),
    ...(dependsOn ? [['depends_on', referencesJson(dependsOn)] as const] : []),
  ]);
}

function renderVariable(block: Block): string {
  const defaultValue = attribute(block, 'default');
  const description = attribute(block, 'description');
  const sensitive = attribute(block, 'sensitive');
  return objectJson([
    ...(defaultValue ? (constantValueJson(defaultValue) ? [['default', constantValueJson(defaultValue)!] as const] : []) : []),
    ...(literalString(description) ? [['description', JSON.stringify(literalString(description))] as const] : []),
    ...(literalBoolean(sensitive) ? [['sensitive', 'true'] as const] : []),
  ]);
}

function renderResource(
  block: Block,
  module: PlanConfigurationModuleSnapshot,
  plan: ExecutionPlan,
  stateResources: ReadonlyMap<string, number>,
  requirements: ReadonlyMap<string, ProviderRequirementSnapshot>,
  schemas: ReadonlyMap<string, ProviderProtocolSchema>,
): string {
  const type = block.labels[0]!;
  const name = block.labels[1]!;
  const mode = block.type === 'data' ? 'data' : block.type === 'ephemeral' ? 'ephemeral' : 'managed';
  const address = `${mode === 'data' ? 'data.' : mode === 'ephemeral' ? 'ephemeral.' : ''}${type}.${name}`;
  const absoluteAddress = module.address ? `${module.address}.${address}` : address;
  const provider = providerConfigurationAddress(block, type);
  const source = requirements.get(`${module.address}\u0000${provider.localName}`)?.source;
  const protocol = source ? schemas.get(source) : undefined;
  const schema = (mode === 'data' ? protocol?.dataSources : mode === 'ephemeral' ? protocol?.ephemeralResources : protocol?.resources)?.get(type);
  const count = attribute(block, 'count');
  const forEach = attribute(block, 'for_each');
  const dependsOn = attribute(block, 'depends_on');
  const schemaVersion = plan.provider_operations?.find((operation) => operation.type_name === type
    && operation.resource_name === name && operation.module_address === (module.address || undefined))?.schema_version
    ?? plan.provider_data_operations?.find((operation) => operation.type_name === type
      && operation.data_name === name && operation.module_address === (module.address || undefined))?.schema_version
    ?? plan.provider_ephemeral_operations?.find((operation) => operation.type_name === type
      && operation.ephemeral_name === name && operation.module_address === (module.address || undefined))?.schema_version
    ?? stateResources.get(absoluteAddress)
    ?? schema?.version
    ?? 0;
  const expressions = block.body.items.filter((item) => item.kind === 'attribute'
    && !['count', 'for_each', 'depends_on', 'provider'].includes(item.name));
  const provisioners = block.body.items.filter((item): item is Block => item.kind === 'block' && item.type === 'provisioner')
    .map((provisioner) => objectJson([
      ['type', JSON.stringify(provisioner.labels[0] ?? '')],
      ...expressionEntries(provisioner, new Set(['connection'])),
    ]));
  return objectJson([
    ['address', JSON.stringify(address)],
    ['mode', JSON.stringify(mode)],
    ['type', JSON.stringify(type)],
    ['name', JSON.stringify(name)],
    ['provider_config_key', JSON.stringify(provider.key(module.address))],
    ...(provisioners.length ? [['provisioners', arrayJson(provisioners)] as const] : []),
    ...expressionEntries(block, new Set(['count', 'for_each', 'depends_on', 'provider', 'lifecycle', 'provisioner', 'connection']), schema),
    ['schema_version', String(schemaVersion)],
    ...optionalExpression('count_expression', count),
    ...optionalExpression('for_each_expression', forEach),
    ...(dependsOn ? [['depends_on', referencesJson(dependsOn)] as const] : []),
  ]);
}

function renderModuleCall(
  block: Block,
  parent: PlanConfigurationModuleSnapshot,
  plan: ExecutionPlan,
  stateResources: ReadonlyMap<string, number>,
  requirements: ReadonlyMap<string, ProviderRequirementSnapshot>,
  schemas: ReadonlyMap<string, ProviderProtocolSchema>,
): string {
  const name = block.labels[0]!;
  const child = parent.children.find((candidate) => candidate.name === name);
  const source = literalString(attribute(block, 'source')) ?? child?.source;
  const version = literalString(attribute(block, 'version')) ?? child?.version;
  const count = attribute(block, 'count');
  const forEach = attribute(block, 'for_each');
  const dependsOn = attribute(block, 'depends_on');
  return objectJson([
    ...(source ? [['source', JSON.stringify(source)] as const] : []),
    ...expressionEntries(block, new Set(['source', 'version', 'providers', 'count', 'for_each', 'depends_on'])),
    ...optionalExpression('count_expression', count),
    ...optionalExpression('for_each_expression', forEach),
    ['module', child ? renderModule(child, plan, stateResources, requirements, schemas) : '{}'],
    ...(version ? [['version_constraint', JSON.stringify(version)] as const] : []),
    ...(dependsOn ? [['depends_on', referencesJson(dependsOn)] as const] : []),
  ]);
}

function providerRequirements(root: PlanConfigurationModuleSnapshot): Map<string, ProviderRequirementSnapshot> {
  const result = new Map<string, ProviderRequirementSnapshot>();
  for (const module of flattenModules(root)) {
    for (const block of module.blocks) {
      if (block.type !== 'terraform') continue;
      for (const item of block.body.items) {
        if (item.kind === 'attribute' && item.name === 'required_providers' && item.value.kind === 'object') {
          for (const entry of item.value.items) {
            const localName = expressionKey(entry.key);
            if (!localName) continue;
            const requirement = providerRequirement(entry.value, localName);
            result.set(`${module.address}\u0000${localName}`, requirement);
          }
        } else if (item.kind === 'block' && item.type === 'required_providers') {
          for (const required of item.body.items) {
            if (required.kind !== 'attribute') continue;
            result.set(`${module.address}\u0000${required.name}`, providerRequirement(required.value, required.name));
          }
        }
      }
    }
  }
  for (const module of flattenModules(root)) {
    for (const block of module.blocks.filter((item) => item.type === 'provider')) {
      const localName = block.labels[0];
      if (localName && !result.has(`${module.address}\u0000${localName}`)) {
        result.set(`${module.address}\u0000${localName}`, { source: normalizeProviderSource(`hashicorp/${localName}`) });
      }
    }
  }
  for (const module of flattenModules(root)) {
    for (const block of module.blocks.filter((item) => ['resource', 'data', 'ephemeral', 'action'].includes(item.type))) {
      const type = block.labels[0];
      if (!type) continue;
      if (block.type === 'resource' && type === 'terraform_data' || block.type === 'data' && type === 'terraform_remote_state') {
        result.set(`${module.address}\u0000terraform`, { source: 'terraform.io/builtin/terraform' });
        continue;
      }
      const localName = providerConfigurationAddress(block, type).localName;
      if (!result.has(`${module.address}\u0000${localName}`)) {
        result.set(`${module.address}\u0000${localName}`, { source: normalizeProviderSource(`hashicorp/${localName}`) });
      }
    }
  }
  return result;
}

function collectProviderConfigs(
  root: PlanConfigurationModuleSnapshot,
  requirements: ReadonlyMap<string, ProviderRequirementSnapshot>,
  result: Map<string, string>,
  schemas: ReadonlyMap<string, ProviderProtocolSchema>,
): void {
  for (const module of flattenModules(root)) {
    const localNames = [...requirements.keys()]
      .filter((key) => key.startsWith(`${module.address}\u0000`))
      .map((key) => key.slice(module.address.length + 1));
    for (const localName of localNames) {
      const requirement = requirements.get(`${module.address}\u0000${localName}`)!;
      const providerBlocks = module.blocks.filter((block) => block.type === 'provider' && block.labels[0] === localName);
      const configurations = providerBlocks.length ? providerBlocks : [undefined];
      for (const block of configurations) {
        const alias = literalString(block ? attribute(block, 'alias') : undefined);
        const key = providerKey(module.address, localName, alias);
        const expressions = block ? bodyExpressions(block, new Set(['alias', 'version']), schemas.get(requirement.source)?.provider) : [];
        const fields: Array<readonly [string, string]> = [
          ['name', JSON.stringify(localName)],
          ['full_name', JSON.stringify(requirement.source)],
          ...(alias ? [['alias', JSON.stringify(alias)] as const] : []),
          ...(requirement.version ? [['version_constraint', JSON.stringify(requirement.version)] as const] : []),
          ...(module.address ? [['module_address', JSON.stringify(module.address)] as const] : []),
          ...(expressions.length ? [['expressions', objectJson(expressions)] as const] : []),
        ];
        result.set(key, objectJson(fields));
      }
    }
  }
}

function configurationStateResources(plan: ExecutionPlan): Map<string, number> {
  const result = new Map<string, number>();
  for (const source of [plan.prior_state_snapshot, plan.resulting_state]) {
    if (!source) continue;
    const parsed = parseStateFile(source);
    for (const resource of parsed.state?.resources ?? []) {
      for (const instance of resource.instances) {
        const address = `${resource.module ? `${resource.module}.` : ''}${resource.mode === 'data' ? 'data.' : resource.mode === 'ephemeral' ? 'ephemeral.' : ''}${resource.type}.${resource.name}`;
        result.set(address, Number(instance.schemaVersion));
      }
    }
  }
  return result;
}

function providerConfigurationAddress(block: Block, resourceType: string): { readonly localName: string; readonly alias?: string; key(moduleAddress?: string): string } {
  if (block.type === 'resource' && resourceType === 'terraform_data' || block.type === 'data' && resourceType === 'terraform_remote_state') {
    return { localName: 'terraform', key: (moduleAddress) => providerKey(moduleAddress, 'terraform', undefined) };
  }
  const configured = attribute(block, 'provider');
  const localName = configured?.kind === 'traversal' ? configured.root : resourceType.split('_', 1)[0]!;
  const alias = configured?.kind === 'traversal'
    ? configured.steps.find((step) => step.kind === 'attribute')?.name
    : undefined;
  return {
    localName,
    ...(alias ? { alias } : {}),
    key: (moduleAddress) => providerKey(moduleAddress, localName, alias),
  };
}

function providerKey(moduleAddress: string | undefined, localName: string, alias: string | undefined): string {
  const name = `${localName}${alias ? `.${alias}` : ''}`;
  return moduleAddress ? `${moduleAddress}:${name}` : name;
}

function providerRequirement(expression: Expression, localName: string): ProviderRequirementSnapshot {
  let source = `hashicorp/${localName}`;
  let version: string | undefined;
  if (expression.kind === 'object') {
    for (const entry of expression.items) {
      const key = expressionKey(entry.key);
      if (key === 'source') source = literalString(entry.value) ?? source;
      if (key === 'version') version = literalString(entry.value);
    }
  } else {
    version = literalString(expression);
  }
  return { source: normalizeProviderSource(source), ...(version ? { version } : {}) };
}

function expressionEntries(block: Block, omitted: ReadonlySet<string>, schema?: ProviderBlockSchema): Array<readonly [string, string]> {
  const entries = bodyExpressions(block, omitted, schema);
  if (!schema && block.type === 'resource' && block.labels[0] === 'terraform_data') {
    for (const nested of block.body.items) {
      if (nested.kind === 'block' && nested.type === 'store') {
        entries.push(['store', objectJson(bodyExpressions(nested, new Set()))]);
      }
    }
  }
  return entries.length ? [['expressions', objectJson(entries)]] : [];
}

function bodyExpressions(block: Block, omitted: ReadonlySet<string>, schema?: ProviderBlockSchema): Array<readonly [string, string]> {
  if (schema) block = decodeProviderJsonBlocks(block, schema);
  const expressions = block.body.items.filter((item): item is Attribute =>
    item.kind === 'attribute' && !omitted.has(item.name) && (!schema || schema.attributes.has(item.name)));
  const entries: Array<readonly [string, string]> = expressions.map((item) => [item.name, expressionJson(item.value)]);
  const groups = new Map<string, Block[]>();
  for (const item of block.body.items) {
    if (item.kind !== 'block' || omitted.has(item.type) || !schema?.nestedBlocks.has(item.type)) continue;
    const group = groups.get(item.type) ?? [];
    group.push(item);
    groups.set(item.type, group);
  }
  for (const [name, blocks] of groups) {
    const nested = schema!.nestedBlocks.get(name)!;
    const rendered = blocks.map((item) => objectJson(bodyExpressions(item, new Set(), nested.schema)));
    if (nested.mode === 'single' || nested.mode === 'group') entries.push([name, rendered[0]!]);
    else if (nested.mode === 'map') {
      entries.push([name, objectJson(blocks.flatMap((item, index) => item.labels[0] === undefined
        ? [] : [[item.labels[0], rendered[index]!] as const]))]);
    } else {
      entries.push([name, arrayJson(rendered)]);
    }
  }
  return entries;
}

function optionalExpression(name: string, expression: Expression | undefined): Array<readonly [string, string]> {
  if (!expression) return [];
  const value = expressionJson(expression);
  return value === '{}' ? [] : [[name, value]];
}

function expressionJson(expression: Expression): string {
  const references = referencesInExpression(expression).flatMap(renderTraversalReferences);
  if (references.length) return objectJson([['references', JSON.stringify([...new Set(references)])]]);
  const constant = constantValueJson(expression);
  return constant ? objectJson([['constant_value', constant]]) : '{}';
}

function referencesJson(expression: Expression): string {
  return JSON.stringify([...new Set(referencesInExpression(expression).map(renderTraversal))]);
}

function renderTraversalReferences(expression: import('../hcl/ast.js').TraversalExpression): string[] {
  const result: string[] = [];
  let address = expression.root;
  for (const step of expression.steps) {
    if (step.kind === 'attribute') address += `.${step.name}`;
    else if (step.kind === 'splat') address += '[*]';
    else {
      const key = constantValueJson(step.expression);
      address += `[${key ?? '0'}]`;
    }
    result.push(address);
  }
  return result.length ? result.reverse() : [address];
}

function renderTraversal(expression: import('../hcl/ast.js').TraversalExpression): string {
  return renderTraversalReferences(expression)[0] ?? expression.root;
}

function constantValueJson(expression: Expression): string | undefined {
  if (!isConstantExpression(expression)) return undefined;
  try {
    return toJsonText(evaluateExpression(expression, { scope: {} }));
  } catch {
    return undefined;
  }
}

function isConstantExpression(expression: Expression): boolean {
  switch (expression.kind) {
    case 'literal': {
      if (expression.literalType !== 'string') return true;
      const functionCalls = new Set<string>();
      return referencesInExpression(expression, true, functionCalls).length === 0 && functionCalls.size === 0;
    }
    case 'tuple': return expression.items.every(isConstantExpression);
    case 'object': return expression.items.every((item) => isConstantExpression(item.key) && isConstantExpression(item.value));
    case 'unary': return isConstantExpression(expression.operand);
    case 'binary': return isConstantExpression(expression.left) && isConstantExpression(expression.right);
    case 'conditional': return isConstantExpression(expression.condition) && isConstantExpression(expression.whenTrue) && isConstantExpression(expression.whenFalse);
    case 'group': return isConstantExpression(expression.expression);
    case 'variable':
    case 'traversal':
    case 'access':
    case 'call':
    case 'for': return false;
  }
}

function attribute(block: Block, name: string): Expression | undefined {
  const item = block.body.items.find((entry): entry is Attribute => entry.kind === 'attribute' && entry.name === name);
  return item?.value;
}

function literalString(expression: Expression | undefined): string | undefined {
  if (!expression) return undefined;
  if (expression.kind === 'literal' && expression.literalType === 'string') return expression.value as string;
  if (expression.kind === 'group') return literalString(expression.expression);
  return undefined;
}

function literalBoolean(expression: Expression | undefined): boolean {
  if (!expression) return false;
  if (expression.kind === 'literal' && expression.literalType === 'boolean') return expression.value === true;
  if (expression.kind === 'group') return literalBoolean(expression.expression);
  return false;
}

function expressionKey(expression: Expression): string | undefined {
  if (expression.kind === 'literal' && expression.literalType === 'string') return expression.value as string;
  if (expression.kind === 'variable') return expression.name;
  return undefined;
}

function flattenModules(root: PlanConfigurationModuleSnapshot): PlanConfigurationModuleSnapshot[] {
  return [root, ...root.children.flatMap(flattenModules)];
}

function objectJson(properties: readonly (readonly [string, string])[]): string {
  return `{${properties.map(([key, value]) => `${JSON.stringify(key)}:${value}`).join(',')}}`;
}

function arrayJson(values: readonly string[]): string {
  return `[${values.join(',')}]`;
}
