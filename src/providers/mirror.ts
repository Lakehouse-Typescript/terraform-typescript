import { cliName } from '../cli-name.js';
import { arch, platform } from 'node:os';
import { resolve } from 'node:path';
import { loadAutomaticVariableValues, loadVariableFile } from '../config/variables.js';
import { loadConfiguration } from '../config/loader.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import { installModuleTree } from '../modules/installer.js';
import { parseVariableOverride } from '../operations/planning.js';
import { mirrorProviderRequirements, type ProviderMirrorPlatform } from './registry.js';
import { collectProviderRequirements } from './schema.js';
import type { TerraformValue } from '../runtime/value.js';

type VariableArgument =
  | { readonly kind: 'assignment'; readonly name: string; readonly value: TerraformValue }
  | { readonly kind: 'file'; readonly filename: string };

interface MirrorOptions {
  readonly directory: string;
  readonly targetDirectory: string;
  readonly platforms: readonly ProviderMirrorPlatform[];
  readonly lockFile: boolean;
  readonly variableArguments: readonly VariableArgument[];
  readonly help: boolean;
}

export async function providersMirrorCommand(args: readonly string[] = [], launchDirectory = process.cwd()): Promise<number> {
  try {
    const options = parseMirrorOptions(args);
    if (options.help) {
      process.stdout.write([
        `Usage: ${cliName} providers mirror [options] <target-dir>`,
        '',
        'Options:',
        '  -platform=OS_ARCH  Add packages for a target platform (repeatable)',
        '  -lock-file=false    Ignore locked provider versions',
        '  -var NAME=VALUE    Set a constant module input variable',
        '  -var-file=PATH     Load module input variables from a file',
        '',
      ].join('\n'));
      return 0;
    }
    const configuration = await loadConfiguration(options.directory);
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
      launchDirectory,
      variables,
    });
    const requirements = installation.configurations.flatMap(collectProviderRequirements);
    const result = await mirrorProviderRequirements(requirements, {
      directory: options.directory,
      launchDirectory,
      targetDirectory: options.targetDirectory,
      platforms: options.platforms,
      lockFile: options.lockFile,
    });
    process.stdout.write(`Mirrored ${result.packageCount} provider package${result.packageCount === 1 ? '' : 's'} for ${result.providerCount} provider${result.providerCount === 1 ? '' : 's'} to ${resolve(options.directory, options.targetDirectory)}.\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error creating provider mirror: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function parseMirrorOptions(args: readonly string[]): MirrorOptions {
  const platforms: ProviderMirrorPlatform[] = [];
  const variableArguments: VariableArgument[] = [];
  const positional: string[] = [];
  const directory = resolve(process.cwd());
  let lockFile = true;
  let help = false;
  let positionalOnly = false;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (!positionalOnly && argument === '--') {
      positionalOnly = true;
    } else if (!positionalOnly && (argument === '-help' || argument === '--help')) {
      help = true;
    } else if (!positionalOnly && argument === '-platform') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -platform requires an OS_ARCH value.');
      platforms.push(parsePlatform(value));
      index += 1;
    } else if (!positionalOnly && argument.startsWith('-platform=')) {
      platforms.push(parsePlatform(argument.slice('-platform='.length)));
    } else if (!positionalOnly && argument === '-lock-file') {
      const value = args[index + 1];
      if (value !== 'true' && value !== 'false') throw new Error('Option -lock-file accepts true or false.');
      lockFile = value === 'true';
      index += 1;
    } else if (!positionalOnly && argument.startsWith('-lock-file=')) {
      const value = argument.slice('-lock-file='.length);
      if (value !== 'true' && value !== 'false') throw new Error('Option -lock-file accepts true or false.');
      lockFile = value === 'true';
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
    } else if (!positionalOnly && argument === '-no-color') {
      continue;
    } else if (!positionalOnly && argument.startsWith('-')) {
      throw new Error(`Option ${JSON.stringify(argument)} is not supported by providers mirror.`);
    } else {
      positional.push(argument);
    }
  }

  if (!help && positional.length !== 1) throw new Error(`Usage: ${cliName} providers mirror [options] <target-dir>`);
  if (platforms.length === 0) platforms.push(currentPlatform());
  const uniquePlatforms = [...new Map(platforms.map((item) => [`${item.os}_${item.architecture}`, item])).values()];
  return {
    directory,
    targetDirectory: resolve(directory, positional[0] ?? '.'),
    platforms: uniquePlatforms,
    lockFile,
    variableArguments,
    help,
  };
}

function parsePlatform(value: string): ProviderMirrorPlatform {
  const match = /^([A-Za-z0-9]+)_([A-Za-z0-9]+)$/.exec(value);
  if (!match?.[1] || !match[2]) throw new Error(`Target platform ${JSON.stringify(value)} must use the OS_ARCH format.`);
  return { os: match[1].toLowerCase(), architecture: match[2].toLowerCase() };
}

function currentPlatform(): ProviderMirrorPlatform {
  const currentOs = platform();
  const currentArchitecture = arch();
  return {
    os: currentOs === 'win32' ? 'windows' : currentOs === 'darwin' ? 'darwin' : currentOs,
    architecture: currentArchitecture === 'x64' ? 'amd64' : currentArchitecture === 'ia32' ? '386' : currentArchitecture,
  };
}
