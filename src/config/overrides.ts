import type { Attribute, Block, Body, BodyItem, Expression } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import type { ConfigurationFile } from './loader.js';

interface FileItems {
  readonly file: ConfigurationFile;
  readonly items: BodyItem[];
}

interface BlockLocation {
  readonly file: number;
  readonly item: number;
}

interface LocalLocation extends BlockLocation {
  readonly member: number;
}

const labelledBlocks: Readonly<Record<string, number>> = {
  variable: 1, output: 1, module: 1, provider: 1, check: 1,
  resource: 2, data: 2, ephemeral: 2, action: 2,
};

export function isIgnoredConfigurationFile(name: string): boolean {
  return name.startsWith('.') || name.endsWith('~') || (name.startsWith('#') && name.endsWith('#'));
}

export function isOverrideFile(name: string): boolean {
  return /(?:^|_)override\.tf(?:\.json)?$/.test(name);
}

export function applyConfigurationOverrides(files: readonly ConfigurationFile[]): {
  readonly files: readonly ConfigurationFile[];
  readonly diagnostics: readonly Diagnostic[];
} {
  if (!files.some((file) => isOverrideFile(file.filename))) return { files, diagnostics: [] };

  const states: FileItems[] = files.map((file) => ({
    file,
    items: isOverrideFile(file.filename) ? [] : [...(file.parseResult?.body.items ?? [])],
  }));
  const blocks = new Map<string, BlockLocation>();
  const locals = new Map<string, LocalLocation>();
  const diagnostics: Diagnostic[] = [];

  for (const [fileIndex, state] of states.entries()) {
    if (isOverrideFile(state.file.filename)) continue;
    for (const [itemIndex, item] of state.items.entries()) {
      if (item.kind !== 'block') continue;
      if (item.type === 'locals') {
        for (const [member, entry] of item.body.items.entries()) {
          if (entry.kind === 'attribute' && !locals.has(entry.name)) {
            locals.set(entry.name, { file: fileIndex, item: itemIndex, member });
          }
        }
      } else {
        const key = blockKey(item);
        if (key && !blocks.has(key)) blocks.set(key, { file: fileIndex, item: itemIndex });
      }
    }
  }

  const overrideIndexes = states.flatMap((state, index) => isOverrideFile(state.file.filename) ? [index] : [])
    .sort((left, right) => Buffer.compare(Buffer.from(states[left]!.file.filename), Buffer.from(states[right]!.file.filename)));

  for (const fileIndex of overrideIndexes) {
    const state = states[fileIndex]!;
    const sourceItems = state.file.parseResult?.body.items ?? [];
    const terraformBlocks: Block[] = [];
    for (const item of sourceItems) {
      if (item.kind !== 'block') {
        diagnostics.push({ severity: 'error', summary: 'Unexpected argument in override file', range: item.range });
        continue;
      }
      if (item.type === 'terraform') {
        terraformBlocks.push(item);
        continue;
      }
      if (item.type === 'locals') {
        for (const local of item.body.items) {
          if (local.kind !== 'attribute') {
            diagnostics.push({ severity: 'error', summary: 'Invalid local value definition', range: local.range });
            continue;
          }
          const location = locals.get(local.name);
          if (!location) {
            diagnostics.push({
              severity: 'error', summary: 'Missing base local value definition to override',
              detail: 'No primary configuration defines local ' + JSON.stringify(local.name) + '.', range: local.range,
            });
            continue;
          }
          const base = blockAt(states, location);
          const members = [...base.body.items];
          members[location.member] = local;
          states[location.file]!.items[location.item] = { ...base, body: { ...base.body, items: members } };
        }
        continue;
      }
      // Terraform 1.17.3 keeps these blocks from primary files when merging overrides.
      if (['ephemeral', 'check', 'removed'].includes(item.type)) continue;
      if (item.type === 'moved' || item.type === 'import') {
        diagnostics.push({
          severity: 'error', summary: 'Cannot override ' + JSON.stringify(item.type) + ' blocks',
          detail: 'Place this block in a primary configuration file.', range: item.range,
        });
        continue;
      }
      const key = blockKey(item);
      if (!key) {
        diagnostics.push({ severity: 'error', summary: 'Invalid override block', range: item.range });
        continue;
      }
      const location = blocks.get(key);
      if (!location) {
        if (item.type === 'provider' && !attribute(item.body, 'alias')) {
          blocks.set(key, { file: fileIndex, item: state.items.length });
          state.items.push(item);
        } else {
          diagnostics.push({
            severity: 'error', summary: 'Missing base ' + item.type + ' block to override',
            detail: 'An override must refer to a block declared in the primary configuration.', range: item.range,
          });
        }
        continue;
      }
      const base = blockAt(states, location);
      states[location.file]!.items[location.item] = mergeBlock(base, item, diagnostics);
    }
    mergeTerraformBlocks(states, state, terraformBlocks, diagnostics);
  }

  return {
    files: states.map(({ file, items }) => file.parseResult ? {
      ...file,
      parseResult: { ...file.parseResult, body: { ...file.parseResult.body, items } },
    } : file),
    diagnostics,
  };
}

