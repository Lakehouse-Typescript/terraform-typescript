import type { Attribute, Block, Expression, TraversalStep } from '../hcl/ast.js';
import type { ConfigurationLoadResult } from '../config/loader.js';
import { integerFromNumber, parseTerraformNumber } from '../runtime/number.js';
import { forgetStateAddresses } from '../state/forget.js';
import { parseStateFile, stateInstances, type StateFileV4 } from '../state/statefile.js';
import { PlanningError, type ExecutionPlan, type RemovedProvisionerPlan } from './planning.js';

interface AddressSegment {
  readonly name: string;
  readonly index?: string | number;
}

interface RemovedTarget {
  readonly block: Block;
  readonly address: string;
  readonly segments: readonly AddressSegment[];
  readonly kind: 'module' | 'managed' | 'data';
  readonly moduleAddress?: string;
  readonly destroy: boolean;
  readonly provisioners: readonly Block[];
  readonly connection?: Block;
}

export interface PreparedRemovedBlocks {
  readonly state: StateFileV4;
  readonly source?: string;
  readonly forgottenAddresses: readonly string[];
  readonly forgottenChanges: ExecutionPlan['changes'];
  readonly destroyAddresses: readonly string[];
  readonly targetsByAddress: ReadonlyMap<string, RemovedTarget>;
  readonly targets: readonly RemovedTarget[];
  readonly provisioners: readonly RemovedTarget[];
}

export function prepareRemovedBlocks(
  configuration: ConfigurationLoadResult,
  initialState: StateFileV4,
  destroyMode: boolean,
  moduleAddress?: string,
  includeAddress?: (address: string) => boolean,
): PreparedRemovedBlocks {
  const blocks = destroyMode ? [] : configuration.files.flatMap((file) =>
    (file.parseResult?.body.items ?? []).filter((item): item is Block => item.kind === 'block' && item.type === 'removed'));
  return prepareRemovedBlockDefinitions(blocks, initialState, moduleAddress, includeAddress);
}

export function prepareRemovedBlockDefinitions(
  blocks: readonly Block[],
  initialState: StateFileV4,
  moduleAddress?: string,
  includeAddress?: (address: string) => boolean,
): PreparedRemovedBlocks {
  if (blocks.length === 0) {
    return {
      state: initialState,
      forgottenAddresses: [],
      forgottenChanges: [],
      destroyAddresses: [],
      targetsByAddress: new Map(),
      targets: [],
      provisioners: [],
    };
  }

  const targets = blocks.map((block) => parseRemovedTarget(block, moduleAddress));
  const claimedByAddress = new Map<string, RemovedTarget>();
  const forgottenAddresses = new Set<string>();
  const destroyAddresses = new Set<string>();
  const forgetChanges: ExecutionPlan['changes'][number][] = [];
  const provisionerTargets = new Set<RemovedTarget>();

  for (const target of targets) {
    const matched = stateInstances(initialState).filter((entry) => targetMatches(target, entry.address));
    for (const entry of matched) {
      if (includeAddress && !includeAddress(entry.address)) continue;
      const previous = claimedByAddress.get(entry.address);
      if (previous) {
        throw new PlanningError(
          `State address ${JSON.stringify(entry.address)} is selected by more than one removed block.`,
          target.block,
        );
      }
      claimedByAddress.set(entry.address, target);
      if (target.destroy && entry.resource.mode === 'managed' && target.kind !== 'data') {
        destroyAddresses.add(entry.address);
        if (target.provisioners.length > 0) provisionerTargets.add(target);
      } else {
        forgottenAddresses.add(entry.address);
        forgetChanges.push({
          address: entry.address,
          action: 'forget',
          reason: target.destroy ? 'data source state is removed' : 'removed block sets destroy = false',
        });
      }
    }
  }

  const forgotten = forgetStateAddresses(initialState, [...forgottenAddresses]);
  const parsed = forgotten.addresses.length > 0 ? parseStateFile(forgotten.source) : undefined;
  if (parsed && (parsed.diagnostics.length > 0 || !parsed.state)) {
    throw new PlanningError(`Forgotten state is invalid: ${parsed.diagnostics.map((item) => item.summary).join('; ')}`);
  }

  return {
    state: parsed?.state ?? initialState,
    ...(forgotten.addresses.length > 0 ? { source: forgotten.source } : {}),
    forgottenAddresses: forgotten.addresses,
    forgottenChanges: forgetChanges,
    destroyAddresses: [...destroyAddresses],
    targetsByAddress: claimedByAddress,
    targets,
    provisioners: [...provisionerTargets],
  };
}

