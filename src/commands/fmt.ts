import { cliName } from '../cli-name.js';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { basename, extname, relative, resolve, sep } from 'node:path';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import { formatHcl } from '../hcl/formatter.js';
import { unifiedDiff } from './unified-diff.js';

interface FormatOptions {
  list: boolean;
  write: boolean;
  diff: boolean;
  check: boolean;
  recursive: boolean;
  targets: string[];
}

const acceptedExtensions = new Set(['.tf', '.tfvars']);
type FormatKind = 'terraform' | 'stacks';

export async function fmtCommand(args: readonly string[], kind: FormatKind = 'terraform'): Promise<number> {
  const options = parseOptions(args, kind);
  if (options.help) {
    process.stdout.write([
      `Usage: ${cliName} ${kind === 'stacks' ? 'stacks ' : ''}fmt [options] [DIR|FILE ...]`,
      '',
      `Format Terraform ${kind === 'stacks' ? 'Stacks ' : ''}configuration files.`,
      '',
      'Options:',
      '  -list=true       List files whose formatting differs (default true)',
      '  -write=true      Write formatted files to disk (default true)',
      '  -diff            Display formatting changes as a unified diff',
      '  -check           Check whether files are formatted and return status 3 if not',
      '  -recursive       Format files in subdirectories',
      '  -no-color        Accepted for CLI compatibility',
      '  -help            Show this help',
      '',
    ].join('\n'));
    return 0;
  }
  if (options.error) {
    process.stderr.write(`${options.error}\n`);
    return 1;
  }

  if (options.targets.length === 1 && options.targets[0] === '-') {
    const bytes = readFileSync(0);
    if (!isUtf8(bytes)) {
      process.stderr.write('Invalid character encoding. All input files must be UTF-8 encoded.\n');
      return 2;
    }
    const source = bytes.toString('utf8');
    const result = formatHcl(source, '<stdin>');
    if (reportDiagnostics(result.diagnostics)) return 2;
    const changed = result.formatted !== source;
    if (options.check) return changed ? 3 : 0;
    if (options.diff) {
      if (changed) process.stdout.write(unifiedDiff('<stdin>', source, result.formatted));
    } else writeFormatted(result.formatted);
    return 0;
  }
  if (options.targets.includes('-')) {
    process.stderr.write('Standard input can be formatted only as the single target "-".\n');
    return 1;
  }

  const targets = options.targets.length > 0 ? options.targets : ['.'];
  const files: string[] = [];
  try {
    for (const target of targets) await collectFiles(resolve(target), options.recursive, files, kind);
  } catch (error) {
    process.stderr.write(`Error discovering configuration files: ${message(error)}\n`);
    return 2;
  }

  let needsFormatting = false;
  for (const filename of [...new Set(files)].sort((left, right) => left.localeCompare(right))) {
    let source: string;
    try {
      const bytes = await readFile(filename);
      if (!isUtf8(bytes)) {
        process.stderr.write(`Error formatting ${filename}: Invalid character encoding. All input files must be UTF-8 encoded.\n`);
        return 2;
      }
      source = bytes.toString('utf8');
    } catch (error) {
      process.stderr.write(`Error reading ${filename}: ${message(error)}\n`);
      return 2;
    }
    const result = formatHcl(source, filename);
    if (reportDiagnostics(result.diagnostics)) return 2;
    if (kind === 'terraform' && !options.list && !options.write && !options.diff && !options.check) writeFormatted(result.formatted);
    if (result.formatted === source) continue;
    needsFormatting = true;

    const displayName = relative(process.cwd(), filename).split(sep).join('/') || basename(filename);
    if (options.list) process.stdout.write(`${displayName}\n`);
    if (options.diff) process.stdout.write(unifiedDiff(displayName, source, result.formatted));
    if (options.write && !options.check) {
      try {
        await writeFile(filename, result.formatted, 'utf8');
      } catch (error) {
        process.stderr.write(`Error writing ${filename}: ${message(error)}\n`);
        return 2;
      }
    }
  }
  return options.check && needsFormatting ? 3 : 0;
}

function writeFormatted(source: string): void {
  process.stdout.write(source.endsWith('\n') ? source : source + '\n');
}

function parseOptions(args: readonly string[], kind: FormatKind): FormatOptions & { help: boolean; error?: string } {
  const options: FormatOptions & { help: boolean; error?: string } = {
    list: true,
    write: true,
    diff: false,
    check: false,
    recursive: false,
    targets: [],
    help: false,
  };
  for (const argument of args) {
    if (argument === '-help' || argument === '--help' || argument === '-h' || (kind === 'stacks' && argument === '-usage')) options.help = true;
    else if (argument === '-diff') options.diff = true;
    else if (argument === '-check') {
      options.check = true;
      options.write = false;
    } else if (argument === '-recursive') options.recursive = true;
    else if (argument === '-no-color' || argument === '-no-color=true' || argument === '-no-color=false') continue;
    else if (argument === '-list' || argument === '-list=true') options.list = true;
    else if (argument === '-list=false') options.list = false;
    else if (argument === '-write' || argument === '-write=true') options.write = true;
    else if (argument === '-write=false') options.write = false;
    else if (argument === '-') options.targets.push(argument);
    else if (argument.startsWith('-')) {
      options.error = `Unknown fmt option: ${argument}`;
      return options;
    } else options.targets.push(argument);
  }
  if (options.check) options.write = false;
  return options;
}

async function collectFiles(path: string, recursive: boolean, result: string[], kind: FormatKind): Promise<void> {
  const info = await stat(path);
  if (info.isFile()) {
    if (isTerraformSource(path, kind)) result.push(path);
    else if (kind === 'stacks') throw new Error(`Unsupported file extension for ${JSON.stringify(path)}. Expected .tfcomponent.hcl or .tfdeploy.hcl.`);
    return;
  }
  if (!info.isDirectory()) return;
  const entries = await readdir(path, { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const entryPath = resolve(path, entry.name);
    if (entry.isFile() && isTerraformSource(entry.name, kind)) result.push(entryPath);
    else if (recursive && entry.isDirectory() && entry.name !== '.terraform' && entry.name !== '.git') {
      await collectFiles(entryPath, true, result, kind);
    }
  }
}

function isTerraformSource(path: string, kind: FormatKind): boolean {
  const filename = basename(path);
  if (kind === 'stacks') return filename.endsWith('.tfcomponent.hcl') || filename.endsWith('.tfdeploy.hcl');
  return acceptedExtensions.has(extname(filename))
    || filename.endsWith('.tftest.hcl')
    || filename.endsWith('.tfmock.hcl')
    || filename.endsWith('.tfquery.hcl');
}

function reportDiagnostics(diagnostics: readonly import('../hcl/diagnostic.js').Diagnostic[]): boolean {
  if (diagnostics.length === 0) return false;
  for (const diagnostic of diagnostics) process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
  return true;
}



function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
