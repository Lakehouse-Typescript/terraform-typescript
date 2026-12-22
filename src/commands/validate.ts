import { isAbsolute, relative, resolve, sep } from 'node:path';
import { loadConfiguration, type ConfigurationLoadResult } from '../config/loader.js';
import { loadQueryConfiguration } from '../config/query-loader.js';
import { formatDiagnostic, type Diagnostic } from '../hcl/diagnostic.js';
import type { SourcePosition, SourceRange } from '../hcl/source.js';
import { configurationFileSourceMap, validateInstalledProviderConfiguration } from './provider-validation.js';
import { loadAutomaticVariableValues, loadVariableFile } from '../config/variables.js';
import { parseVariableOverride } from '../operations/planning.js';
import type { TerraformValue } from '../runtime/value.js';
import { validateTestFiles } from './test-file-validation.js';
import { validateConfigurationReferences } from '../config/static-references.js';

export type ValidateVariableArgument =
  | { readonly kind: 'assignment'; readonly name: string; readonly value: TerraformValue }
  | { readonly kind: 'file'; readonly filename: string };

export interface ValidateOptions {
  readonly json?: boolean;
  readonly variableArguments?: readonly ValidateVariableArgument[];
  readonly noTests?: boolean;
  readonly testDirectory?: string;
  readonly query?: boolean;
}

export interface ParsedValidateArguments {
  readonly directory?: string;
  readonly options: ValidateOptions;
}

export function parseValidateArguments(args: readonly string[]): ParsedValidateArguments {
  let json = false;
  let noTests = false;
  let query = false;
  let testDirectory = 'tests';
  let directory: string | undefined;
  const variableArguments: ValidateVariableArgument[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '-json') {
      json = true;
    } else if (argument === '-no-color') {
      continue;
    } else if (argument === '-query' || argument === '-query=true') {
      query = true;
    } else if (argument === '-query=false') {
      query = false;
    } else if (argument === '-no-tests') {
      noTests = true;
    } else if (argument === '-no-tests=true') {
      noTests = true;
    } else if (argument === '-no-tests=false') {
      noTests = false;
    } else if (argument === '-test-directory') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) throw new Error('Option -test-directory requires a directory path.');
      testDirectory = value;
      index += 1;
    } else if (argument.startsWith('-test-directory=')) {
      testDirectory = argument.slice('-test-directory='.length);
      if (!testDirectory) throw new Error('Option -test-directory requires a directory path.');
    } else if (argument === '-var') {
      const assignment = args[index + 1];
      if (!assignment || assignment.startsWith('-')) throw new Error('Option -var requires a name=value assignment.');
      variableArguments.push({ kind: 'assignment', ...parseVariableOverride(assignment) });
      index += 1;
    } else if (argument.startsWith('-var=')) {
      variableArguments.push({ kind: 'assignment', ...parseVariableOverride(argument.slice('-var='.length)) });
    } else if (argument === '-var-file') {
      const filename = args[index + 1];
      if (!filename || filename.startsWith('-')) throw new Error('Option -var-file requires a path.');
      variableArguments.push({ kind: 'file', filename });
      index += 1;
    } else if (argument.startsWith('-var-file=')) {
      const filename = argument.slice('-var-file='.length);
      if (!filename) throw new Error('Option -var-file requires a path.');
      variableArguments.push({ kind: 'file', filename });
    } else if (argument.startsWith('-')) {
      throw new Error(`Unsupported validate option ${JSON.stringify(argument)}.`);
    } else if (directory === undefined) {
      directory = argument;
    } else {
      throw new Error('Too many command line arguments. Expected at most one directory.');
    }
  }
  return {
    ...(directory === undefined ? {} : { directory }),
    options: { json, variableArguments, noTests, testDirectory, query },
  };
}

