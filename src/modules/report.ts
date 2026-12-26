import { cliName } from '../cli-name.js';
import { resolve } from 'node:path';
import { loadAutomaticVariableValues, loadVariableFile } from '../config/variables.js';
import { loadConfiguration } from '../config/loader.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import { parseVariableOverride } from '../operations/planning.js';
import { loadInstalledModuleTree, type ModuleNode } from './installer.js';

interface ModulesOptions {
  readonly directory: string;
  readonly json: boolean;
  readonly help: boolean;
  readonly variableArguments: readonly (
    | { readonly kind: 'assignment'; readonly name: string; readonly value: ReturnType<typeof parseVariableOverride>['value'] }
    | { readonly kind: 'file'; readonly filename: string }
  )[];
}

interface ModuleTreeItem {
  readonly label: string;
  readonly children: readonly ModuleTreeItem[];
}

export async function modulesCommand(args: readonly string[] = []): Promise<number> {
  try {
    const options = parseModulesOptions(args);
    if (options.help) {
      process.stdout.write([
        `Usage: ${cliName} modules [options]`,
        '',
        'Show declared modules and their resolved versions.',
        '',
        'Options:',
        '  -json                   Emit machine-readable module data',
        '  -var NAME=VALUE         Set a constant module input variable',
        '  -var-file=PATH          Load module input variables from a file',
        '',
      ].join('\n'));
      return 0;
    }

    const configuration = await loadConfiguration(options.directory, { checkCoreVersion: true });
    if (configuration.files.length === 0) {
      process.stderr.write(`Error: Root module not found. Please run ${cliName} init.\n`);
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

    const moduleTree = await loadInstalledModuleTree(configuration, {
      directory: options.directory,
      variables,
    });
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ format_version: '1.0', modules: moduleList(moduleTree.root) }, null, 2)}\n`);
      return 0;
    }

    const tree = moduleTreeTree(moduleTree.root);
    process.stdout.write(`Modules declared by configuration:\n\n${renderModuleTree(tree)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error listing modules: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function parseModulesOptions(args: readonly string[]): ModulesOptions {
  let json = false;
  let help = false;
  let positionalOnly = false;
  const variableArguments: ModulesOptions['variableArguments'][number][] = [];

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (!positionalOnly && argument === '--') {
      positionalOnly = true;
    } else if (!positionalOnly && (argument === '-help' || argument === '--help')) {
      help = true;
    } else if (!positionalOnly && argument === '-json') {
      json = true;
    } else if (!positionalOnly && argument === '-var') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -var requires a name=value assignment.');
      const parsed = parseVariableOverride(value);
      variableArguments.push({ kind: 'assignment', name: parsed.name, value: parsed.value });
      index += 1;
    } else if (!positionalOnly && argument.startsWith('-var=')) {
      const parsed = parseVariableOverride(argument.slice('-var='.length));
      variableArguments.push({ kind: 'assignment', name: parsed.name, value: parsed.value });
    } else if (!positionalOnly && argument === '-var-file') {
      const filename = args[index + 1];
      if (!filename) throw new Error('Option -var-file requires a path.');
      variableArguments.push({ kind: 'file', filename });
      index += 1;
    } else if (!positionalOnly && argument.startsWith('-var-file=')) {
      const filename = argument.slice('-var-file='.length);
      if (!filename) throw new Error('Option -var-file requires a path.');
      variableArguments.push({ kind: 'file', filename });
    } else if (!positionalOnly && (argument === '-no-color' || argument === '-input=false' || argument === '-input=true')) {
      continue;
    } else if (!positionalOnly && argument.startsWith('-')) {
      throw new Error(`Unknown modules option ${JSON.stringify(argument)}.`);
    } else {
      throw new Error(`Usage: ${cliName} modules [options]`);
    }
  }

  return { directory: process.cwd(), json, help, variableArguments };
}

function moduleList(root: ModuleNode): Array<{ key: string; source: string; version: string }> {
  const result: Array<{ key: string; source: string; version: string }> = [];
  const visit = (node: ModuleNode) => {
    for (const child of node.children) {
      result.push({ key: child.address, source: child.source, version: child.version ?? '' });
      visit(child);
    }
  };
  visit(root);
  return result;
}

function moduleTreeTree(module: ModuleNode): ModuleTreeItem {
  return {
    label: '.',
    children: module.children.map((child) => ({ label: moduleLabel(child), children: moduleTreeTree(child).children })),
  };
}

function moduleLabel(module: ModuleNode): string {
  const version = module.version ? ` ${module.version}` : '';
  const constraint = module.versionConstraint ? ` (${module.versionConstraint})` : '';
  return `${JSON.stringify(module.name)}[${module.source}]${version}${constraint}`;
}

function renderModuleTree(root: ModuleTreeItem): string {
  const lines = ['.'];
  appendTreeChildren(lines, root.children, '');
  return lines.join('\n');
}

function appendTreeChildren(lines: string[], children: readonly ModuleTreeItem[], prefix: string): void {
  children.forEach((child, index) => {
    const last = index === children.length - 1;
    lines.push(`${prefix}${last ? '└──' : '├──'} ${child.label}`);
    appendTreeChildren(lines, child.children, `${prefix}${last ? '    ' : '│   '}`);
  });
}
