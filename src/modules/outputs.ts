import type { Block, BodyItem, Expression, TraversalExpression } from '../hcl/ast.js';
import { referencesInExpression as collectReferences } from '../hcl/references.js';
import type { ModuleInstallationResult, ModuleNode } from './installer.js';
import { collectLocals, collectVariables, evaluateOutputs, expandBlockInstances, resolveLocals, type InstanceKey } from '../operations/planning.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { terraformLaunchDirectory, terraformModulePath } from '../runtime/path-functions.js';
import { containsDynamicType, parseTypeConstraint } from '../runtime/type-constraints.js';
import { dynamicType, listValue, mapValue, objectValue, stringValue, tupleValue, unknownValue, type TerraformType, type TerraformValue } from '../runtime/value.js';
import { moduleInstanceAddress } from './address.js';

export interface ModuleOutputOptions {
  readonly directory: string;
  readonly workspace: string;
  readonly variables?: ReadonlyMap<string, TerraformValue>;
  readonly cliVariableNames?: ReadonlySet<string>;
}

export interface ModuleOutputValues {
  readonly modules: ReadonlyMap<string, TerraformValue>;
}

export function evaluateModuleOutputs(
  installation: ModuleInstallationResult,
  options: ModuleOutputOptions,
): ModuleOutputValues {
  const rootItems = configurationItems(installation.root);
  const rootVariables = collectVariables(
    rootItems,
    options.variables ?? new Map(),
    false,
    options.cliVariableNames ?? new Set(),
  );
  const rootLocalExpressions = collectLocals(rootItems);
  const rootLocals = resolveLocalsAvailable(
    rootLocalExpressions,
    makeModuleScope(options.directory, installation.root.directory, options.workspace, rootVariables, new Map(), new Map(), installation.root.directory),
    new Map(),
  );
  const rootScope = makeModuleScope(options.directory, installation.root.directory, options.workspace, rootVariables, rootLocals, new Map(), installation.root.directory);
  const rootModules = evaluateChildModules(installation.root, rootScope, options, rootLocalExpressions, installation.root.directory);
  return { modules: rootModules };
}

export function moduleTreeHasStateTransitions(installation: ModuleInstallationResult): boolean {
  return installation.configurations.slice(1).some((configuration) => configuration.files.some((file) =>
    (file.parseResult?.body.items ?? []).some((item) => item.kind === 'block'
      && ['import', 'removed', 'moved'].includes(item.type))));
}

export function moduleTreeHasChecks(installation: ModuleInstallationResult): boolean {
  return installation.configurations.some((configuration) => configuration.files.some((file) =>
    (file.parseResult?.body.items ?? []).some((item) => item.kind === 'block' && item.type === 'check')));
}

export function moduleTreeHasTerraformData(installation: ModuleInstallationResult): boolean {
  return installation.configurations.slice(1).some((configuration) => configuration.files.some((file) =>
    (file.parseResult?.body.items ?? []).some((item) => item.kind === 'block'
      && item.type === 'resource' && item.labels[0] === 'terraform_data')));
}

export function moduleTreeHasProviderOperations(installation: ModuleInstallationResult): boolean {
  return installation.configurations.slice(1).some((configuration) => configuration.files.some((file) =>
    (file.parseResult?.body.items ?? []).some((item) => item.kind === 'block'
      && (item.type === 'data' || item.type === 'ephemeral' || item.type === 'action'
        || item.type === 'resource' && item.labels[0] !== 'terraform_data'))));
}

export function moduleTreeHasInstanceExpansion(installation: ModuleInstallationResult): boolean {
  return installation.root.children.some(hasInstanceExpansion);
}

