import { cliName } from '../cli-name.js';
import { arch, platform } from 'node:os';
import type { Diagnostic } from '../hcl/diagnostic.js';
import { installProviderRequirements, lockProviderRequirements } from '../providers/registry.js';
import { readLockedProviderSelections } from '../providers/schema.js';
import { installStackSources, StackBundleError } from '../stacks/bundle.js';
import { readStackConfiguration } from '../stacks/config.js';
import {
  printDiagnostic, readStackProviderRequirements, standardOutput, writeStackProviderLockFile, type StackLockOutput,
} from './stacks-lock.js';

const successMessage = 'Success! Configuration has been initialized and more commands can now be executed.';
const failureMessage = 'Failure! Could not initialize configuration.';

export async function stacksInitCommand(
  args: readonly string[], launchDirectory: string, output: StackLockOutput = standardOutput,
): Promise<number> {
  let json = false;
  let upgrade = false;
  const diagnostics: Diagnostic[] = [];
  let sources: ReadonlyMap<string, string> | undefined;
  try {
    for (const argument of args) {
      if (['-help', '--help', '-h', '-usage'].includes(argument)) {
        output.stdout(`Usage: ${cliName} stacks init [options]\n\n  -upgrade  Select the latest compatible versions\n  -json     Emit machine-readable output\n`);
        return 0;
      }
      if (argument === '-json' || argument === '-json=true') json = true;
      else if (argument === '-json=false') json = false;
      else if (argument === '-upgrade' || argument === '-upgrade=true') upgrade = true;
      else if (argument === '-upgrade=false') upgrade = false;
      else if (!['-no-color', '-no-color=true', '-no-color=false'].includes(argument)) {
        throw new Error('Unknown stacks init option ' + JSON.stringify(argument) + '.');
      }
    }
    const directory = process.cwd();
    const configuration = await readStackConfiguration(directory);
    sources = configuration.sources;
    diagnostics.push(...configuration.diagnostics);
    if (!diagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
      await installStackSources({ directory, launchDirectory, upgrade });
      const providers = await readStackProviderRequirements(directory);
      diagnostics.push(...providers.diagnostics.filter((diagnostic) => !diagnostics.includes(diagnostic)));
      if (!diagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
        const before = await readLockedProviderSelections(directory);
        if (json) {
          for (const requirement of new Map(providers.requirements.map((entry) => [entry.source, entry])).values()) {
            if (requirement.source.startsWith('terraform.io/builtin/')) continue;
            const label = requirement.source.replace(/^registry\.terraform\.io\//, '');
            const existing = before.get(requirement.source);
            if (!existing || upgrade) {
              event(output, 'provider_lock_event', 'Provider ' + JSON.stringify(label) + (existing ? ' will be re-locked.' : ' is new and will be locked.'));
            }
          }
        }
        const platforms = stackProviderPlatforms(platform(), arch());
        await lockProviderRequirements(providers.requirements, {
          directory, launchDirectory, platforms, upgrade, installPackages: true,
        });
        await installProviderRequirements(providers.requirements, { directory, launchDirectory });
        const current = await readLockedProviderSelections(directory);
        if (json) {
          for (const source of new Set(providers.requirements.map((entry) => entry.source))) {
            const selection = current.get(source);
            if (selection && (!before.has(source) || upgrade)) {
              const label = source.replace(/^registry\.terraform\.io\//, '');
              event(output, 'provider_fetch_event', 'Downloading ' + JSON.stringify(label) + '@' + JSON.stringify(selection.version) + '....');
            }
          }
        }
        await writeStackProviderLockFile(directory);
      }
    }
  } catch (error) {
    diagnostics.push(error instanceof StackBundleError ? error.diagnostic : {
      severity: 'error', summary: 'Error initializing configuration', detail: error instanceof Error ? error.message : String(error),
    });
  }
  for (const diagnostic of diagnostics) printDiagnostic(diagnostic, json, output, sources);
  const success = !diagnostics.some((diagnostic) => diagnostic.severity === 'error');
  const warnings = diagnostics.some((diagnostic) => diagnostic.severity === 'warning');
  const message = success ? successMessage : failureMessage;
  if (json) {
    output.stdout(JSON.stringify({ '@level': 'info', '@message': message,
      '@module': 'terraform.stacks.ui', '@timestamp': new Date().toISOString(),
      initialization: { has_errors: !success, has_warnings: warnings, success }, type: 'initialization_summary' }) + '\n');
  } else output.stdout(message + '\n');
  return success ? 0 : 1;
}

export function stackProviderPlatforms(hostPlatform: string, hostArchitecture: string): readonly { os: string; architecture: string }[] {
  const os = hostPlatform === 'win32' ? 'windows' : hostPlatform;
  const architecture = hostArchitecture === 'x64' ? 'amd64' : hostArchitecture === 'ia32' ? '386' : hostArchitecture;
  return [...new Map([
    { os: 'linux', architecture: 'amd64' },
    { os: 'linux', architecture: 'arm64' },
    { os, architecture },
  ].map((target) => [target.os + '_' + target.architecture, target])).values()];
}

function event(output: StackLockOutput, type: string, message: string): void {
  output.stdout(JSON.stringify({ '@level': 'info', '@message': message, '@module': 'terraform.stacks.ui',
    '@timestamp': new Date().toISOString(), type }) + '\n');
}
