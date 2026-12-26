import { cliName } from '../cli-name.js';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { arch, platform } from 'node:os';
import { join } from 'node:path';
import type { Expression } from '../hcl/ast.js';
import { formatDiagnostic, type Diagnostic } from '../hcl/diagnostic.js';
import { parseHclJson, type JsonValue } from '../hcl/json.js';
import { parseHcl } from '../hcl/parser.js';
import type { SourceRange } from '../hcl/source.js';
import { isIgnoredConfigurationFile } from '../config/overrides.js';
import { renderProviderLockFile } from '../providers/lock-format.js';
import { lockProviderRequirements, type ProviderMirrorPlatform } from '../providers/registry.js';
import { normalizeProviderSource, readLockedProviderSelections, type ProviderRequirement } from '../providers/schema.js';
import { renderSnippet } from './validate.js';

interface StackRequirements {
  readonly requirements: readonly ProviderRequirement[];
  readonly diagnostics: readonly Diagnostic[];
  readonly sources: ReadonlyMap<string, string>;
}

export interface StackLockOutput {
  readonly stdout: (message: string) => void;
  readonly stderr: (message: string) => void;
}

export const standardOutput: StackLockOutput = {
  stdout: (message) => { process.stdout.write(message); },
  stderr: (message) => { process.stderr.write(message); },
};

export async function readStackProviderRequirements(directory: string): Promise<StackRequirements> {
  const requirements: ProviderRequirement[] = [];
  const diagnostics: Diagnostic[] = [];
  const sources = new Map<string, string>();
  const entries = await readdir(directory, { withFileTypes: true });
  const filenames = entries.filter((entry) => (entry.isFile() || entry.isSymbolicLink())
    && !isIgnoredConfigurationFile(entry.name) && /\.tfcomponent\.(hcl|json)$/.test(entry.name))
    .map((entry) => entry.name).sort();

  for (const filename of filenames) {
    const source = await readFile(join(directory, filename), 'utf8');
    sources.set(filename, source);
    if (filename.endsWith('.json')) {
      const parsed = parseHclJson(source, filename);
      diagnostics.push(...parsed.diagnostics);
      if (parsed.value?.kind !== 'object') {
        diagnostics.push({ severity: 'error', summary: 'Stack configuration must be a JSON object',
          ...(parsed.value ? { range: parsed.value.range } : {}) });
        continue;
      }
      for (const property of parsed.value.properties) {
        if (property.key !== 'required_providers') continue;
        const blocks = property.value.kind === 'array' ? property.value.items : [property.value];
        for (const block of blocks) {
          if (block.kind !== 'object') {
            invalid('Invalid required_providers block', 'The block must be a JSON object.', block.range);
            continue;
          }
          for (const entry of block.properties) {
            if (entry.key === '//') continue;
            const fields = entry.value.kind === 'object' ? entry.value.properties : [];
            const field = (name: string): string | undefined => jsonString(fields.find((item) => item.key === name)?.value);
            addRequirement(entry.key, field('source'), field('version'), entry.value.range);
          }
        }
      }
    } else {
      const parsed = parseHcl(source, filename);
      diagnostics.push(...parsed.diagnostics);
      for (const block of parsed.body.items) {
        if (block.kind !== 'block' || block.type !== 'required_providers') continue;
        if (block.labels.length) invalid('Invalid required_providers block', 'This block does not accept labels.', block.range);
        for (const entry of block.body.items) {
          if (entry.kind !== 'attribute' || entry.value.kind !== 'object') {
            invalid('Invalid provider requirement', 'A static object with a source and version is required.', entry.range);
            continue;
          }
          const fields = new Map<string, string | undefined>();
          for (const field of entry.value.items) {
            const key = expressionName(field.key);
            if (key) fields.set(key, literalString(field.value));
          }
          addRequirement(entry.name, fields.get('source'), fields.get('version'), entry.range);
        }
      }
    }
  }
  return { requirements, diagnostics, sources };

  function invalid(summary: string, detail: string, range: SourceRange): void {
    diagnostics.push({ severity: 'error', summary, detail, range });
  }

  function addRequirement(localName: string, source: string | undefined, version: string | undefined, range: SourceRange): void {
    if (!source) {
      invalid('Missing required attribute', 'The "source" attribute is required.', range);
      return;
    }
    let normalized: string;
    try {
      normalized = normalizeProviderSource(source);
    } catch (error) {
      invalid('Invalid provider source', error instanceof Error ? error.message : String(error), range);
      return;
    }
    if (!normalized.startsWith('terraform.io/builtin/') && !version) {
      invalid('Missing required attribute', 'The "version" attribute is required for non-built-in providers.', range);
      return;
    }
    requirements.push({ localName, source: normalized, ...(version ? { constraints: version } : {}) });
  }
}