function evaluateChildModules(
  parent: ModuleNode,
  parentScope: Readonly<Record<string, TerraformValue>>,
  options: ModuleOutputOptions,
  parentLocals: ReadonlyMap<string, Expression>,
  rootModuleDirectory: string,
): Map<string, TerraformValue> {
  const outputs = new Map<string, TerraformValue>();
  for (const child of orderModulesByInput(parent.children, parentLocals, configurationItems(parent))) {
    if (!child.callBlock) throw new Error(`Module ${JSON.stringify(child.address)} has no calling module block.`);
    const currentModuleValues = new Map(outputs);
    const parentWithModules = withModuleValues(parentScope, currentModuleValues);
    const availableParentLocals = resolveLocalsAvailable(parentLocals, parentWithModules, currentModuleValues);
    const inputScope = { ...parentWithModules, local: objectValue(availableParentLocals) };
    assertModuleCallFeaturesSupported(child);
    const expanded = expandBlockInstances(child.callBlock, inputScope);
    const instances = expanded.map((entry) => {
      const instance = instantiateModuleNode(child, parent.address, entry.key, entry.eachMode);
      const childItems = configurationItems(instance);
      const childVariables = collectVariables(
        childItems,
        evaluateModuleInputs(child.callBlock!, instance, entry.scope),
        false,
      );
      const localExpressions = collectLocals(childItems);
      const localScope = makeModuleScope(options.directory, instance.directory, options.workspace, childVariables, new Map(), new Map(), rootModuleDirectory);
      const localValues = resolveLocalsAvailable(localExpressions, localScope, new Map());
      const childScope = makeModuleScope(options.directory, instance.directory, options.workspace, childVariables, localValues, new Map(), rootModuleDirectory);
      const nestedOutputs = evaluateChildModules(instance, childScope, options, localExpressions, rootModuleDirectory);
      const completeLocals = resolveLocals(
        localExpressions,
        makeModuleScope(options.directory, instance.directory, options.workspace, childVariables, new Map(), nestedOutputs, rootModuleDirectory),
      );
      const fullScope = makeModuleScope(options.directory, instance.directory, options.workspace, childVariables, completeLocals, nestedOutputs, rootModuleDirectory);
      const outputBlocks = childItems.filter((item): item is Block => item.kind === 'block' && item.type === 'output');
      const outputValues = evaluateOutputs(outputBlocks, fullScope, true);
      return {
        ...(entry.key ? { key: entry.key } : {}),
        value: objectValue(new Map([...outputValues].map(([name, output]) => [name, output.value]))),
      };
    });
    outputs.set(child.name, moduleInstanceGroupValue(moduleBlockEachMode(child.callBlock), instances, child));
  }
  return outputs;
}

export function instantiateModuleNode(
  child: ModuleNode,
  parentAddress: string,
  key?: InstanceKey,
  eachMode?: 'list' | 'map',
): ModuleNode {
  return {
    ...rebaseModuleNode(child, moduleInstanceAddress(parentAddress, child.name, key)),
    ...(key ? { instanceKey: key } : {}),
    ...(eachMode ? { eachMode } : {}),
  };
}

function rebaseModuleNode(node: ModuleNode, address: string): ModuleNode {
  return {
    ...node,
    address,
    children: node.children.map((child) => rebaseModuleNode(child, moduleInstanceAddress(address, child.name))),
  };
}

export function moduleBlockEachMode(block: Block | undefined): 'list' | 'map' | undefined {
  if (!block) return undefined;
  if (block.body.items.some((item) => item.kind === 'attribute' && item.name === 'count')) return 'list';
  if (block.body.items.some((item) => item.kind === 'attribute' && item.name === 'for_each')) return 'map';
  return undefined;
}

export function assertModuleCallFeaturesSupported(child: ModuleNode): void {
  const usesFeature = child.callBlock?.body.items.some((item) => item.kind === 'attribute'
    && ['count', 'for_each', 'depends_on'].includes(item.name)) ?? false;
  const hasProviderConfiguration = moduleTreeHasProviderConfiguration(child);
  if (usesFeature && hasProviderConfiguration) {
    throw new Error(`Module ${JSON.stringify(child.name)} uses count, for_each, or depends_on and must receive provider configurations from its caller.`);
  }
}

function moduleTreeHasProviderConfiguration(node: ModuleNode): boolean {
  return configurationItems(node).some((item) => item.kind === 'block' && item.type === 'provider')
    || node.children.some(moduleTreeHasProviderConfiguration);
}

export function moduleInstanceGroupValue(
  eachMode: 'list' | 'map' | undefined,
  instances: readonly { readonly key?: InstanceKey; readonly value: TerraformValue }[],
  node?: ModuleNode,
): TerraformValue {
  const attributes = new Map<string, TerraformType>();
  let typed = !!node;
  if (node) for (const item of configurationItems(node)) {
    if (item.kind !== 'block' || item.type !== 'output' || !item.labels[0]) continue;
    const constraint = item.body.items.find((entry) => entry.kind === 'attribute' && entry.name === 'type');
    if (!constraint || constraint.kind !== 'attribute') { typed = false; break; }
    const type = parseTypeConstraint(constraint.value);
    if (containsDynamicType(type)) { typed = false; break; }
    attributes.set(item.labels[0], type);
  }
  const elementType: TerraformType = { kind: 'object', attributes };
  if (typed && eachMode === 'list') {
    return { ...listValue(instances.map((instance) => instance.value)), type: { kind: 'list', elementType } };
  }
  if (typed && eachMode === 'map') {
    const entries = new Map(instances.flatMap((instance) => instance.key?.kind === 'string'
      ? [[instance.key.value, instance.value] as const] : []));
    return { ...mapValue(entries), type: { kind: 'map', elementType } };
  }
  if (eachMode === 'list') return tupleValue(instances.map((instance) => instance.value));
  if (eachMode === 'map') {
    return objectValue(new Map(instances.flatMap((instance) => instance.key?.kind === 'string'
      ? [[instance.key.value, instance.value] as const]
      : [])));
  }
  return instances[0]?.value ?? objectValue(new Map());
}

