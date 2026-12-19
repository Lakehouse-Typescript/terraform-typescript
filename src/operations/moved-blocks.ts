import type { Attribute, Block, Expression, TraversalStep } from '../hcl/ast.js';
import type { ConfigurationLoadResult } from '../config/loader.js';
import type { ModuleNode } from '../modules/installer.js';
import { formatTerraformModuleAddress, isTerraformModuleAddress, parseTerraformModuleAddress } from '../modules/address.js';
import { integerFromNumber, parseTerraformNumber } from '../runtime/number.js';
import { isInstanceMove, moveStateAddress, stateAddressDetails, stateMoveSourceExists, stateMoveSourceMatches } from '../state/move.js';
import { moveStateModuleAddress, relocateModuleAddress } from '../state/module-move.js';
import { parseStateFile, stateInstances, type StateFileV4 } from '../state/statefile.js';
import { PlanningError, type ProviderStateMigration } from './planning.js';
import { parseTargetAddress, targetContainsAddress, validateTargetedMoves, type TargetAddress } from './targeting.js';

export interface MovedAddress {
  readonly from: string;
  readonly to: string;
}

export interface ApplyMovedBlocksResult {
  readonly state: StateFileV4;
  readonly source?: string;
  readonly addresses: readonly MovedAddress[];
  readonly providerMigrations?: readonly ProviderStateMigration[];
}

export function declaredResourceMoves(configuration: ConfigurationLoadResult, moduleAddress?: string): readonly TargetAddress[] {
  const moves: TargetAddress[] = [];
  for (const file of configuration.files) for (const item of file.parseResult?.body.items ?? []) {
    if (item.kind !== 'block' || item.type !== 'moved') continue;
    for (const name of ['from', 'to']) {
      const address = movedAddress(requiredAttribute(item, name).value);
      if (isTerraformModuleAddress(address)) continue;
      moves.push(parseTargetAddress(moduleAddress ? `${moduleAddress}.${address}` : address));
    }
  }
  return moves;
}

export function applyImpliedCountMoves(
  configuration: ConfigurationLoadResult,
  state: StateFileV4,
  originalState: StateFileV4 = state,
  moduleAddress?: string,
  inheritedMoves: readonly TargetAddress[] = [],
): ApplyMovedBlocksResult {
  const declarations = [...inheritedMoves, ...declaredResourceMoves(configuration, moduleAddress)];
  const blocks = configuration.files.flatMap((file) => (file.parseResult?.body.items ?? [])
    .filter((item): item is Block => item.kind === 'block' && (item.type === 'resource' || item.type === 'data')));
  const existing = new Set(stateInstances(state).map((entry) => entry.address));
  let current = state;
  let source: string | undefined;
  const addresses: MovedAddress[] = [];
  for (const resource of originalState.resources) {
    if (resource.module !== moduleAddress || !['managed', 'data'].includes(resource.mode)) continue;
    const block = blocks.find((candidate) => candidate.type === (resource.mode === 'data' ? 'data' : 'resource')
      && candidate.labels[0] === resource.type && candidate.labels[1] === resource.name);
    if (!block) continue;
    const count = block.body.items.some((item) => item.kind === 'attribute' && item.name === 'count');
    const forEach = block.body.items.some((item) => item.kind === 'attribute' && item.name === 'for_each');
    if (forEach) continue;
    const base = `${moduleAddress ? `${moduleAddress}.` : ''}${resource.mode === 'data' ? 'data.' : ''}${resource.type}.${resource.name}`;
    if (declarations.some((declaration) => {
      const { key: _key, ...wholeResource } = declaration;
      return targetContainsAddress(wholeResource, base);
    })) continue;
    const from = count ? base : `${base}[0]`;
    const to = count ? `${base}[0]` : base;
    if (!existing.has(from) || existing.has(to)) continue;
    if (count && [...existing].some((address) => address.startsWith(`${base}[`))) continue;
    const moved = moveStateAddress(current, from, to, { allowMixedInstanceModes: true });
    const parsed = parseStateFile(moved.source);
    if (!parsed.state || parsed.diagnostics.length) throw new PlanningError('Implied count move produced invalid state.', block);
    current = parsed.state;
    source = moved.source;
    addresses.push(...moved.moves);
    for (const move of moved.moves) {
      existing.delete(move.from);
      existing.add(move.to);
    }
  }
  return { state: current, ...(source ? { source } : {}), addresses };
}

