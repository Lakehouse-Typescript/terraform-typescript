import type { Attribute, Block, Body, BodyItem, Expression, TraversalExpression } from '../hcl/ast.js';
import { dynamicBlockIterator } from '../hcl/references.js';
import type { ConfigurationLoadResult } from './loader.js';
import type { ModuleNode } from '../modules/installer.js';
import {
  configurationItems,
  evaluateModuleInputs,
  instantiateModuleNode,
  makeModuleScope,
  moduleBlockEachMode,
  moduleInstanceGroupValue,
  orderModulesByInput,
  resolveLocalsAvailable,
} from '../modules/outputs.js';
import { moduleInstanceAddress, terraformModuleAddress } from '../modules/address.js';
import {
  collectLocals,
  collectVariables,
  evaluateOutputs,
  expandBlockInstances,
  PlanningError,
  type ExpandedBlockInstance,
  type InstanceKey,
} from '../operations/planning.js';
import { integerFromNumber } from '../runtime/number.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { dynamicType, objectValue, unknownValue, type TerraformValue } from '../runtime/value.js';

export interface DependencyNode {
  readonly address: string;
  readonly kind: string;
  readonly label: string;
}

export interface DependencyEdge {
  readonly dependency: string;
  readonly dependent: string;
  readonly reason: string;
}

export interface DependencyGraph {
  readonly nodes: ReadonlyMap<string, DependencyNode>;
  readonly edges: readonly DependencyEdge[];
}

export interface ModuleDependencyGraphOptions {
  readonly rootDirectory: string;
  readonly workspace: string;
  readonly variables?: ReadonlyMap<string, TerraformValue>;
  readonly cliVariableNames?: ReadonlySet<string>;
}

interface GraphInstance {
  readonly address: string;
  readonly key?: InstanceKey;
  readonly unresolvedExpansion?: boolean;
}

interface PendingGraphBody {
  readonly address: string;
  readonly body: Body;
  readonly moduleAddress?: string;
  readonly scope: Readonly<Record<string, TerraformValue>>;
}

interface PendingModuleCall {
  readonly block: Block;
  readonly child: ModuleNode;
  readonly moduleAddress?: string;
  readonly scope: Readonly<Record<string, TerraformValue>>;
  readonly moduleNodes: readonly string[];
  readonly childOperations: readonly string[];
  readonly providerOperationAddresses: ReadonlyMap<string, readonly string[]>;
}

interface ModuleGraphResult {
  readonly outputs: ReadonlyMap<string, TerraformValue>;
  readonly operationAddresses: readonly string[];
  readonly providerOperationAddresses: ReadonlyMap<string, readonly string[]>;
}

const builtInRoots = new Set([
  'count', 'each', 'path', 'self', 'terraform', 'var', 'local', 'module', 'data',
  'provider', 'ephemeral', 'output', 'check', 'action', 'run', 'stack', 'component',
]);

export function buildDependencyGraph(configuration: ConfigurationLoadResult): DependencyGraph {
  const root: ModuleNode = {
    address: '',
    name: '',
    source: '',
    directory: configuration.directory,
    configuration,
    children: [],
  };
  return buildModuleDependencyGraph(root, {
    rootDirectory: configuration.directory,
    workspace: 'default',
  });
}

