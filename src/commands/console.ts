import { cliName } from '../cli-name.js';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { loadConfiguration } from '../config/loader.js';
import { loadAutomaticVariableValues, loadVariableFile } from '../config/variables.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import { parseHclExpression } from '../hcl/parser.js';
import { formatTerraformModuleAddress, parseTerraformModuleAddress } from '../modules/address.js';
import { loadInstalledModuleTree } from '../modules/installer.js';
import { buildProviderModuleExecutionPlan } from '../modules/planning.js';
import { buildConsoleStateScopes, type ConsoleScope } from '../operations/console-scope.js';
import { collectVariables, parseVariableOverride } from '../operations/planning.js';
import { couldContinueConsoleEntry } from '../runtime/console-entry.js';
import { formatConsoleType, formatConsoleValue } from '../runtime/console-format.js';
import { evaluateExpression, withTerraformPlanEvaluation, type EvaluationContext } from '../runtime/evaluator.js';
import { withProviderFunctionRuntime, withProviderFunctionScope } from '../runtime/provider-functions.js';
import { parseTypeConstraint } from '../runtime/type-constraints.js';
import { dynamicType, unknownValue, type TerraformValue } from '../runtime/value.js';
import { acquireStateLocationLock, readStateLocation } from '../state/backend.js';
import { assertHcpLocalExecution } from '../state/hcp-backend.js';
import { currentWorkspace, localStateLocation } from '../state/local-backend.js';
import { isLocalStateLocation } from '../state/legacy-paths.js';

interface ConsoleOptions {
  readonly variables: ReadonlyMap<string, TerraformValue>;
  readonly cliVariableNames: ReadonlySet<string>;
  readonly plan: boolean;
  readonly scope: string;
  readonly statePath?: string;
}

export async function consoleCommand(args: readonly string[] = []): Promise<number> {
  return withProviderFunctionRuntime(() => consoleCommandInRuntime(args));
}