export function validateMovedBlocks(configuration: ConfigurationLoadResult, validateSources = true): void {
  const blocks = configuration.files.flatMap((file) =>
    (file.parseResult?.body.items ?? []).filter((item): item is Block => item.kind === 'block' && item.type === 'moved'));
  const moduleMoves: MovedAddress[] = [];
  const resourceMoves: MovedAddress[] = [];
  for (const block of blocks) {
    validateMovedBlock(block);
    const from = movedAddress(requiredAttribute(block, 'from').value);
    const to = movedAddress(requiredAttribute(block, 'to').value);
    const source = parseTargetAddress(from);
    const destination = parseTargetAddress(to);
    const fromModule = isTerraformModuleAddress(from);
    const toModule = isTerraformModuleAddress(to);
    if (fromModule !== toModule) {
      throw new PlanningError('Moved blocks must match two module addresses or two resource addresses.', block);
    }
    const localSource = source.modules.length === (fromModule ? 1 : 0);
    if (validateSources && localSource) {
      const declaration = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
        .find((item): item is Block => item.kind === 'block' && (fromModule
          ? item.type === 'module' && item.labels[0] === source.modules[0]?.name
          : item.type === (source.mode === 'data' ? 'data' : 'resource')
            && item.labels[0] === source.type && item.labels[1] === source.name));
      const sourceKey = fromModule ? source.modules.at(-1)?.key : source.key;
      const destinationKey = toModule ? destination.modules.at(-1)?.key : destination.key;
      const repeated = declaration?.body.items.some((item) => item.kind === 'attribute' && ['count', 'for_each'].includes(item.name));
      if (declaration && (!sourceKey && !destinationKey || !sourceKey && !repeated)) {
        throw new PlanningError(`Moved object ${JSON.stringify(from)} is still declared in the configuration.`, block);
      }
    }
    if (fromModule) moduleMoves.push({ from, to });
    else resourceMoves.push({ from, to });
  }
  compactMovedAddresses(moduleMoves);
  compactMovedAddresses(resourceMoves);
}

export function validateTargetedStateMoves(
  state: StateFileV4,
  targets: readonly TargetAddress[],
  declarations: readonly MovedAddress[],
): void {
  if (!targets.length || !declarations.length) return;
  const instances = stateInstances(state);
  const moves: MovedAddress[] = [];
  for (const declaration of declarations) {
    const from = parseTargetAddress(declaration.from);
    const to = parseTargetAddress(declaration.to);
    for (const instance of instances) {
      if (!stateMoveSourceMatches(declaration.from, declaration.to, instance.address)) continue;
      const suffix = !from.key && !to.key ? instance.address.slice(declaration.from.length) : '';
      moves.push({ from: instance.address, to: `${declaration.to}${suffix}` });
    }
  }
  validateTargetedMoves(targets, moves);
}

export function validateTargetedModuleMoves(root: ModuleNode, state: StateFileV4, targets: readonly TargetAddress[]): void {
  if (!targets.length) return;
  const modules = new Map<string, ModuleNode>();
  for (const resource of state.resources) {
    if (!resource.module) continue;
    const address = parseTargetAddress(resource.module);
    let node = root;
    const segments: string[] = [];
    for (const step of address.modules) {
      const child = node.children.find((candidate) => candidate.name === step.name);
      if (!child) break;
      segments.push(`module.${step.name}${step.key ? `[${JSON.stringify(step.key.value)}]` : ''}`);
      modules.set(segments.join('.'), child);
      node = child;
    }
  }
  const moves: MovedAddress[] = [];
  for (const [address, node] of modules) {
    moves.push(...collectModuleStateMigrations(node.configuration, address));
  }
  validateTargetedStateMoves(state, targets, moves);
}