export function combineRemovedBlocks(
  blocks: readonly PreparedRemovedBlocks[],
  initialState: StateFileV4,
): PreparedRemovedBlocks {
  const targetsByAddress = new Map<string, RemovedTarget>();
  for (const block of blocks) {
    for (const [address, target] of block.targetsByAddress) {
      if (targetsByAddress.has(address)) {
        throw new PlanningError(`State address ${JSON.stringify(address)} is selected by more than one removed block.`, target.block);
      }
      targetsByAddress.set(address, target);
    }
  }
  const forgottenAddresses = [...new Set(blocks.flatMap((block) => block.forgottenAddresses))];
  const forgotten = forgetStateAddresses(initialState, forgottenAddresses);
  const parsed = forgotten.addresses.length ? parseStateFile(forgotten.source) : undefined;
  if (parsed && (parsed.diagnostics.length || !parsed.state)) {
    throw new PlanningError(`Forgotten state is invalid: ${parsed.diagnostics.map((item) => item.summary).join('; ')}`);
  }
  return {
    state: parsed?.state ?? initialState,
    ...(forgottenAddresses.length ? { source: forgotten.source } : {}),
    forgottenAddresses,
    forgottenChanges: blocks.flatMap((block) => block.forgottenChanges),
    destroyAddresses: [...new Set(blocks.flatMap((block) => block.destroyAddresses))],
    targetsByAddress,
    targets: blocks.flatMap((block) => block.targets),
    provisioners: blocks.flatMap((block) => block.provisioners),
  };
}

export function finishRemovedBlocks(
  plan: ExecutionPlan,
  prepared: PreparedRemovedBlocks,
  originalState: StateFileV4,
): ExecutionPlan {
  for (const target of prepared.targets) {
    const conflictingChange = plan.changes.find((change) => targetMatches(target, change.address)
      && (change.action === 'create' || change.action === 'update' || change.action === 'replace'));
    const dataRead = plan.data_reads?.some((address) => targetMatches(target, address)) ?? false;
    const imported = plan.imported_addresses?.some((address) => targetMatches(target, address)) ?? false;
    if (conflictingChange || dataRead || imported) {
      throw new PlanningError(
        `Removed block target ${JSON.stringify(target.address)} is still configured or imported.`,
        target.block,
      );
    }
  }

  for (const address of prepared.destroyAddresses) {
    const operation = plan.provider_operations?.find((item) => providerOperationAddress(item) === address);
    const builtinDelete = plan.terraform_data_operations?.some((item) =>
      item.action === 'delete' && terraformDataOperationAddress(item) === address);
    if (operation?.action === 'delete' || operation?.refresh_only || builtinDelete) continue;
    if (plan.changes.some((item) => item.address === address && item.action === 'delete')) continue;
    throw new PlanningError(
      `Removed block target ${JSON.stringify(address)} is still configured or cannot be planned for destruction.`,
      prepared.targetsByAddress.get(address)?.block,
    );
  }

  for (const address of prepared.forgottenAddresses) {
    if (plan.imported_addresses?.includes(address)) {
      throw new PlanningError(`Address ${JSON.stringify(address)} cannot be imported and removed in the same plan.`, prepared.targetsByAddress.get(address)?.block);
    }
    const conflictingChange = plan.changes.find((change) => change.address === address
      && change.action !== 'forget' && change.action !== 'delete');
    const hasDataRead = plan.data_reads?.includes(address) ?? false;
    if (conflictingChange || hasDataRead) {
      throw new PlanningError(
        `Removed block target ${JSON.stringify(address)} is still configured. Remove its resource or data block before forgetting it.`,
        prepared.targetsByAddress.get(address)?.block,
      );
    }
  }

  if (prepared.forgottenAddresses.length === 0) {
    if (prepared.destroyAddresses.length === 0) return plan;
    const provisioners = buildRemovedProvisionerPlans(plan, prepared);
    return {
      ...plan,
      changes: plan.changes.map((change) => prepared.destroyAddresses.includes(change.address)
        ? { ...change, reason: 'removed block' }
        : change),
      ...(provisioners.length > 0 ? { removed_provisioners: provisioners } : {}),
    };
  }

  const changes = new Map(plan.changes.map((change) => [change.address, change]));
  for (const change of prepared.forgottenChanges) changes.set(change.address, change);
  for (const address of prepared.destroyAddresses) {
    const change = changes.get(address);
    if (change?.action === 'delete') changes.set(address, { ...change, reason: 'removed block' });
  }
  const provisioners = buildRemovedProvisionerPlans(plan, prepared);

  let forgottenSource = prepared.source!;
  const migratedState = plan.imported_state ?? plan.moved_state;
  if (migratedState) {
    const imported = parseStateFile(migratedState, plan.state_file);
    if (imported.diagnostics.length > 0 || !imported.state) {
      throw new PlanningError(`Imported state cannot be combined with removed blocks: ${imported.diagnostics.map((item) => item.summary).join('; ')}`);
    }
    forgottenSource = forgetStateAddresses(imported.state, prepared.forgottenAddresses).source;
  }

  return {
    ...plan,
    prior_serial: originalState.serial.toString(),
    prior_lineage: originalState.lineage,
    changes: [...changes.values()].sort((left, right) => left.address.localeCompare(right.address)),
    changed: plan.changed || prepared.forgottenChanges.length > 0,
    forgotten_state: forgottenSource,
    forgotten_addresses: [...prepared.forgottenAddresses].sort(),
    ...(provisioners.length > 0 ? { removed_provisioners: provisioners } : {}),
  };
}

