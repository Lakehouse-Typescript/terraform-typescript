import { resolve } from 'node:path';
import type { Diagnostic } from './hcl/diagnostic.js';
import type { PlanChangeAction } from './operations/planning.js';
import type { TerraformValue } from './runtime/value.js';

export interface LocalPlanOptions {
  readonly variables?: ReadonlyMap<string, TerraformValue>;
  /** Relative paths are resolved against the configuration directory. */
  readonly statePath?: string;
  readonly refresh?: boolean;
  readonly lockTimeoutMs?: number;
}

export interface LocalPlanSummary {
  readonly workspace: string;
  readonly changed: boolean;
  readonly outputsChanged: boolean;
  readonly moves: readonly { readonly from: string; readonly to: string }[];
  readonly changes: readonly {
    readonly address: string;
    readonly action: PlanChangeAction;
    readonly imported?: boolean;
  }[];
}

export type LocalPlanResult =
  | { readonly ok: true; readonly plan: LocalPlanSummary; readonly diagnostics: readonly Diagnostic[] }
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };

/**
 * Plan trusted Terraform configurations against local state. Providers run as
 * they do in the CLI. The summary omits state, variable values and plan payloads.
 */
export async function planLocal(directory: string, options: LocalPlanOptions = {}): Promise<LocalPlanResult> {
  const root = resolve(directory);
  const settings = { ...options, variables: new Map(options.variables) };
  const { planLocalConfiguration } = await import('./commands/planning.js');
  return planLocalConfiguration(root, settings);
}
