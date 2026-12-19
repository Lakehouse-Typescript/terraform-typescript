import type { Attribute, Block, Expression, TraversalStep } from '../hcl/ast.js';
import type { ConfigurationLoadResult } from '../config/loader.js';
import { integerFromNumber } from '../runtime/number.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { decodeDynamicValue } from '../providers/dynamic-value.js';
import { containsEphemeralValue, dynamicType, toJsonText, type TerraformValue } from '../runtime/value.js';
import { expandBlockInstances, importTerraformDataState, PlanningError, terraformDataAddress, type ExecutionPlan, type ProviderChangeOperation } from './planning.js';
import { importProviderResourceState } from './provider-apply.js';
import { parseStateFile, stateInstances, type StateFileV4 } from '../state/statefile.js';
import type { TargetSelection } from './targeting.js';

export interface PlanImportBlocksOptions {
  readonly configuration: ConfigurationLoadResult;
  readonly moduleScopes?: readonly ModuleImportScope[];
  readonly directory: string;
  readonly state: StateFileV4;
  readonly plan: ExecutionPlan;
  readonly targetSelection?: TargetSelection;
  readonly generatedAddresses?: ReadonlySet<string>;
  readonly rebuild: (state: StateFileV4) => Promise<ExecutionPlan>;
}

export interface ModuleImportScope {
  readonly moduleAddress: string;
  readonly configuration: ConfigurationLoadResult;
  readonly scope: string;
}

export async function planImportBlocks(options: PlanImportBlocksOptions): Promise<ExecutionPlan> {
  const importBlocks = (configuration: ConfigurationLoadResult): Block[] => configuration.files.flatMap((file) =>
    (file.parseResult?.body.items ?? []).filter((item): item is Block => item.kind === 'block' && item.type === 'import'));
  const contexts: Array<{ readonly blocks: Block[]; readonly configuration: ConfigurationLoadResult; readonly scope: string | undefined; readonly moduleAddress?: string }> = [
    { blocks: importBlocks(options.configuration), configuration: options.configuration, scope: options.plan.provider_outputs?.scope },
    ...(options.moduleScopes ?? []).map((module) => ({
      blocks: importBlocks(module.configuration), configuration: module.configuration, scope: module.scope, moduleAddress: module.moduleAddress,
    })),
  ].filter((context) => context.blocks.length > 0);
  if (contexts.length === 0) return options.plan;
  if (!options.plan.provider_outputs) {
    throw new PlanningError('Import blocks require a configured resource target.');
  }

  let importedState = options.state;
  let importedStateSource: string | undefined;
  const importedAddresses = new Map<string, { readonly id: string } | { readonly identity: string }>();

  for (const context of contexts) {
    if (!context.scope) throw new PlanningError('Import block scope is unavailable.');
    const decodedScope = decodeDynamicValue({ msgpack: Buffer.from(context.scope, 'base64') }, dynamicType);
    if (decodedScope.state !== 'known' || decodedScope.type.kind !== 'object') {
      throw new PlanningError('Import block scope is not a known object.');
    }
    const scope = Object.fromEntries(decodedScope.value as ReadonlyMap<string, import('../runtime/value.js').TerraformValue>);
    for (const block of context.blocks) {
      validateImportBlock(block);
      const instances = expandBlockInstances(block, scope);
      for (const instance of instances) {
        const target = requiredAttribute(block, 'to');
        const relativeAddress = resourceAddress(target.value, instance.scope);
        const address = context.moduleAddress ? `${context.moduleAddress}.${relativeAddress}` : relativeAddress;
        if (options.targetSelection && !options.targetSelection.allowsAddress(address)) continue;
        const id = optionalAttribute(block, 'id');
        const identity = optionalAttribute(block, 'identity');
        if (!!id === !!identity) {
          throw new PlanningError('An import block must specify exactly one of id or identity.', block);
        }
        const identifier = id
          ? evaluateImportId(id, instance.scope)
          : { identity: evaluateImportIdentity(identity!, instance.scope) };
        const provider = optionalAttribute(block, 'provider');
        if (provider && !options.generatedAddresses?.has(address)) {
          const resource = findImportResource(context.configuration, relativeAddress);
          const resourceProvider = resource && optionalAttribute(resource, 'provider');
          const importReference = providerReference(provider);
          if (!resourceProvider || !importReference || providerReference(resourceProvider) !== importReference) {
            throw new PlanningError('The import provider must match the explicit provider in the target resource configuration.', provider);
          }
        }

        if (stateInstances(importedState).some((entry) => entry.address === address)) continue;
        const operation = (options.plan.provider_operations ?? []).find((candidate) => providerOperationAddress(candidate) === address);
        const builtin = (options.plan.terraform_data_operations ?? []).find((candidate) => terraformDataAddress(candidate) === address);
        let imported: { readonly source: string; readonly addresses: readonly string[]; readonly importIdentity?: TerraformValue };
        if (builtin) {
          if (typeof identifier !== 'string') throw new PlanningError('terraform_data does not support identity imports.', identity);
          imported = { source: importTerraformDataState(importedState, builtin, identifier), addresses: [address] };
        } else if (operation) {
          imported = await importProviderResourceState(options.directory, operation, identifier, importedState);
        } else {
          throw new PlanningError(`Import target ${JSON.stringify(address)} does not match a configured resource instance.`, target);
        }

        const parsed = parseStateFile(imported.source, options.plan.state_file);
        if (parsed.diagnostics.length > 0 || !parsed.state) {
          throw new PlanningError(`Imported state for ${JSON.stringify(address)} is invalid: ${parsed.diagnostics.map((item) => item.summary).join('; ')}`, block);
        }
        importedStateSource = imported.source;
        importedState = parsed.state;
        const importValue = typeof identifier === 'string' ? { id: identifier }
          : { identity: toJsonText(imported.importIdentity ?? identifier.identity) };
        for (const importedAddress of imported.addresses) importedAddresses.set(importedAddress, importValue);
      }
    }
  }

  if (!importedStateSource || importedAddresses.size === 0) return options.plan;

  const replanned = await options.rebuild(importedState);
  const changes = new Map(replanned.changes.map((change) => [change.address, change]));
  for (const [address, identifier] of importedAddresses) {
    const existing = changes.get(address);
    changes.set(address, {
      ...(existing ?? { address, action: 'no-op' as const }),
      imported: true,
      ...('id' in identifier ? { import_id: identifier.id } : { import_identity: identifier.identity }),
    });
  }

  return {
    ...replanned,
    prior_serial: options.state.serial.toString(),
    prior_lineage: options.state.lineage,
    changes: [...changes.values()].sort((left, right) => left.address.localeCompare(right.address)),
    changed: true,
    imported_state: importedStateSource,
    imported_addresses: [...importedAddresses.keys()].sort(),
  };
}

