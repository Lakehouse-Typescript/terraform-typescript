import type { Block, Expression, TraversalExpression } from '../hcl/ast.js';
import { referencesInBody, referencesInExpression } from '../hcl/references.js';
import { parentTerraformModuleAddress, parseTerraformProviderAddress, terraformModuleName } from '../modules/address.js';
import { builtinTerraformProviderSource, declaredProviderSources } from '../providers/schema.js';
import { stateAddressDetails } from '../state/move.js';
import { dependencyMatchesAddress, stateDependencyAddress, stateDependencyAddresses } from '../state/dependencies.js';
import { stateInstances, type StateFileV4 } from '../state/statefile.js';
import { lifecycleConditions } from './conditions.js';
import { terraformDataAddress, type ExecutionPlan, type PlanConfigurationModuleSnapshot } from './planning.js';

interface ResourceNode {
  readonly address: string;
  readonly managed: boolean;
  readonly dependencies: Set<string>;
  readonly block?: Block;
  readonly module?: PlanConfigurationModuleSnapshot;
  readonly moduleAddress?: string;
}

export function planCreateBeforeDestroy(
  plan: ExecutionPlan,
  configuration: PlanConfigurationModuleSnapshot,
  state: StateFileV4,
): ExecutionPlan {
  if (plan.planning_mode === 'destroy' || plan.planning_mode === 'refresh-only') return plan;
  const modules = new Map<string, PlanConfigurationModuleSnapshot>();
  const locals = new Map<PlanConfigurationModuleSnapshot, Map<string, Expression>>();
  const outputs = new Map<PlanConfigurationModuleSnapshot, Map<string, Block>>();
  const resources = new Map<PlanConfigurationModuleSnapshot, Map<string, Block>>();
  const collectModules = (module: PlanConfigurationModuleSnapshot): void => {
    modules.set(normalizeModule(module.address), module);
    const localValues = new Map<string, Expression>();
    const outputBlocks = new Map<string, Block>();
    const resourceBlocks = new Map<string, Block>();
    for (const block of module.blocks) {
      if (block.type === 'locals') {
        for (const item of block.body.items) if (item.kind === 'attribute') localValues.set(item.name, item.value);
      } else if (block.type === 'output' && block.labels[0]) outputBlocks.set(block.labels[0], block);
      else if ((block.type === 'resource' || block.type === 'data') && block.labels[0] && block.labels[1]) {
        resourceBlocks.set(`${block.type}.${block.labels[0]}.${block.labels[1]}`, block);
      }
    }
    locals.set(module, localValues);
    outputs.set(module, outputBlocks);
    resources.set(module, resourceBlocks);
    module.children.forEach(collectModules);
  };
  collectModules(configuration);
  const nodes = new Map<string, ResourceNode>();
  const addNode = (address: string, managed: boolean, dependencies: readonly string[], block?: Block): void => {
    const details = stateAddressDetails(address);
    const module = modules.get(normalizeModule(details.module ?? ''));
    const configured = block ?? (module ? resources.get(module)?.get(`${managed ? 'resource' : 'data'}.${details.type}.${details.name}`) : undefined);
    nodes.set(address, {
      address, managed, dependencies: new Set(dependencies),
      ...(configured ? { block: configured } : {}), ...(module ? { module } : {}),
      ...(details.module ? { moduleAddress: details.module } : {}),
    });
  };
  for (const { address, resource, instance } of stateInstances(state)) {
    if (instance.deposed || !['managed', 'data'].includes(resource.mode)) continue;
    addNode(address, resource.mode === 'managed', instance.dependencies);
  }
  for (const operation of plan.provider_operations ?? []) {
    if (operation.deposed_key) continue;
    const base = `${operation.module_address ? `${operation.module_address}.` : ''}${operation.type_name}.${operation.resource_name}`;
    const address = instanceAddress(base, operation.instance_key);
    if (operation.action !== 'delete') addNode(address, true, operation.dependencies, operation.resource_block);
  }
  for (const operation of plan.terraform_data_operations ?? []) {
    if (operation.deposed_key || operation.action === 'delete') continue;
    addNode(terraformDataAddress(operation), true, operation.dependencies, operation.resource_block);
  }
  for (const operation of plan.provider_data_operations ?? []) {
    const base = `${operation.module_address ? `${operation.module_address}.` : ''}data.${operation.type_name}.${operation.data_name}`;
    addNode(instanceAddress(base, operation.instance_key), false, operation.dependencies, operation.data_block);
  }
  const moduleInstances = new Set<string>(['']);
  const addModule = (address: string): void => {
    if (moduleInstances.has(address)) return;
    moduleInstances.add(address);
    addModule(parentTerraformModuleAddress(address) ?? '');
  };
  for (const node of nodes.values()) if (node.moduleAddress) addModule(node.moduleAddress);
  for (const output of plan.provider_module_outputs ?? []) addModule(output.module_address);

  const addReferences = (references: readonly TraversalExpression[], moduleAddress: string, target: Set<string>, visited: Set<string>): void => {
    const module = modules.get(normalizeModule(moduleAddress));
    if (!module) return;
    for (const reference of references) {
      const first = reference.steps[0];
      if (first?.kind !== 'attribute') continue;
      if (reference.root === 'local' || reference.root === 'var') {
        const key = `${moduleAddress}:${reference.root}.${first.name}`;
        if (visited.has(key)) continue;
        visited.add(key);
        if (reference.root === 'local') {
          const expression = locals.get(module)?.get(first.name);
          if (expression) addReferences(referencesInExpression(expression), moduleAddress, target, visited);
        } else if (moduleAddress && module.call_block) {
          const argument = module.call_block.body.items.find((item) => item.kind === 'attribute' && item.name === first.name);
          if (argument?.kind === 'attribute') addReferences(referencesInExpression(argument.value),
            parentTerraformModuleAddress(moduleAddress) ?? '', target, visited);
        }
        continue;
      }
      if (reference.root === 'module') {
        const output = reference.steps.slice(1).find((step) => step.kind === 'attribute');
        for (const childAddress of moduleInstances) {
          if (!childAddress || (parentTerraformModuleAddress(childAddress) ?? '') !== moduleAddress
            || terraformModuleName(childAddress) !== first.name) continue;
          const key = `${childAddress}:output.${output?.kind === 'attribute' ? output.name : '*'}`;
          if (visited.has(key)) continue;
          visited.add(key);
          if (output?.kind === 'attribute') {
            const child = modules.get(normalizeModule(childAddress));
            const block = child ? outputs.get(child)?.get(output.name) : undefined;
            if (block) addReferences(referencesInBody(block), childAddress, target, visited);
          } else {
            for (const node of nodes.values()) {
              if (node.moduleAddress === childAddress || node.moduleAddress?.startsWith(`${childAddress}.`)) target.add(node.address);
            }
          }
        }
        continue;
      }
      if (['count', 'each', 'path', 'terraform', 'self', 'ephemeral'].includes(reference.root)) continue;
      const second = reference.steps[1];
      const relative = reference.root === 'data' && second?.kind === 'attribute'
        ? `data.${first.name}.${second.name}`
        : reference.root === 'resource' && second?.kind === 'attribute'
          ? `${first.name}.${second.name}` : `${reference.root}.${first.name}`;
      target.add(`${moduleAddress ? `${moduleAddress}.` : ''}${relative}`);
    }
  };
  for (const node of nodes.values()) {
    if (node.block) addReferences(referencesInBody(node.block), node.moduleAddress ?? '', node.dependencies, new Set());
    if (node.moduleAddress && node.module?.call_block) {
      const call = node.module.call_block;
      const parent = parentTerraformModuleAddress(node.moduleAddress) ?? '';
      for (const item of call.body.items) {
        if (item.kind === 'attribute' && ['depends_on', 'count', 'for_each'].includes(item.name)) {
          addReferences(referencesInExpression(item.value), parent, node.dependencies, new Set());
        }
      }
    }
  }
  const configuredAddresses = new Set<string>();
  for (const address of moduleInstances) {
    const module = modules.get(normalizeModule(address));
    for (const block of module?.blocks ?? []) {
      if ((block.type !== 'resource' && block.type !== 'data') || !block.labels[0] || !block.labels[1]) continue;
      const prefix = address ? `${address}.` : '';
      const mode = block.type === 'data' ? 'data.' : '';
      const dependency = stateDependencyAddress(`${prefix}${mode}${block.labels[0]}.${block.labels[1]}`);
      if (dependency) configuredAddresses.add(dependency);
    }
  }
  const providerSources = new Map([...modules].map(([address, module]) => [address, declaredProviderSources(module.blocks)]));
  const resolveProviderBlock = (providerAddress: string): Block | undefined | null => {
    const provider = parseTerraformProviderAddress(providerAddress);
    if (!provider) return null;
    if (provider.source === builtinTerraformProviderSource) return undefined;
    const address = normalizeModule(provider.moduleAddress ?? '');
    const module = modules.get(address);
    if (!module) return null;
    const sources = providerSources.get(address)!;
    const inferred = provider.source.split('/').at(-1)!;
    const names = new Set([...sources].filter(([, source]) => source === provider.source).map(([name]) => name));
    if (!sources.has(inferred)) names.add(inferred);
    if (!names.size) return null;
    const candidates = module.blocks.filter((block) => block.type === 'provider' && names.has(block.labels[0] ?? ''));
    const matching = candidates.filter((block) => {
      const alias = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'alias');
      const value = alias?.kind === 'attribute' && alias.value.kind === 'literal' ? alias.value.value : undefined;
      return value === provider.alias;
    });
    if (matching.length > 1 || provider.alias && !matching.length) return null;
    return matching[0];
  };
  const providerBlocks = new Map<string, Block | undefined | null>();
  const providerBlockFor = (address: string): Block | undefined | null => {
    if (!providerBlocks.has(address)) providerBlocks.set(address, resolveProviderBlock(address));
    return providerBlocks.get(address);
  };
  const noOps = new Set(plan.no_op_addresses ?? []);
  const dependencyUpdates = stateInstances(state).flatMap(({ address, resource, instance }) => {
    const node = nodes.get(address);
    if (instance.deposed || resource.mode !== 'managed' || !noOps.has(address) || !node?.block) return [];
    const provider = providerBlockFor(resource.provider);
    if (provider === null) return [];
    const references = new Set<string>();
    addReferences(referencesInBody(node.block), node.moduleAddress ?? '', references, new Set());
    if (provider) {
      const providerAddress = parseTerraformProviderAddress(resource.provider)!;
      addReferences(referencesInBody(provider), providerAddress.moduleAddress ?? '', references, new Set());
    }
    if (node.moduleAddress && node.module?.call_block) {
      const parent = parentTerraformModuleAddress(node.moduleAddress) ?? '';
      for (const item of node.module.call_block.body.items) {
        if (item.kind === 'attribute' && ['depends_on', 'count', 'for_each'].includes(item.name)) {
          addReferences(referencesInExpression(item.value), parent, references, new Set());
        }
      }
    }
    const self = stateDependencyAddress(address);
    const dependencies = stateDependencyAddresses([...references]).filter((dependency) =>
      dependency !== self && configuredAddresses.has(dependency));
    return JSON.stringify(instance.dependencies) !== JSON.stringify(dependencies) ? [{ address, dependencies }] : [];
  });
  const enabled = new Set<string>();
  const pending = [...nodes.values()].filter((node) => node.managed && node.block
    && lifecycleConditions(node.block).createBeforeDestroy);
  const visited = new Set<string>();
  while (pending.length) {
    const node = pending.pop()!;
    if (visited.has(node.address)) continue;
    visited.add(node.address);
    if (node.managed) enabled.add(node.address);
    for (const dependency of node.dependencies) {
      for (const candidate of nodes.values()) {
        if (dependencyMatchesAddress(dependency, candidate.address)
          || dependency.startsWith('module.') && candidate.address.startsWith(`${dependency}.`)) pending.push(candidate);
      }
    }
  }
  const updates = stateInstances(state).flatMap(({ address, resource, instance }) => {
    const node = nodes.get(address);
    if (instance.deposed || resource.mode !== 'managed' || !node?.block) return [];
    const desired = enabled.has(address);
    return (instance.createBeforeDestroy ?? false) !== desired
      ? [{ address, create_before_destroy: desired }] : [];
  });
  return {
    ...plan,
    changes: plan.changes.map((change) => change.action === 'replace' && enabled.has(change.address)
      ? { ...change, create_before_destroy: true } : change),
    ...(plan.provider_operations ? { provider_operations: plan.provider_operations.map((operation) => {
      if (operation.deposed_key || operation.action === 'delete') return operation;
      const base = `${operation.module_address ? `${operation.module_address}.` : ''}${operation.type_name}.${operation.resource_name}`;
      return { ...operation, create_before_destroy: enabled.has(instanceAddress(base, operation.instance_key)) };
    }) } : {}),
    ...(plan.terraform_data_operations ? { terraform_data_operations: plan.terraform_data_operations.map((operation) =>
      operation.deposed_key || operation.action === 'delete' ? operation
        : { ...operation, create_before_destroy: enabled.has(terraformDataAddress(operation)) }) } : {}),
    ...(updates.length ? { lifecycle_state_updates: updates } : {}),
    ...(dependencyUpdates.length ? { dependency_state_updates: dependencyUpdates } : {}),
  };
}

function normalizeModule(address: string): string {
  return address.replace(/\[(?:"(?:\\.|[^"\\])*"|\d+)\]/g, '');
}

function instanceAddress(base: string, key?: import('./planning.js').InstanceKey): string {
  return !key ? base : key.kind === 'number' ? `${base}[${key.value}]` : `${base}[${JSON.stringify(key.value)}]`;
}