export function applyMovedBlocks(
  configuration: ConfigurationLoadResult,
  initialState: StateFileV4,
  moduleAddress?: string,
): ApplyMovedBlocksResult {
  const blocks = configuration.files.flatMap((file) =>
    (file.parseResult?.body.items ?? []).filter((item): item is Block => item.kind === 'block' && item.type === 'moved'));
  if (blocks.length === 0) return { state: initialState, addresses: [] };
  validateMovedBlocks(configuration, !moduleAddress);

  const moduleMoves = applyModuleMovedBlocks(configuration, initialState, moduleAddress);
  const absolute = (address: string): string => moduleAddress ? `${moduleAddress}.${address}` : address;
  const resourceBlocks = blocks.filter((block) =>
    !isTerraformModuleAddress(movedAddress(requiredAttribute(block, 'from').value)));
  if (!resourceBlocks.length) return moduleMoves;
  const moduleBlocks = blocks.filter((block) => !resourceBlocks.includes(block)).map((block) => ({
    from: absolute(movedAddress(requiredAttribute(block, 'from').value)),
    to: absolute(movedAddress(requiredAttribute(block, 'to').value)),
  }));
  const relocated = (address: string): string => {
    const module = stateAddressDetails(address).module;
    if (!module) return address;
    let next = module;
    for (let pass = 0; pass < moduleBlocks.length; pass++) {
      let changed = false;
      for (const move of moduleBlocks) {
        const target = relocateModuleAddress(next, move.from, move.to, true);
        if (target && target !== next) {
          next = target;
          changed = true;
        }
      }
      if (!changed) break;
    }
    return next + address.slice(module.length);
  };
  const movedBlocks = resourceBlocks.map((block) => {
    const from = absolute(movedAddress(requiredAttribute(block, 'from').value));
    const to = absolute(movedAddress(requiredAttribute(block, 'to').value));
    const fromModule = stateAddressDetails(from).module;
    const toModule = stateAddressDetails(to).module;
    if (fromModule && toModule && moduleBlocks.some((move) =>
      relocateModuleAddress(fromModule, move.from, move.to, true)
      && relocateModuleAddress(toModule, move.to, move.from, true)
      && !relocateModuleAddress(toModule, move.from, move.to, true))) {
      throw new PlanningError('Moved blocks contain a cycle between a module and a resource.', block);
    }
    return { block, from: relocated(from), to: relocated(to) };
  });
  const requiresProviderMigration = movedBlocks.some(({ from, to }) => {
    const source = stateAddressDetails(from);
    const destination = stateAddressDetails(to);
    return source.mode === 'managed' && destination.mode === 'managed' && source.type !== destination.type;
  });
  if (requiresProviderMigration) {
    const compacted = compactMovedAddresses(movedBlocks);
    const blockBySource = new Map(movedBlocks.map(({ block, from }) => [from, block]));
    return {
      ...moduleMoves,
      providerMigrations: compacted.map((move) => ({ ...move, block: blockBySource.get(move.from)! })),
    };
  }

  let state = moduleMoves.state;
  let source = moduleMoves.source;
  const movedAddresses: MovedAddress[] = [...moduleMoves.addresses];
  for (let pass = 0; pass <= resourceBlocks.length; pass += 1) {
    let movedInPass = false;
    for (const { block, from, to } of movedBlocks) {
      if (!stateMoveSourceExists(state, from, to)) continue;
      const result = moveStateAddress(state, from, to, {
        allowProviderRebinding: true,
        allowMixedInstanceModes: isInstanceMove(from, to),
        sourceInstanceOnly: isInstanceMove(from, to),
      });
      const parsed = parseStateFile(result.source);
      if (parsed.diagnostics.length > 0 || !parsed.state) {
        throw new PlanningError(`Moved state for ${JSON.stringify(from)} is invalid: ${parsed.diagnostics.map((item) => item.summary).join('; ')}`, block);
      }
      state = parsed.state;
      source = result.source;
      movedAddresses.push(...result.moves);
      movedInPass = true;
    }
    if (!movedInPass) return { state, ...(source ? { source } : {}), addresses: compactMovedAddresses(movedAddresses) };
    if (pass === resourceBlocks.length) throw new PlanningError('Moved blocks contain a cycle.', resourceBlocks[0]);
  }
  return { state, ...(source ? { source } : {}), addresses: compactMovedAddresses(movedAddresses) };
}