export function buildRemovedProvisionerPlans(
  plan: ExecutionPlan,
  prepared: PreparedRemovedBlocks,
): RemovedProvisionerPlan[] {
  if (prepared.provisioners.length === 0) return [];
  const operations: RemovedProvisionerPlan[] = [];
  for (const [address, target] of prepared.targetsByAddress) {
    if (!prepared.destroyAddresses.includes(address) || target.provisioners.length === 0) continue;
    // Terraform runs removed-block provisioners declared in the root module.
    if (target.moduleAddress) continue;
    const scope = plan.provider_outputs?.scope ?? plan.execution_scope;
    if (!scope) throw new PlanningError('Removed block provisioners require a saved expression scope.', target.block);
    operations.push({
      address,
      provisioners: target.provisioners,
      ...(target.connection ? { connection: target.connection } : {}),
      scope,
    });
  }
  return operations.sort((left, right) => left.address.localeCompare(right.address));
}

function parseRemovedTarget(block: Block, moduleAddress?: string): RemovedTarget {
  let from: Attribute | undefined;
  let destroy = true;
  let lifecycleSeen = false;
  let destroySeen = false;
  let connection: Block | undefined;
  const provisioners: Block[] = [];

  for (const item of block.body.items) {
    if (item.kind === 'attribute') {
      if (item.name !== 'from') throw new PlanningError(`Unsupported removed block argument ${JSON.stringify(item.name)}.`, item);
      if (from) throw new PlanningError('Removed block argument "from" is specified more than once.', item);
      from = item;
      continue;
    }
    if (item.type === 'lifecycle') {
      if (lifecycleSeen) throw new PlanningError('Removed block can contain only one lifecycle block.', item);
      lifecycleSeen = true;
      for (const nested of item.body.items) {
        if (nested.kind === 'block') throw new PlanningError(`Unsupported block ${JSON.stringify(nested.type)} in removed lifecycle.`, nested);
        if (nested.name !== 'destroy') throw new PlanningError(`Unsupported removed lifecycle argument ${JSON.stringify(nested.name)}.`, nested);
        if (destroySeen) throw new PlanningError('Removed lifecycle argument "destroy" is specified more than once.', nested);
        destroySeen = true;
        if (nested.value.kind !== 'literal' || nested.value.literalType !== 'boolean') {
          throw new PlanningError('Removed lifecycle argument "destroy" must be a literal boolean.', nested);
        }
        destroy = nested.value.value as boolean;
      }
      continue;
    }
    if (item.type === 'connection') {
      if (connection) throw new PlanningError('Removed block can contain only one connection block.', item);
      connection = item;
      continue;
    }
    if (item.type === 'provisioner') {
      validateRemovedProvisioner(item);
      provisioners.push(item);
      continue;
    }
    throw new PlanningError(`Unsupported block ${JSON.stringify(item.type)} in removed block.`, item);
  }

  if (!from) throw new PlanningError('Removed block requires the "from" argument.', block);
  const relativeSegments = expressionAddress(from.value);
  const kind = targetKind(relativeSegments, block);
  const prefix = moduleAddress ? parseStateAddress(moduleAddress) : undefined;
  if (moduleAddress && !prefix) throw new PlanningError('Invalid removed block module address.', block);
  const segments = [...(prefix ?? []), ...relativeSegments];
  if ((connection || provisioners.length > 0) && kind !== 'managed') {
    throw new PlanningError('Connection and provisioner blocks require a removed block that targets a managed resource.', block);
  }
  for (const provisioner of provisioners) {
    if (provisioner.labels[0] !== 'remote-exec') continue;
    const provisionerConnection = provisioner.body.items.some((item) => item.kind === 'block' && item.type === 'connection');
    if (!connection && !provisionerConnection) {
      throw new PlanningError('The remote-exec provisioner requires a connection block.', provisioner);
    }
  }
  return {
    block,
    address: renderAddress(segments),
    segments,
    kind,
    ...(moduleAddress ? { moduleAddress } : {}),
    destroy,
    provisioners,
    ...(connection ? { connection } : {}),
  };
}