export function buildModuleDependencyGraph(
  root: ModuleNode,
  options: ModuleDependencyGraphOptions,
): DependencyGraph {
  const nodes = new Map<string, DependencyNode>();
  const edges = new Map<string, DependencyEdge>();
  const declarationInstances = new Map<string, GraphInstance[]>();
  const moduleInstances = new Map<string, GraphInstance[]>();
  const pendingBodies: PendingGraphBody[] = [];
  const pendingModuleCalls: PendingModuleCall[] = [];

  const addNode = (node: DependencyNode): void => {
    nodes.set(node.address, node);
  };
  const addEdge = (dependency: string, dependent: string, reason: string): void => {
    const key = `${dependency}\u0000${dependent}`;
    if (!edges.has(key)) edges.set(key, { dependency, dependent, reason });
  };
  const addInstances = (
    target: Map<string, GraphInstance[]>,
    base: string,
    instances: readonly GraphInstance[],
  ): void => {
    target.set(base, [...(target.get(base) ?? []), ...instances]);
  };

  const visitModule = (
    module: ModuleNode,
    inputValues: ReadonlyMap<string, TerraformValue>,
    isRoot: boolean,
  ): ModuleGraphResult => {
    const items = configurationItems(module);
    const variables = graphVariables(items, inputValues, isRoot ? options.cliVariableNames : undefined);
    const localExpressions = collectLocals(items);
    const resourceTypes = new Set(items.flatMap((item) => item.kind === 'block'
      && (item.type === 'resource' || item.type === 'data' || item.type === 'ephemeral')
      && item.labels[0] ? [item.labels[0]] : []));
    const moduleValues = new Map<string, TerraformValue>();
    const moduleAddress = module.address ? terraformModuleAddress(module.address) : undefined;
    const operationAddresses: string[] = [];
    const providerOperationAddresses = new Map<string, string[]>();
    const addProviderOperations = (provider: string, addresses: readonly string[]): void => {
      const current = providerOperationAddresses.get(provider) ?? [];
      current.push(...addresses);
      providerOperationAddresses.set(provider, current);
    };

    const scopeForModule = (): Record<string, TerraformValue> => {
      const base = withUnknownConfigurationValues(
        makeModuleScope(
          options.rootDirectory,
          module.directory,
          options.workspace,
          variables,
          new Map(),
          moduleValues,
        ),
        items,
      );
      const locals = resolveLocalsAvailable(localExpressions, base, moduleValues, resourceTypes);
      return withUnknownConfigurationValues(makeModuleScope(
        options.rootDirectory,
        module.directory,
        options.workspace,
        variables,
        locals,
        moduleValues,
      ), items);
    };

    for (const child of orderModulesByInput(module.children, localExpressions, items)) {
      if (!child.callBlock) throw new Error(`Module ${JSON.stringify(child.name)} has no calling block.`);
      const parentScope = scopeForModule();
      const expansion = expandForGraph(child.callBlock, parentScope);
      const childOutputs: Array<{ readonly key?: InstanceKey; readonly value: TerraformValue }> = [];
      const moduleNodeAddresses: string[] = [];
      const childOperationAddresses: string[] = [];
      const childModuleBase = qualifyGraphAddress(moduleAddress, `module.${child.name}`);
      const moduleGraphInstances: GraphInstance[] = [];

      for (const entry of expansion.instances) {
        const instance = instantiateModuleNode(child, module.address, entry.key, entry.eachMode);
        const address = terraformModuleAddress(instance.address);
        const childScope = entry.scope;
        const childInputs = evaluateModuleInputs(child.callBlock, instance, childScope);
        const childResult = visitModule(instance, childInputs, false);
        const node: DependencyNode = { address, kind: 'module', label: address };
        addNode(node);
        moduleNodeAddresses.push(address);
        moduleGraphInstances.push({
          address,
          ...(entry.key ? { key: entry.key } : {}),
          ...(expansion.unresolved ? { unresolvedExpansion: true } : {}),
        });
        for (const dependency of childResult.operationAddresses) addEdge(dependency, address, 'module');
        childOperationAddresses.push(...childResult.operationAddresses);
        operationAddresses.push(address, ...childResult.operationAddresses);
        for (const [childProvider, addresses] of childResult.providerOperationAddresses) {
          const mappedProvider = moduleProviderMappings(child.callBlock).get(childProvider);
          const inheritedProvider = mappedProvider
            ? mappedProvider
            : !childProvider.includes('.') && !moduleHasProviderConfiguration(child, childProvider)
              ? childProvider
              : undefined;
          if (inheritedProvider) addProviderOperations(inheritedProvider, addresses);
        }
        childOutputs.push({
          ...(entry.key ? { key: entry.key } : {}),
          value: objectValue(new Map(childResult.outputs)),
        });
        pendingModuleCalls.push({
          block: child.callBlock,
          child,
          ...(moduleAddress ? { moduleAddress } : {}),
          scope: childScope,
          moduleNodes: [address],
          childOperations: childResult.operationAddresses,
          providerOperationAddresses: childResult.providerOperationAddresses,
        });
      }
      addInstances(moduleInstances, childModuleBase, moduleGraphInstances);
      if (expansion.unresolved) {
        moduleValues.set(child.name, unknownValue(dynamicType));
      } else {
        moduleValues.set(child.name, moduleInstanceGroupValue(moduleBlockEachMode(child.callBlock), childOutputs, child));
      }
    }

    const installedModuleNames = new Set(module.children.map((child) => child.name));
    for (const item of items) {
      if (item.kind !== 'block' || item.type !== 'module') continue;
      const name = item.labels[0];
      if (!name || installedModuleNames.has(name)) continue;
      const parentScope = scopeForModule();
      const expansion = expandForGraph(item, parentScope);
      const base = qualifyGraphAddress(moduleAddress, `module.${name}`);
      const instances = expansion.instances.map((entry): GraphInstance => {
        const address = moduleInstanceAddress(module.address, name, entry.key);
        const qualified = terraformModuleAddress(address);
        addNode({ address: qualified, kind: 'module', label: qualified });
        operationAddresses.push(qualified);
        return {
          address: qualified,
          ...(entry.key ? { key: entry.key } : {}),
          ...(expansion.unresolved ? { unresolvedExpansion: true } : {}),
        };
      });
      addInstances(moduleInstances, base, instances);
      moduleValues.set(name, unknownValue(dynamicType));
      for (const instance of instances) {
        pendingModuleCalls.push({
          block: item,
          child: module,
          ...(moduleAddress ? { moduleAddress } : {}),
          scope: parentScope,
          moduleNodes: [instance.address],
          childOperations: [],
          providerOperationAddresses: new Map(),
        });
      }
    }

    const scope = scopeForModule();
    for (const item of items) {
      if (item.kind !== 'block' || item.type === 'module') continue;
      if (item.type === 'locals') {
        for (const nested of item.body.items) {
          if (nested.kind !== 'attribute') continue;
          const base = qualifyGraphAddress(moduleAddress, `local.${nested.name}`);
          const body = bodyForExpression(nested.value);
          addNode({ address: base, kind: 'local', label: base });
          addInstances(declarationInstances, base, [{ address: base }]);
          pendingBodies.push({ address: base, body, ...(moduleAddress ? { moduleAddress } : {}), scope });
        }
        continue;
      }

      const base = graphDeclarationAddress(item, moduleAddress);
      if (!base) continue;
      const expansion = expandForGraph(item, scope);
      const instances = expansion.instances.map((entry): GraphInstance => ({
        address: graphInstanceAddress(base, entry.key),
        ...(entry.key ? { key: entry.key } : {}),
        ...(expansion.unresolved ? { unresolvedExpansion: true } : {}),
      }));
      addInstances(declarationInstances, base, instances);
      const kind = item.type;
      for (let index = 0; index < expansion.instances.length; index += 1) {
        const instance = expansion.instances[index]!;
        const graphInstance = instances[index]!;
        addNode({ address: graphInstance.address, kind, label: graphInstance.address });
        pendingBodies.push({
          address: graphInstance.address,
          body: item.body,
          ...(moduleAddress ? { moduleAddress } : {}),
          scope: instance.scope,
        });
        if (['resource', 'data', 'ephemeral', 'action'].includes(kind)) operationAddresses.push(graphInstance.address);
        if (kind === 'resource' || kind === 'data' || kind === 'ephemeral') {
          addProviderEdge(item, graphInstance.address, moduleAddress);
          const provider = providerAttribute(item) ?? item.labels[0]?.split('_', 1)[0];
          if (provider) addProviderOperations(provider, [graphInstance.address]);
        }
      }
    }

    const outputBlocks = items.filter((item): item is Block => item.kind === 'block' && item.type === 'output');
    const outputs = evaluateOutputs(outputBlocks, scope, !isRoot);
    return {
      outputs: new Map([...outputs].map(([name, output]) => [name, output.value])),
      operationAddresses: [...new Set(operationAddresses)],
      providerOperationAddresses: new Map([...providerOperationAddresses].map(([name, addresses]) => [name, [...new Set(addresses)]])),
    };
  };

  visitModule(root, options.variables ?? new Map(), true);

  const resolveTargets = (
    reference: TraversalExpression,
    moduleAddress: string | undefined,
    scope: Readonly<Record<string, TerraformValue>>,
    reason: string,
    providerReference: boolean,
  ): readonly string[] => {
    const relative = providerReference ? providerAddress(reference) : dependencyAddress(reference);
    if (!relative) return [];
    const base = qualifyGraphAddress(moduleAddress, relative);
    const moduleReference = !providerReference && reference.root === 'module';
    const candidates = (moduleReference ? moduleInstances : declarationInstances).get(base);
    if (!candidates) {
      if (!nodes.has(base)) addNode({ address: base, kind: 'reference', label: base });
      return [base];
    }
    if (candidates.length === 0) return [];
    if (reason === 'depends_on' || candidates.some((candidate) => candidate.unresolvedExpansion)) {
      return candidates.map((candidate) => candidate.address);
    }
    const suffix = graphReferenceInstanceSuffix(reference, scope);
    return suffix
      ? candidates.filter((candidate) => candidate.address.endsWith(suffix)).map((candidate) => candidate.address)
      : candidates.map((candidate) => candidate.address);
  };

  const addBodyDependencies = (entry: PendingGraphBody): void => {
    addBodyEdges(entry.address, entry.body, (reference, reason, providerReference) => {
      for (const dependency of resolveTargets(reference, entry.moduleAddress, entry.scope, reason, providerReference)) {
        addEdge(dependency, entry.address, reason);
      }
    });
  };

  for (const entry of pendingBodies) addBodyDependencies(entry);
  for (const call of pendingModuleCalls) {
    const dependencyBody = {
      ...call.block.body,
      items: call.block.body.items.filter((item) => item.kind !== 'attribute' || item.name !== 'providers'),
    };
    addBodyEdges('', dependencyBody, (reference, reason, providerReference) => {
      for (const dependency of resolveTargets(reference, call.moduleAddress, call.scope, reason, providerReference)) {
        for (const moduleNode of call.moduleNodes) addEdge(dependency, moduleNode, reason);
        for (const childOperation of call.childOperations) addEdge(dependency, childOperation, reason);
      }
    });
    const mappings = moduleProviderMappings(call.block);
    for (const [childProvider, childOperations] of call.providerOperationAddresses) {
      const mapped = mappings.get(childProvider);
      const parentProvider = mapped
        ? mapped
        : !childProvider.includes('.') && !moduleHasProviderConfiguration(call.child, childProvider)
          ? childProvider
          : undefined;
      if (!parentProvider) continue;
      const provider = qualifyGraphAddress(call.moduleAddress, providerAddress(parentProvider) ?? '');
      if (!nodes.has(provider)) addNode({ address: provider, kind: 'provider', label: provider });
      for (const childOperation of childOperations) addEdge(provider, childOperation, 'provider');
    }
  }

  return { nodes, edges: [...edges.values()] };

  function addProviderEdge(
    block: Block,
    dependent: string,
    moduleAddress: string | undefined,
  ): void {
    const type = block.labels[0];
    if (!type) return;
    const configured = providerAttribute(block);
    const provider = configured ?? type.split('_', 1)[0];
    const address = provider ? qualifyGraphAddress(moduleAddress, providerAddress(provider) ?? '') : undefined;
    if (!address) return;
    if (!nodes.has(address)) addNode({ address, kind: 'provider', label: address });
    addEdge(address, dependent, 'provider');
  }
}