export function applyModuleMovedBlocks(
  configuration: ConfigurationLoadResult,
  initialState: StateFileV4,
  moduleAddress?: string,
): ApplyMovedBlocksResult {
  const blocks = configuration.files.flatMap((file) =>
    (file.parseResult?.body.items ?? []).filter((item): item is Block => item.kind === 'block' && item.type === 'moved'));
  const moves: Array<{ readonly block: Block; readonly from: string; readonly to: string }> = [];
  for (const block of blocks) {
    validateMovedBlock(block);
    const from = movedAddress(requiredAttribute(block, 'from').value);
    const to = movedAddress(requiredAttribute(block, 'to').value);
    const fromModule = isTerraformModuleAddress(from);
    const toModule = isTerraformModuleAddress(to);
    if (fromModule !== toModule) throw new PlanningError('Moved blocks must match two module addresses or two resource addresses.', block);
    if (!fromModule) continue;
    if (!parseTerraformModuleAddress(from) || !parseTerraformModuleAddress(to)) {
      throw new PlanningError('Moved block module addresses are invalid.', block);
    }
    moves.push({
      block,
      from: moduleAddress ? moduleAddress + '.' + from : from,
      to: moduleAddress ? moduleAddress + '.' + to : to,
    });
  }
  if (!moves.length) return { state: initialState, addresses: [] };
  compactMovedAddresses(moves);
  let state = initialState;
  let source: string | undefined;
  const addresses: MovedAddress[] = [];
  for (let pass = 0; pass <= moves.length; pass++) {
    let moved = false;
    for (const move of moves) {
      const result = moveStateModuleAddress(state, move.from, move.to, true);
      if (!result) continue;
      const parsed = parseStateFile(result.source);
      if (parsed.diagnostics.length || !parsed.state) {
        throw new PlanningError('Moved module state is invalid.', move.block);
      }
      state = parsed.state;
      source = result.source;
      addresses.push(...result.moves);
      moved = true;
    }
    if (!moved) return { state, ...(source ? { source } : {}), addresses: compactMovedAddresses(addresses) };
    if (pass === moves.length) throw new PlanningError('Moved blocks contain a cycle.', moves[0]?.block);
  }
  return { state, ...(source ? { source } : {}), addresses: compactMovedAddresses(addresses) };
}

export function collectModuleStateMigrations(
  configuration: ConfigurationLoadResult,
  moduleAddress: string,
): readonly ProviderStateMigration[] {
  const blocks = configuration.files.flatMap((file) =>
    (file.parseResult?.body.items ?? []).filter((item): item is Block => item.kind === 'block' && item.type === 'moved'));
  for (const block of blocks) validateMovedBlock(block);
  const moduleBlocks = blocks.flatMap((block) => {
    const from = movedAddress(requiredAttribute(block, 'from').value);
    const to = movedAddress(requiredAttribute(block, 'to').value);
    if (isTerraformModuleAddress(from) && isTerraformModuleAddress(to)) return [];
    stateAddressDetails(from);
    stateAddressDetails(to);
    return [{ block, from: `${moduleAddress}.${from}`, to: `${moduleAddress}.${to}` }];
  });
  const compacted = compactMovedAddresses(moduleBlocks);
  const blockBySource = new Map(moduleBlocks.map(({ block, from }) => [from, block]));
  return compacted.map((move) => ({ ...move, block: blockBySource.get(move.from)! }));
}

export function compactMovedAddresses(addresses: readonly {
  readonly from: string;
  readonly to: string;
}[]): MovedAddress[] {
  const bySource = new Map<string, string>();
  const fromByDestination = new Map<string, string>();
  for (const address of addresses) {
    if (bySource.get(address.from) === address.to) continue;
    if (bySource.has(address.from)) throw new PlanningError(`Moved block source ${JSON.stringify(address.from)} is specified more than once.`);
    if (fromByDestination.has(address.to)) throw new PlanningError(`Moved block destination ${JSON.stringify(address.to)} is specified more than once.`);
    bySource.set(address.from, address.to);
    fromByDestination.set(address.to, address.from);
  }
  for (const source of bySource.keys()) {
    let current = source;
    const visited = new Set<string>();
    while (bySource.has(current)) {
      if (visited.has(current)) throw new PlanningError('Moved blocks contain a cycle.');
      visited.add(current);
      current = bySource.get(current)!;
    }
  }
  const intermediateAddresses = new Set(bySource.values());
  return [...bySource]
    .filter(([from]) => !intermediateAddresses.has(from))
    .map(([from, initialTo]) => {
      let to = initialTo;
      const visited = new Set([from]);
      while (bySource.has(to) && !visited.has(to)) {
        visited.add(to);
        to = bySource.get(to)!;
      }
      return { from, to };
    });
}

