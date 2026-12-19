import type { Block, Expression, TraversalExpression, TraversalStep } from '../hcl/ast.js';
import { referencesInBody, referencesInExpression } from '../hcl/references.js';
import { parseHclExpression } from '../hcl/parser.js';
import type { ModuleNode } from '../modules/installer.js';
import type { InstanceKey } from './planning.js';
import { PlanningError } from './planning-error.js';
import type { StateFileV4 } from '../state/statefile.js';

type TargetMode = 'module' | 'resource' | 'data' | 'ephemeral';

interface ModuleStep {
  readonly name: string;
  readonly key?: InstanceKey;
}

export interface TargetAddress {
  readonly modules: readonly ModuleStep[];
  readonly mode: TargetMode;
  readonly type?: string;
  readonly name?: string;
  readonly key?: InstanceKey;
}

interface TargetPattern {
  readonly modules: readonly (InstanceKey | undefined)[];
  readonly key?: InstanceKey;
}

interface TargetNode {
  readonly path: string;
  readonly local: string;
  readonly block?: Block;
  readonly dependencies: Set<string>;
}

export interface TargetSelection {
  allowsBlock(moduleAddress: string | undefined, mode: TargetMode | 'action' | 'output', type: string, name?: string): boolean;
  allows(moduleAddress: string | undefined, mode: TargetMode | 'action' | 'output', type: string, name?: string, key?: InstanceKey): boolean;
  allowsAddress(address: string): boolean;
  allowsModule(moduleAddress: string): boolean;
  allowsVariable(moduleAddress: string | undefined, name: string): boolean;
}

export function formatTargetAddress(target: TargetAddress): string {
  const key = (value?: InstanceKey): string => value ? `[${value.kind === 'string' ? JSON.stringify(value.value) : value.value}]` : '';
  const parts = target.modules.map((module) => `module.${module.name}${key(module.key)}`);
  if (target.mode !== 'module') {
    parts.push(`${target.mode === 'resource' ? '' : `${target.mode}.`}${target.type}.${target.name}${key(target.key)}`);
  }
  return parts.join('.');
}

function sameKey(left: InstanceKey | undefined, right: InstanceKey | undefined): boolean {
  return left?.kind === right?.kind && left?.value === right?.value;
}

export function targetContainsAddress(target: TargetAddress, address: string): boolean {
  const actual = parseTargetAddress(address);
  if (target.modules.length > actual.modules.length) return false;
  if (!target.modules.every((step, index) => step.name === actual.modules[index]?.name
    && (!step.key || sameKey(step.key, actual.modules[index]?.key)))) return false;
  if (target.mode === 'module') return true;
  return target.modules.length === actual.modules.length && target.mode === actual.mode
    && target.type === actual.type && target.name === actual.name && (!target.key || sameKey(target.key, actual.key));
}

export function validateTargetedMoves(targets: readonly TargetAddress[], moves: readonly { readonly from: string; readonly to: string }[]): void {
  if (!targets.length) return;
  const excluded = new Set<string>();
  for (const move of moves) for (const address of [move.from, move.to]) {
    if (targets.some((target) => targetContainsAddress(target, address))) continue;
    const parsed = parseTargetAddress(address);
    const modules = parsed.modules.map((step) => `module.${step.name}${step.key ? `[${JSON.stringify(step.key.value)}]` : ''}`);
    const resource = `${parsed.mode === 'data' || parsed.mode === 'ephemeral' ? `${parsed.mode}.` : ''}${parsed.type}.${parsed.name}`;
    excluded.add([...modules, resource].join('.'));
  }
  if (excluded.size) throw new PlanningError(`Moved resource instances excluded by targeting. Add these target options or remove targeting:\n${[...excluded].sort().map((address) => `  -target=${JSON.stringify(address)}`).join('\n')}`);
}

