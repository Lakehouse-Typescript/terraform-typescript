import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { decodeJsonMockFile } from '../config/json-model.js';
import type { Block, BodyItem } from '../hcl/ast.js';
import { formatDiagnostic, type Diagnostic } from '../hcl/diagnostic.js';
import { parseHcl } from '../hcl/parser.js';
import { parseHclJson } from '../hcl/json.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { validateMockProviderBlock } from './test-file-validation.js';

export async function loadMockProviderData(block: Block, directory: string): Promise<readonly BodyItem[]> {
  const source = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'source');
  if (source?.kind !== 'attribute') return [];
  const value = evaluateExpression(source.value, { functionsDisabled: true });
  if (value.state !== 'known' || value.type.kind !== 'string') {
    throw new Error('The mock provider source must be a constant string.');
  }
  if (!value.value) return [];
  const path = resolve(directory, value.value as string);
  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch {
    throw new Error(`Mock data directory ${JSON.stringify(path)} does not exist or cannot be read.`);
  }
  const items: BodyItem[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.isDirectory() || entry.name.startsWith('.') || !/\.tfmock\.(?:hcl|json)$/.test(entry.name)) continue;
    const filename = join(path, entry.name);
    const source = await readFile(filename, 'utf8');
    let diagnostics: readonly Diagnostic[];
    let body;
    if (filename.endsWith('.json')) {
      const parsed = parseHclJson(source, filename);
      const decoded = decodeJsonMockFile(parsed.value, filename);
      diagnostics = [...parsed.diagnostics, ...decoded.diagnostics];
      body = decoded.body;
    } else {
      const parsed = parseHcl(source, filename);
      diagnostics = parsed.diagnostics;
      body = parsed.body;
    }
    const error = diagnostics.find((diagnostic) => diagnostic.severity === 'error');
    if (error) throw new Error(formatDiagnostic(error));
    for (const item of body.items) {
      if (item.kind !== 'block' || !['mock_resource', 'mock_data', 'override_resource', 'override_data'].includes(item.type)) {
        throw new Error(`Unexpected mock data entry in ${filename}.`);
      }
      items.push(item);
    }
  }
  const diagnostics: Diagnostic[] = [];
  validateMockProviderBlock({ ...block, body: { ...block.body, items } }, diagnostics);
  const error = diagnostics.find((diagnostic) => diagnostic.severity === 'error');
  if (error) throw new Error(formatDiagnostic(error));
  return items;
}
