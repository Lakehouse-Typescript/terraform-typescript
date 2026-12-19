import type { Attribute, Block } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { convertValueToType } from '../runtime/type-constraints.js';
import { boolType, containsEphemeralValue, stringType, type TerraformValue } from '../runtime/value.js';
import { PlanningError } from './planning-error.js';
import { renderJson, type StateFileV4 } from '../state/statefile.js';

export function checkDataFailure(error: unknown, block: Block): Diagnostic {
  const text = (error instanceof Error ? error.message : String(error)).replace(/^Provider [^\n]*?: /, '');
  const separator = text.indexOf(': ');
  return {
    severity: 'warning',
    summary: separator < 0 ? text : text.slice(0, separator),
    ...(separator < 0 ? {} : { detail: text.slice(separator + 2) }),
    range: block.range,
  };
}

export type CheckStatus = 'pass' | 'fail' | 'unknown' | 'error';

export interface CheckResult {
  readonly address: string;
  readonly config_address: string;
  readonly status: CheckStatus;
  readonly problems: readonly string[];
  readonly instance?: false;
}

export interface NativeConditionResult {
  readonly kind: 'resource' | 'output' | 'var';
  readonly config_address: string;
  readonly status: CheckStatus;
  readonly objects: readonly {
    readonly address: string;
    readonly status: CheckStatus;
    readonly problems: readonly string[];
  }[];
}