function findImportResource(configuration: ConfigurationLoadResult, address: string): Block | undefined {
  const match = /^([A-Za-z_][\w-]*)\.([A-Za-z_][\w-]*)(?:\[|$)/.exec(address);
  if (!match || match[1] === 'module' || match[1] === 'data') return undefined;
  return configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .find((item): item is Block => item.kind === 'block' && item.type === 'resource'
      && item.labels[0] === match[1] && item.labels[1] === match[2]);
}

function providerReference(attribute: Attribute): string | undefined {
  const expression = attribute.value;
  if (expression.kind !== 'traversal' || expression.steps.length > 1) return undefined;
  const step = expression.steps[0];
  if (step && step.kind !== 'attribute') return undefined;
  return `${expression.root}${step ? `.${step.name}` : ''}`;
}

export function validateImportBlock(block: Block): void {
  if (optionalAttribute(block, 'count')) throw new PlanningError('Import blocks support for_each but not count.', block);
  const supportedAttributes = new Set(['for_each', 'to', 'id', 'identity', 'provider']);
  const seen = new Set<string>();
  for (const item of block.body.items) {
    if (item.kind === 'block') throw new PlanningError(`Nested ${JSON.stringify(item.type)} blocks are not supported in import blocks.`, item);
    if (!supportedAttributes.has(item.name)) {
      throw new PlanningError(`Unsupported import block argument ${JSON.stringify(item.name)}.`, item);
    }
    if (seen.has(item.name)) throw new PlanningError(`Import block argument ${JSON.stringify(item.name)} is specified more than once.`, item);
    seen.add(item.name);
  }
}

export function optionalAttribute(block: Block, name: string): Attribute | undefined {
  const matches = block.body.items.filter((item): item is Attribute => item.kind === 'attribute' && item.name === name);
  if (matches.length > 1) throw new PlanningError(`Import block argument ${JSON.stringify(name)} is specified more than once.`, matches[1]);
  return matches[0];
}

export function requiredAttribute(block: Block, name: string): Attribute {
  const attribute = optionalAttribute(block, name);
  if (!attribute) throw new PlanningError(`Import block requires the ${JSON.stringify(name)} argument.`, block);
  return attribute;
}

export function evaluateImportId(attribute: Attribute, scope: Record<string, import('../runtime/value.js').TerraformValue>): string {
  const value = evaluateExpression(attribute.value, { scope });
  if (value.state !== 'known' || value.type.kind !== 'string') {
    throw new PlanningError('The import id must be a known string during planning.', attribute);
  }
  if (value.sensitive || containsEphemeralValue(value)) throw new PlanningError('The import id must not be sensitive or ephemeral.', attribute);
  if (value.value === '') throw new PlanningError('The import id must be a non-empty string.', attribute);
  return value.value as string;
}

export function evaluateImportIdentity(attribute: Attribute, scope: Record<string, import('../runtime/value.js').TerraformValue>) {
  const value = evaluateExpression(attribute.value, { scope });
  if (value.state !== 'known' || (value.type.kind !== 'object' && value.type.kind !== 'map')) {
    throw new PlanningError('The import identity must be a known object during planning.', attribute);
  }
  if (value.sensitive || containsEphemeralValue(value)) throw new PlanningError('The import identity must not be sensitive or ephemeral.', attribute);
  return value;
}

export function resourceAddress(expression: Expression, scope: Record<string, import('../runtime/value.js').TerraformValue>): string {
  if (expression.kind === 'group') return resourceAddress(expression.expression, scope);
  if (expression.kind === 'traversal') return appendAddressSteps(expression.root, expression.steps, scope, expression);
  if (expression.kind === 'access') {
    const base = resourceAddress(expression.expression, scope);
    return appendAddressSteps(base, expression.steps, scope, expression);
  }
  throw new PlanningError('The import to argument must be a resource address.', expression);
}

function appendAddressSteps(
  address: string,
  steps: readonly TraversalStep[],
  scope: Record<string, import('../runtime/value.js').TerraformValue>,
  expression: Expression,
): string {
  let result = address;
  for (const step of steps) {
    if (step.kind === 'attribute') {
      result += `.${step.name}`;
      continue;
    }
    if (step.kind === 'splat') throw new PlanningError('Splat expressions are not valid import resource addresses.', expression);
    const index = evaluateExpression(step.expression, { scope });
    if (index.state !== 'known' || index.sensitive) {
      throw new PlanningError('Import resource address indexes must be known and non-sensitive during planning.', step.expression);
    }
    if (index.type.kind === 'string') {
      result += `[${JSON.stringify(index.value as string)}]`;
      continue;
    }
    if (index.type.kind === 'number') {
      let value: bigint;
      try {
        value = integerFromNumber(index.value as { readonly numerator: bigint; readonly denominator: bigint });
      } catch {
        throw new PlanningError('Import resource address indexes must be whole numbers or strings.', step.expression);
      }
      if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new PlanningError('Import resource address numeric indexes are outside the supported range.', step.expression);
      }
      result += `[${value}]`;
      continue;
    }
    throw new PlanningError('Import resource address indexes must be numbers or strings.', step.expression);
  }
  return result;
}

function providerOperationAddress(operation: ProviderChangeOperation): string {
  const module = operation.module_address ? `${operation.module_address}.` : '';
  const base = `${module}${operation.type_name}.${operation.resource_name}`;
  if (!operation.instance_key) return base;
  return operation.instance_key.kind === 'number'
    ? `${base}[${operation.instance_key.value}]`
    : `${base}[${JSON.stringify(operation.instance_key.value)}]`;
}
