export function throwProviderDiagnostics(value: unknown, source: string, address?: string): void {
  if (!Array.isArray(value)) return;
  const errors: string[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) throw new Error(`Provider ${source} returned an invalid diagnostic.`);
    const diagnostic = item as Record<string, unknown>;
    const severity = typeof diagnostic.severity === 'string' ? diagnostic.severity.toLowerCase() : 'error';
    const summary = typeof diagnostic.summary === 'string' ? diagnostic.summary : 'Provider error';
    const detail = typeof diagnostic.detail === 'string' ? diagnostic.detail : '';
    const text = `${summary}${detail ? `: ${detail}` : ''}`;
    if (severity === 'warning') process.stderr.write(`Warning from provider ${source}${address ? ` for ${address}` : ''}: ${text}\n`);
    else errors.push(text);
  }
  if (errors.length > 0) throw new Error(`Provider ${source}${address ? ` for ${address}` : ''}: ${errors.join('\n')}`);
}