function blockAt(states: readonly FileItems[], location: BlockLocation): Block {
  const block = states[location.file]?.items[location.item];
  if (!block || block.kind !== 'block') throw new Error('Invalid configuration block location.');
  return block;
}

function attribute(body: Body, name: string): Attribute | undefined {
  return body.items.find((item): item is Attribute => item.kind === 'attribute' && item.name === name);
}

function blockKey(block: Block): string | undefined {
  const count = labelledBlocks[block.type];
  if (count === undefined || block.labels.length !== count || block.labels.some((label) => !label)) return undefined;
  if (block.type !== 'provider') return JSON.stringify([block.type, ...block.labels]);
  const alias = attribute(block.body, 'alias');
  if (!alias) return JSON.stringify([block.type, ...block.labels, '']);
  if (alias.value.kind !== 'literal' || alias.value.literalType !== 'string' || typeof alias.value.value !== 'string'
    || !alias.value.value || alias.value.value.includes('${')) return undefined;
  return JSON.stringify([block.type, ...block.labels, alias.value.value]);
}

function mergeBlock(base: Block, override: Block, diagnostics: Diagnostic[]): Block {
  const items: BodyItem[] = [];
  for (const item of override.body.items) {
    if (item.kind === 'attribute' && item.name === 'depends_on'
      && ['resource', 'data', 'ephemeral', 'module', 'output'].includes(base.type)) {
      if (item.value.kind !== 'tuple' || item.value.items.length > 0) {
        diagnostics.push({
          severity: 'error', summary: 'Unsupported override',
          detail: 'The depends_on argument may not be overridden.', range: item.range,
        });
      }
      continue;
    }
    if (item.kind === 'block' && ((base.type === 'variable' && item.type === 'validation')
      || (base.type === 'output' && item.type === 'precondition'))) continue;
    if (item.kind === 'block' && item.type === 'lifecycle' && ['resource', 'data', 'ephemeral'].includes(base.type)) {
      const previous = base.body.items.find((entry): entry is Block => entry.kind === 'block' && entry.type === 'lifecycle');
      const allowed = base.type === 'resource' ? new Set(['create_before_destroy', 'ignore_changes', 'prevent_destroy', 'replace_triggered_by']) : new Set<string>();
      const settings = item.body.items.filter((entry) => entry.kind === 'attribute'
        ? allowed.has(entry.name) : entry.type === 'action_trigger' && base.type === 'resource');
      if (settings.length > 0) {
        items.push(previous
          ? { ...previous, body: mergeBody(previous.body, settings) }
          : { ...item, body: { ...item.body, items: settings } });
      }
      continue;
    }
    items.push(item);
  }
  return { ...base, body: mergeBody(base.body, items) };
}

