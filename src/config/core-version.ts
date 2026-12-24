import type { BodyItem } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { convertValueToType } from '../runtime/type-constraints.js';
import { stringType } from '../runtime/value.js';
import { TERRAFORM_CORE_VERSION } from '../version.js';

interface CoreConstraint {
  readonly operator: '=' | '!=' | '>' | '>=' | '<' | '<=' | '~>';
  readonly segments: readonly bigint[];
  readonly segmentCount: number;
  readonly prerelease: boolean;
}

export function validateCoreVersion(items: readonly BodyItem[], checkCompatibility: boolean): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const block of items) {
    if (block.kind !== 'block' || block.type !== 'terraform') continue;
    for (const attribute of block.body.items) {
      if (attribute.kind !== 'attribute' || attribute.name !== 'required_version') continue;
      let constraints: CoreConstraint[];
      try {
        const value = convertValueToType(evaluateExpression(attribute.value, { functionsDisabled: true }), stringType);
        if (value.state === 'null') continue;
        if (value.state !== 'known') throw new Error('A string value is required.');
        constraints = parseCoreConstraints(value.value as string);
      } catch (error) {
        diagnostics.push({
          severity: 'error', summary: 'Invalid version constraint',
          detail: error instanceof Error && error.name === 'EvaluationError'
            ? error.message : 'This string does not use correct version constraint syntax.',
          range: attribute.value.range,
        });
        continue;
      }
      if (!checkCompatibility) continue;
      if (constraints.some((constraint) => constraint.prerelease)) {
        diagnostics.push({
          severity: 'error', summary: 'Invalid required_version constraint',
          detail: 'Prerelease version constraints are not supported. Remove the prerelease information from the constraint.',
          range: attribute.range,
        });
      } else if (!constraints.every(satisfiesCoreConstraint)) {
        diagnostics.push({
          severity: 'error', summary: 'Unsupported Terraform Core version',
          detail: 'This configuration does not support Terraform version ' + TERRAFORM_CORE_VERSION + '.',
          range: attribute.range,
        });
      }
    }
  }
  return diagnostics;
}

function parseCoreConstraints(value: string): CoreConstraint[] {
  return value.split(',').map((part) => {
    const match = /^\s*(<=|>=|!=|~>|<|>|=)?\s*v?([0-9]+(?:\.[0-9]+)*)(?:-([0-9A-Za-z~-]+(?:\.[0-9A-Za-z~-]+)*)|([A-Za-z~-]+[0-9A-Za-z~-]*(?:\.[0-9A-Za-z~-]+)*))?(?:\+[0-9A-Za-z~-]+(?:\.[0-9A-Za-z~-]+)*)?\s*$/u.exec(part);
    if (!match) throw new Error('Invalid version constraint.');
    const segments = match[2]!.split('.').map((segment) => BigInt(segment));
    if (segments.some((segment) => segment > (1n << 63n) - 1n)) throw new Error('Invalid version constraint.');
    const segmentCount = segments.length;
    const currentSegmentCount = TERRAFORM_CORE_VERSION.split('.').length;
    while (segments.length < Math.max(3, currentSegmentCount)) segments.push(0n);
    return {
      operator: (match[1] ?? '=') as CoreConstraint['operator'],
      segments, segmentCount, prerelease: Boolean(match[3] || match[4]),
    };
  });
}

function satisfiesCoreConstraint(constraint: CoreConstraint): boolean {
  const current = TERRAFORM_CORE_VERSION.split('.').map((segment) => BigInt(segment));
  const length = Math.max(current.length, constraint.segments.length);
  let comparison = 0;
  for (let index = 0; index < length; index += 1) {
    const left = current[index] ?? 0n;
    const right = constraint.segments[index]!;
    if (left !== right) {
      comparison = left < right ? -1 : 1;
      break;
    }
  }
  switch (constraint.operator) {
    case '=': return comparison === 0;
    case '!=': return comparison !== 0;
    case '>': return comparison > 0;
    case '>=': return comparison >= 0;
    case '<': return comparison < 0;
    case '<=': return comparison <= 0;
    case '~>':
      if (comparison < 0 || constraint.segments.length > current.length) return false;
      for (let index = 0; index < constraint.segmentCount - 1; index += 1) {
        if (current[index] !== constraint.segments[index]) return false;
      }
      return current[constraint.segments.length - 1]! >= constraint.segments.at(-1)!;
  }
}
