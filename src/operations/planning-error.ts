import type { SourceRange } from '../hcl/source.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import type { TerraformValue } from '../runtime/value.js';

export class PlanningError extends Error {
  constructor(message: string, readonly source?: { readonly range: SourceRange }, readonly diagnostics?: readonly Diagnostic[]) {
    super(message);
    this.name = 'PlanningError';
  }
}

export class CustomConditionFailure extends PlanningError {
  constructor(
    message: string,
    source: { readonly range: SourceRange },
    readonly address: string,
    readonly scope: Readonly<Record<string, TerraformValue>>,
    diagnostics?: readonly Diagnostic[],
  ) {
    super(message, source, diagnostics);
    this.name = 'CustomConditionFailure';
  }
}