export function parseTargetAddress(source: string): TargetAddress {
  const result = parseHclExpression(source, '<target address>');
  const expression = result.expression;
  const invalid = (): never => { throw new PlanningError(`Invalid target address ${JSON.stringify(source)}.`); };
  if (result.diagnostics.length || expression?.kind !== 'traversal') return invalid();
  const parts: TraversalStep[] = [{ kind: 'attribute', name: expression.root }, ...expression.steps];
  let position = 0;
  const attribute = (): string => {
    const part = parts[position++];
    return part?.kind === 'attribute' ? part.name : invalid();
  };
  const key = (): InstanceKey | undefined => {
    const part = parts[position];
    if (part?.kind !== 'index') return undefined;
    position += 1;
    const value = part.expression;
    if (value.kind !== 'literal') return invalid();
    if (value.literalType === 'string' && !String(value.value).includes('${')) return { kind: 'string', value: String(value.value) };
    if (value.literalType === 'number' && /^\d+$/.test(String(value.value))) {
      const index = Number(value.value);
      if (Number.isSafeInteger(index)) return { kind: 'number', value: index };
    }
    return invalid();
  };
  const modules: ModuleStep[] = [];
  while (parts[position]?.kind === 'attribute' && (parts[position] as { name: string }).name === 'module') {
    attribute();
    const name = attribute();
    const instance = key();
    modules.push({ name, ...(instance ? { key: instance } : {}) });
  }
  if (position === parts.length) return modules.length ? { modules, mode: 'module' } : invalid();
  const first = attribute();
  const mode = first === 'data' || first === 'ephemeral' ? first : 'resource';
  const type = mode === 'resource' ? first === 'resource' ? attribute() : first : attribute();
  if (mode === 'resource' && first !== 'resource'
    && ['count', 'each', 'local', 'path', 'self', 'terraform', 'var', 'action'].includes(type)) return invalid();
  const name = attribute();
  const instance = key();
  if (position !== parts.length) return invalid();
  return { modules, mode, type, name, ...(instance ? { key: instance } : {}) };
}

