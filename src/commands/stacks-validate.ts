import { cliName } from '../cli-name.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import { validateStackConfiguration } from '../stacks/validation.js';
import { printDiagnostic, standardOutput, type StackLockOutput } from './stacks-lock.js';

export async function stacksValidateCommand(args: readonly string[], output: StackLockOutput = standardOutput): Promise<number> {
  let json = false;
  for (const argument of args) {
    if (['-help', '--help', '-h', '-usage'].includes(argument)) {
      output.stdout(`Usage: ${cliName} stacks validate [options]\n\n  -json  Emit machine-readable output\n`);
      return 0;
    }
    if (argument === '-json' || argument === '-json=true') json = true;
    else if (argument === '-json=false') json = false;
    else if (!['-no-color', '-no-color=true', '-no-color=false'].includes(argument)) {
      output.stderr('Unknown stacks validate option ' + JSON.stringify(argument) + '.\n');
      return 1;
    }
  }
  output.stdout('.\n');
  const result = await validateStackConfiguration(process.cwd());
  const errors = result.diagnostics.filter((diagnostic) => diagnostic.severity === 'error').length;
  const warnings = result.diagnostics.filter((diagnostic) => diagnostic.severity === 'warning').length;
  for (const diagnostic of result.diagnostics) {
    if (json) printDiagnostic(diagnostic, true, output, result.sources);
    else output.stderr(formatDiagnostic(diagnostic) + '\n');
  }
  if (json) {
    output.stdout(JSON.stringify({ error_count: errors, format_version: '1.0', valid: errors === 0, warning_count: warnings }) + '\n');
  } else if (!errors) output.stdout('Success! Terraform Stacks configuration is valid and ready for use within HCP Terraform.\n');
  return errors ? 1 : 0;
}
