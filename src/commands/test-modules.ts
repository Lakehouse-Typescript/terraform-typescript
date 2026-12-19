import type { BodyItem } from '../hcl/ast.js';
import { parseHcl } from '../hcl/parser.js';
import { parseHclJson } from '../hcl/json.js';
import { decodeJsonTestFile } from '../config/json-model.js';
import type { TestModuleCall } from '../modules/installer.js';
import { validateTestFiles } from './test-file-validation.js';
import { testModuleBlock, testModuleKey } from './test-run-values.js';

export function parseTestFile(source: string, filename: string): { readonly items: readonly BodyItem[] } {
  if (!filename.endsWith('.tftest.json')) return parseHcl(source, filename).body;
  return decodeJsonTestFile(parseHclJson(source, filename).value, filename).body;
}

export async function discoverTestModules(directory: string, testDirectory: string): Promise<readonly TestModuleCall[]> {
  const validation = await validateTestFiles(directory, testDirectory);
  const modules: TestModuleCall[] = [];
  for (const [filename, source] of validation.sources) {
    for (const item of parseTestFile(source, filename).items) {
      if (item.kind !== 'block' || item.type !== 'run') continue;
      const block = testModuleBlock(item);
      if (block) modules.push({ key: testModuleKey(directory, filename, item), block });
    }
  }
  const error = validation.diagnostics.find((diagnostic) => diagnostic.severity === 'error');
  if (modules.length && error) throw new Error(`${error.summary}${error.detail ? `: ${error.detail}` : ''}`);
  return modules;
}

