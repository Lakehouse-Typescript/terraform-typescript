import type { Block } from '../hcl/ast.js';
import { checkResultsJson, type CheckStatus, type NativeConditionResult } from './checks.js';
import { checkConditions, lifecycleConditions, outputPreconditions } from './conditions.js';
import type { ExecutionPlan, PlanConfigurationModuleSnapshot } from './planning.js';
import { stateAddressDetails } from '../state/move.js';

export function conditionConfigAddress(address: string): string {
  return address.replace(/\[(?:"(?:[^"\\]|\\.)*"|\d+)\]/g, '');
}

export class ConditionResults {
  private readonly groups = new Map<string, {
    kind: NativeConditionResult['kind'];
    objects: Map<string, CheckStatus>;
  }>();

  declare(kind: NativeConditionResult['kind'], address: string): void {
    const config = conditionConfigAddress(address);
    if (!this.groups.has(config)) this.groups.set(config, { kind, objects: new Map() });
  }

  record(kind: NativeConditionResult['kind'], address: string, status: CheckStatus): void {
    const config = conditionConfigAddress(address);
    const group = this.groups.get(config) ?? { kind, objects: new Map<string, CheckStatus>() };
    const previous = group.objects.get(address);
    if (!previous || previous === 'pass') group.objects.set(address, status);
    this.groups.set(config, group);
  }

  readonly check: typeof checkConditions = (...args) => {
    const deferred = checkConditions(...args);
    const [conditions, kind, , , evaluation, , , address] = args;
    if (conditions.length && evaluation === 'plan' && address && kind !== 'ephemeral') {
      this.record(kind === 'output' ? 'output' : 'resource', address, deferred ? 'unknown' : 'pass');
    }
    return deferred;
  };

  merge(results: readonly NativeConditionResult[]): void {
    for (const group of results) {
      this.declare(group.kind, group.config_address);
      for (const object of group.objects) this.record(group.kind, object.address, object.status);
    }
  }

  results(): NativeConditionResult[] {
    return [...this.groups].map(([config_address, group]) => {
      const objects = [...group.objects].map(([address, status]) => ({ address, status, problems: [] }));
      const status = (['error', 'fail', 'unknown'] as const).find((value) => objects.some((object) => object.status === value)) ?? 'pass';
      return { kind: group.kind, config_address, status, objects };
    });
  }
}

export function configuredConditions(module: PlanConfigurationModuleSnapshot): Map<string, NativeConditionResult['kind']> {
  const result = new Map<string, NativeConditionResult['kind']>();
  const prefix = module.address ? module.address + '.' : '';
  for (const block of module.blocks) {
    if (block.type === 'variable' && hasValidation(block)) {
      result.set(prefix + 'var.' + block.labels[0], 'var');
    } else if (block.type === 'output' && outputPreconditions(block).length) {
      result.set(prefix + 'output.' + block.labels[0], 'output');
    } else if (block.type === 'resource' || block.type === 'data') {
      const conditions = lifecycleConditions(block);
      if (conditions.preconditions.length || conditions.postconditions.length) {
        result.set(prefix + (block.type === 'data' ? 'data.' : '') + block.labels.join('.'), 'resource');
      }
    }
  }
  for (const child of module.children) for (const [address, kind] of configuredConditions(child)) result.set(address, kind);
  return result;
}

export function plannedConditions(plan: ExecutionPlan): NativeConditionResult[] {
  if (!plan.configuration_snapshot || plan.invoke_action) return [];
  const recorded = new Map((plan.planned_condition_results ?? []).map((group) => [group.config_address, group]));
  return [...configuredConditions(plan.configuration_snapshot)].sort(([left], [right]) => left.localeCompare(right))
    .map(([config_address, kind]) => {
      const group = recorded.get(config_address);
      if (plan.planning_mode === 'destroy') {
        const objects = kind === 'output' && !config_address.startsWith('module.')
          ? [{ address: config_address, status: 'unknown' as const, problems: [] }] : [];
        return { kind, config_address, status: 'unknown', objects };
      }
      return group ?? { kind, config_address, status: plan.targeted ? 'unknown' : 'pass', objects: [] };
    });
}

export function conditionResultsJson(results: readonly NativeConditionResult[]): Array<{ address: { to_display: string } }> {
  return results.map((group) => {
    const address = group.config_address;
    const match = /^(?:(.*)\.)?(?:output|var)\.([^.]+)$/.exec(address);
    const details = group.kind === 'resource' ? stateAddressDetails(address) : undefined;
    const staticAddress = details
      ? { kind: 'resource', mode: details.mode, type: details.type, name: details.name,
        ...(details.module ? { module: details.module } : {}), to_display: address }
      : { kind: group.kind === 'output' ? 'output_value' : 'var', name: match?.[2],
        ...(match?.[1] ? { module: match[1] } : {}), to_display: address };
    const instances = [...group.objects].sort((left, right) => left.address.localeCompare(right.address)).map((object) => {
      const instance = group.kind === 'resource' ? stateAddressDetails(object.address) : undefined;
      const separator = object.address.lastIndexOf(group.kind + '.');
      const module = instance?.module ?? (group.kind !== 'resource' && separator > 0 ? object.address.slice(0, separator - 1) : undefined);
      const key = instance?.indexKey?.value;
      return { address: { ...(module ? { module } : {}), ...(key !== undefined ? { instance_key: key } : {}), to_display: object.address },
        status: object.status, ...(object.problems.length ? { problems: object.problems.map((message) => ({ message })) } : {}) };
    });
    return { address: staticAddress, status: group.status, ...(instances.length ? { instances } : {}) };
  });
}

export function planChecksJson(plan: ExecutionPlan): unknown[] {
  const results = [...checkResultsJson(plan.check_results ?? []), ...conditionResultsJson(plannedConditions(plan))];
  const address = (value: unknown): string => (value as { address: { to_display: string } }).address.to_display;
  return results.sort((left, right) => address(left).localeCompare(address(right)));
}

function hasValidation(block: Block): boolean {
  return block.body.items.some((item) => item.kind === 'block' && item.type === 'validation');
}