function mergeBody(base: Body, overrides: readonly BodyItem[]): Body {
  const names = new Set(overrides.flatMap((item) => item.kind === 'attribute' ? [item.name] : []));
  const types = new Set(overrides.flatMap((item) => item.kind === 'block' ? [effectiveBlockType(item)] : []));
  const retained = base.items.filter((item) => item.kind === 'attribute'
    ? !names.has(item.name) : !types.has(effectiveBlockType(item)));
  return { ...base, items: [...retained, ...overrides] };
}

function effectiveBlockType(block: Block): string {
  return block.type === 'dynamic' ? block.labels[0] ?? block.type : block.type;
}

function mergeTerraformBlocks(
  states: readonly FileItems[],
  target: FileItems,
  overrides: readonly Block[],
  diagnostics: Diagnostic[],
): void {
  if (overrides.length === 0) return;
  const groups = new Map<string, BodyItem[]>();
  for (const block of overrides) {
    for (const item of block.body.items) {
      const key = terraformSettingKey(item);
      const group = groups.get(key) ?? [];
      group.push(item);
      groups.set(key, group);
    }
  }
  const settings: BodyItem[] = [];
  for (const [key, replacements] of groups) {
    const previous = states.flatMap((state) => state.items.flatMap((item) =>
      item.kind === 'block' && item.type === 'terraform'
        ? item.body.items.filter((entry) => terraformSettingKey(entry) === key) : []));
    if (key === 'storage' && replacements.length > 1) {
      diagnostics.push({
        severity: 'error', summary: 'Duplicate backend configuration',
        detail: 'An override file may define only one backend or cloud configuration.', range: replacements[1]!.range,
      });
    }
    if (key === 'required_providers') {
      const entries = [...previous, ...replacements].flatMap(requiredProviderAttributes);
      const merged = mergeAttributes(entries);
      const declaration = replacements[0]!;
      settings.push({
        kind: 'block', type: 'required_providers', labels: [],
        body: { items: merged, range: declaration.range }, range: declaration.range,
      });
    } else {
      settings.push(...replacements);
    }
    for (const state of states) {
      for (const [index, item] of state.items.entries()) {
        if (item.kind !== 'block' || item.type !== 'terraform') continue;
        state.items[index] = {
          ...item, body: { ...item.body, items: item.body.items.filter((entry) => terraformSettingKey(entry) !== key) },
        };
      }
    }
  }
  const first = overrides[0]!;
  target.items.push({ ...first, body: { ...first.body, items: settings } });
}

function terraformSettingKey(item: BodyItem): string {
  if (item.kind === 'attribute') return item.name === 'required_providers' ? 'required_providers' : 'attribute:' + item.name;
  if (item.type === 'backend' || item.type === 'cloud' || item.type === 'state_store') return 'storage';
  return item.type === 'required_providers' ? item.type : 'block:' + item.type;
}

function requiredProviderAttributes(item: BodyItem): Attribute[] {
  if (item.kind === 'block') return item.body.items.filter((entry): entry is Attribute => entry.kind === 'attribute');
  if (item.value.kind !== 'object') return [];
  return item.value.items.flatMap((entry) => {
    const name = expressionName(entry.key);
    return name === undefined ? [] : [{ kind: 'attribute', name, value: entry.value, range: entry.range }];
  });
}

function expressionName(expression: Expression): string | undefined {
  if (expression.kind === 'variable') return expression.name;
  if (expression.kind === 'literal' && expression.literalType === 'string') return String(expression.value);
  if (expression.kind === 'group') return expressionName(expression.expression);
  return undefined;
}

function mergeAttributes(attributes: readonly Attribute[]): Attribute[] {
  const result = new Map<string, Attribute>();
  for (const item of attributes) result.set(item.name, item);
  return [...result.values()];
}
