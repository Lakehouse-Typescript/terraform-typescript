import { cliName } from '../cli-name.js';
type HelpOption = readonly [string, string];

interface CommandHelp {
  readonly arguments?: string;
  readonly description: string;
  readonly options?: readonly HelpOption[];
}

const variables: readonly HelpOption[] = [
  ['-var=NAME=VALUE', 'Set an input variable. May be repeated.'],
  ['-var-file=PATH', 'Load input variables from a file. May be repeated.'],
];
const locking: readonly HelpOption[] = [
  ['-lock=false', 'Disable state locking.'],
  ['-lock-timeout=DURATION', 'Wait for a state lock for the given duration.'],
];
const localState: readonly HelpOption[] = [
  ['-state=PATH', 'Read state from a local file.'],
  ['-state-out=PATH', 'Write state to a local file.'],
  ['-backup=PATH', 'Select the local state backup file, or - to disable backups.'],
];
const planning: readonly HelpOption[] = [
  ['-refresh=false', 'Use stored resource values during planning.'],
  ['-minimal-refresh', 'Refresh managed resources when their initial plans indicate a change.'],
  ['-refresh-only', 'Plan updates to state and outputs.'],
  ['-replace=ADDRESS', 'Replace a resource instance. May be repeated.'],
  ['-target=ADDRESS', 'Limit the plan to an address and its dependencies. May be repeated.'],
  ['-invoke=ADDRESS', 'Invoke a provider action.'],
  ['-parallelism=N', 'Limit concurrent operations.'],
  ...locking, ...variables, ...localState,
];

