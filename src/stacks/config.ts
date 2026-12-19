import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { decodeJsonStackConfiguration } from '../config/json-model.js';
import { isIgnoredConfigurationFile } from '../config/overrides.js';
import type { Attribute, Block, Expression } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import { parseHclJson } from '../hcl/json.js';
import { parseHcl } from '../hcl/parser.js';
import { evaluateExpression } from '../runtime/evaluator.js';

export interface StackConfiguration {
  readonly blocks: readonly Block[];
  readonly componentFiles: number;
  readonly deploymentFiles: number;
  readonly diagnostics: readonly Diagnostic[];
  readonly sources: ReadonlyMap<string, string>;
}

export async function readStackConfiguration(directory: string): Promise<StackConfiguration> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries.filter((entry) => (entry.isFile() || entry.isSymbolicLink())
    && !isIgnoredConfigurationFile(entry.name) && /\.tf(?:component|deploy)\.(?:hcl|json)$/.test(entry.name))
    .map((entry) => entry.name).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  const blocks: Block[] = [];
  const diagnostics: Diagnostic[] = [];
  const sources = new Map<string, string>();
  let componentFiles = 0;
  let deploymentFiles = 0;
  for (const file of files) {
    if (/\.tfcomponent\./.test(file)) componentFiles += 1;
    else {
      // Deployment files are evaluated by HCP Terraform.
      deploymentFiles += 1;
      continue;
    }
    const path = join(directory, file);
    const filename = relative(process.cwd(), path) || file;
    const source = await readFile(path, 'utf8');
    sources.set(filename, source);
    let parsed;
    if (file.endsWith('.json')) {
      const json = parseHclJson(source, filename);
      diagnostics.push(...json.diagnostics);
      parsed = decodeJsonStackConfiguration(json.value, filename);
    } else {
      parsed = parseHcl(source, filename);
    }
    diagnostics.push(...parsed.diagnostics);
    for (const item of parsed.body.items) {
      if (item.kind === 'block') blocks.push(item);
      else diagnostics.push({ severity: 'error', summary: 'Unsupported argument',
        detail: 'An argument is not expected at the top level of a stack configuration.', range: item.range });
    }
  }
  return { blocks, componentFiles, deploymentFiles, diagnostics, sources };
}

export function stackAttribute(block: Block, name: string) {
  return block.body.items.find((item): item is Attribute => item.kind === 'attribute' && item.name === name);
}

export function staticStackString(expression: Expression | undefined): string | undefined {
  if (!expression) return undefined;
  try {
    const value = evaluateExpression(expression, { functionsDisabled: true });
    return value.state === 'known' && value.type.kind === 'string' ? String(value.value) : undefined;
  } catch { return undefined; }
}

export function removedStackAddress(block: Block): { kind: 'component' | 'stack'; name: string } | undefined {
  const expression = stackAttribute(block, 'from')?.value;
  if (expression?.kind !== 'traversal' || expression.root !== 'component' && expression.root !== 'stack') return undefined;
  const [name, index, ...rest] = expression.steps;
  if (name?.kind !== 'attribute' || rest.length || index && index.kind !== 'index') return undefined;
  return { kind: expression.root, name: name.name };
}