export function resolveLocalsAvailable(
  expressions: ReadonlyMap<string, Expression>,
  scope: Record<string, TerraformValue>,
  modules: ReadonlyMap<string, TerraformValue>,
  resourceTypes: ReadonlySet<string> = new Set(),
  allowResourceValues = false,
): Map<string, TerraformValue> {
  const deferred = new Set<string>();
  for (const [name, expression] of expressions) {
    if (referencesInExpression(expression).some((reference) => {
      if (reference.root === 'module') return !modules.has(firstAttribute(reference) ?? '');
      return !allowResourceValues
        && (reference.root === 'data' || reference.root === 'resource'
          || reference.root === 'terraform_data' || resourceTypes.has(reference.root));
    })) deferred.add(name);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, expression] of expressions) {
      if (deferred.has(name)) continue;
      if (referencesInExpression(expression).some((reference) => reference.root === 'local'
        && deferred.has(firstAttribute(reference) ?? ''))) {
        deferred.add(name);
        changed = true;
      }
    }
  }
  const independent = new Map([...expressions].filter(([name]) => !deferred.has(name)));
  const unresolved = new Map([...deferred].map((name) => [name, unknownValue(dynamicType)]));
  const currentLocals = scope.local?.state === 'known'
    && (scope.local.type.kind === 'object' || scope.local.type.kind === 'map')
    ? new Map(scope.local.value as ReadonlyMap<string, TerraformValue>)
    : new Map<string, TerraformValue>();
  for (const [name, value] of unresolved) currentLocals.set(name, value);
  const localScope = { ...scope, local: objectValue(currentLocals) };
  const resolved = independent.size > 0 ? resolveLocals(independent, localScope, true) : new Map<string, TerraformValue>();
  return new Map([...unresolved, ...resolved]);
}

function hasInstanceExpansion(node: ModuleNode): boolean {
  if (node.callBlock?.body.items.some((item) => item.kind === 'attribute' && ['count', 'for_each'].includes(item.name))) return true;
  return node.children.some(hasInstanceExpansion);
}

export function evaluateModuleInputs(
  block: Block,
  child: ModuleNode,
  parentScope: Readonly<Record<string, TerraformValue>>,
): Map<string, TerraformValue> {
  const ignored = new Set(['source', 'version', 'providers', 'count', 'for_each', 'depends_on']);
  const inputs = new Map<string, TerraformValue>();
  const declared = new Set(configurationItems(child).flatMap((item) =>
    item.kind === 'block' && item.type === 'variable' && item.labels[0] ? [item.labels[0]] : []));
  for (const item of block.body.items) {
    if (item.kind !== 'attribute' || ignored.has(item.name)) continue;
    if (inputs.has(item.name)) throw new Error(`Module input ${JSON.stringify(item.name)} is specified more than once.`);
    if (!declared.has(item.name)) throw new Error(`Module ${JSON.stringify(child.address)} does not declare input ${JSON.stringify(item.name)}.`);
    inputs.set(item.name, evaluateExpression(item.value, { scope: parentScope }));
  }
  return inputs;
}