export function evaluateChecks(
  blocks: readonly Block[],
  scope: Readonly<Record<string, TerraformValue>>,
  moduleAddress: string | undefined,
  phase: 'plan' | 'apply' | 'destroy',
  dataFailures: ReadonlyMap<string, Diagnostic> = new Map(),
): { readonly results: readonly CheckResult[]; readonly diagnostics: readonly Diagnostic[] } {
  const results: CheckResult[] = [];
  const diagnostics: Diagnostic[] = [];
  for (const block of blocks) {
    const name = block.labels[0]!;
    const address = `${moduleAddress ? `${moduleAddress}.` : ''}check.${name}`;
    const configModule = moduleAddress?.replace(/\[(?:"(?:[^"\\]|\\.)*"|\d+)\]/g, '');
    const configAddress = `${configModule ? `${configModule}.` : ''}check.${name}`;
    if (phase === 'destroy') {
      results.push({ address, config_address: configAddress, status: 'unknown', problems: [], instance: false });
      continue;
    }
    const failure = dataFailures.get(name);
    if (failure) {
      diagnostics.push(failure);
      results.push({ address, config_address: configAddress, status: 'fail',
        problems: [`${failure.summary}: ${failure.detail ?? ''}`.trim()] });
      continue;
    }
    let status: CheckStatus = 'pass';
    const problems: string[] = [];
    for (const assertion of block.body.items) {
      if (assertion.kind !== 'block' || assertion.type !== 'assert') continue;
      const condition = assertion.body.items.find((item): item is Attribute => item.kind === 'attribute' && item.name === 'condition')!;
      const message = assertion.body.items.find((item): item is Attribute => item.kind === 'attribute' && item.name === 'error_message')!;
      let result: TerraformValue;
      try {
        result = evaluateExpression(condition.value, { scope: { ...scope } });
      } catch (error) {
        throw new PlanningError(error instanceof Error ? error.message : String(error), condition.value);
      }
      let text = 'This check failed, but has an invalid error message as described in the other accompanying messages.';
      try {
        const value = evaluateExpression(message.value, { scope: { ...scope } });
        if (value.state === 'null') throw new Error('The error message must be a non-null string.');
        const converted = convertValueToType(value, stringType);
        if (value.sensitive || containsEphemeralValue(value)) {
          const kind = value.sensitive ? 'sensitive' : 'ephemeral';
          diagnostics.push({ severity: 'warning', summary: `Error message refers to ${kind} values`,
            detail: `The error expression used to explain this condition refers to ${kind} values, so Terraform will not display the resulting message.`, range: message.range });
        } else if (converted.state === 'known' && typeof converted.value === 'string' && converted.value.trim()) {
          text = converted.value.trim();
        }
      } catch (error) {
        throw new PlanningError(`Invalid error message: ${error instanceof Error ? error.message : String(error)}`, message.value);
      }
      if (result.state === 'unknown') {
        if (status === 'pass') status = 'unknown';
        if (phase === 'plan') diagnostics.push({ severity: 'warning', summary: 'Check block assertion known after apply',
          detail: 'The condition could not be evaluated at this time, a result will be known when this plan is applied.', range: condition.range });
        continue;
      }
      try {
        if (result.state === 'null') throw new Error('Condition expression must return either true or false, not null.');
        result = convertValueToType(result, boolType);
      } catch (error) {
        throw new PlanningError(`Invalid condition result: ${error instanceof Error ? error.message : String(error)}`, condition.value);
      }
      if (result.value === true) continue;
      status = 'fail';
      if (!text.startsWith('This check failed, but has an invalid error message')) problems.push(text);
      diagnostics.push({ severity: 'warning', summary: 'Check block assertion failed', detail: text, range: condition.range });
    }
    results.push({ address, config_address: configAddress, status, problems });
  }
  return { results, diagnostics };
}

export function checkResultsJson(results: readonly CheckResult[]): unknown[] {
  const groups = new Map<string, CheckResult[]>();
  for (const result of results) groups.set(result.config_address, [...(groups.get(result.config_address) ?? []), result]);
  const status = (instances: readonly CheckResult[]): CheckStatus => {
    for (const value of ['error', 'fail', 'unknown'] as const) if (instances.some((item) => item.status === value)) return value;
    return 'pass';
  };
  return [...groups].sort(([left], [right]) => left.localeCompare(right)).map(([address, instances]) => {
    const separator = address.lastIndexOf('check.');
    const module = address.slice(0, separator).replace(/\.$/, '');
    const name = address.slice(separator + 6);
    const active = instances.filter((instance) => instance.instance !== false);
    return {
      address: { kind: 'check', ...(module ? { module } : {}), name, to_display: address },
      status: status(instances),
      ...(active.length ? { instances: active.sort((left, right) => left.address.localeCompare(right.address)).map((instance) => {
        const instanceModule = instance.address.slice(0, instance.address.lastIndexOf('check.')).replace(/\.$/, '');
        return {
          address: { ...(instanceModule ? { module: instanceModule } : {}), to_display: instance.address },
          status: instance.status,
          ...(instance.problems.length ? { problems: instance.problems.map((message) => ({ message })) } : {}),
        };
      }) } : {}),
    };
  });
}

export function checkResultsState(results: readonly CheckResult[]): unknown[] {
  return checkResultsJson(results).map((entry) => {
    const group = entry as { address: { to_display: string }; status: CheckStatus; instances: Array<{
      address: { to_display: string }; status: CheckStatus; problems?: Array<{ message: string }>;
    }> };
    return {
      object_kind: 'check', config_addr: group.address.to_display, status: group.status,
      objects: (group.instances ?? []).map((instance) => ({
        object_addr: instance.address.to_display, status: instance.status,
        ...(instance.problems ? { failure_messages: instance.problems.map((problem) => problem.message) } : {}),
      })),
    };
  });
}

export function checkResultsFromState(state: StateFileV4): CheckResult[] {
  const value = state.document.properties.find((property) => property.key === 'check_results')?.value;
  if (!value || value.kind !== 'array') return [];
  let entries: unknown;
  try { entries = JSON.parse(renderJson(value)) as unknown; } catch { return []; }
  if (!Array.isArray(entries)) return [];
  const results: CheckResult[] = [];
  for (const entry of entries) {
    if (!entry || entry.object_kind !== 'check' || typeof entry.config_addr !== 'string' || !Array.isArray(entry.objects)) continue;
    for (const object of entry.objects) {
      if (!object || typeof object.object_addr !== 'string' || !['pass', 'fail', 'unknown', 'error'].includes(object.status)) continue;
      results.push({ address: object.object_addr, config_address: entry.config_addr, status: object.status as CheckStatus,
        problems: Array.isArray(object.failure_messages) ? object.failure_messages.filter((item: unknown) => typeof item === 'string') : [] });
    }
  }
  return results;
}
