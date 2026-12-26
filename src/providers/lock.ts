import { cliName } from '../cli-name.js';
import { arch, platform } from 'node:os';
import { resolve } from 'node:path';
import { loadConfiguration } from '../config/loader.js';
import { loadAutomaticVariableValues, loadVariableFile } from '../config/variables.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import { installModuleTree } from '../modules/installer.js';
import { parseVariableOverride } from '../operations/planning.js';
import { lockProviderRequirements, type ProviderLockOptions, type ProviderMirrorPlatform } from './registry.js';
import { collectProviderRequirements } from './schema.js';
import type { TerraformValue } from '../runtime/value.js';

type VariableArgument =
  | { readonly kind: 'assignment'; readonly name: string; readonly value: TerraformValue }
  | { readonly kind: 'file'; readonly filename: string };

interface LockOptions {
  readonly directory: string;
  readonly platforms: readonly ProviderMirrorPlatform[];
  readonly providers: readonly string[];
  readonly variableArguments: readonly VariableArgument[];
  readonly filesystemMirror?: string;
  readonly networkMirror?: URL;
  readonly enablePluginCache: boolean;
  readonly help: boolean;
}

export async function providersLockCommand(args: readonly string[] = [], launchDirectory = process.cwd()): Promise<number> {
  try {
    const options = parseLockOptions(args);
    if (options.help) {
      process.stdout.write([
        `Usage: ${cliName} providers lock [options] [providers...]`,
        '',
        'Options:',
        '  -platform=OS_ARCH       Add checksums for a target platform (repeatable)',
        '  -fs-mirror=PATH         Read packages from a filesystem mirror',
        '  -net-mirror=URL         Read packages from an HTTPS network mirror',
        '  -enable-plugin-cache    Use the configured provider package cache',
        '  -var NAME=VALUE         Set a constant module input variable',
        '  -var-file=PATH          Load module input variables from a file',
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
    const lockOptions: ProviderLockOptions = {
      directory: options.directory,
      launchDirectory,
      platforms: options.platforms,
      providers: options.providers,
      enablePluginCache: options.enablePluginCache,
      ...(options.filesystemMirror ? { filesystemMirror: options.filesystemMirror } : {}),
      ...(options.networkMirror ? { networkMirror: options.networkMirror } : {}),
    };
    const result = await lockProviderRequirements(requirements, lockOptions);
    process.stdout.write(`Locked ${result.providerCount} provider${result.providerCount === 1 ? '' : 's'} across ${result.packageCount} platform package${result.packageCount === 1 ? '' : 's'}.\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`Error locking providers: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function parseLockOptions(args: readonly string[]): LockOptions {
  const platforms: ProviderMirrorPlatform[] = [];
  const providers: string[] = [];
  const variableArguments: VariableArgument[] = [];
  let filesystemMirror: string | undefined;
  let networkMirror: URL | undefined;
  let enablePluginCache = false;
  let help = false;
  let directory = resolve(process.cwd());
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
    } else if (!positionalOnly && argument === '-fs-mirror') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -fs-mirror requires a directory.');
      filesystemMirror = value;
      index += 1;
    } else if (!positionalOnly && argument.startsWith('-fs-mirror=')) {
      filesystemMirror = argument.slice('-fs-mirror='.length);
      if (!filesystemMirror) throw new Error('Option -fs-mirror requires a directory.');
    } else if (!positionalOnly && argument === '-net-mirror') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -net-mirror requires a URL.');
      networkMirror = parseNetworkMirror(value);
      index += 1;
    } else if (!positionalOnly && argument.startsWith('-net-mirror=')) {
      networkMirror = parseNetworkMirror(argument.slice('-net-mirror='.length));
    } else if (!positionalOnly && argument === '-enable-plugin-cache') {
      enablePluginCache = true;
    } else if (!positionalOnly && argument.startsWith('-enable-plugin-cache=')) {
      const value = argument.slice('-enable-plugin-cache='.length);
      if (value !== 'true' && value !== 'false') throw new Error('Option -enable-plugin-cache accepts true or false.');
      enablePluginCache = value === 'true';
    } else if (!positionalOnly && argument === '-test-directory') {
      if (!args[index + 1]) throw new Error('Option -test-directory requires a directory.');
      index += 1;
    } else if (!positionalOnly && argument.startsWith('-test-directory=')) {
      if (!argument.slice('-test-directory='.length)) throw new Error('Option -test-directory requires a directory.');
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
      throw new Error(`Option ${JSON.stringify(argument)} is not supported by providers lock.`);
    } else {
      providers.push(argument);
    }
  }

  if (filesystemMirror && networkMirror) throw new Error('Options -fs-mirror and -net-mirror cannot be used together.');
  if (platforms.length === 0) platforms.push(currentPlatform());
  const uniquePlatforms = [...new Map(platforms.map((item) => [`${item.os}_${item.architecture}`, item])).values()];
  return {
    directory,
    platforms: uniquePlatforms,
    providers,
    variableArguments,
    enablePluginCache,
    help,
    ...(filesystemMirror ? { filesystemMirror } : {}),
    ...(networkMirror ? { networkMirror } : {}),
  };
}

function parsePlatform(value: string): ProviderMirrorPlatform {
  const match = /^([A-Za-z0-9]+)_([A-Za-z0-9]+)$/.exec(value);
  if (!match?.[1] || !match[2]) throw new Error(`Target platform ${JSON.stringify(value)} must use the OS_ARCH format.`);
  return { os: match[1].toLowerCase(), architecture: match[2].toLowerCase() };
}

function parseNetworkMirror(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new Error(`Network mirror URL ${JSON.stringify(value)} is invalid.`, { cause: error });
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Option -net-mirror requires an HTTPS base URL without embedded credentials, query, or fragment.');
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

function currentPlatform(): ProviderMirrorPlatform {
  const currentOs = platform();
  const currentArchitecture = arch();
  return {
    os: currentOs === 'win32' ? 'windows' : currentOs === 'darwin' ? 'darwin' : currentOs,
    architecture: currentArchitecture === 'x64' ? 'amd64' : currentArchitecture === 'ia32' ? '386' : currentArchitecture,
  };
}
