import { applyConfigurationOverrides } from '../config/overrides.js';
import { decodeJsonConfiguration } from '../config/json-model.js';
import type { ConfigurationFile } from '../config/loader.js';
import type { Block } from '../hcl/ast.js';
import { parseHclJson } from '../hcl/json.js';
import { parseHcl } from '../hcl/parser.js';
import { normalizeProviderSource } from '../providers/schema.js';
import type { PlanConfigurationModuleSnapshot } from './planning.js';

interface ModuleRecord {
  readonly Key: string;
  readonly Source?: string;
  readonly Version?: string;
  readonly Dir?: string;
}

export function readPlanConfiguration(files: ReadonlyMap<string, Buffer>): PlanConfigurationModuleSnapshot {
  const raw = JSON.parse(files.get('tfconfig/modules.json')?.toString('utf8') ?? 'null') as unknown;
  if (!Array.isArray(raw)) throw new Error('The Terraform plan has an invalid module manifest.');
  const records = new Map<string, ModuleRecord>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || typeof item.Key !== 'string'
      || (item.Key && item.Key.split('.').some((part: string) => !part || /[\\/]/.test(part)))
      || records.has(item.Key) || item.Source !== undefined && typeof item.Source !== 'string'
      || item.Version !== undefined && typeof item.Version !== 'string'
      || item.Dir !== undefined && typeof item.Dir !== 'string') {
      throw new Error('The Terraform plan has an invalid module manifest entry.');
    }
    records.set(item.Key, item as ModuleRecord);
  }
  if (!records.has('')) throw new Error('The Terraform plan has no root module.');

  const module = (key: string): PlanConfigurationModuleSnapshot => {
    const record = records.get(key)!;
    const prefix = 'tfconfig/m-' + key + '/';
    const sources: ConfigurationFile[] = [];
    for (const [path, bytes] of [...files].sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)))) {
      if (!path.startsWith(prefix)) continue;
      const filename = path.slice(prefix.length);
      if (filename.includes('/') || !filename.endsWith('.tf') && !filename.endsWith('.tf.json')) continue;
      const source = bytes.toString('utf8');
      if (filename.endsWith('.tf.json')) {
        const json = parseHclJson(source, filename);
        const parsed = decodeJsonConfiguration(json.value, filename);
        if (json.diagnostics.length || parsed.diagnostics.length) throw new Error('The Terraform plan contains invalid configuration.');
        sources.push({ filename, format: 'json', parseResult: parsed, diagnostics: [] });
      } else {
        const parsed = parseHcl(source, filename);
        if (parsed.diagnostics.length) throw new Error('The Terraform plan contains invalid configuration.');
        sources.push({ filename, format: 'hcl', parseResult: parsed, diagnostics: [] });
      }
    }
    const merged = applyConfigurationOverrides(sources);
    if (merged.diagnostics.length) throw new Error('The Terraform plan contains invalid configuration overrides.');
    const blocks = merged.files.flatMap((file) => file.parseResult?.body.items.filter((item): item is Block => item.kind === 'block') ?? []);
    const name = key.split('.').at(-1) ?? '';
    const address = key ? key.split('.').map((part) => 'module.' + part).join('.') : '';
    const children = [...records.keys()].filter((candidate) => candidate && candidate.split('.').slice(0, -1).join('.') === key)
      .map(module);
    return { address, name, source: record.Source ?? '', ...(record.Dir ? { directory: record.Dir } : {}),
      ...(record.Version ? { version: record.Version } : {}), blocks, children };
  };
  return module('');
}

export function planProviderVersions(files: ReadonlyMap<string, Buffer>): ReadonlyMap<string, string> {
  const source = files.get('.terraform.lock.hcl')?.toString('utf8');
  const versions = new Map<string, string>();
  if (!source) return versions;
  const parsed = parseHcl(source, '.terraform.lock.hcl');
  if (parsed.diagnostics.length) throw new Error('The Terraform plan contains an invalid provider lock file.');
  for (const block of parsed.body.items) {
    if (block.kind !== 'block' || block.type !== 'provider' || !block.labels[0]) continue;
    const version = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'version');
    if (version?.kind === 'attribute' && version.value.kind === 'literal' && version.value.literalType === 'string') {
      versions.set(normalizeProviderSource(block.labels[0]), String(version.value.value));
    }
  }
  return versions;
}
