import { cliName } from '../cli-name.js';
import { fmtCommand } from './fmt.js';
import { stacksInitCommand } from './stacks-init.js';
import { stacksProvidersLockCommand } from './stacks-lock.js';
import { stacksRemoteCommand } from './stacks-remote.js';
import { stacksValidateCommand } from './stacks-validate.js';
import { stacksVersionCommand } from './stacks-version.js';

const usage = [
  `Usage: ${cliName} stacks [options] <command> [options]`,
  '',
  'Commands:',
  '  configuration   Manage Stack configurations',
  '  create          Create a Stack',
  '  deployment-group Manage deployment groups',
  '  deployment-run   Manage deployment runs',
  '  deployment-step  Inspect deployment steps',
  '  diagnostics     Show Stack diagnostics',
  '  fmt             Format component and deployment configuration files',
  '  init            Initialize configuration and provider dependencies',
  '  list            List Stacks',
  '  providers-lock  Update the provider dependency lock file',
  '  validate        Validate the stack configuration',
  '  version         Show the Stacks compatibility version',
  '',
  'Options:',
  '  -chdir=DIR  Run the command in the given directory',
  '  -no-color   Disable color output',
  '',
].join('\n');

export async function stacksCommand(args: readonly string[]): Promise<number> {
  let index = 0;
  let directory: string | undefined;
  while (index < args.length) {
    const argument = args[index]!;
    if (argument === '-chdir' || argument.startsWith('-chdir=')) {
      directory = argument === '-chdir' ? args[++index] : argument.slice('-chdir='.length);
      if (!directory) {
        process.stderr.write('Option -chdir requires a directory.\n');
        return 1;
      }
    } else if (argument === '-no-color' || argument === '-no-color=true' || argument === '-no-color=false') {
      // Formatting output does not use color.
    } else if (argument === '-stacks-version') {
      return stacksVersionCommand(args.slice(index + 1));
    } else if (argument === '-plugin-cache-dir' || argument.startsWith('-plugin-cache-dir=')) {
      const path = argument === '-plugin-cache-dir' ? args[++index] : argument.slice('-plugin-cache-dir='.length);
      if (!path) {
        process.stderr.write('Option -plugin-cache-dir requires a directory.\n');
        return 1;
      }
    } else if (argument === '-help' || argument === '--help' || argument === '-h' || argument === '-usage') {
      process.stdout.write(usage);
      return 0;
    } else {
      break;
    }
    index += 1;
  }

  const command = args[index];
  if (!command) {
    process.stdout.write(usage);
    return 0;
  }
  const remoteCommands = ['configuration', 'create', 'deployment-group', 'deployment-run', 'deployment-step', 'diagnostics', 'list'];
  if (!remoteCommands.includes(command) && command !== 'fmt' && command !== 'init' && command !== 'providers-lock' && command !== 'validate' && command !== 'version') {
    process.stderr.write(`Unsupported Terraform Stacks command ${JSON.stringify(command)}.\n${usage}`);
    return 1;
  }

  const originalDirectory = process.cwd();
  try {
    if (directory) process.chdir(directory);
    if (command === 'init') return await stacksInitCommand(args.slice(index + 1), originalDirectory);
    if (command === 'validate') return await stacksValidateCommand(args.slice(index + 1));
    if (command === 'version') return stacksVersionCommand(args.slice(index + 1));
    if (command === 'providers-lock') return await stacksProvidersLockCommand(args.slice(index + 1), originalDirectory);
    if (remoteCommands.includes(command)) return await stacksRemoteCommand(args.slice(index));
    return await fmtCommand(args.slice(index + 1), 'stacks');
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    if (directory) process.chdir(originalDirectory);
  }
}