function validateRemovedProvisioner(block: Block): void {
  const type = block.labels[0];
  if (block.labels.length !== 1 || (type !== 'local-exec' && type !== 'remote-exec')) {
    throw new PlanningError('Removed blocks support the local-exec and remote-exec provisioner types.', block);
  }
  const supported = type === 'local-exec'
    ? new Set(['command', 'working_dir', 'interpreter', 'environment', 'quiet', 'when', 'on_failure'])
    : new Set(['inline', 'script', 'scripts', 'when', 'on_failure']);
  const seen = new Set<string>();
  let when: Attribute | undefined;
  let executionArgumentCount = 0;
  let connectionCount = 0;
  for (const item of block.body.items) {
    if (item.kind === 'block') {
      if (item.type !== 'connection') throw new PlanningError(`Unsupported block ${JSON.stringify(item.type)} in removed provisioner.`, item);
      connectionCount += 1;
      if (connectionCount > 1) throw new PlanningError('A removed provisioner can contain only one connection block.', item);
      continue;
    }
    if (!supported.has(item.name)) throw new PlanningError(`Unsupported ${type} argument ${JSON.stringify(item.name)}.`, item);
    if (seen.has(item.name)) throw new PlanningError(`Removed provisioner argument ${JSON.stringify(item.name)} is specified more than once.`, item);
    seen.add(item.name);
    if (item.name === 'when') when = item;
    if (['inline', 'script', 'scripts'].includes(item.name)) executionArgumentCount += 1;
  }
  if (!when || when.value.kind !== 'variable' || when.value.name !== 'destroy') {
    throw new PlanningError('Removed block provisioners must set when = destroy.', block);
  }
  if (type === 'local-exec' && !seen.has('command')) {
    throw new PlanningError('The local-exec provisioner in a removed block requires the command argument.', block);
  }
  if (type === 'remote-exec' && executionArgumentCount !== 1) {
    throw new PlanningError('The remote-exec provisioner requires exactly one of inline, script, or scripts.', block);
  }
  const onFailure = block.body.items.find((item): item is Attribute => item.kind === 'attribute' && item.name === 'on_failure');
  if (onFailure && !['continue', 'fail'].includes(keywordValue(onFailure.value) ?? '')) {
    throw new PlanningError('Removed provisioner on_failure must be continue or fail.', onFailure);
  }
}

function keywordValue(expression: Expression): string | undefined {
  if (expression.kind === 'variable') return expression.name;
  if (expression.kind === 'literal' && expression.literalType === 'string') return expression.value as string;
  return undefined;
}

function targetKind(segments: readonly AddressSegment[], block: Block): RemovedTarget['kind'] {
  let index = 0;
  while (segments[index]?.name === 'module') {
    if (segments[index]!.index !== undefined || !segments[index + 1]) {
      throw new PlanningError('Removed module addresses must include a module name.', block);
    }
    index += 2;
  }
  if (index === segments.length) return 'module';
  if (['count', 'each', 'ephemeral', 'local', 'output', 'path', 'provider', 'self', 'terraform', 'var']
    .includes(segments[index]!.name)) {
    throw new PlanningError('Removed block addresses must identify a resource, data source, or module.', block);
  }
  if (segments[index]?.name === 'data') {
    if (segments.length - index !== 3) throw new PlanningError('Removed data source addresses must include a type and name.', block);
    if (segments[index]!.index !== undefined || segments[index + 1]!.index !== undefined) {
      throw new PlanningError('Removed data source indexes must follow the data source name.', block);
    }
    return 'data';
  }
  if (segments.length - index !== 2) {
    throw new PlanningError('Removed resource addresses must include a resource type and name.', block);
  }
  if (segments[index]!.index !== undefined) throw new PlanningError('Removed resource indexes must follow the resource name.', block);
  return 'managed';
}

