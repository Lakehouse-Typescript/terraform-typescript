import type { Expression } from '../hcl/ast.js';
import type { TerraformValue } from '../runtime/value.js';
import { parseTargetAddress, type TargetAddress } from './targeting.js';

export interface TestOverride {
  readonly kind: 'resource' | 'data' | 'module';
  readonly address: string;
  readonly target: TargetAddress;
  readonly values: ReadonlyMap<string, TerraformValue>;
  readonly during: 'plan' | 'apply';
}

export type TestOverrides = ReadonlyMap<string, TestOverride>;

export function overrideTarget(expression: Expression): { readonly address: string; readonly target: TargetAddress } {
  if (expression.kind !== 'traversal') throw new Error('The override target must be a resource, data source, or module address.');
  let address = expression.root;
  for (const step of expression.steps) {
    if (step.kind === 'attribute') address += `.${step.name}`;
    else if (step.kind === 'index' && step.expression.kind === 'literal'
      && (step.expression.literalType === 'string' || step.expression.literalType === 'number')) {
      const value = step.expression.literalType === 'string' ? JSON.stringify(step.expression.value) : String(step.expression.value);
      address += `[${value}]`;
    } else throw new Error('The override target must use constant instance keys.');
  }
  const target = parseTargetAddress(address);
  const key = (instance: { readonly value: string | number } | undefined): string =>
    instance ? `[${JSON.stringify(instance.value)}]` : '';
  const modules = target.modules.map((module) => `module.${module.name}${key(module.key)}`);
  const resource = target.mode === 'module' ? [] : [
    `${target.mode === 'data' || target.mode === 'ephemeral' ? `${target.mode}.` : ''}${target.type}.${target.name}${key(target.key)}`,
  ];
  return { address: [...modules, ...resource].join('.'), target };
}

export function findTestOverride(
  overrides: TestOverrides | undefined,
  kind: TestOverride['kind'],
  address: string,
): TestOverride | undefined {
  const exact = overrides?.get(address);
  if (exact?.kind === kind) return exact;
  if (!overrides) return undefined;
  const base = address.replace(/\[(?:\d+|"(?:[^"\\]|\\.)*")\]$/, '');
  const containing = overrides.get(base);
  return containing?.kind === kind ? containing : undefined;
}

export function findProviderTestOverride(
  local: TestOverrides | undefined,
  provider: TestOverrides | undefined,
  kind: 'resource' | 'data',
  address: string,
): TestOverride | undefined {
  for (const candidate of [address, address.replace(/\[(?:\d+|"(?:[^"\\]|\\.)*")\]$/, '')]) {
    const override = local?.get(candidate) ?? provider?.get(candidate);
    if (override?.kind === kind) return override;
  }
  return undefined;
}