function graphVariables(
  items: readonly BodyItem[],
  supplied: ReadonlyMap<string, TerraformValue>,
  cliVariableNames?: ReadonlySet<string>,
): Map<string, TerraformValue> {
  const values = new Map(supplied);
  for (const item of items) {
    if (item.kind !== 'block' || item.type !== 'variable') continue;
    const name = item.labels[0];
    if (!name || values.has(name)) continue;
    if (!item.body.items.some((nested) => nested.kind === 'attribute' && nested.name === 'default')) {
      values.set(name, unknownValue(dynamicType));
    }
  }
  return collectVariables(items, values, false, cliVariableNames);
}

function withUnknownConfigurationValues(
  scope: Readonly<Record<string, TerraformValue>>,
  items: readonly BodyItem[],
): Record<string, TerraformValue> {
  const managed = new Map<string, Map<string, TerraformValue>>();
  const data = new Map<string, Map<string, TerraformValue>>();
  const ephemeral = new Map<string, Map<string, TerraformValue>>();
  const actions = new Map<string, Map<string, TerraformValue>>();
  const add = (target: Map<string, Map<string, TerraformValue>>, type: string, name: string): void => {
    const resources = target.get(type) ?? new Map<string, TerraformValue>();
    resources.set(name, unknownValue(dynamicType));
    target.set(type, resources);
  };
  for (const item of items) {
    if (item.kind !== 'block') continue;
    const type = item.labels[0];
    const name = item.labels[1];
    if (!type || !name) continue;
    if (item.type === 'resource') add(managed, type, name);
    else if (item.type === 'data') add(data, type, name);
    else if (item.type === 'ephemeral') add(ephemeral, type, name);
    else if (item.type === 'action') add(actions, type, name);
  }
  const grouped = (groups: ReadonlyMap<string, ReadonlyMap<string, TerraformValue>>): TerraformValue =>
    objectValue(new Map([...groups].map(([type, resources]) => [type, objectValue(resources)])));
  return {
    ...scope,
    ...Object.fromEntries([...managed].map(([type, resources]) => [type, objectValue(resources)])),
    data: grouped(data),
    ephemeral: grouped(ephemeral),
    action: grouped(actions),
  };
}

