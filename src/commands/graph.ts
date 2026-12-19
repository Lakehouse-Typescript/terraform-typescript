import { resolve } from 'node:path';
import { buildModuleDependencyGraph, toDot, toMermaid } from '../config/graph.js';
import { loadConfiguration } from '../config/loader.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import { installModuleTree, type ModuleNode } from '../modules/installer.js';
import { loadAutomaticVariableValues, loadVariableFile } from '../config/variables.js';
import { parseVariableOverride } from '../operations/planning.js';
import { currentWorkspace } from '../state/local-backend.js';
import type { TerraformValue } from '../runtime/value.js';

type GraphVariableArgument =
  | { readonly kind: 'assignment'; readonly name: string; readonly value: TerraformValue }
  | { readonly kind: 'file'; readonly filename: string };

interface GraphOptions {
  readonly directory: string;
  readonly format: 'dot' | 'mermaid';
  readonly cliVariableNames: Set<string>;
  readonly variableArguments: readonly GraphVariableArgument[];
}

export async function graphCommand(args: readonly string[] = []): Promise<number> {
  let options: GraphOptions;
  try {
    options = parseGraphOptions(args);
  } catch (error) {
    process.stderr.write(`Error parsing graph options: ${message(error)}\n`);
    return 1;
  }

  let configuration;
  try {
    configuration = await loadConfiguration(options.directory);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error loading configuration: ${detail}\n`);
    return 1;
  }
  if (configuration.diagnostics.length > 0) {
    for (const diagnostic of configuration.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
    return 1;
  }

  try {
    const variables = await loadAutomaticVariableValues(options.directory);
    for (const argument of options.variableArguments) {
      if (argument.kind === 'assignment') variables.set(argument.name, argument.value);
      else {
        for (const [name, value] of await loadVariableFile(resolve(options.directory, argument.filename))) {
          variables.set(name, value);
        }
      }
    }
    const hasModules = configuration.files.some((file) => (file.parseResult?.body.items ?? [])
      .some((item) => item.kind === 'block' && item.type === 'module'));
    const root: ModuleNode = hasModules
      ? (await installModuleTree(configuration, { directory: options.directory, variables })).root
      : {
        address: '',
        name: '',
        source: '',
        directory: options.directory,
        configuration,
        children: [],
      };
    const graph = buildModuleDependencyGraph(root, {
      rootDirectory: options.directory,
      workspace: await currentWorkspace(options.directory),
      variables,
      cliVariableNames: options.cliVariableNames,
    });
    process.stdout.write(options.format === 'mermaid' ? toMermaid(graph) : toDot(graph));
    return 0;
  } catch (error) {
    process.stderr.write(`Error generating dependency graph: ${message(error)}\n`);
    return 1;
  }
}

function parseGraphOptions(args: readonly string[]): GraphOptions {
  let directory = process.cwd();
  let format: GraphOptions['format'] = 'dot';
  let positional: string | undefined;
  const variableArguments: GraphVariableArgument[] = [];
  const cliVariableNames = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '-var') {
      const assignment = args[index + 1];
      if (!assignment) throw new Error('Option -var requires a name=value assignment.');
      const parsed = parseVariableOverride(assignment);
      variableArguments.push({ kind: 'assignment', name: parsed.name, value: parsed.value });
      cliVariableNames.add(parsed.name);
      index += 1;
    } else if (argument.startsWith('-var=')) {
      const parsed = parseVariableOverride(argument.slice(5));
      variableArguments.push({ kind: 'assignment', name: parsed.name, value: parsed.value });
      cliVariableNames.add(parsed.name);
    } else if (argument === '-var-file') {
      const filename = args[index + 1];
      if (!filename) throw new Error('Option -var-file requires a path.');
      variableArguments.push({ kind: 'file', filename });
      index += 1;
    } else if (argument.startsWith('-var-file=')) {
      variableArguments.push({ kind: 'file', filename: argument.slice(10) });
    } else if (argument === '-format') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -format requires dot or mermaid.');
      format = graphFormat(value);
      index += 1;
    } else if (argument.startsWith('-format=')) {
      format = graphFormat(argument.slice('-format='.length));
    } else if (argument.startsWith('-')) {
      throw new Error(`Option ${JSON.stringify(argument)} is not supported yet.`);
    } else if (positional) {
      throw new Error('The graph command accepts at most one directory argument.');
    } else {
      positional = argument;
    }
  }
  if (positional) directory = resolve(positional);
  return { directory: resolve(directory), format, cliVariableNames, variableArguments };
}

function graphFormat(value: string): GraphOptions['format'] {
  if (value === 'dot' || value === 'mermaid') return value;
  throw new Error(`Unsupported graph format ${JSON.stringify(value)}. Choose dot or mermaid.`);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
