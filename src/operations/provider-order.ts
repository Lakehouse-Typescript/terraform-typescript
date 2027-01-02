import type { Block, Expression, TraversalExpression } from '../hcl/ast.js';
import { referencesInBody as collectBodyReferences, referencesInExpression as collectExpressionReferences } from '../hcl/references.js';
import type { StateFileV4, StateInstanceV4, StateResourceV4 } from '../state/statefile.js';
import type { InstanceKey } from './planning.js';
import type { ProviderRequirement } from '../providers/schema.js';

export const BUILTIN_RESOURCE_TYPES = new Set(['terraform_data']);

export interface ResourceConfiguration {
  readonly block: Block;
  readonly type: string;
  readonly name: string;
  readonly address: string;
  readonly fullAddress: string;
  readonly dependencies: readonly string[];
  readonly instanceKey?: InstanceKey;
  readonly eachMode?: 'list' | 'map';
}

export interface DataConfiguration {
  readonly block: Block;
  readonly type: string;
  readonly name: string;
  readonly address: string;
  readonly fullAddress: string;
  readonly dependencies: readonly string[];
  readonly instanceKey?: InstanceKey;
  readonly eachMode?: 'list' | 'map';
}

export interface EphemeralConfiguration {
  readonly block: Block;
  readonly type: string;
  readonly name: string;
  readonly address: string;
  readonly fullAddress: string;
  readonly dependencies: readonly string[];
  readonly instanceKey?: InstanceKey;
  readonly eachMode?: 'list' | 'map';
}

export function findProviderBlock(blocks: readonly Block[], localName: string, alias: string | undefined): Block | undefined {
  return blocks.find((block) => {
    if (block.type !== 'provider' || block.labels[0] !== localName) return false;
    const aliasExpression = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'alias');
    const configuredAlias = aliasExpression?.kind === 'attribute'
      && aliasExpression.value.kind === 'literal'
      && aliasExpression.value.literalType === 'string'
      ? String(aliasExpression.value.value)
      : undefined;
    return configuredAlias === alias;
  });
}

export function selectProvider(block: Block, resourceType: string, requirements: readonly ProviderRequirement[]): { localName: string; alias?: string } {
  const explicit = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'provider');
  let localName: string | undefined;
  let alias: string | undefined;
  if (explicit?.kind === 'attribute') {
    const reference = explicit.value;
    if (reference.kind === 'variable') localName = reference.name;
    else if (reference.kind === 'traversal' && reference.steps.length === 1 && reference.steps[0]?.kind === 'attribute') {
      localName = reference.root;
      alias = reference.steps[0].name;
    } else throw new Error(`The provider selection for ${resourceType} must be a provider reference.`);
  } else {
    const prefix = resourceType.split('_', 1)[0]!;
    const matching = requirements.filter((requirement) => requirement.localName === prefix || requirement.source.split('/').at(-1) === prefix);
    if (matching.length > 1) throw new Error(`Resource ${resourceType} matches more than one provider source.`);
    localName = matching[0]?.localName ?? prefix;
  }
  const requirement = requirements.find((candidate) => candidate.localName === localName);
  if (!requirement && !localName) throw new Error(`Unable to resolve a provider for resource ${resourceType}.`);
  return { localName: localName!, ...(alias ? { alias } : {}) };
}