export async function stacksProvidersLockCommand(
  args: readonly string[], launchDirectory: string, output: StackLockOutput = standardOutput,
): Promise<number> {
  let json = false;
  let platforms: ProviderMirrorPlatform[] = [];
  try {
    for (let index = 0; index < args.length; index += 1) {
      const argument = args[index]!;
      if (argument === '-help' || argument === '--help' || argument === '-usage') {
        output.stdout(`Usage: ${cliName} stacks providers-lock [options]\n\n  -platform=OS_ARCH  Add a target platform (repeatable)\n  -json              Emit machine-readable output\n`);
        return 0;
      }
      if (argument === '-json' || argument === '-json=true') json = true;
      else if (argument === '-json=false') json = false;
      else if (argument === '-platform' || argument.startsWith('-platform=')) {
        const value = argument === '-platform' ? args[++index] : argument.slice('-platform='.length);
        const match = value && /^([a-zA-Z0-9]+)_([a-zA-Z0-9]+)$/.exec(value);
        if (!match?.[1] || !match[2]) throw new Error('Option -platform requires an OS_ARCH value.');
        platforms.push({ os: match[1].toLowerCase(), architecture: match[2].toLowerCase() });
      } else if (argument !== '-no-color') throw new Error(`Unknown providers-lock option ${JSON.stringify(argument)}.`);
    }
    if (!platforms.length) platforms = stackLockDefaultPlatforms();
    platforms = [...new Map(platforms.map((target) => [`${target.os}_${target.architecture}`, target])).values()];
    const directory = process.cwd();
    const configuration = await readStackProviderRequirements(directory);
    for (const diagnostic of configuration.diagnostics) printDiagnostic(diagnostic, json, output, configuration.sources);
    if (configuration.diagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
      printResult(false, json, output);
      return 1;
    }
    await lockProviderRequirements(configuration.requirements, { directory, launchDirectory, platforms });
    await writeStackProviderLockFile(directory);
    printResult(true, json, output);
    return 0;
  } catch (error) {
    printDiagnostic({ severity: 'error', summary: 'Error locking providers', detail: error instanceof Error ? error.message : String(error) }, json, output);
    printResult(false, json, output);
    return 1;
  }
}

export function stackLockDefaultPlatforms(targetPlatform = platform(), targetArchitecture = arch()): ProviderMirrorPlatform[] {
  const os = targetPlatform === 'win32' ? 'windows' : targetPlatform;
  const architecture = targetArchitecture === 'x64' ? 'amd64'
    : targetArchitecture === 'ia32' ? '386' : targetArchitecture;
  return [{ os: 'linux', architecture: 'amd64' }, { os, architecture }];
}

export function expressionName(expression: Expression): string | undefined {
  if (expression.kind === 'variable') return expression.name;
  if (expression.kind === 'literal' && expression.literalType === 'string') return String(expression.value);
  if (expression.kind === 'traversal' && !expression.steps.length) return expression.root;
  if (expression.kind === 'group') return expressionName(expression.expression);
  return undefined;
}

export function literalString(expression: Expression): string | undefined {
  if (expression.kind === 'group') return literalString(expression.expression);
  if (expression.kind !== 'literal' || expression.literalType !== 'string') return undefined;
  const value = String(expression.value);
  return /\$\{|%\{/.test(value) ? undefined : value;
}

export function jsonString(value: JsonValue | undefined): string | undefined {
  return value?.kind === 'string' && !/\$\{|%\{/.test(value.value) ? value.value : undefined;
}

export function printDiagnostic(
  diagnostic: Diagnostic, json: boolean, output: StackLockOutput, sources?: ReadonlyMap<string, string>,
): void {
  if (!json) {
    output.stderr(`${formatDiagnostic(diagnostic)}\n`);
    return;
  }
  const { severity, summary, detail, range } = diagnostic;
  const source = range ? sources?.get(range.filename) : undefined;
  const position = (offset: number, line: number, column: number): Record<string, number> => ({
    byte: source === undefined ? offset : Buffer.byteLength(source.slice(0, offset)), line, column,
  });
  output.stdout(JSON.stringify({ '@level': severity, '@message': `${severity === 'error' ? 'Error' : 'Warning'}: ${summary}`,
    '@module': 'terraform.stacks.ui', '@timestamp': new Date().toISOString(),
    diagnostic: { severity, summary, ...(detail ? { detail } : {}), ...(range ? { range: { filename: range.filename,
      start: position(range.start.offset, range.start.line, range.start.column),
      end: position(range.end.offset, range.end.line, range.end.column) },
      ...(source === undefined ? {} : { snippet: renderSnippet(source, range) }) } : {}) } }) + '\n');
}

export async function writeStackProviderLockFile(directory: string): Promise<void> {
  const selections = await readLockedProviderSelections(directory);
  const filename = join(directory, '.terraform.lock.hcl');
  const temporary = filename + '.tmp-' + randomUUID();
  const stackSelections = new Map([...selections].map(([source, selection]) => [source, {
    version: selection.version, hashes: selection.hashes,
  }]));
  const content = renderProviderLockFile(stackSelections)
    .replace('"terraform init"', '"terraform stacks providers-lock"').trimEnd() + '\n';
  try {
    await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, filename);
  } finally { await rm(temporary, { force: true }); }
}

function printResult(success: boolean, json: boolean, output: StackLockOutput): void {
  const message = success ? 'Success! .terraform.lock.hcl has been created and/or updated.'
    : 'Failure! .terraform.lock.hcl could not be created and/or updated.';
  if (!json) {
    output.stdout(`${message}\n`);
    return;
  }
  output.stdout(JSON.stringify({ '@level': success ? 'info' : 'error', '@message': message,
    '@module': 'terraform.stacks.ui', '@timestamp': new Date().toISOString(),
    format_version: '1.0', providers_lock: { has_errors: !success, has_warnings: false, success },
    type: 'providers_lock_summary' }) + '\n');
}