const commands: Readonly<Record<string, CommandHelp>> = {
  init: { description: 'Initialize providers, modules, and the state backend.', options: [
    ['-upgrade', 'Select newer compatible providers and modules.'],
    ['-plugin-dir=PATH', 'Install providers from the given directory. May be repeated.'],
    ['-lockfile=readonly', 'Keep the provider lock file unchanged.'],
    ['-backend=false', 'Skip backend initialization.'],
    ['-backend-config=PATH|KEY=VALUE', 'Provide backend configuration. May be repeated.'],
    ['-reconfigure', 'Configure the backend again.'],
    ['-migrate-state', 'Copy state to the configured backend.'],
    ['-force-copy', 'Approve state migration automatically.'],
    ['-get=false', 'Skip module installation.'],
    ['-input=false', 'Disable interactive input.'],
    ['-test-directory=PATH', 'Select the directory containing test files.'],
  ] },
  validate: { arguments: '[DIR]', description: 'Validate the configuration and installed provider schemas.', options: [
    ['-json', 'Write diagnostics as JSON.'], ['-no-tests', 'Skip test file validation.'],
    ['-test-directory=PATH', 'Select the test directory.'], ['-query', 'Include query files.'], ...variables,
  ] },
  plan: { description: 'Preview changes to resources and outputs.', options: [
    ['-out=PATH', 'Save the plan to a file.'], ['-destroy', 'Plan resource destruction.'],
    ['-detailed-exitcode', 'Return 2 when the plan contains changes.'],
    ['-generate-config-out=PATH', 'Generate configuration for imported resources.'],
    ['-json', 'Write machine-readable UI events.'], ...planning,
  ] },
  apply: { arguments: '[PLAN]', description: 'Apply a saved plan or plan and apply the current configuration.', options: [
    ['-auto-approve', 'Approve the apply automatically.'], ['-input=false', 'Disable interactive input.'],
    ['-destroy', 'Plan resource destruction.'], ['-json', 'Write machine-readable UI events.'], ...planning,
  ] },
  destroy: { description: 'Plan and apply resource destruction.', options: [
    ['-auto-approve', 'Approve the apply automatically.'], ['-input=false', 'Disable interactive input.'],
    ['-json', 'Write machine-readable UI events.'], ...locking, ...variables, ...localState,
    ['-target=ADDRESS', 'Select an address and its dependents. May be repeated.'],
    ['-parallelism=N', 'Limit concurrent operations.'],
  ] },
  refresh: { description: 'Refresh stored resource values and outputs.', options: [
    ['-json', 'Write machine-readable UI events.'],
    ['-target=ADDRESS', 'Select an address and its dependencies. May be repeated.'],
    ['-parallelism=N', 'Limit concurrent operations.'], ...locking, ...variables, ...localState,
  ] },
  show: { arguments: '[PLAN_OR_STATE]', description: 'Show a saved plan or the current state.', options: [
    ['-json', 'Write the plan or state as JSON.'],
  ] },
  output: { arguments: '[NAME]', description: 'Show root module outputs from state.', options: [
    ['-json', 'Write output values as JSON.'], ['-raw', 'Write a single primitive output as text.'],
  ] },
  graph: { arguments: '[DIR]', description: 'Render the configuration dependency graph.', options: [
    ['-format=dot|mermaid', 'Choose the graph format.'], ...variables,
  ] },
  import: { arguments: 'ADDRESS ID', description: 'Import an existing resource into state.', options: [
    ['-config=PATH', 'Select the configuration directory.'], ...localState, ...locking, ...variables,
  ] },
  'force-unlock': { arguments: 'LOCK_ID', description: 'Release a state lock by its ID.', options: [
    ['-force', 'Skip the confirmation prompt.'],
  ] },
  test: { description: 'Run Terraform test files with isolated state.', options: [
    ['-test-directory=PATH', 'Select the test directory.'], ['-filter=PATH', 'Select a test file. May be repeated.'],
    ['-verbose', 'Show additional test output.'], ['-json', 'Write machine-readable test events.'],
    ['-parallelism=N', 'Limit concurrent operations.'],
    ['-run-parallelism=N', 'Limit concurrent test runs.'], ...variables,
  ] },
  state: { description: 'Inspect and manage state snapshots.\n\nCommands\n  identities        Show resource identities\n  list              List resource addresses\n  pull              Print the current state\n  push              Upload a state snapshot\n  show              Show a resource instance\n  rm                Remove resource bindings\n  mv                Move resource bindings\n  replace-provider  Replace a provider source' },
  'state list': { arguments: '[ADDRESS...]', description: 'List resource instances in state.', options: [
    ['-state=PATH', 'Read an alternate state file.'], ['-id=ID', 'Filter by resource ID.'],
  ] },
  'state identities': { arguments: '[ADDRESS...]', description: 'Show resource identities as JSON.', options: [
    ['-json', 'Write identities as JSON.'],
    ['-state=PATH', 'Read an alternate state file.'], ['-id=ID', 'Filter by resource ID.'],
  ] },
  'state pull': { description: 'Print the current state as JSON.' },
  'state push': { arguments: 'PATH', description: 'Push a state snapshot from a file or standard input.', options: [
    ['-force', 'Override lineage and serial checks.'], ['-backup=PATH', 'Select a state backup path.'], ...locking,
  ] },
  'state rm': { arguments: 'ADDRESS...', description: 'Remove resource bindings from state.', options: [
    ['-dry-run', 'List matching bindings without changing state.'], ['-backup=PATH', 'Select a state backup path.'], ...locking,
  ] },
  'state mv': { arguments: 'SOURCE DESTINATION', description: 'Move resource bindings in state.', options: [
    ['-dry-run', 'Preview the move and keep the current state.'], ['-backup=PATH', 'Select a state backup path.'], ...locking,
  ] },
  'state replace-provider': { arguments: 'FROM TO', description: 'Replace a provider source in state.', options: [
    ['-auto-approve', 'Approve the change automatically.'], ['-state=PATH', 'Select a state file.'],
    ['-backup=PATH', 'Select a state backup path.'], ...locking,
  ] },
  workspace: { description: 'Manage state workspaces.\n\nCommands\n  list    List workspaces\n  show    Show the selected workspace\n  new     Create a workspace\n  select  Select a workspace\n  delete  Delete a workspace' },
  'workspace list': { description: 'List available workspaces.' },
  'workspace show': { description: 'Show the selected workspace.' },
  'workspace select': { arguments: 'NAME', description: 'Select a workspace.', options: [
    ['-or-create', 'Create the workspace if it does not exist.'],
  ] },
  'workspace new': { arguments: 'NAME', description: 'Create a workspace.', options: [
    ['-state=PATH', 'Initialize from a state file.'], ['-no-select', 'Keep the current workspace selected.'], ...locking,
  ] },
  'workspace delete': { arguments: 'NAME', description: 'Delete a workspace.', options: [
    ['-force', 'Allow deletion with resources or outputs. Local locks and unrelated files are protected.'],
  ] },
  providers: { description: 'Inspect and manage providers.\n\nCommands\n  schema  Show provider schemas\n  lock    Update provider checksums\n  mirror  Create a provider mirror' },
  'providers schema': { description: 'Show installed provider schemas.', options: [['-json', 'Write schemas as JSON.']] },
};

function helpFlag(args: readonly string[]): boolean {
  const values = new Set(['-var', '-var-file', '-out', '-target', '-replace', '-invoke', '-parallelism', '-lock-timeout',
    '-generate-config-out', '-backend-config', '-lockfile', '-test-directory', '-run-parallelism', '-filter', '-format', '-config',
    '-backup', '-state', '-id', '-chdir']);
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '-help' || argument === '--help' || argument === '-h') return true;
    if (argument === '--' || !argument.startsWith('-')) return false;
    if (values.has(argument)) index += 1;
  }
  return false;
}

export function commandHelp(command: string, args: readonly string[]): string | undefined {
  const subcommand = args[0];
  const nestedKey = `${command} ${subcommand ?? ''}`;
  const nested = subcommand && Object.hasOwn(commands, nestedKey) ? commands[nestedKey] : undefined;
  const key = nested ? `${command} ${subcommand}` : command;
  const help = nested ?? (Object.hasOwn(commands, command) ? commands[command] : undefined);
  if (!help || !helpFlag(nested ? args.slice(1) : args)) return undefined;
  const options = help.options?.map(([name, description]) => `  ${name.padEnd(32)} ${description}`).join('\n');
  return `Usage: ${cliName} ${key}${help.arguments ? ' ' + help.arguments : ''} [options]\n\n${help.description}\n`
    + (options ? `\nOptions\n${options}\n` : '');
}
