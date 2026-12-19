import type { Block, Expression } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import type { ModuleNode } from '../modules/installer.js';
import { builtinTerraformProviderSource, collectProviderRequirements, type ProviderRequirement } from '../providers/schema.js';
import { removedStackAddress, stackAttribute } from './config.js';

interface StackProvider {
  readonly source: string;
  readonly block: Block;
}

export function stackProviders(
  blocks: readonly Block[], requirements: readonly ProviderRequirement[], diagnostics: Diagnostic[],
): ReadonlyMap<string, StackProvider> {
  const sources = new Map(requirements.map((requirement) => [requirement.localName, requirement.source]));
  const providers = new Map<string, StackProvider>();
  for (const block of blocks.filter((item) => item.type === 'provider')) {
    const [name, alias] = block.labels;
    if (!name || !alias) continue;
    const source = sources.get(name);
    if (!source) {
      diagnostics.push({ severity: 'error', summary: 'Undeclared provider local name',
        detail: "This configuration's required_providers block does not include a definition for the local name " + JSON.stringify(name) + '.',
        range: block.range });
      continue;
    }
    providers.set(name + '.' + alias, { source, block });
  }
  return providers;
}

export function validateStackProviderBindings(
  block: Block, module: ModuleNode, providers: ReadonlyMap<string, StackProvider>, diagnostics: Diagnostic[],
): void {
  const attribute = stackAttribute(block, 'providers');
  const bindings = new Map<string, Expression>();
  const expression = unwrap(attribute?.value);
  if (expression && expression.kind !== 'object') {
    diagnostics.push({ severity: 'error', summary: 'Invalid expression', detail: 'A static map expression is required.',
      range: expression.range });
    return;
  }
  if (expression?.kind === 'object') {
    for (const item of expression.items) {
      const key = providerSlot(item.key);
      if (key) bindings.set(key, item.value);
    }
  }
  const used = usedProviderSlots(module);
  for (const [slot, source] of used) {
    const binding = bindings.get(slot);
    if (!binding) {
      diagnostics.push({ severity: 'error', summary: 'Missing required provider configuration',
        detail: 'The root module for component.' + (block.labels[0] ?? removedStackAddress(block)?.name ?? '') + ' requires a provider configuration named '
          + JSON.stringify(slot) + ' for provider ' + JSON.stringify(source)
          + ', which is not assigned in the block\'s "providers" argument.',
        range: attribute?.range ?? block.range });
      continue;
    }
    const reference = providerReference(binding);
    if (!reference) {
      diagnostics.push({ severity: 'error', summary: 'Invalid provider configuration',
        detail: 'The provider configuration slot ' + slot + ' requires a configuration for provider '
          + JSON.stringify(source) + '.', range: binding.range });
      continue;
    }
    const provider = providers.get(reference);
    if (!provider) {
      const [name, alias] = reference.split('.');
      diagnostics.push({ severity: 'error', summary: 'Reference to undeclared provider configuration',
        detail: 'There is no provider ' + JSON.stringify(name) + ' ' + JSON.stringify(alias) + ' block declared in this stack.',
        range: binding.range });
    } else if (provider.source !== source) {
      diagnostics.push({ severity: 'error', summary: 'Invalid provider configuration',
        detail: 'The provider configuration slot ' + slot + ' requires a configuration for provider '
          + JSON.stringify(source) + '.', range: binding.range });
    }
  }
}

function unwrap(expression: Expression | undefined): Expression | undefined {
  return expression?.kind === 'group' ? unwrap(expression.expression) : expression;
}

function providerSlot(expression: Expression): string | undefined {
  const value = unwrap(expression);
  if (value?.kind === 'variable') return value.name;
  if (value?.kind === 'literal' && value.literalType === 'string') return String(value.value);
  if (value?.kind === 'traversal' && value.steps.every((step) => step.kind === 'attribute')) {
    return [value.root, ...value.steps.map((step) => step.kind === 'attribute' ? step.name : '')].join('.');
  }
  return undefined;
}

function providerReference(expression: Expression): string | undefined {
  const value = unwrap(expression);
  if (value?.kind !== 'traversal' || value.root !== 'provider') return undefined;
  const [name, alias, index, ...rest] = value.steps;
  if (name?.kind !== 'attribute' || alias?.kind !== 'attribute' || rest.length || index && index.kind !== 'index') return undefined;
  return name.name + '.' + alias.name;
}

function usedProviderSlots(module: ModuleNode): ReadonlyMap<string, string> {
  const slots = new Map<string, string>();
  const requirements = new Map(collectProviderRequirements(module.configuration).map((entry) => [entry.localName, entry.source]));
  const add = (slot: string, source?: string): void => {
    const name = slot.split('.')[0]!;
    slots.set(slot, requirements.get(name) ?? source ?? (name === 'terraform' ? builtinTerraformProviderSource : 'registry.terraform.io/hashicorp/' + name));
  };
  for (const file of module.configuration.files) for (const item of file.parseResult?.body.items ?? []) {
    if (item.kind !== 'block') continue;
    if (['resource', 'data', 'ephemeral', 'action', 'list'].includes(item.type) && item.labels[0]) {
      const explicit = stackAttribute(item, 'provider');
      const slot = explicit ? providerSlot(explicit.value) : item.labels[0].split('_')[0];
      if (slot) add(slot);
    } else if (item.type === 'check') {
      for (const nested of item.body.items) if (nested.kind === 'block' && nested.type === 'data' && nested.labels[0]) {
        const explicit = stackAttribute(nested, 'provider');
        const slot = explicit ? providerSlot(explicit.value) : nested.labels[0].split('_')[0];
        if (slot) add(slot);
      }
    } else if (item.type === 'module') {
      const bindings = stackAttribute(item, 'providers')?.value;
      const child = module.children.find((entry) => entry.name === item.labels[0]);
      if (!child) continue;
      const childSlots = usedProviderSlots(child);
      if (bindings?.kind === 'object') {
        for (const entry of bindings.items) {
          const childSlot = providerSlot(entry.key);
          const parentSlot = providerSlot(entry.value);
          if (parentSlot) add(parentSlot, childSlot ? childSlots.get(childSlot) : undefined);
        }
      } else {
        for (const [slot, source] of childSlots) if (!slot.includes('.')) add(slot, source);
      }
    }
  }
  return slots;
}