export function orderModulesByInput(
  children: readonly ModuleNode[],
  parentLocals: ReadonlyMap<string, Expression>,
  parentItems: readonly BodyItem[] = [],
  options: {
    readonly additionalBlocksForChild?: (child: ModuleNode) => readonly Block[];
    readonly providerBlockForResource?: (block: Block) => Block | undefined;
    readonly independentOutputs?: ReadonlyMap<string, ReadonlySet<string>>;
  } = {},
): ModuleNode[] {
  const byName = new Map(children.map((child) => [child.name, child]));
  const resourceBlocks = new Map<string, Block>();
  for (const item of parentItems) {
    if (item.kind !== 'block' || !item.labels[0] || !item.labels[1]) continue;
    if (item.type === 'resource') resourceBlocks.set(`${item.labels[0]}.${item.labels[1]}`, item);
    if (item.type === 'data') resourceBlocks.set(`data.${item.labels[0]}.${item.labels[1]}`, item);
  }
  const dependencies = new Map<string, Set<string>>();
  for (const child of children) {
    const callBlock = child.callBlock;
    const found = new Set<string>();
    const seenLocals = new Set<string>();
    const seenResources = new Set<string>();
    const collectExpression = (expression: Expression): void => {
      for (const reference of referencesInExpression(expression)) {
        if (reference.root === 'module') {
          const dependency = firstAttribute(reference);
          const output = reference.steps[1]?.kind === 'attribute' ? reference.steps[1].name : undefined;
          if (dependency && output && options.independentOutputs?.get(dependency)?.has(output)) continue;
          if (dependency && byName.has(dependency)) found.add(dependency);
        } else if (reference.root === 'local') {
          const name = firstAttribute(reference);
          if (!name || seenLocals.has(name)) continue;
          seenLocals.add(name);
          const local = parentLocals.get(name);
          if (local) collectExpression(local);
        } else {
          const first = firstAttribute(reference);
          if (!first) continue;
          const second = reference.steps[1]?.kind === 'attribute' ? reference.steps[1].name : undefined;
          const address = reference.root === 'data' || reference.root === 'resource'
            ? second ? `${reference.root === 'data' ? 'data.' : ''}${first}.${second}` : undefined
            : `${reference.root}.${first}`;
          const resource = address ? resourceBlocks.get(address) : undefined;
          if (!address || !resource || seenResources.has(address)) continue;
          seenResources.add(address);
          collectBlock(resource);
          const provider = options.providerBlockForResource?.(resource);
          if (provider) collectBlock(provider);
        }
      }
    };
    const collectBlock = (block: Block): void => {
      const collectItems = (items: readonly BodyItem[], root = false): void => {
        for (const item of items) {
          if (item.kind === 'attribute') {
            if (root && ['resource', 'data'].includes(block.type) && item.name === 'provider') continue;
            collectExpression(item.value);
          } else collectItems(item.body.items);
        }
      };
      collectItems(block.body.items, true);
    };
    for (const item of callBlock?.body.items ?? []) {
      if (item.kind !== 'attribute' || ['source', 'version', 'providers'].includes(item.name)) continue;
      if (item.name === 'depends_on') {
        for (const reference of referencesInExpression(item.value)) {
          if (reference.root !== 'module') continue;
          const dependency = firstAttribute(reference);
          if (dependency && !byName.has(dependency)) {
            throw new Error(`Module ${JSON.stringify(child.name)} depends on undeclared module ${JSON.stringify(dependency)}.`);
          }
        }
      }
      collectExpression(item.value);
    }
    for (const block of options.additionalBlocksForChild?.(child) ?? []) collectBlock(block);
    dependencies.set(child.name, found);
  }

  const pending = new Set(children.map((child) => child.name));
  const ordered: ModuleNode[] = [];
  while (pending.size > 0) {
    const ready = [...pending].filter((name) => [...(dependencies.get(name) ?? [])].every((dependency) => !pending.has(dependency)));
    if (ready.length === 0) throw new Error(`Module input dependency cycle includes ${JSON.stringify([...pending][0])}.`);
    for (const name of ready) {
      pending.delete(name);
      ordered.push(byName.get(name)!);
    }
  }
  return ordered;
}

export function configurationItems(node: ModuleNode): BodyItem[] {
  return node.configuration.files.flatMap((file) => file.parseResult?.body.items ?? []);
}

function withModuleValues(
  scope: Readonly<Record<string, TerraformValue>>,
  modules: ReadonlyMap<string, TerraformValue>,
): Record<string, TerraformValue> {
  return { ...scope, module: objectValue(modules) };
}

export function makeModuleScope(
  rootDirectory: string,
  moduleDirectory: string,
  workspace: string,
  variables: ReadonlyMap<string, TerraformValue>,
  locals: ReadonlyMap<string, TerraformValue>,
  modules: ReadonlyMap<string, TerraformValue>,
  rootModuleDirectory: string = rootDirectory,
): Record<string, TerraformValue> {
  return {
    var: objectValue(variables),
    local: objectValue(locals),
    module: objectValue(modules),
    terraform: objectValue(new Map([['workspace', stringValue(workspace)]])),
    path: objectValue(new Map([
      ['module', stringValue(terraformModulePath(rootDirectory, moduleDirectory))],
      ['root', stringValue(terraformModulePath(rootDirectory, rootModuleDirectory))],
      ['cwd', stringValue(terraformLaunchDirectory())],
    ])),
  };
}

export function referencesInExpression(expression: Expression): TraversalExpression[] {
  return collectReferences(expression);
}

export function firstAttribute(reference: TraversalExpression): string | undefined {
  const step = reference.steps[0];
  return step?.kind === 'attribute' ? step.name : undefined;
}