export async function validateCommand(
  directory = process.cwd(),
  options: ValidateOptions = {},
): Promise<number> {
  let result: ConfigurationLoadResult;
  try {
    const load = options.query ? loadQueryConfiguration : loadConfiguration;
    result = await load(resolve(directory), { checkCoreVersion: true, ...(options.json ? { includeSource: true } : {}) });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error loading configuration: ${detail}\n`);
    return 1;
  }

  const diagnostics = [...result.diagnostics];
  diagnostics.push(...validateConfigurationReferences(result.files.flatMap((file) => file.parseResult?.body.items ?? [])));
  const sources = new Map(configurationFileSourceMap(result));
  if (!options.noTests && !diagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
    const testValidation = await validateTestFiles(resolve(directory), options.testDirectory ?? 'tests');
    diagnostics.push(...testValidation.diagnostics);
    for (const [filename, source] of testValidation.sources) sources.set(filename, source);
  }
  let variableValues = new Map<string, TerraformValue>();
  try {
    variableValues = await loadAutomaticVariableValues(resolve(directory));
    for (const argument of options.variableArguments ?? []) {
      if (argument.kind === 'file') {
        for (const [name, value] of await loadVariableFile(resolve(directory, argument.filename))) {
          variableValues.set(name, value);
        }
      } else {
        variableValues.set(argument.name, argument.value);
      }
    }
  } catch (error) {
    diagnostics.push({
      severity: 'error',
      summary: 'Could not load variable values',
      detail: errorMessage(error),
    });
  }
  if (!diagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
    const providerValidation = await validateInstalledProviderConfiguration(result, resolve(directory), {
      ...(options.json ? { includeSource: true } : {}),
      variables: variableValues,
    });
    diagnostics.push(...providerValidation.diagnostics);
    for (const [filename, source] of providerValidation.sources) sources.set(filename, source);
  }

  const errors = diagnostics.filter((diagnostic) => diagnostic.severity === 'error').length;
  const warnings = diagnostics.filter((diagnostic) => diagnostic.severity === 'warning').length;
  if (options.json) {
    process.stdout.write(`${JSON.stringify({
      format_version: '1.0',
      valid: errors === 0,
      error_count: errors,
      warning_count: warnings,
      diagnostics: diagnostics.map((diagnostic) => renderJsonDiagnostic(diagnostic, result, sources)),
    }, null, 2)}\n`);
    return errors > 0 ? 1 : 0;
  }

  for (const diagnostic of diagnostics) {
    process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
  }
  if (errors > 0) return 1;

  process.stdout.write('Success! The configuration is valid.\n');
  return 0;
}

function renderJsonDiagnostic(
  diagnostic: Diagnostic,
  result: ConfigurationLoadResult,
  sources: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    severity: diagnostic.severity,
    summary: diagnostic.summary,
    ...(diagnostic.detail === undefined ? {} : { detail: diagnostic.detail }),
  };
  if (!diagnostic.range) return base;

  const absoluteFilename = isAbsolute(diagnostic.range.filename)
    ? resolve(diagnostic.range.filename)
    : resolve(result.directory, diagnostic.range.filename);
  const source = sources.get(absoluteFilename);
  const relativeFilename = relative(process.cwd(), absoluteFilename).split(sep).join('/') || diagnostic.range.filename;
  base.range = {
    filename: relativeFilename,
    start: renderPosition(diagnostic.range.start, source),
    end: renderPosition(diagnostic.range.end, source),
  };
  if (source !== undefined) base.snippet = renderSnippet(source, diagnostic.range);
  return base;
}

function renderPosition(position: SourcePosition, source: string | undefined): Record<string, number> {
  return {
    line: position.line,
    column: position.column,
    byte: source === undefined ? position.offset : Buffer.byteLength(source.slice(0, position.offset), 'utf8'),
  };
}

export function renderSnippet(source: string, range: SourceRange): Record<string, unknown> {
  const lines = source.split(/\r\n|\n|\r/);
  const firstLine = Math.max(1, Math.min(range.start.line, lines.length) - 1);
  const lastLine = Math.min(lines.length, Math.max(range.start.line, range.end.line) + 1);
  const code = lines.slice(firstLine - 1, lastLine).join('\n');
  const codeLength = Array.from(code).length;
  const highlightOffset = (position: SourcePosition): number => {
    const line = Math.min(Math.max(position.line, firstLine), lastLine);
    let offset = 0;
    for (let current = firstLine; current < line; current += 1) {
      offset += Array.from(lines[current - 1] ?? '').length + 1;
    }
    offset += Math.max(0, position.column - 1);
    return Math.min(offset, codeLength);
  };

  return {
    context: null,
    code,
    start_line: firstLine,
    highlight_start_offset: highlightOffset(range.start),
    highlight_end_offset: highlightOffset(range.end),
    values: [],
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
