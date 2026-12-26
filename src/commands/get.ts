import { cliName } from '../cli-name.js';
import { resolve, relative, sep } from 'node:path';
import { loadConfiguration } from '../config/loader.js';
import { loadAutomaticVariableValues, loadVariableFile } from '../config/variables.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import { installModuleTree, type ModuleNode } from '../modules/installer.js';
import { parseVariableOverride } from '../operations/planning.js';

interface GetOptions {
  readonly directory: string;
  readonly launchDirectory: string;
  readonly update: boolean;
  readonly help: boolean;
  readonly variableArguments: readonly (
    | { readonly kind: 'assignment'; readonly name: string; readonly value: ReturnType<typeof parseVariableOverride>['value'] }
    | { readonly kind: 'file'; readonly filename: string }
  )[];
}

export async function getCommand(args: readonly string[] = [], launchDirectory = process.cwd()): Promise<number> {
  try {
    const options = parseGetOptions(args, process.cwd(), launchDirectory);
    if (options.help) {
      process.stdout.write([
        `Usage: ${cliName} get [options]`,
        '',
        'Download and install modules used by the current configuration.',
        '',
        'Options:',
        '  -update                 Check installed modules for available updates',
        '  -var NAME=VALUE         Set a constant module input variable',
        '  -var-file=PATH          Load module input variables from a file',
        '  -no-color               Disable text coloring in the output',
        '',
      ].join('\n'));
      return 0;
    }

    const configuration = await loadConfiguration(options.directory);
    if (configuration.files.length === 0) {
      process.stderr.write('Error: Root module not found.\n');
      return 1;
    }
    if (configuration.diagnostics.length > 0) {
      for (const diagnostic of configuration.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }
    const variables = await loadAutomaticVariableValues(options.directory);
    for (const argument of options.variableArguments) {
      if (argument.kind === 'assignment') variables.set(argument.name, argument.value);
      else {
        for (const [name, value] of await loadVariableFile(resolve(options.directory, argument.filename))) {
          variables.set(name, value);
        }
      }
    }

    const installation = await installModuleTree(configuration, {
      directory: options.directory,
      launchDirectory: options.launchDirectory,
      ...(options.update ? { upgrade: true } : {}),
      variables,
    });
    for (const module of flattenModules(installation.root)) {
      const installedDirectory = relative(options.directory, module.directory).split(sep).join('/') || '.';
      process.stdout.write(`- ${module.address} in ${installedDirectory}\n`);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`Error installing modules: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function parseGetOptions(args: readonly string[], directory: string, launchDirectory: string): GetOptions {
  let update = false;
  let help = false;
  const variableArguments: GetOptions['variableArguments'][number][] = [];

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '-update' || argument === '-update=true') {
      update = true;
    } else if (argument === '-update=false') {
      update = false;
    } else if (argument === '-help' || argument === '--help') {
      help = true;
    } else if (argument === '-no-color') {
      continue;
    } else if (argument === '-var') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -var requires a name=value assignment.');
      const parsed = parseVariableOverride(value);
      variableArguments.push({ kind: 'assignment', name: parsed.name, value: parsed.value });
      index += 1;
    } else if (argument.startsWith('-var=')) {
      const parsed = parseVariableOverride(argument.slice('-var='.length));
      variableArguments.push({ kind: 'assignment', name: parsed.name, value: parsed.value });
    } else if (argument === '-var-file') {
      const filename = args[index + 1];
      if (!filename) throw new Error('Option -var-file requires a path.');
      variableArguments.push({ kind: 'file', filename });
      index += 1;
    } else if (argument.startsWith('-var-file=')) {
      const filename = argument.slice('-var-file='.length);
      if (!filename) throw new Error('Option -var-file requires a path.');
      variableArguments.push({ kind: 'file', filename });
    } else if (argument.startsWith('-')) {
      throw new Error(`Unknown get option ${JSON.stringify(argument)}.`);
    } else {
      throw new Error(`Usage: ${cliName} get [options]`);
    }
  }

  return { directory: resolve(directory), launchDirectory, update, help, variableArguments };
}

function flattenModules(root: ModuleNode): ModuleNode[] {
  const result: ModuleNode[] = [];
  const visit = (node: ModuleNode) => {
    for (const child of node.children) {
      result.push(child);
      visit(child);
    }
  };
  visit(root);
  return result;
}
