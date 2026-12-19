import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { loadConfiguration } from '../config/loader.js';
import { collectProviderRequirements } from '../providers/schema.js';
import { installProviderRequirements } from '../providers/registry.js';
import { installModuleTree } from '../modules/installer.js';
import { configureStateBackend, currentWorkspace, setCurrentWorkspace } from '../state/local-backend.js';
import { initializeStateLocation } from '../state/backend.js';
import { migrateStateLocations } from '../state/migrate.js';
import { parseBackendConfigAssignment, readBackendConfigFile } from '../state/backend-config.js';
import { discoverTestModules } from './test-modules.js';

interface InitOptions {
  readonly directory: string;
  readonly launchDirectory: string;
  readonly upgrade: boolean;
  readonly lockfileReadonly: boolean;
  readonly backend: boolean;
  readonly getModules: boolean;
  readonly testDirectory: string;
  readonly backendConfigArguments: readonly string[];
  readonly reconfigure: boolean;
  readonly migrateState: boolean;
  readonly forceCopy: boolean;
  readonly input: boolean;
  readonly pluginDirectories: readonly string[];
}

export async function initCommand(args: readonly string[] = [], launchDirectory = process.cwd()): Promise<number> {
  try {
    const options = parseInitOptions(args, launchDirectory);
    await storePluginDirectories(options.directory, options.pluginDirectories);
    const configuration = await loadConfiguration(options.directory, { checkCoreVersion: true });
    if (configuration.diagnostics.length > 0) {
      for (const diagnostic of configuration.diagnostics) {
        process.stderr.write(`${diagnostic.summary}${diagnostic.detail ? `: ${diagnostic.detail}` : ''}\n`);
      }
      return 1;
    }
    const backendOverrides: Record<string, unknown> = {};
    if (options.backend) {
      for (const setting of options.backendConfigArguments) {
        if (setting.includes('=')) {
          const [name, value] = await parseBackendConfigAssignment(setting);
          backendOverrides[name] = value;
        } else {
          Object.assign(backendOverrides, await readBackendConfigFile(resolve(options.directory, setting)));
        }
      }
    }
    const selectedWorkspace = await currentWorkspace(options.directory);
    const backendSetup = options.backend
      ? await configureStateBackend(
        options.directory,
        configuration,
        selectedWorkspace,
        backendOverrides,
        { reconfigure: options.reconfigure, migrateState: options.migrateState },
      )
      : undefined;

    if (backendSetup?.sourceLocation) {
      const copied = await migrateStateLocations(backendSetup.sourceLocation, backendSetup.location, {
        currentWorkspace: selectedWorkspace,
        forceCopy: options.forceCopy,
        input: options.input,
      });
      if (backendSetup.location.http && selectedWorkspace !== 'default') {
        await setCurrentWorkspace(options.directory, 'default');
      }
      if (backendSetup.sourceLocation.hcp?.client.settings.mapping === 'name'
        && !backendSetup.location.hcp && selectedWorkspace !== 'default') {
        await setCurrentWorkspace(options.directory, 'default');
      }
      if (copied > 0) process.stdout.write(`Migrated state from ${backendSetup.sourceLocation.filename} to ${backendSetup.location.filename}.\n`);
    }
    if (backendSetup) await backendSetup.persist();

    const moduleInstallation = options.getModules
      ? await installModuleTree(configuration, {
        directory: options.directory,
        launchDirectory: options.launchDirectory,
        testModules: await discoverTestModules(options.directory, options.testDirectory),
        ...(options.upgrade ? { upgrade: true } : {}),
      })
      : undefined;
    const moduleConfigurations = moduleInstallation?.configurations ?? [configuration];
    const requirements = moduleConfigurations.flatMap(collectProviderRequirements);
    await installProviderRequirements(requirements, {
      directory: options.directory,
      launchDirectory: options.launchDirectory,
      ...(options.upgrade ? { upgrade: true } : {}),
      ...(options.lockfileReadonly ? { lockfileReadonly: true } : {}),
      ...(options.pluginDirectories.length ? { pluginDirectories: options.pluginDirectories } : {}),
    });
    if (backendSetup) await initializeStateLocation(backendSetup.location);
    if (backendSetup?.location.hcp && backendSetup.location.workspace !== selectedWorkspace) {
      await setCurrentWorkspace(options.directory, backendSetup.location.workspace);
    }
    process.stdout.write('Terraform has been successfully initialized!\n');
    return 0;
  } catch (error) {
    process.stderr.write(`Error initializing Terraform: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function parseInitOptions(args: readonly string[], launchDirectory: string): InitOptions {
  let directory = process.cwd();
  let upgrade = false;
  let lockfileReadonly = false;
  let backend = true;
  let getModules = true;
  let testDirectory = 'tests';
  let reconfigure = false;
  let migrateState = false;
  let forceCopy = false;
  let input = true;
  const backendConfigArguments: string[] = [];
  const pluginDirectories: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '-upgrade') {
      upgrade = true;
    } else if (argument === '-lockfile=readonly') {
      lockfileReadonly = true;
    } else if (argument === '-lockfile') {
      const value = args[index + 1];
      if (value !== 'readonly') throw new Error('Option -lockfile accepts only the value readonly.');
      lockfileReadonly = true;
      index += 1;
    } else if (argument === '-chdir') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -chdir requires a directory.');
      directory = resolve(value);
      index += 1;
    } else if (argument.startsWith('-chdir=')) {
      directory = resolve(argument.slice('-chdir='.length));
    } else if (argument === '-test-directory' || argument.startsWith('-test-directory=')) {
      const value = argument === '-test-directory' ? args[++index] : argument.slice('-test-directory='.length);
      if (!value || value.startsWith('-')) throw new Error('Option -test-directory requires a directory path.');
      testDirectory = value;
    } else if (argument === '-plugin-dir' || argument.startsWith('-plugin-dir=')) {
      const value = argument === '-plugin-dir' ? args[++index] : argument.slice('-plugin-dir='.length);
      if (value === undefined) throw new Error('Option -plugin-dir requires a directory path.');
      pluginDirectories.push(value);
    } else if (argument === '-backend=false') {
      backend = false;
    } else if (argument === '-backend=true') {
      backend = true;
    } else if (argument === '-reconfigure') {
      reconfigure = true;
    } else if (argument === '-migrate-state') {
      migrateState = true;
    } else if (argument === '-force-copy') {
      forceCopy = true;
      migrateState = true;
    } else if (argument === '-backend-config') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -backend-config requires a file path or KEY=VALUE assignment.');
      backendConfigArguments.push(value);
      index += 1;
    } else if (argument.startsWith('-backend-config=')) {
      const value = argument.slice('-backend-config='.length);
      if (!value) throw new Error('Option -backend-config requires a file path or KEY=VALUE assignment.');
      backendConfigArguments.push(value);
    } else if (argument === '-get=false') {
      getModules = false;
    } else if (argument === '-get=true') {
      getModules = true;
    } else if (argument === '-input=false') {
      input = false;
    } else if (argument === '-input=true') {
      input = true;
    } else if (argument === '-no-color') {
      continue;
    } else if (argument.startsWith('-input=')) {
      const value = argument.slice('-input='.length);
      if (value !== 'true' && value !== 'false') throw new Error('Option -input must be true or false.');
      input = value === 'true';
    } else if (argument.startsWith('-no-color=')) {
      continue;
    } else if (argument.startsWith('-')) {
      throw new Error(`Unsupported init option ${JSON.stringify(argument)}.`);
    } else {
      throw new Error(`Unexpected init argument ${JSON.stringify(argument)}.`);
    }
  }
  if (upgrade && lockfileReadonly) throw new Error('Options -upgrade and -lockfile=readonly cannot be used together.');
  if (reconfigure && migrateState) throw new Error('Options -reconfigure and -migrate-state cannot be used together.');
  if (!backend && migrateState) throw new Error('Option -migrate-state requires backend initialization.');
  const testRoot = relative(directory, resolve(directory, testDirectory));
  if (testRoot === '..' || testRoot.startsWith(`..${sep}`) || isAbsolute(testRoot)) {
    throw new Error('Option -test-directory must select a directory beneath the configuration directory.');
  }
  return { directory, launchDirectory, upgrade, lockfileReadonly, backend, getModules, testDirectory, backendConfigArguments, reconfigure, migrateState, forceCopy, input, pluginDirectories };
}

async function storePluginDirectories(directory: string, directories: readonly string[]): Promise<void> {
  if (!directories.length) return;
  const dataDirectory = process.env.TF_DATA_DIR ? resolve(directory, process.env.TF_DATA_DIR) : join(directory, '.terraform');
  const filename = join(dataDirectory, 'plugin_path');
  if (directories.length === 1 && directories[0] === '') {
    try { await unlink(filename); } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    return;
  }
  await mkdir(dataDirectory, { recursive: true });
  await writeFile(filename, JSON.stringify(directories, null, 2), 'utf8');
}