export function orderProviderResources(
  resources: readonly ResourceConfiguration[],
  dataSources: readonly DataConfiguration[],
  locals: ReadonlyMap<string, Expression>,
  builtinAddresses: ReadonlySet<string> = new Set(),
  builtinBlocks: ReadonlyMap<string, Block> = new Map(),
  blocks: readonly Block[] = [],
  requirements: readonly ProviderRequirement[] = [],
): ResourceConfiguration[] {
  const byAddress = new Map(resources.map((resource) => [resource.address, resource]));
  const dataAddresses = new Set(dataSources.map((data) => data.address));
  const dependencies = new Map<string, Set<string>>();
  for (const resource of resources) {
    const found = new Set<string>();
    const visitedBuiltins = new Set<string>();
    const addReference = (reference: TraversalExpression): void => {
      if (reference.root === 'data') {
        const type = firstAttribute(reference);
        const name = secondAttribute(reference);
        if (type && name && dataAddresses.has(`data.${type}.${name}`)) found.add(`data.${type}.${name}`);
      } else if (reference.root === 'resource') {
        const type = firstAttribute(reference);
        const name = secondAttribute(reference);
        const dependency = type && name ? `${type}.${name}` : undefined;
        if (dependency && byAddress.has(dependency)) found.add(dependency);
      } else if (reference.root === 'terraform_data') {
        const name = firstAttribute(reference);
        const dependency = name ? `terraform_data.${name}` : undefined;
        if (!dependency || !builtinAddresses.has(dependency)) return;
        found.add(dependency);
        if (visitedBuiltins.has(dependency)) return;
        visitedBuiltins.add(dependency);
        const block = builtinBlocks.get(dependency);
        if (block) referencesInBodyWithLocals(block, locals).forEach(addReference);
      } else {
        const name = firstAttribute(reference);
        if (!name) return;
        const dependency = `${reference.root}.${name}`;
        if (byAddress.has(dependency)) found.add(dependency);
      }
    };
    referencesInBodyWithLocals(resource.block, locals).forEach(addReference);
    const selection = selectProvider(resource.block, resource.type, requirements);
    const provider = findProviderBlock(blocks, selection.localName, selection.alias);
    if (provider) referencesInBodyWithLocals(provider, locals).forEach(addReference);
    dependencies.set(resource.address, found);
  }
  const pending = new Set(resources.map((resource) => resource.address));
  const ordered: ResourceConfiguration[] = [];
  while (pending.size > 0) {
    const ready = [...pending].filter((address) => [...dependencies.get(address)!].every((dependency) => !pending.has(dependency)));
    if (ready.length === 0) throw new Error(`Provider resource dependency cycle includes ${JSON.stringify([...pending][0])}.`);
    for (const address of ready) {
      pending.delete(address);
      ordered.push(byAddress.get(address)!);
    }
  }
  return ordered.map((resource) => ({
    ...resource,
    dependencies: [...dependencies.get(resource.address)!].sort(),
  }));
}

export function orderProviderDataSources(
  dataSources: readonly DataConfiguration[],
  resources: readonly ResourceConfiguration[],
  state: StateFileV4,
  moduleAddress?: string,
  locals: ReadonlyMap<string, Expression> = new Map(),
  builtinAddresses: ReadonlySet<string> = new Set(),
  blocks: readonly Block[] = [],
  requirements: readonly ProviderRequirement[] = [],
): DataConfiguration[] {
  const byAddress = new Map(dataSources.map((data) => [data.address, data]));
  const resourceAddresses = new Set([
    ...resources.map((resource) => resource.address),
    ...providerStateEntries(state, moduleAddress).map(({ resource }) => absoluteResourceAddress(resource.module, resource.type, resource.name)),
    ...[...builtinAddresses, ...[...builtinAddresses].map((address) => moduleAddress ? `${moduleAddress}.${address}` : address)],
  ]);
  const dependencies = new Map<string, Set<string>>();
  for (const data of dataSources) {
    const found = new Set<string>();
    const selection = data.type === 'terraform_remote_state' ? undefined : selectProvider(data.block, data.type, requirements);
    const provider = selection ? findProviderBlock(blocks, selection.localName, selection.alias) : undefined;
    const references = [data.block, ...(provider ? [provider] : [])]
      .flatMap((block) => referencesInBodyWithLocals(block, locals));
    for (const reference of references) {
      if (reference.root === 'data') {
        const type = firstAttribute(reference);
        const name = secondAttribute(reference);
        const dependency = type && name ? `data.${type}.${name}` : undefined;
        if (dependency && byAddress.has(dependency) && dependency !== data.address) found.add(dependency);
      } else if (reference.root === 'resource') {
        const type = firstAttribute(reference);
        const name = secondAttribute(reference);
        const dependency = type && name ? `${type}.${name}` : undefined;
        if (dependency && resourceAddresses.has(dependency)) found.add(dependency);
      } else {
        const name = firstAttribute(reference);
        const dependency = name ? `${reference.root}.${name}` : undefined;
        if (dependency && resourceAddresses.has(dependency)) found.add(dependency);
      }
    }
    dependencies.set(data.address, found);
  }
  const pending = new Set(dataSources.map((data) => data.address));
  const ordered: DataConfiguration[] = [];
  while (pending.size > 0) {
    const ready = [...pending].filter((address) => [...dependencies.get(address)!]
      .filter((dependency) => dependency.startsWith('data.'))
      .every((dependency) => !pending.has(dependency)));
    if (ready.length === 0) throw new Error(`Data source dependency cycle includes ${JSON.stringify([...pending][0])}.`);
    for (const address of ready) {
      pending.delete(address);
      ordered.push({ ...byAddress.get(address)!, dependencies: [...dependencies.get(address)!].sort() });
    }
  }
  return ordered;
}