export function createTargetSelection(
  root: ModuleNode,
  targets: readonly TargetAddress[],
  destroy: boolean,
  state?: StateFileV4,
): TargetSelection {
  const nodes = new Map<string, TargetNode>();
  const children = new Map<string, ModuleNode>();
  const id = (path: string, local: string): string => `${path}::${local}`;
  const childPath = (path: string, name: string): string => `${path ? `${path}.` : ''}module.${name}`;
  const blocksFor = (node: ModuleNode): Block[] => node.configuration.files
    .flatMap((file) => file.parseResult?.body.items ?? []).filter((item): item is Block => item.kind === 'block');
  const nodeLocal = (block: Block): string | undefined => {
    const [type, name] = block.labels;
    if (block.type === 'variable' && type) return `var.${type}`;
    if (block.type === 'resource' && type && name) return `resource.${type}.${name}`;
    if ((block.type === 'data' || block.type === 'ephemeral' || block.type === 'action') && type && name) return `${block.type}.${type}.${name}`;
    if ((block.type === 'output' || block.type === 'module') && type) return `${block.type}.${type}`;
    if (block.type === 'provider' && type) {
      const alias = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'alias');
      return `provider.${type}${alias?.kind === 'attribute' && alias.value.kind === 'literal' ? `.${String(alias.value.value)}` : ''}`;
    }
    return undefined;
  };
  const addNodes = (node: ModuleNode, path: string): void => {
    children.set(path, node);
    for (const block of blocksFor(node)) {
      const local = nodeLocal(block);
      if (local) nodes.set(id(path, local), { path, local, block, dependencies: new Set() });
    }
    for (const child of node.children) addNodes(child, childPath(path, child.name));
  };
  addNodes(root, '');

  const stateDependencies = new Map<string, Set<string>>();
  const stateNode = (address: string): string | undefined => {
    let parsed: TargetAddress;
    try { parsed = parseTargetAddress(address); } catch { return undefined; }
    if (parsed.mode !== 'resource' && parsed.mode !== 'data') return undefined;
    const path = parsed.modules.reduce((prefix, step) => childPath(prefix, step.name), '');
    const local = `${parsed.mode}.${parsed.type}.${parsed.name}`;
    const name = id(path, local);
    if (!nodes.has(name)) nodes.set(name, { path, local, dependencies: new Set() });
    return name;
  };
  for (const resource of state?.resources ?? []) {
    if (resource.mode !== 'managed' && resource.mode !== 'data') continue;
    const base = `${resource.module ? `${resource.module}.` : ''}${resource.mode === 'data' ? 'data.' : ''}${resource.type}.${resource.name}`;
    const name = stateNode(base);
    if (!name) continue;
    const dependencies = stateDependencies.get(name) ?? new Set<string>();
    for (const instance of resource.instances) for (const address of instance.dependencies) {
      const dependency = stateNode(address);
      if (dependency && dependency !== name) dependencies.add(dependency);
    }
    stateDependencies.set(name, dependencies);
  }

  const attribute = (steps: readonly TraversalStep[], index: number): string | undefined => {
    const step = steps[index];
    return step?.kind === 'attribute' ? step.name : undefined;
  };
  const localExpressions = new Map<string, ReadonlyMap<string, Expression>>();
  for (const [path, node] of children) {
    const locals = new Map<string, Expression>();
    for (const block of blocksFor(node).filter((item) => item.type === 'locals')) {
      for (const item of block.body.items) if (item.kind === 'attribute') locals.set(item.name, item.value);
    }
    localExpressions.set(path, locals);
  }
  const addReference = (node: TargetNode, reference: TraversalExpression, seen: Set<string>): void => {
    const first = attribute(reference.steps, 0);
    const second = attribute(reference.steps, 1);
    const add = (local: string, path = node.path): void => {
      const dependency = id(path, local);
      if (nodes.has(dependency) && dependency !== id(node.path, node.local)) node.dependencies.add(dependency);
    };
    if (reference.root === 'local' && first) {
      if (seen.has(first)) return;
      seen.add(first);
      const expression = localExpressions.get(node.path)?.get(first);
      if (expression) for (const nested of referencesInExpression(expression)) addReference(node, nested, seen);
    } else if (reference.root === 'module' && first) {
      const path = childPath(node.path, first);
      const outputIndex = reference.steps[1]?.kind === 'index' ? 2 : 1;
      const output = attribute(reference.steps, outputIndex);
      if (output) add(`output.${output}`, path);
      else for (const candidate of nodes.values()) {
        if (!candidate.local.startsWith('var.') && (candidate.path === path || candidate.path.startsWith(`${path}.`))) {
          node.dependencies.add(id(candidate.path, candidate.local));
        }
      }
    } else if (reference.root === 'var' && first) {
      add(`var.${first}`);
    } else if ((reference.root === 'data' || reference.root === 'ephemeral' || reference.root === 'action') && first && second) {
      add(`${reference.root}.${first}.${second}`);
    } else if (first) {
      add(`resource.${reference.root}.${first}`);
      add(`provider.${reference.root}.${first}`);
    }
  };
  for (const node of nodes.values()) {
    if (node.path) {
      const parent = node.path.replace(/(?:\.)?module\.[^.]+$/, '');
      const name = node.path.split('.').at(-1)!;
      node.dependencies.add(id(parent, `module.${name}`));
    }
    if (!node.block) continue;
    for (const reference of referencesInBody(node.block)) addReference(node, reference, new Set());
    if (['resource', 'data', 'ephemeral', 'action'].includes(node.block.type)) {
      const type = node.block.labels[0] ?? '';
      if (type === 'terraform_data' || type === 'terraform_remote_state') continue;
      const explicit = node.block.body.items.find((item) => item.kind === 'attribute' && item.name === 'provider');
      const reference = explicit?.kind === 'attribute' && explicit.value.kind === 'traversal' ? explicit.value : undefined;
      const provider = reference?.root ?? type.split('_')[0]!;
      const alias = reference ? attribute(reference.steps, 0) : undefined;
      let path = node.path;
      while (true) {
        const dependency = id(path, `provider.${provider}${alias ? `.${alias}` : ''}`);
        if (nodes.has(dependency)) { node.dependencies.add(dependency); break; }
        if (!path) break;
        path = path.replace(/(?:\.)?module\.[^.]+$/, '');
      }
    }
  }
  for (const [name, dependencies] of stateDependencies) {
    const node = nodes.get(name);
    if (node && (destroy || !node.block)) for (const dependency of dependencies) node.dependencies.add(dependency);
  }

  const reverse = new Map<string, Set<string>>();
  for (const [name, node] of nodes) for (const dependency of node.dependencies) {
    const dependents = reverse.get(dependency) ?? new Set<string>();
    dependents.add(name);
    reverse.set(dependency, dependents);
  }
  const selected = new Map<string, TargetPattern[]>();
  const modulePatterns: Array<{ readonly path: string; readonly keys: readonly (InstanceKey | undefined)[] }> = [];
  const addModulePattern = (path: string, keys: readonly (InstanceKey | undefined)[]): void => {
    if (path) modulePatterns.push({ path, keys });
  };
  const visit = (name: string, pattern: TargetPattern, broadenDependencies = false): void => {
    const node = nodes.get(name);
    const patterns = selected.get(name) ?? [];
    if (patterns.some((item) => sameKey(item.key, pattern.key) && item.modules.length === pattern.modules.length
      && item.modules.every((key, index) => sameKey(key, pattern.modules[index])))) return;
    patterns.push(pattern);
    selected.set(name, patterns);
    if (!node) return;
    addModulePattern(node.path, pattern.modules);
    const edges = destroy ? reverse.get(name) ?? [] : node.dependencies;
    for (const dependency of edges) {
      const other = nodes.get(dependency);
      if (!other) continue;
      const depth = other.path ? other.path.split('.').length / 2 : 0;
      const currentPath = node.path.split('.').filter(Boolean);
      const otherPath = other.path.split('.').filter(Boolean);
      const shared = otherPath.every((part, index) => part === currentPath[index]);
      const broaden = !destroy && broadenDependencies && other.path === node.path && /::(?:resource|data|ephemeral)\./.test(dependency);
      visit(dependency, { modules: shared && !broaden ? pattern.modules.slice(0, depth) : Array.from({ length: depth }, () => undefined) });
    }
  };
  for (const target of targets) {
    const path = target.modules.reduce((prefix, step) => childPath(prefix, step.name), '');
    const keys = target.modules.map((step) => step.key);
    if (target.mode === 'module') {
      addModulePattern(path, keys);
      for (const [name, node] of nodes) {
        if (node.path !== path && !node.path.startsWith(`${path}.`)) continue;
        if (node.local.startsWith('provider.') || node.local.startsWith('action.') || node.local.startsWith('var.')) continue;
        const depth = node.path.split('.').length / 2;
        visit(name, { modules: [...keys, ...Array.from({ length: depth - keys.length }, () => undefined)] });
      }
    } else {
      const local = `${target.mode}.${target.type}.${target.name}`;
      visit(id(path, local), { modules: keys, ...(target.key ? { key: target.key } : {}) }, true);
      addModulePattern(path, keys);
    }
  }
  if (!destroy) {
    const outputs = [...nodes].filter(([, node]) => node.local.startsWith('output.'))
      .sort(([, left], [, right]) => right.path.length - left.path.length);
    for (const [name, node] of outputs) {
      if (!node.local.startsWith('output.') || selected.has(name)) continue;
      const relevant = [...node.dependencies].filter((dependency) => /::(?:resource|data|ephemeral|output)\./.test(dependency));
      const wholeModules = referencesInBody(node.block!).filter((reference) => reference.root === 'module')
        .flatMap((reference) => {
          const name = attribute(reference.steps, 0);
          const outputIndex = reference.steps[1]?.kind === 'index' ? 2 : 1;
          return name && !attribute(reference.steps, outputIndex) ? [childPath(node.path, name)] : [];
        });
      const selectedModule = (dependency: string): boolean => {
        const path = nodes.get(dependency)?.path;
        return !!path && wholeModules.some((module) => (path === module || path.startsWith(`${module}.`))
          && [...selected.keys()].some((key) => {
            const selectedPath = nodes.get(key)?.path;
            return !!selectedPath && (selectedPath === module || selectedPath.startsWith(`${module}.`));
          }));
      };
      if (relevant.some((dependency) => selected.has(dependency) || selectedModule(dependency))
        && relevant.every((dependency) => selected.has(dependency) || selectedModule(dependency))) {
        const depth = node.path ? node.path.split('.').length / 2 : 0;
        const patterns = relevant.flatMap((dependency) => selected.get(dependency) ?? [])
          .map((pattern) => ({ modules: pattern.modules.slice(0, depth) }));
        selected.set(name, patterns.length ? patterns : [{ modules: Array.from({ length: depth }) }]);
        for (const pattern of selected.get(name)!) addModulePattern(node.path, pattern.modules);
      }
    }
  }
  const runtimePath = (address?: string): { path: string; keys: Array<InstanceKey | undefined> } => {
    if (!address) return { path: '', keys: [] };
    const parsed = parseTargetAddress(address);
    return { path: parsed.modules.reduce((prefix, step) => childPath(prefix, step.name), ''), keys: parsed.modules.map((step) => step.key) };
  };
  const matches = (pattern: TargetPattern, keys: readonly (InstanceKey | undefined)[], key?: InstanceKey): boolean =>
    pattern.modules.every((expected, index) => !expected || expected.kind === keys[index]?.kind && expected.value === keys[index]?.value)
      && (!pattern.key || pattern.key.kind === key?.kind && pattern.key.value === key?.value);
  return {
    allowsVariable(moduleAddress, name) {
      const { path, keys } = runtimePath(moduleAddress);
      return selected.get(id(path, `var.${name}`))?.some((pattern) => matches(pattern, keys)) ?? false;
    },
    allowsBlock(moduleAddress, mode, type, name) {
      const { path, keys } = runtimePath(moduleAddress);
      const local = mode === 'output' ? `output.${type}` : `${mode}.${type}.${name}`;
      return selected.get(id(path, local))?.some((pattern) => matches({ modules: pattern.modules }, keys)) ?? false;
    },
    allows(moduleAddress, mode, type, name, key) {
      const { path, keys } = runtimePath(moduleAddress);
      const local = mode === 'output' ? `output.${type}` : `${mode}.${type}.${name}`;
      return selected.get(id(path, local))?.some((pattern) => matches(pattern, keys, key)) ?? false;
    },
    allowsAddress(address) {
      const parsed = parseTargetAddress(address);
      if (parsed.mode === 'module') return this.allowsModule(address);
      const path = parsed.modules.reduce((prefix, step) => childPath(prefix, step.name), '');
      const local = `${parsed.mode}.${parsed.type}.${parsed.name}`;
      return selected.get(id(path, local))?.some((pattern) => matches(pattern, parsed.modules.map((step) => step.key), parsed.key)) ?? false;
    },
    allowsModule(address) {
      const { path, keys } = runtimePath(address);
      return modulePatterns.some((pattern) => (pattern.path === path || pattern.path.startsWith(`${path}.`))
        && pattern.keys.slice(0, keys.length).every((expected, index) => !expected || !keys[index]
          || expected.kind === keys[index]?.kind && expected.value === keys[index]?.value));
    },
  };
}
