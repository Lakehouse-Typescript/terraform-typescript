#!/usr/bin/env node
import { cliName } from './cli-name.js';
import { versionCommand } from './commands/version.js';
import { commandHelp } from './commands/help.js';
import { parseValidateArguments, validateCommand } from './commands/validate.js';
import { consoleCommand } from './commands/console.js';
import { graphCommand } from './commands/graph.js';
import { stateCommand, workspaceShowCommand } from './commands/state.js';
import { applyCommand, destroyCommand, outputCommand, planCommand, refreshCommand, showCommand } from './commands/planning.js';
import { workspaceCommand } from './commands/workspace.js';
import { providersSchemaCommand } from './providers/schema.js';
import { providersMirrorCommand } from './providers/mirror.js';
import { providersLockCommand } from './providers/lock.js';
import { initCommand } from './commands/init.js';
import { importCommand } from './commands/import.js';
import { fmtCommand } from './commands/fmt.js';
import { forceUnlockCommand } from './commands/force-unlock.js';
import { providersCommand } from './providers/requirements.js';
import { modulesCommand } from './modules/report.js';
import { getCommand } from './commands/get.js';
import { taintCommand, untaintCommand } from './commands/taint.js';
import { testCommand } from './commands/test.js';
import { metadataCommand } from './commands/metadata.js';
import { queryCommand } from './commands/query.js';
import { loginCommand, logoutCommand } from './commands/login.js';
import { stacksCommand } from './commands/stacks.js';

const cliArguments = process.argv.slice(2);
const launchDirectory = process.cwd();
while (cliArguments[0] === '-chdir' || cliArguments[0]?.startsWith('-chdir=')) {
  const option = cliArguments.shift()!;
  const directory = option === '-chdir' ? cliArguments.shift() : option.slice('-chdir='.length);
  if (!directory) {
    process.stderr.write('Option -chdir requires a directory.\n');
    process.exitCode = 1;
    break;
  }
  process.chdir(directory);
}
const [command = 'help', ...args] = cliArguments;
const requestedHelp = commandHelp(command, args);

if (process.exitCode === 1) {
  // An invalid global option has already reported its diagnostic.
} else if (requestedHelp !== undefined) {
  process.stdout.write(requestedHelp);
} else if (command === 'version' || command === '-version' || command === '--version') {
  process.exitCode = await versionCommand(args);
} else if (command === 'init') {
  process.exitCode = await initCommand(args, launchDirectory);
} else if (command === 'get') {
  process.exitCode = await getCommand(args, launchDirectory);
} else if (command === 'login') {
  process.exitCode = await loginCommand(args);
} else if (command === 'logout') {
  process.exitCode = await logoutCommand(args);
} else if (command === 'taint') {
  process.exitCode = await taintCommand(args);
} else if (command === 'untaint') {
  process.exitCode = await untaintCommand(args);
} else if (command === 'import') {
  process.exitCode = await importCommand(args);
} else if (command === 'validate') {
  try {
    const parsed = parseValidateArguments(args);
    process.exitCode = await validateCommand(parsed.directory, parsed.options);
  } catch (error) {
    process.stderr.write(`Error parsing validate options: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
} else if (command === 'test') {
  process.exitCode = await testCommand(args);
} else if (command === 'fmt') {
  process.exitCode = await fmtCommand(args);
} else if (command === 'stacks') {
  process.exitCode = await stacksCommand(args);
} else if (command === 'console') {
  process.exitCode = await consoleCommand(args);
} else if (command === 'graph') {
  process.exitCode = await graphCommand(args);
} else if (command === 'state') {
  process.exitCode = await stateCommand(args);
} else if (command === 'force-unlock') {
  process.exitCode = await forceUnlockCommand(args);
} else if (command === 'plan') {
  process.exitCode = await planCommand(args);
} else if (command === 'apply') {
  process.exitCode = await applyCommand(args);
} else if (command === 'destroy') {
  process.exitCode = await destroyCommand(args);
} else if (command === 'refresh') {
  process.exitCode = await refreshCommand(args);
} else if (command === 'show') {
  process.exitCode = await showCommand(args);
} else if (command === 'output') {
  process.exitCode = await outputCommand(args);
} else if (command === 'workspace' && args[0] === 'show') {
  process.exitCode = await workspaceShowCommand();
} else if (command === 'workspace') {
  process.exitCode = await workspaceCommand(args);
} else if (command === 'providers' && args[0] === 'schema') {
  process.exitCode = await providersSchemaCommand(args.slice(1));
} else if (command === 'providers' && args[0] === 'lock') {
  process.exitCode = await providersLockCommand(args.slice(1), launchDirectory);
} else if (command === 'providers' && args[0] === 'mirror') {
  process.exitCode = await providersMirrorCommand(args.slice(1), launchDirectory);
} else if (command === 'providers') {
  process.exitCode = await providersCommand(args);
} else if (command === 'modules') {
  process.exitCode = await modulesCommand(args);
} else if (command === 'metadata') {
  process.exitCode = metadataCommand(args);
} else if (command === 'query') {
  process.exitCode = await queryCommand(args);
} else if (command === 'help' || command === '-h' || command === '-help' || command === '--help') {
  process.stdout.write([
    `Usage: ${cliName} <command> [options]`,
    '',
    'Commands:',
    '  version          Show the compatibility target',
    '  init             Initialize providers, modules, and state backend',
    '  get              Install or upgrade remote modules',
    '  login [HOST]     Obtain and save a remote API token',
    '  logout [HOST]    Remove a locally stored API token',
    '  taint ADDRESS    Mark a resource instance for replacement',
    '  untaint ADDRESS  Remove a resource instance taint',
    '  import           Import an existing resource into local state',
    '  validate [DIR]   Validate configuration; supports -json, -var, -var-file, and test options',
    '  test [options]   Run test files with isolated state and cleanup',
    '                   Supports -test-directory, -filter, -parallelism, and -verbose',
    '  fmt [options]    Format Terraform configuration files',
    '  stacks <command> Manage Stack configurations and deployments',
    '  console          Evaluate Terraform expressions interactively',
    '  graph [DIR]      Print the module and instance dependency graph',
    '                   Supports -format=dot|mermaid, -var, and -var-file',
    '  state <command>  Inspect and manage state snapshots',
    '  force-unlock     Remove a remote state lock by ID',
    '  plan             Preview changes with -replace, -target, and -refresh=false',
    '                   Use -parallelism=N to set the maximum concurrent operations',
    '                   Use -generate-config-out=PATH to generate import configuration',
    '  apply [PLAN]     Apply changes; accepts planning options without PLAN',
    '                   Planning options include -replace=ADDRESS and -parallelism=N',
    '  destroy          Plan and remove managed resources',
    '  refresh          Update state from managed resource objects',
    '  show [PLAN]      Inspect local state or a saved plan',
    '  output [NAME]    Read root module outputs',
    '  workspace       Manage local workspaces',
    '  providers       Show provider requirements in configuration and state',
    '  modules         Show declared modules and resolved versions',
    '  metadata functions -json       Show function signatures and descriptions',
    '  query [options]                Search provider resources',
    '  providers lock [options]     Update provider checksums in the lock file',
    '  providers mirror [options] DIR  Create a local provider mirror',
    '  providers schema -json         Show installed provider schemas',
    '',
    'Global options:',
    '  -h, --help      Show this help',
    '  --version       Print the installed version',
    '',
    'Example:',
    `  ${cliName} fmt -check`,
    '',
  ].join('\n'));
} else {
  process.stderr.write(`Unknown command: ${command}\nRun ${cliName} --help for available commands.\n`);
  process.exitCode = 1;
}
