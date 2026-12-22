import { readdir, readFile } from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';
import { join } from 'node:path';
import type { Diagnostic } from '../hcl/diagnostic.js';
import { parseHclJson, type JsonValue } from '../hcl/json.js';
import { parseHcl, type ParseResult } from '../hcl/parser.js';
import { decodeJsonConfiguration } from './json-model.js';
import { applyConfigurationOverrides, isIgnoredConfigurationFile } from './overrides.js';
import { validateVariableDeclarations } from './validation.js';
import { validateCoreVersion } from './core-version.js';
import { validateCheckDeclarations } from './checks.js';

export interface ConfigurationFile {
  readonly filename: string;
  readonly format: 'hcl' | 'json';
  readonly source?: string;
  readonly parseResult?: ParseResult;
  readonly jsonDocument?: JsonValue;
  readonly diagnostics: readonly Diagnostic[];
}

export interface ConfigurationLoadResult {
  readonly directory: string;
  readonly files: readonly ConfigurationFile[];
  readonly diagnostics: readonly Diagnostic[];
}

export interface ConfigurationLoadOptions {
  readonly includeSource?: boolean;
  readonly checkCoreVersion?: boolean;
}

export async function loadConfiguration(
  directory: string,
  options: ConfigurationLoadOptions = {},
): Promise<ConfigurationLoadResult> {
  const entries = await readdir(directory, { withFileTypes: true });
  const filenames = entries
    .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && !isIgnoredConfigurationFile(entry.name)
      && (entry.name.endsWith('.tf') || entry.name.endsWith('.tf.json')))
    .map((entry) => entry.name)
    .sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  const files: ConfigurationFile[] = [];
  const diagnostics: Diagnostic[] = [];

  for (const filename of filenames) {
    const fullPath = join(directory, filename);
    const bytes = await readFile(fullPath);
    if (!isUtf8(bytes)) {
      const diagnostic: Diagnostic = {
        severity: 'error',
        summary: 'Invalid character encoding',
        detail: `Configuration file ${JSON.stringify(filename)} must be UTF-8 encoded.`,
      };
      files.push({ filename, format: filename.endsWith('.tf.json') ? 'json' : 'hcl', diagnostics: [diagnostic] });
      diagnostics.push(diagnostic);
      continue;
    }
    const source = bytes.toString('utf8');
    if (filename.endsWith('.tf.json')) {
      const parsed = parseHclJson(source, filename);
      const parseResult = decodeJsonConfiguration(parsed.value, filename);
      const fileDiagnostics = [...parsed.diagnostics, ...parseResult.diagnostics];
      files.push({
        filename,
        format: 'json',
        ...(options.includeSource ? { source } : {}),
        ...(parsed.value === undefined ? {} : { jsonDocument: parsed.value }),
        parseResult,
        diagnostics: fileDiagnostics,
      });
      diagnostics.push(...fileDiagnostics);
      continue;
    }

    const parseResult = parseHcl(source, filename);
    files.push({
      filename,
      format: 'hcl',
      ...(options.includeSource ? { source } : {}),
      parseResult,
      diagnostics: parseResult.diagnostics,
    });
    diagnostics.push(...parseResult.diagnostics);
  }

  const merged = applyConfigurationOverrides(files);
  const items = merged.files.flatMap((file) => file.parseResult?.body.items ?? []);
  const variableDiagnostics = validateVariableDeclarations(items);
  const versionDiagnostics = validateCoreVersion(items, options.checkCoreVersion ?? false);
  return { directory, files: merged.files, diagnostics: [...diagnostics, ...merged.diagnostics, ...variableDiagnostics, ...versionDiagnostics, ...validateCheckDeclarations(items)] };
}