export function orderProviderEphemeralResources(
  resources: readonly EphemeralConfiguration[],
  locals: ReadonlyMap<string, Expression>,
  blocks: readonly Block[],
  requirements: readonly ProviderRequirement[],
): EphemeralConfiguration[] {
  const byAddress = new Map(resources.map((resource) => [resource.address, resource]));
  const dependencies = new Map<string, Set<string>>();
  for (const resource of resources) {
    const found = new Set<string>();
    const providerSelection = selectProvider(resource.block, resource.type, requirements);
    const providerBlock = findProviderBlock(blocks, providerSelection.localName, providerSelection.alias);
    for (const block of [resource.block, ...(providerBlock ? [providerBlock] : [])]) {
      for (const reference of referencesInBodyWithLocals(block, locals)) {
        if (reference.root !== 'ephemeral') continue;
        const type = firstAttribute(reference);
        const name = secondAttribute(reference);
        if (!type || !name) continue;
        const dependency = `ephemeral.${type}.${name}`;
        if (!byAddress.has(dependency)) continue;
        found.add(dependency);
      }
    }
    dependencies.set(resource.address, found);
  }
  const pending = new Set(resources.map((resource) => resource.address));
  const ordered: EphemeralConfiguration[] = [];
  while (pending.size > 0) {
    const ready = [...pending].filter((address) => [...dependencies.get(address)!].every((dependency) => !pending.has(dependency)));
    if (ready.length === 0) throw new Error(`Ephemeral resource dependency cycle includes ${JSON.stringify([...pending][0])}.`);
    for (const address of ready) {
      pending.delete(address);
      ordered.push(byAddress.get(address)!);
    }
  }
  return ordered;
}

function referencesInBody(block: Block): TraversalExpression[] {
  return collectBodyReferences(block);
}

export function referencesInBodyWithLocals(block: Block, locals: ReadonlyMap<string, Expression>): TraversalExpression[] {
  const result = referencesInBody(block);
  const seen = new Set<string>();
  const visitLocal = (name: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    const expression = locals.get(name);
    if (!expression) return;
    const references = referencesInExpression(expression);
    result.push(...references);
    for (const reference of references) {
      if (reference.root === 'local') {
        const dependency = firstAttribute(reference);
        if (dependency) visitLocal(dependency);
      }
    }
  };
  for (const reference of [...result]) {
    if (reference.root !== 'local') continue;
    const name = firstAttribute(reference);
    if (name) visitLocal(name);
  }
  return result;
}

export function firstAttribute(reference: TraversalExpression): string | undefined {
  const first = reference.steps[0];
  return first?.kind === 'attribute' ? first.name : undefined;
}

export function secondAttribute(reference: TraversalExpression): string | undefined {
  const second = reference.steps[1];
  return second?.kind === 'attribute' ? second.name : undefined;
}

export function providerStateEntries(state: StateFileV4, moduleAddress?: string, includeDeposed = false): Array<{ resource: StateResourceV4; instance: StateInstanceV4 }> {
  return state.resources.flatMap((resource) => {
    if (resource.module !== moduleAddress) return [];
    if (resource.mode !== 'managed' || BUILTIN_RESOURCE_TYPES.has(resource.type)) return [];
    return resource.instances.filter((instance) => includeDeposed || !instance.deposed).map((instance) => ({ resource, instance }));
  });
}

function absoluteResourceAddress(moduleAddress: string | undefined, type: string, name: string): string {
  return `${moduleAddress ? `${moduleAddress}.` : ''}${type}.${name}`;
}

function referencesInExpression(expression: Expression): TraversalExpression[] {
  return collectExpressionReferences(expression);
}