function expandForGraph(
  block: Block,
  scope: Record<string, TerraformValue>,
): { readonly instances: readonly ExpandedBlockInstance[]; readonly unresolved: boolean } {
  try {
    return { instances: expandBlockInstances(block, scope), unresolved: false };
  } catch (error) {
    if (!(error instanceof PlanningError) || !isUnknownExpansionError(error.message)) throw error;
    const eachMode = moduleBlockEachMode(block);
    return {
      instances: [{ scope: withUnknownIterationScope(scope, eachMode) }],
      unresolved: true,
    };
  }
}

function isUnknownExpansionError(message: string): boolean {
  return message.includes('must be a known whole number')
    || message.includes('must be known before planning resource instances');
}

function withUnknownIterationScope(
  scope: Record<string, TerraformValue>,
  eachMode: 'list' | 'map' | undefined,
): Record<string, TerraformValue> {
  if (eachMode === 'list') {
    return { ...scope, count: objectValue(new Map([['index', unknownValue(dynamicType)]])) };
  }
  if (eachMode === 'map') {
    return { ...scope, each: objectValue(new Map([
      ['key', unknownValue(dynamicType)],
      ['value', unknownValue(dynamicType)],
    ])) };
  }
  return scope;
}

function graphDeclarationAddress(block: Block, moduleAddress: string | undefined): string | undefined {
  const first = block.labels[0];
  const second = block.labels[1];
  let address: string | undefined;
  switch (block.type) {
    case 'resource': if (first && second) address = `${first}.${second}`; break;
    case 'data':
    case 'ephemeral':
    case 'action': if (first && second) address = `${block.type}.${first}.${second}`; break;
    case 'module': if (first) address = `module.${first}`; break;
    case 'variable': if (first) address = `var.${first}`; break;
    case 'output': if (first) address = `output.${first}`; break;
    case 'provider': {
      if (!first) break;
      const alias = literalAttribute(block, 'alias');
      address = providerAddress(alias ? `${first}.${alias}` : first);
      break;
    }
    case 'check': if (first) address = `check.${first}`; break;
    case 'terraform': address = 'terraform'; break;
    case 'moved':
    case 'import':
    case 'removed': address = `${block.type}.${block.range.start.line}`; break;
    default: break;
  }
  return address ? qualifyGraphAddress(moduleAddress, address) : undefined;
}

