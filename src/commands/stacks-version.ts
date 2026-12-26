import { cliName } from '../cli-name.js';
import { TERRAFORM_STACKS_VERSION } from '../version.js';
import { terraformPlatform } from './version.js';

export function stacksVersionCommand(args: readonly string[]): number {
  let json = false;
  for (const argument of args) {
    if (['-help', '--help', '-h', '-usage'].includes(argument)) {
      process.stdout.write(`Usage: ${cliName} stacks version [options]\n\n  -json  Output version information as JSON\n`);
      return 0;
    }
    const match = /^-json(?:=(.*))?$/.exec(argument);
    if (!match) {
      process.stderr.write('invalid arguments: flag provided but not defined: ' + argument + '\n');
      return 1;
    }
    const value = match[1] ?? 'true';
    if (!/^(?:1|t|T|TRUE|true|True|0|f|F|FALSE|false|False)$/.test(value)) {
      process.stderr.write('invalid arguments: invalid boolean value ' + JSON.stringify(value) + ' for -json\n');
      return 1;
    }
    json = ['1', 't', 'T', 'TRUE', 'true', 'True'].includes(value);
  }
  const platform = terraformPlatform();
  if (json) process.stdout.write(JSON.stringify({ platform, terraform_stacks_plugin_version: TERRAFORM_STACKS_VERSION }) + '\n');
  else process.stdout.write('Terraform Stacks Plugin version: v' + TERRAFORM_STACKS_VERSION + '\non ' + platform + '\n');
  return 0;
}
