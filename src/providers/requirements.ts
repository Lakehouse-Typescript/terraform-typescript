import { cliName } from '../cli-name.js';
import { resolve } from 'node:path';
import { loadConfiguration } from '../config/loader.js';
import { loadAutomaticVariableValues, loadVariableFile } from '../config/variables.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import { loadInstalledModuleTree, type ModuleNode } from '../modules/installer.js';
import { parseVariableOverride } from '../operations/planning.js';
import { builtinTerraformProviderSource, collectProviderRequirements, configurationUsesBuiltinTerraformProvider, type ProviderRequirement } from './schema.js';
import { parseTerraformProviderAddress } from '../modules/address.js';
import { currentWorkspace, localStateLocation } from '../state/local-backend.js';
import { readStateLocation } from '../state/backend.js';

interface ProvidersOptions {
  readonly directory: string;
  readonly variableArguments: readonly (
    | { readonly kind: 'assignment'; readonly name: string; readonly value: ReturnType<typeof parseVariableOverride>['value'] }
    | { readonly kind: 'file'; readonly filename: string }
  )[];
  readonly help: boolean;
}

interface TreeItem {
  readonly label: string;
  readonly children?: readonly TreeItem[];
}

type TreeRoot = TreeItem & { readonly children: readonly TreeItem[] };

export async function providersCommand(args: readonly string[] = []): Promise<number> {
  try {
    const options = parseProvidersOptions(args);
    if (options.help) {
      process.stdout.write([
        `Usage: ${cliName} providers [options] [DIR]`,
        '',
        'Show provider requirements from the configuration and current state.',
        '',
        'Options:',
        '  -var NAME=VALUE         Set a constant module input variable',
        '  -var-file=PATH          Load module input variables from a file',
        '',
      ].join('\n'));
      return 0;
    }

    const configuration = await loadConfiguration(options.directory);
    if (configuration.files.length === 0) {
      process.stderr.write(`Error: No configuration files\n\nThe directory ${options.directory} contains no Terraform configuration files.\n`);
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
    const workspace = await currentWorkspace(options.directory);
    const location = localStateLocation(options.directory, configuration, workspace);
    const state = await readStateLocation(location);
    if (state.diagnostics.length > 0 || !state.state) {
      for (const diagnostic of state.diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      return 1;
    }

    const output = [
      'Providers required by configuration:',
      renderTree(configurationTree(moduleTree.root)),
    ];
    const stateProviders = [...new Set(state.state.resources.flatMap((resource) => {
      const provider = parseTerraformProviderAddress(resource.provider);
      return provider ? [provider.source] : [];
    }))].sort((left, right) => left.localeCompare(right));
    if (stateProviders.length > 0) {
      output.push('', 'Providers required by state:', '', ...stateProviders.map((source) => `    provider[${source}]`));
    }
    process.stdout.write(`${output.join('\n')}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error reading provider requirements: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function parseProvidersOptions(args: readonly string[]): ProvidersOptions {
  let directory = process.cwd();
  let positionalDirectory: string | undefined;
  let help = false;
  let positionalOnly = false;
  const variableArguments: ProvidersOptions['variableArguments'][number][] = [];

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (!positionalOnly && argument === '--') {
      positionalOnly = true;
    } else if (!positionalOnly && (argument === '-help' || argument === '--help')) {
      help = true;
    } else if (!positionalOnly && argument === '-chdir') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -chdir requires a directory.');
      directory = resolve(value);
      index += 1;
    } else if (!positionalOnly && argument.startsWith('-chdir=')) {
      const value = argument.slice('-chdir='.length);
      if (!value) throw new Error('Option -chdir requires a directory.');
      directory = resolve(value);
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
      throw new Error(`Unknown providers option ${JSON.stringify(argument)}.`);
    } else if (positionalDirectory === undefined) {
      positionalDirectory = argument;
    } else {
      throw new Error(`Usage: ${cliName} providers [options] [DIR]`);
    }
  }

  return {
    directory: resolve(directory, positionalDirectory ?? '.'),
    variableArguments,
    help,
  };
}

function configurationTree(module: ModuleNode): TreeRoot {
  const declared = collectProviderRequirements(module.configuration);
  const requirements = groupRequirements(configurationUsesBuiltinTerraformProvider(module.configuration)
    ? [...declared, { localName: 'terraform', source: builtinTerraformProviderSource }] : declared);
  return {
    label: module.address ? `module.${module.name}` : '.',
    children: [
      ...requirements.map((label) => ({ label })),
      ...module.children.map(configurationTree),
    ],
  };
}

function groupRequirements(requirements: readonly ProviderRequirement[]): string[] {
  const bySource = new Map<string, Set<string>>();
  for (const requirement of requirements) {
    let constraints = bySource.get(requirement.source);
    if (!constraints) {
      constraints = new Set<string>();
      bySource.set(requirement.source, constraints);
    }
    if (requirement.constraints) constraints.add(requirement.constraints);
  }
  return [...bySource].sort(([left], [right]) => left.localeCompare(right)).map(([source, constraints]) =>
    `provider[${source}]${constraints.size > 0 ? ` ${[...constraints].join(', ')}` : ''}`);
}

function renderTree(root: TreeRoot): string {
  const lines = ['.'];
  appendTreeChildren(lines, root.children, '');
  return lines.join('\n');
}

function appendTreeChildren(lines: string[], children: readonly TreeItem[], prefix: string): void {
  children.forEach((child, index) => {
    const last = index === children.length - 1;
    lines.push(`${prefix}${last ? '└──' : '├──'} ${child.label}`);
    appendTreeChildren(lines, child.children ?? [], `${prefix}${last ? '    ' : '│   '}`);
  });
}
