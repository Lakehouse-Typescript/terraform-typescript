import type { SourceRange } from './source.js';

export type DiagnosticSeverity = 'error' | 'warning';

export interface Diagnostic {
  readonly severity: DiagnosticSeverity;
  readonly summary: string;
  readonly detail?: string;
  readonly range?: SourceRange;
}

export function formatDiagnostic(diagnostic: Diagnostic): string {
  const location = diagnostic.range
    ? `${diagnostic.range.filename}:${diagnostic.range.start.line}:${diagnostic.range.start.column}: `
    : '';
  const detail = diagnostic.detail ? `\n  ${diagnostic.detail}` : '';
  return `${location}${diagnostic.severity}: ${diagnostic.summary}${detail}`;
}

export function formatCompactWarnings(diagnostics: readonly Diagnostic[]): string | undefined {
  if (!diagnostics.length || diagnostics.some((diagnostic) => diagnostic.severity !== 'warning')) return undefined;
  const warnings = diagnostics.map((diagnostic) => {
    const location = diagnostic.range ? `\n  on ${diagnostic.range.filename} line ${diagnostic.range.start.line}` : '';
    return `- ${diagnostic.summary}${location}`;
  });
  return `Warnings:\n\n${warnings.join('\n')}\n\nTo see the full warning notes, run Terraform without -compact-warnings.`;
}
