import type { BodyItem } from '../hcl/ast.js';
import { referencesInExpression } from '../hcl/references.js';
import { evaluateProviderBlock } from '../providers/configuration.js';
import { decodeDynamicValue } from '../providers/dynamic-value.js';
import type { ProviderBlockSchema } from '../providers/schema-model.js';
import { dynamicType, type TerraformValue } from '../runtime/value.js';
import { restoreConditionScope } from './conditions.js';
import type { ExecutionPlan, ProviderDataOperation } from './planning.js';

export function deferredDataPlan(
  operation: ProviderDataOperation, schema: ProviderBlockSchema, plan: ExecutionPlan,
): { readonly value: TerraformValue; readonly reason?: 'config_unknown' | 'dependency_pending' } | undefined {
  if (operation.data_block.body.items.some((item) => item.kind === 'block' && item.type === 'dynamic')) return undefined;
  const configured = operation.data_block.body.items.filter((item) => item.kind === 'attribute'
    ? schema.attributes.has(item.name) : schema.nestedBlocks.has(item.type));
  if (configured.some(usesFunction)) return undefined;
  try {
    const decoded = decodeDynamicValue({ msgpack: Buffer.from(operation.data_scope, 'base64') }, dynamicType);
    if (decoded.state !== 'known' || decoded.type.kind !== 'object') return undefined;
    const scope = restoreConditionScope(new Map(decoded.value as ReadonlyMap<string, TerraformValue>), operation.condition_scope_paths);
    const value = evaluateProviderBlock(operation.data_block, schema, Object.fromEntries(scope), { role: 'data', computedAsUnknown: true });
    if (value.state !== 'known' || value.type.kind !== 'object') return undefined;
    const fields = value.value as ReadonlyMap<string, TerraformValue>;
    const configUnknown = configured.some((item) => {
      const field = fields.get(item.kind === 'attribute' ? item.name : item.type);
      return field !== undefined && containsUnknown(field);
    });
    const pending = operation.dependencies.some((dependency) => plan.changes.some((change) => change.address === dependency
      || change.address.startsWith(`${dependency}[`)) || (plan.data_reads ?? []).some((address) => address === dependency
      || address.startsWith(`${dependency}[`)));
    return { value, ...(configUnknown ? { reason: 'config_unknown' } : pending ? { reason: 'dependency_pending' } : {}) };
  } catch { return undefined; }
}

export function containsUnknown(value: TerraformValue): boolean {
  if (value.state === 'unknown') return true;
  if (value.state !== 'known') return false;
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    return [...(value.value as ReadonlyMap<string, TerraformValue>).values()].some(containsUnknown);
  }
  return (value.type.kind === 'list' || value.type.kind === 'set' || value.type.kind === 'tuple')
    && (value.value as readonly TerraformValue[]).some(containsUnknown);
}

function usesFunction(item: BodyItem): boolean {
  if (item.kind === 'block') return item.body.items.some(usesFunction);
  const calls = new Set<string>();
  referencesInExpression(item.value, undefined, calls);
  return calls.size > 0;
}