function graphInstanceAddress(address: string, key?: InstanceKey): string {
  if (!key) return address;
  return moduleInstanceAddress('', address, key);
}

function qualifyGraphAddress(moduleAddress: string | undefined, address: string): string {
  if (!moduleAddress) return address;
  return `${moduleAddress}.${address}`;
}

function graphReferenceInstanceSuffix(
  reference: TraversalExpression,
  scope: Readonly<Record<string, TerraformValue>>,
): string | undefined {
  let stepIndex: number | undefined;
  if (reference.root === 'module') stepIndex = 1;
  else if (reference.root === 'data' || reference.root === 'ephemeral' || reference.root === 'action') stepIndex = 2;
  else if (!['local', 'var', 'output', 'check', 'provider', 'terraform', 'path', 'count', 'each', 'self']
    .includes(reference.root)) stepIndex = 1;
  if (stepIndex === undefined) return undefined;
  const step = reference.steps[stepIndex];
  if (step?.kind !== 'index') return undefined;
  try {
    const value = evaluateExpression(step.expression, { scope });
    if (value.state !== 'known' || value.sensitive) return undefined;
    if (value.type.kind === 'string') return `[${JSON.stringify(value.value as string)}]`;
    if (value.type.kind !== 'number') return undefined;
    const integer = integerFromNumber(value.value as { readonly numerator: bigint; readonly denominator: bigint });
    const index = Number(integer);
    return integer >= 0n && Number.isSafeInteger(index) ? `[${index}]` : undefined;
  } catch {
    return undefined;
  }
}