async function consoleCommandInRuntime(args: readonly string[]): Promise<number> {
  if (isHelpRequest(args)) {
    process.stdout.write(consoleUsage());
    return 0;
  }
  let release: (() => Promise<void>) | undefined;
  try {
    const directory = process.cwd();
    const options = await parseConsoleOptions(args, directory);
    const config = await loadConfiguration(directory);
    if (config.diagnostics.length > 0) {
      for (const diagnostic of config.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    const items = config.files.flatMap((file) => file.parseResult?.body.items ?? []);
    const inputs = new Map(options.variables);
    for (const item of items) {
      if (item.kind !== 'block' || item.type !== 'variable' || !item.labels[0] || inputs.has(item.labels[0])) continue;
      if (item.body.items.some((entry) => entry.kind === 'attribute' && entry.name === 'default')) continue;
      const type = item.body.items.find((entry) => entry.kind === 'attribute' && entry.name === 'type');
      inputs.set(item.labels[0], unknownValue(type?.kind === 'attribute' ? parseTypeConstraint(type.value) : dynamicType));
    }
    const variables = collectVariables(items, inputs, true, options.cliVariableNames);
    const installation = await loadInstalledModuleTree(config, { directory, variables });
    const workspace = await currentWorkspace(directory);
    let location = localStateLocation(directory, config, workspace);
    if (options.statePath) {
      if (!isLocalStateLocation(location)) {
        throw new Error('The -state option is available only with the local backend.');
      }
      location = { workspace, filename: resolve(directory, options.statePath) };
    }
    if (options.plan && location.hcp) await assertHcpLocalExecution(location.hcp);
    release = await acquireStateLocationLock(location, 0, 'console');
    const state = await readStateLocation(location);
    if (!state.state || state.diagnostics.length) {
      throw new Error(`Unable to read state: ${state.diagnostics.map((item) => item.summary).join(', ')}`);
    }

    let scopes: ReadonlyMap<string, ConsoleScope>;
    if (options.plan) {
      const plannedScopes = new Map<string, ConsoleScope>();
      await withTerraformPlanEvaluation(() => buildProviderModuleExecutionPlan({
        directory, workspace, stateFile: location.filename, installation, state: state.state!,
        variables, cliVariableNames: options.cliVariableNames,
        onRootScope: (scope) => { plannedScopes.set('', scope); },
        onModuleScope: (address, scope) => { plannedScopes.set(address, scope); },
      }));
      scopes = plannedScopes;
    } else {
      scopes = await buildConsoleStateScopes({ directory, workspace, installation, state: state.state, variables });
    }

    const scope = scopes.get(options.scope);
    if (!scope) {
      throw new Error(`Failed to retrieve evaluation scope for ${JSON.stringify(options.scope)}. The module instance does not exist.`);
    }
    let node = installation.root;
    for (const step of parseTerraformModuleAddress(options.scope) ?? []) {
      const child = node.children.find((candidate) => candidate.name === step.name);
      if (!child) throw new Error('The selected module does not exist.');
      node = child;
    }
    return await withProviderFunctionScope(node.configuration, directory,
      () => runConsole({ scope, isTerraformConsole: true, moduleDirectory: directory }));
  } catch (error) {
    process.stderr.write(`Error: ${errorMessage(error)}\n`);
    return 1;
  } finally {
    if (release) await release();
  }
}

async function parseConsoleOptions(args: readonly string[], directory: string): Promise<ConsoleOptions> {
  const variables = await loadAutomaticVariableValues(directory);
  const cliVariableNames = new Set<string>();
  let plan = false;
  let scope = '';
  let statePath: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    const match = /^--?([^=]+)(?:=(.*))?$/s.exec(argument);
    if (!match) throw new Error('The console command does not accept positional arguments.');
    const name = match[1]!;
    const supplied = match[2];
    if (['plan', 'input', 'compact-warnings', 'no-color'].includes(name)) {
      const value = supplied === undefined ? true : parseBoolean(supplied, name);
      if (name === 'plan') plan = value;
      continue;
    }
    if (!['var', 'var-file', 'scope', 'state', 'target'].includes(name)) {
      throw new Error(`Option ${JSON.stringify(argument)} is not supported.`);
    }
    const value = supplied ?? args[++index];
    if (value === undefined) throw new Error(`Option -${name} requires a value.`);
    if (name === 'var') {
      const override = parseVariableOverride(value);
      variables.set(override.name, override.value);
      cliVariableNames.add(override.name);
    } else if (name === 'var-file') {
      for (const [key, entry] of await loadVariableFile(resolve(directory, value))) {
        variables.set(key, entry);
        cliVariableNames.add(key);
      }
    } else if (name === 'state') {
      statePath = value || undefined;
    } else if (name === 'target') {
      // Console accepts this flag and evaluates the full plan.
      continue;
    } else if (name === 'scope' && value) {
      const steps = parseTerraformModuleAddress(value);
      if (!steps) throw new Error(`Invalid module instance address ${JSON.stringify(value)}.`);
      scope = formatTerraformModuleAddress(steps);
    } else if (name === 'scope') {
      scope = '';
    }
  }
  return { variables, cliVariableNames, plan, scope, ...(statePath ? { statePath } : {}) };
}

async function runConsole(context: EvaluationContext): Promise<number> {
  const interactive = Boolean(process.stdin.isTTY);
  const input = createInterface({ input: process.stdin, output: process.stdout, terminal: interactive });
  const lines: string[] = [];
  if (interactive) {
    input.setPrompt('> ');
    input.on('SIGINT', () => {
      if (!lines.length) input.close();
      else {
        lines.length = 0;
        process.stdout.write('(multi-line entry canceled)\n');
        input.setPrompt('> ');
        input.prompt();
      }
    });
    input.prompt();
  }
  let lastResult = '';
  try {
    for await (const line of input) {
      let source = line.trim();
      if (interactive) {
        lines.push(line);
        if (couldContinueConsoleEntry(lines)) {
          input.setPrompt(': ');
          input.prompt();
          continue;
        }
        source = lines.join('\n');
        lines.length = 0;
        input.setPrompt('> ');
      }
      if (source.trim() === 'exit') return 0;
      try {
        lastResult = evaluateLine(source, context);
      } catch (error) {
        if (error instanceof ConsoleDiagnostics) {
          for (const diagnostic of error.messages) process.stderr.write(`${diagnostic}\n`);
        } else {
          process.stderr.write(`Error: ${errorMessage(error)}\n`);
        }
        if (!interactive) return 1;
        input.prompt();
        continue;
      }
      if (interactive) {
        if (lastResult) process.stdout.write(`${lastResult}\n`);
        input.prompt();
      }
    }
    if (!interactive) process.stdout.write(`${lastResult}\n`);
    return 0;
  } finally {
    input.close();
  }
}

function evaluateLine(source: string, context: EvaluationContext): string {
  if (!source.trim()) return '';
  if (source.trim() === 'help') {
    return 'Enter a Terraform expression to inspect its value.\nFor example, enter terraform_data.example.id to inspect a resource ID.\nType exit or press Control-D to leave the console.';
  }
  const parsed = parseHclExpression(source, '<console-input>');
  if (parsed.diagnostics.length > 0 || !parsed.expression) {
    throw new ConsoleDiagnostics(parsed.diagnostics.map(formatDiagnostic));
  }
  const expression = parsed.expression;
  if (expression.kind === 'call' && expression.name === 'type') {
    if (expression.arguments.length !== 1 || expression.arguments[0]!.expand) {
      throw new Error('Function type requires exactly one argument.');
    }
    return formatConsoleType(evaluateExpression(expression.arguments[0]!.expression, context).type);
  }
  return formatConsoleValue(evaluateExpression(expression, context));
}

function isHelpRequest(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (['-h', '--h', '-help', '--help'].includes(argument)) return true;
    if (/^--?(var|var-file|scope|state|target)$/.test(argument)) index += 1;
  }
  return false;
}

function consoleUsage(): string {
  return [
    `Usage: ${cliName} console [options]`,
    '',
    'Evaluate Terraform expressions against the current state or a new plan.',
    'The console leaves state unchanged.',
    '',
    'Options',
    '  -plan                 Evaluate against planned values',
    '  -scope=MODULE         Select a module instance',
    '  -state=PATH           Read an alternate local state file',
    '  -var=NAME=VALUE       Set an input variable',
    '  -var-file=PATH        Load input variables from a file',
    '  -no-color             Disable color in output',
    '',
  ].join('\n');
}

class ConsoleDiagnostics extends Error {
  constructor(readonly messages: readonly string[]) {
    super(messages.join('\n'));
  }
}

function parseBoolean(value: string, name: string): boolean {
  if (['1', 't', 'T', 'TRUE', 'true', 'True'].includes(value)) return true;
  if (['0', 'f', 'F', 'FALSE', 'false', 'False'].includes(value)) return false;
  throw new Error(`Option -${name} requires a boolean value.`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
