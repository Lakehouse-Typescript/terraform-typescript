import { cliName } from '../cli-name.js';
import { arch, endianness, platform } from 'node:os';
import { readLockedProviderVersions } from '../providers/schema.js';
import { TERRAFORM_CORE_VERSION, TERRAFORM_TYPESCRIPT_VERSION } from '../version.js';

export function terraformPlatform(): string {
  const operatingSystem = ({ win32: 'windows', sunos: 'solaris' } as Record<string, string>)[platform()] ?? platform();
  const architecture = ({ x64: 'amd64', ia32: '386', ppc64: endianness() === 'LE' ? 'ppc64le' : 'ppc64' } as Record<string, string>)[arch()] ?? arch();
  return `${operatingSystem}_${architecture}`;
}

export async function versionCommand(args: readonly string[]): Promise<number> {
  let json = false;
  for (const argument of args) {
    if (argument === '-help' || argument === '--help' || argument === '-h') {
      process.stdout.write(`Usage: ${cliName} version [options]\n\n  Display the implementation version and selected providers.\n\nOptions\n  -json  Output version information as JSON.\n`);
      return 0;
    }
    if (argument === '-no-color' || argument === '--no-color') continue;
    if (argument === '--' || !argument.startsWith('-')) break;
    const match = /^--?json(?:=(.*))?$/u.exec(argument);
    if (!match) {
      process.stderr.write(`Error: Failed to parse command-line flags\n\nUnknown option ${JSON.stringify(argument)}.\n`);
      return 1;
    }
    const value = match[1] ?? 'true';
    if (!/^(?:1|t|T|TRUE|true|True|0|f|F|FALSE|false|False)$/u.test(value)) {
      process.stderr.write(`Error: Failed to parse command-line flags\n\nInvalid boolean value ${JSON.stringify(value)} for -json.\n`);
      return 1;
    }
    json = ['1', 't', 'T', 'TRUE', 'true', 'True'].includes(value);
  }

  let selections: Map<string, string>;
  try {
    selections = await readLockedProviderVersions(process.cwd());
  } catch {
    selections = new Map();
  }
  const providers = Object.fromEntries([...selections.keys()].sort()
    .map((name): [string, string] => [name, selections.get(name)!]));
  const targetPlatform = terraformPlatform();
  if (json) {
    process.stdout.write(JSON.stringify({
      format_version: '1.0',
      terraform_version: TERRAFORM_CORE_VERSION,
      platform: targetPlatform,
      provider_selections: providers,
      terraform_outdated: false,
    }, null, 2) + '\n');
  } else {
    const lines = [
      `Terraform TypeScript v${TERRAFORM_TYPESCRIPT_VERSION} (compatibility target: Terraform CLI ${TERRAFORM_CORE_VERSION})`,
      `on ${targetPlatform}`,
      ...Object.entries(providers).map(([source, version]) => `+ provider ${source} v${version}`),
      '',
    ];
    process.stdout.write(lines.join('\n') + '\n');
  }
  return 0;
}