function expressionAddress(expression: Expression): AddressSegment[] {
  if (expression.kind === 'group') return expressionAddress(expression.expression);
  if (expression.kind === 'traversal') {
    return [{ name: expression.root }, ...stepsToSegments(expression.steps, expression)];
  }
  if (expression.kind === 'access') {
    return [...expressionAddress(expression.expression), ...stepsToSegments(expression.steps, expression)];
  }
  throw new PlanningError('Removed block addresses must be static resource or module addresses.', expression);
}

function stepsToSegments(steps: readonly TraversalStep[], expression: Expression): AddressSegment[] {
  const result: AddressSegment[] = [];
  for (const step of steps) {
    if (step.kind === 'attribute') {
      result.push({ name: step.name });
      continue;
    }
    if (step.kind === 'splat') throw new PlanningError('Splat expressions are not valid removed block addresses.', expression);
    const index = literalIndex(step.expression);
    const previous = result.at(-1);
    if (!previous || previous.index !== undefined) throw new PlanningError('Invalid index in removed block address.', expression);
    result[result.length - 1] = { ...previous, index };
  }
  return result;
}

function literalIndex(expression: Expression): string | number {
  if (expression.kind !== 'literal') throw new PlanningError('Removed block address indexes must be literal strings or whole numbers.', expression);
  if (expression.literalType === 'string') return expression.value as string;
  if (expression.literalType === 'number') {
    try {
      const value = integerFromNumber(parseTerraformNumber(String(expression.value)));
      if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error();
      return Number(value);
    } catch {
      throw new PlanningError('Removed block numeric indexes must be non-negative whole numbers in the supported range.', expression);
    }
  }
  throw new PlanningError('Removed block address indexes must be literal strings or whole numbers.', expression);
}

function targetMatches(target: RemovedTarget, address: string): boolean {
  const actual = parseStateAddress(address);
  if (!actual || target.kind !== 'module' && actual.length !== target.segments.length) return false;
  if (target.kind === 'module' && actual.length < target.segments.length) return false;
  return target.segments.every((segment, index) => {
    const candidate = actual[index];
    if (!candidate || segment.name !== candidate.name) return false;
    return segment.index === undefined || segment.index === candidate.index;
  });
}

function parseStateAddress(address: string): AddressSegment[] | undefined {
  const parts: string[] = [];
  let current = '';
  let bracketDepth = 0;
  let inString = false;
  let escaped = false;
  for (const character of address) {
    if (inString) {
      current += character;
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"' && bracketDepth > 0) inString = true;
    if (character === '[') bracketDepth += 1;
    else if (character === ']') bracketDepth -= 1;
    if (bracketDepth < 0) return undefined;
    if (character === '.' && bracketDepth === 0) {
      if (!current) return undefined;
      parts.push(current);
      current = '';
    } else {
      current += character;
    }
  }
  if (inString || bracketDepth !== 0 || !current) return undefined;
  parts.push(current);
  const segments = parts.map((part) => {
    const bracket = part.indexOf('[');
    if (bracket < 0) return { name: part };
    const name = part.slice(0, bracket);
    const rawIndex = part.slice(bracket + 1, -1);
    if (!name || rawIndex.length === 0) return undefined;
    if (rawIndex.startsWith('"')) {
      try {
        const index: unknown = JSON.parse(rawIndex);
        return typeof index === 'string' ? { name, index } : undefined;
      } catch {
        return undefined;
      }
    }
    if (!/^\d+$/.test(rawIndex)) return undefined;
    const index = Number(rawIndex);
    return Number.isSafeInteger(index) ? { name, index } : undefined;
  });
  return segments.every((segment) => segment !== undefined) ? segments : undefined;
}

function renderAddress(segments: readonly AddressSegment[]): string {
  return segments.map((segment) => `${segment.name}${segment.index === undefined ? '' : `[${JSON.stringify(segment.index)}]`}`).join('.');
}

function providerOperationAddress(operation: NonNullable<ExecutionPlan['provider_operations']>[number]): string {
  const module = operation.module_address ? `${operation.module_address}.` : '';
  const key = operation.instance_key;
  const name = key ? `${operation.resource_name}[${key.kind === 'string' ? JSON.stringify(key.value) : key.value}]` : operation.resource_name;
  return `${module}${operation.type_name}.${name}`;
}

function terraformDataOperationAddress(operation: NonNullable<ExecutionPlan['terraform_data_operations']>[number]): string {
  const module = operation.module_address ? `${operation.module_address}.` : '';
  const key = operation.instance_key;
  const name = key ? `${operation.resource_name}[${key.kind === 'string' ? JSON.stringify(key.value) : key.value}]` : operation.resource_name;
  return `${module}terraform_data.${name}`;
}