function moduleProviderMappings(block: Block): ReadonlyMap<string, string> {
  const attribute = block.body.items.find((item): item is Attribute => item.kind === 'attribute' && item.name === 'providers');
  if (attribute?.value.kind !== 'object') return new Map();
  const result = new Map<string, string>();
  for (const entry of attribute.value.items) {
    const childProvider = providerLocalAddress(entry.key);
    const parentAddress = entry.value.kind === 'traversal' ? providerAddress(entry.value) : undefined;
    if (!childProvider || !parentAddress) continue;
    result.set(childProvider, parentAddress.slice('provider.'.length));
  }
  return result;
}

function providerLocalAddress(expression: Expression): string | undefined {
  if (expression.kind === 'literal' && expression.literalType === 'string') {
    return expression.value as string;
  }
  if (expression.kind !== 'traversal') return undefined;
  const first = expression.steps[0];
  return first?.kind === 'attribute' ? `${expression.root}.${first.name}` : expression.root;
}

function moduleHasProviderConfiguration(module: ModuleNode, provider: string): boolean {
  const [localName, alias] = provider.split('.', 2);
  if (!localName) return false;
  return configurationItems(module).some((item) => item.kind === 'block'
    && item.type === 'provider'
    && item.labels[0] === localName
    && literalAttribute(item, 'alias') === alias);
}

