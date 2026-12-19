import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Diagnostic } from '../hcl/diagnostic.js';
import type { Block, BodyItem, TraversalExpression } from '../hcl/ast.js';
import { parseHclJson } from '../hcl/json.js';
import { tokenize } from '../hcl/lexer.js';
import { parseHcl } from '../hcl/parser.js';
import { referencesInBody } from '../hcl/references.js';
import type { SourceRange } from '../hcl/source.js';
import { decodeJsonQueryFile } from './json-model.js';
import { loadConfiguration, type ConfigurationFile, type ConfigurationLoadOptions, type ConfigurationLoadResult } from './loader.js';
import { isIgnoredConfigurationFile } from './overrides.js';
import { validateVariableDeclarations } from './validation.js';

export async function loadQueryConfiguration(directory: string, options: ConfigurationLoadOptions = {}): Promise<ConfigurationLoadResult> {
  const configuration = await loadConfiguration(directory, { ...options, includeSource: true });
  const entries = await readdir(directory, { withFileTypes: true });
  const names = entries.filter((entry) => (entry.isFile() || entry.isSymbolicLink())
    && !isIgnoredConfigurationFile(entry.name)
    && (entry.name.endsWith('.tfquery.hcl') || entry.name.endsWith('.tfquery.json')))
    .map((entry) => entry.name).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  const files: ConfigurationFile[] = [...configuration.files];
  const diagnostics: Diagnostic[] = [...configuration.diagnostics];
  const queryItems: BodyItem[] = [];
  for (const filename of names) {
    const source = await readFile(join(directory, filename), 'utf8');
    if (filename.endsWith('.json')) {
      const parsed = parseHclJson(source, filename);
      const parseResult = decodeJsonQueryFile(parsed.value, filename);
      const fileDiagnostics = [...parsed.diagnostics, ...parseResult.diagnostics];
      files.push({ filename, format: 'json', source, ...(parsed.value ? { jsonDocument: parsed.value } : {}), parseResult, diagnostics: fileDiagnostics });
      diagnostics.push(...fileDiagnostics);
    } else {
      const parseResult = parseHcl(source, filename);
      files.push({ filename, format: 'hcl', source, parseResult, diagnostics: parseResult.diagnostics });
      diagnostics.push(...parseResult.diagnostics);
    }
    const items = files.at(-1)?.parseResult?.body.items ?? [];
    queryItems.push(...items);
    for (const item of items) {
      if (item.kind !== 'block' || !['list', 'provider', 'variable', 'locals'].includes(item.type)) {
        diagnostics.push({ severity: 'error', summary: 'Invalid block type in query file.', range: item.range });
      }
    }
  }
  const queryNames = new Set(names);
  const allItems = [...configuration.files.flatMap((file) => file.parseResult?.body.items ?? []), ...queryItems];
  diagnostics.push(...validateVariableDeclarations(allItems).filter((diagnostic) => diagnostic.range && queryNames.has(diagnostic.range.filename)));
  diagnostics.push(...validateListTraversals(allItems, new Map(files.map((file) => [file.filename, file.source ?? '']))));
  return { directory, files, diagnostics };
}

function validateListTraversals(items: readonly BodyItem[], sources: ReadonlyMap<string, string>): readonly Diagnostic[] {
  const blocks = items.filter((item): item is Block => item.kind === 'block');
  const lists = new Map(blocks.filter((block) => block.type === 'list' && block.labels.length === 2)
    .map((block) => [`${block.labels[0]}.${block.labels[1]}`, block]));
  const diagnostics: Diagnostic[] = [];
  for (const block of blocks) for (const reference of referencesInBody(block)) {
    if (reference.root !== 'list') continue;
    const [type, name] = reference.steps;
    if (type?.kind !== 'attribute' || name?.kind !== 'attribute') continue;
    const list = lists.get(`${type.name}.${name.name}`);
    if (!list) continue;
    const steps = reference.steps.slice(2);
    const expanded = list.body.items.some((item) => item.kind === 'attribute' && (item.name === 'count' || item.name === 'for_each'));
    if (expanded && steps[0]?.kind === 'index') steps.shift();
    const [data, index, result] = steps;
    if (data?.kind === 'splat') continue;
    let detail: string | undefined;
    if (data && (data.kind !== 'attribute' || data.name !== 'data')) {
      detail = 'The first step in the traversal for a list resource must be an attribute "data".';
    } else if (index?.kind === 'splat') {
      continue;
    } else if (index && index.kind !== 'index') {
      detail = 'The second step in the traversal for a list resource must be an index.';
    } else if (result && (result.kind !== 'attribute' || !['state', 'identity'].includes(result.name))) {
      detail = 'The third step in the traversal for a list resource must be an attribute "state" or "identity".';
    }
    if (detail) diagnostics.push({ severity: 'error', summary: 'Invalid list resource traversal', detail,
      range: listAddressRange(reference, sources.get(reference.range.filename), expanded) });
  }
  return diagnostics;
}

function listAddressRange(reference: TraversalExpression, source: string | undefined, expanded: boolean): SourceRange {
  if (!source) return reference.range;
  const { start, end, filename } = reference.range;
  const tokens = tokenize(source.slice(start.offset, end.offset), filename).tokens;
  if (tokens[0]?.text !== 'list' || tokens[1]?.text !== '.' || tokens[3]?.text !== '.' || !tokens[4]) return reference.range;
  let last = tokens[4]!;
  if (expanded && tokens[5]?.text === '[') {
    const close = tokens.find((token, index) => index > 5 && token.text === ']');
    if (close) last = close;
  }
  const position = last.range.end;
  return { filename, start, end: { offset: start.offset + position.offset, line: start.line + position.line - 1,
    column: position.line === 1 ? start.column + position.column - 1 : position.column } };
}
