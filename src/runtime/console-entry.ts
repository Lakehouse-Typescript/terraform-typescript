import { tokenize } from '../hcl/lexer.js';

export function couldContinueConsoleEntry(lines: readonly string[]): boolean {
  if (!lines.length || !lines.at(-1)?.trim()) return false;
  const { tokens, diagnostics } = tokenize(lines.join('\n') + '\n', '<console-input>');
  if (diagnostics.length) {
    return diagnostics.every((diagnostic) => /^Heredoc delimiter .+ was not found$/.test(diagnostic.summary));
  }
  const closing: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const stack: string[] = [];
  for (const token of tokens) {
    if (token.kind !== 'punctuation') continue;
    if (closing[token.text]) stack.push(closing[token.text]!);
    else if ([')', ']', '}'].includes(token.text) && stack.pop() !== token.text) return false;
  }
  return stack.length > 0;
}