function addBodyEdges(
  dependent: string,
  body: Body,
  add: (reference: TraversalExpression, reason: string, providerReference: boolean) => void,
  bound: ReadonlySet<string> = new Set(),
): void {
  for (const item of body.items) {
    if (item.kind === 'attribute') {
      walkExpression(item.value, (reference) => {
        if (!bound.has(reference.root)) add(reference, item.name === 'depends_on' ? 'depends_on' : 'reference', item.name === 'provider');
      });
    } else if (item.type === 'dynamic') {
      const iterator = dynamicBlockIterator(item);
      const childBound = new Set([...bound, ...(iterator ? [iterator] : [])]);
      for (const entry of item.body.items) {
        if (entry.kind === 'attribute') {
          if (entry.name === 'iterator') continue;
          const scope = entry.name === 'for_each' ? bound : childBound;
          walkExpression(entry.value, (reference) => {
            if (!scope.has(reference.root)) add(reference, 'reference', false);
          });
        } else addBodyEdges(dependent, entry.body, add, childBound);
      }
    } else {
      addBodyEdges(dependent, item.body, add, bound);
    }
  }
}

function walkExpression(expression: Expression, visit: (reference: TraversalExpression) => void): void {
  switch (expression.kind) {
    case 'traversal':
      visit(expression);
      for (const step of expression.steps) if (step.kind === 'index') walkExpression(step.expression, visit);
      return;
    case 'access':
      walkExpression(expression.expression, visit);
      for (const step of expression.steps) if (step.kind === 'index') walkExpression(step.expression, visit);
      return;
    case 'tuple':
      for (const item of expression.items) walkExpression(item, visit);
      return;
    case 'object':
      for (const item of expression.items) {
        walkExpression(item.key, visit);
        walkExpression(item.value, visit);
      }
      return;
    case 'call':
      for (const argument of expression.arguments) walkExpression(argument.expression, visit);
      return;
    case 'unary':
      walkExpression(expression.operand, visit);
      return;
    case 'binary':
      walkExpression(expression.left, visit);
      walkExpression(expression.right, visit);
      return;
    case 'conditional':
      walkExpression(expression.condition, visit);
      walkExpression(expression.whenTrue, visit);
      walkExpression(expression.whenFalse, visit);
      return;
    case 'for':
      walkExpression(expression.collection, visit);
      if (expression.keyExpression) walkExpression(expression.keyExpression, visit);
      walkExpression(expression.valueExpression, visit);
      if (expression.condition) walkExpression(expression.condition, visit);
      return;
    case 'group':
      walkExpression(expression.expression, visit);
      return;
    case 'literal':
    case 'variable':
      return;
  }
}

function dependencyAddress(reference: TraversalExpression): string | undefined {
  const first = reference.steps[0];
  if (first?.kind !== 'attribute') return undefined;
  if (reference.root === 'local' || reference.root === 'var' || reference.root === 'module'
    || reference.root === 'data' || reference.root === 'ephemeral' || reference.root === 'action'
    || reference.root === 'output' || reference.root === 'check') {
    const second = reference.steps[1];
    if (reference.root === 'data' || reference.root === 'ephemeral' || reference.root === 'action') {
      return second?.kind === 'attribute' ? `${reference.root}.${first.name}.${second.name}` : undefined;
    }
    return `${reference.root}.${first.name}`;
  }
  if (builtInRoots.has(reference.root)) return undefined;
  return `${reference.root}.${first.name}`;
}

function providerAddress(reference: TraversalExpression | string): string | undefined {
  if (typeof reference === 'string') {
    const [localName, alias] = reference.split('.', 2);
    if (!localName) return undefined;
    return alias ? `provider.${localName}.${alias}` : `provider.${localName}`;
  }
  const first = reference.steps[0];
  if (first?.kind !== 'attribute') return undefined;
  return providerAddress(`${reference.root}.${first.name}`);
}