function validateMovedBlock(block: Block): void {
  const supported = new Set(['from', 'to']);
  const seen = new Set<string>();
  for (const item of block.body.items) {
    if (item.kind === 'block') throw new PlanningError(`Nested ${JSON.stringify(item.type)} blocks are not supported in moved blocks.`, item);
    if (!supported.has(item.name)) throw new PlanningError(`Unsupported moved block argument ${JSON.stringify(item.name)}.`, item);
    if (seen.has(item.name)) throw new PlanningError(`Moved block argument ${JSON.stringify(item.name)} is specified more than once.`, item);
    seen.add(item.name);
  }
}

function optionalAttribute(block: Block, name: string): Attribute | undefined {
  const matches = block.body.items.filter((item): item is Attribute => item.kind === 'attribute' && item.name === name);
  if (matches.length > 1) throw new PlanningError(`Moved block argument ${JSON.stringify(name)} is specified more than once.`, matches[1]);
  return matches[0];
}

function requiredAttribute(block: Block, name: string): Attribute {
  const attribute = optionalAttribute(block, name);
  if (!attribute) throw new PlanningError(`Moved block requires the ${JSON.stringify(name)} argument.`, block);
  return attribute;
}

function resourceAddress(expression: Expression): string {
  if (expression.kind === 'group') return resourceAddress(expression.expression);
  if (expression.kind === 'traversal') return appendSteps(expression.root, expression.steps, expression);
  if (expression.kind === 'access') return appendSteps(resourceAddress(expression.expression), expression.steps, expression);
  throw new PlanningError('Moved block addresses must be static resource addresses.', expression);
}

function movedAddress(expression: Expression): string {
  const address = resourceAddress(expression);
  let target: TargetAddress;
  try {
    target = parseTargetAddress(address);
  } catch {
    throw new PlanningError('Moved block addresses must identify a static module or resource address.', expression);
  }
  if (target.mode === 'ephemeral') throw new PlanningError('Ephemeral resources cannot be moved.', expression);
  const module = formatTerraformModuleAddress(target.modules);
  if (target.mode === 'module') return module;
  const base = `${target.mode === 'data' ? 'data.' : ''}${target.type}.${target.name}`;
  const key = target.key;
  const instance = !key ? base : key.kind === 'number' ? `${base}[${key.value}]` : `${base}[${JSON.stringify(key.value)}]`;
  return module ? `${module}.${instance}` : instance;
}

function appendSteps(address: string, steps: readonly TraversalStep[], expression: Expression): string {
  let result = address;
  for (const step of steps) {
    if (step.kind === 'attribute') {
      result += `.${step.name}`;
      continue;
    }
    if (step.kind === 'splat') throw new PlanningError('Splat expressions are not valid moved block addresses.', expression);
    const value = literalIndex(step.expression);
    if (value.kind === 'string') result += `[${JSON.stringify(value.value)}]`;
    else result += `[${value.value}]`;
  }
  return result;
}

function literalIndex(expression: Expression): { readonly kind: 'string'; readonly value: string } | { readonly kind: 'number'; readonly value: bigint } {
  if (expression.kind !== 'literal') throw new PlanningError('Moved block address indexes must be literal strings or whole numbers.', expression);
  if (expression.literalType === 'string') return { kind: 'string', value: expression.value as string };
  if (expression.literalType === 'number') {
    let value: bigint;
    try {
      value = integerFromNumber(parseTerraformNumber(String(expression.value)));
    } catch {
      throw new PlanningError('Moved block numeric indexes must be whole numbers.', expression);
    }
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new PlanningError('Moved block numeric indexes are outside the supported range.', expression);
    }
    return { kind: 'number', value };
  }
  throw new PlanningError('Moved block address indexes must be literal strings or whole numbers.', expression);
}