function providerAttribute(block: Block): string | undefined {
  const attribute = block.body.items.find((item): item is Attribute => item.kind === 'attribute' && item.name === 'provider');
  if (!attribute) return undefined;
  if (attribute.value.kind === 'traversal' && attribute.value.steps[0]?.kind === 'attribute') {
    return `${attribute.value.root}.${attribute.value.steps[0].name}`;
  }
  return undefined;
}

function literalAttribute(block: Block, name: string): string | undefined {
  const attribute = block.body.items.find((item): item is Attribute => item.kind === 'attribute' && item.name === name);
  return attribute?.value.kind === 'literal' && attribute.value.literalType === 'string'
    ? attribute.value.value as string
    : undefined;
}

function bodyForExpression(expression: Expression): Body {
  const attribute: Attribute = {
    kind: 'attribute',
    name: 'value',
    value: expression,
    range: expression.range,
  };
  return { items: [attribute], range: expression.range };
}

export function toDot(graph: DependencyGraph): string {
  const lines = ['digraph terraform {', '  rankdir = "LR";'];
  for (const node of [...graph.nodes.values()].sort((left, right) => left.address.localeCompare(right.address))) {
    lines.push(`  ${quote(node.address)} [label=${quote(`${node.label}\\n${node.kind}`)}];`);
  }
  for (const edge of [...graph.edges].sort((left, right) => {
    const byDependency = left.dependency.localeCompare(right.dependency);
    return byDependency || left.dependent.localeCompare(right.dependent);
  })) {
    lines.push(`  ${quote(edge.dependency)} -> ${quote(edge.dependent)} [label=${quote(edge.reason)}];`);
  }
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

export function toMermaid(graph: DependencyGraph): string {
  const nodeIds = new Map([...graph.nodes.keys()].map((address) => [
    address,
    `node_${Buffer.from(address, 'utf8').toString('base64url') || 'root'}`,
  ]));
  const lines = ['flowchart LR'];
  for (const node of [...graph.nodes.values()].sort((left, right) => left.address.localeCompare(right.address))) {
    const label = escapeMermaidLabel(`${node.label}\n${node.kind}`);
    lines.push(`  ${nodeIds.get(node.address)}["${label}"]`);
  }
  for (const edge of [...graph.edges].sort((left, right) => {
    const byDependency = left.dependency.localeCompare(right.dependency);
    return byDependency || left.dependent.localeCompare(right.dependent);
  })) {
    const dependency = nodeIds.get(edge.dependency);
    const dependent = nodeIds.get(edge.dependent);
    if (!dependency || !dependent) continue;
    const label = escapeMermaidLabel(edge.reason);
    lines.push(label
      ? `  ${dependency} -->|"${label}"| ${dependent}`
      : `  ${dependency} --> ${dependent}`);
  }
  return `${lines.join('\n')}\n`;
}

function escapeMermaidLabel(value: string): string {
  return value.split('\n').map((line) => line
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '&#124;')).join('<br/>');
}

function quote(value: string): string {
  return JSON.stringify(value);
}

export function findDependencyCycles(graph: DependencyGraph): readonly (readonly string[])[] {
  const outgoing = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const dependents = outgoing.get(edge.dependency) ?? [];
    dependents.push(edge.dependent);
    outgoing.set(edge.dependency, dependents);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const path: string[] = [];
  const cycles: string[][] = [];

  const visit = (node: string): void => {
    if (visiting.has(node)) {
      const start = path.indexOf(node);
      if (start >= 0) cycles.push([...path.slice(start), node]);
      return;
    }
    if (visited.has(node)) return;
    visiting.add(node);
    path.push(node);
    for (const dependent of outgoing.get(node) ?? []) visit(dependent);
    path.pop();
    visiting.delete(node);
    visited.add(node);
  };

  for (const node of graph.nodes.keys()) visit(node);
  return cycles;
}

