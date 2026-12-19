import type { Block } from '../hcl/ast.js';
import { referencesInBody } from '../hcl/references.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { convertValueToType } from '../runtime/type-constraints.js';
import { boolType, containsEphemeralValue, dynamicType, numberType, numberValue, objectValue, stringType, stringValue, stripEphemeralValues, unknownValue, type TerraformValue } from '../runtime/value.js';
import { encodeDynamicValue } from '../providers/dynamic-value.js';
import { evaluateProviderBlock } from '../providers/configuration.js';
import { markProviderSensitiveValues, type ProviderBlockSchema } from '../providers/schema-model.js';
import { planProviderAction, validateProviderActionConfiguration, type ProviderPluginConnection } from '../providers/process.js';
import { serializedSensitiveAttributePaths } from '../state/sensitive-attributes.js';
import { actionConfiguration, actionEventsForChange, actionInstanceAddress, actionReferenceKey, parseActionTrigger, validateActionReferences } from './action-triggers.js';
import { conditionSensitivePaths } from './conditions.js';
import { expandBlockInstances, type InstanceKey, type PlanChangeAction, type ProviderActionInvocation } from './planning.js';
import { PlanningError } from './planning-error.js';

export interface ActionResourceChange {
  readonly address: string;
  readonly instanceKey?: InstanceKey;
  readonly block: Block;
  readonly action: PlanChangeAction;
  readonly scope: Readonly<Record<string, TerraformValue>>;
  readonly before: TerraformValue;
  readonly after: TerraformValue;
}

export interface ActionProvider {
  readonly fields: Pick<ProviderActionInvocation, 'source' | 'provider_version' | 'protocol_version' | 'provider_local_name'
    | 'provider_alias' | 'provider_config_explicit' | 'provider_module_address' | 'provider_config' | 'provider_config_block' | 'provider_config_scope'>;
  readonly connection: ProviderPluginConnection;
  readonly schema: ReadonlyMap<string, ProviderBlockSchema>;
}

export interface ActionPlanningContext {
  readonly blocks: readonly Block[];
  readonly resources: readonly ActionResourceChange[];
  readonly existingCallers?: readonly { readonly address: string; readonly block: Block; readonly value: TerraformValue }[];
  readonly scope: Readonly<Record<string, TerraformValue>>;
  readonly moduleAddress?: string;
  readonly invokeAction?: string;
  readonly replay?: boolean;
  readonly providerFor: (block: Block, type: string) => Promise<ActionProvider>;
  readonly encodeScope: (scope: Readonly<Record<string, TerraformValue>>) => string;
  readonly checkDiagnostics: (diagnostics: unknown, source: string, address: string) => void;
}

export async function planProviderActions(context: ActionPlanningContext): Promise<readonly ProviderActionInvocation[]> {
  const referenced = validateActionReferences(context.blocks);
  const actions = new Map<string, Block>();
  for (const block of context.blocks.filter((item) => item.type === 'action')) {
    const address = actionInstanceAddress(block.labels[0]!, block.labels[1]!, undefined, context.moduleAddress);
    actions.set(address, block);
    if (context.replay) continue;
    const provider = await context.providerFor(block, block.labels[0]!);
    const schema = provider.schema.get(block.labels[0]!);
    if (!schema) throw new PlanningError(`Provider ${provider.fields.source} does not define action ${block.labels[0]}.`, block);
    const attributes = new Set(block.body.items.flatMap((item) => item.kind === 'attribute' ? [item.name] : []));
    const scope = {
      ...context.scope,
      ...(attributes.has('count') ? { count: objectValue(new Map([['index', unknownValue(numberType)]])) } : {}),
      ...(attributes.has('for_each') ? { each: objectValue(new Map([
        ['key', unknownValue(stringType)], ['value', unknownValue(dynamicType)],
      ])) } : {}),
      ...(referenced.has(block.labels.join('.')) ? { caller: unknownValue(dynamicType) } : {}),
    };
    const config = evaluateProviderBlock(actionConfiguration(block), schema, scope, { role: 'action' });
    const response = await validateProviderActionConfiguration(provider.connection, block.labels[0]!, encodeDynamicValue(config, schema.valueType));
    context.checkDiagnostics(response.diagnostics, provider.fields.source, address);
  }
  const planned: ProviderActionInvocation[] = [];
  const plan = async (
    block: Block,
    key: InstanceKey | undefined,
    scope: Readonly<Record<string, TerraformValue>>,
    trigger: ProviderActionInvocation['trigger'],
  ): Promise<void> => {
    const [type, name] = block.labels as readonly [string, string];
    const address = actionInstanceAddress(type, name, key, context.moduleAddress);
    const provider = await context.providerFor(block, type);
    const schema = provider.schema.get(type);
    if (!schema) throw new PlanningError(`Provider ${provider.fields.source} does not define action ${type}.`, block);
    const config = markProviderSensitiveValues(evaluateProviderBlock(actionConfiguration(block), schema, scope, { role: 'action' }), schema);
    if (trigger.kind === 'invoke' && containsUnknownValue(config)) {
      throw new PlanningError(`Action ${address} contains unknown values. Run a complete plan and apply before using -invoke.`, block);
    }
    if (trigger.kind === 'lifecycle' && trigger.event.endsWith('_destroy')) {
      if (containsUnknownValue(config)) throw new PlanningError('Action configuration must be known to plan a destroy action.', block);
      if (containsEphemeralValue(config)) throw new PlanningError('A destroy action configuration cannot contain ephemeral values.', block);
    }
    const wire = encodeDynamicValue(config, schema.valueType);
    if (!context.replay) {
      const validated = await validateProviderActionConfiguration(provider.connection, type, wire);
      context.checkDiagnostics(validated.diagnostics, provider.fields.source, address);
      const response = await planProviderAction(provider.connection, type, wire);
      context.checkDiagnostics(response.diagnostics, provider.fields.source, address);
      if (response.deferred && typeof response.deferred === 'object' && (response.deferred as Record<string, unknown>).reason) {
        throw new PlanningError(`Provider deferred action ${address}.`, block);
      }
    }
    const safe = encodeDynamicValue(stripEphemeralValues(config), schema.valueType);
    const sensitive = serializedSensitiveAttributePaths(config);
    const paths = conditionSensitivePaths(scope);
    planned.push({
      ...provider.fields, type_name: type, action_name: name, schema_version: schema.version,
      ...(key ? { instance_key: key } : {}), ...(context.moduleAddress ? { module_address: context.moduleAddress } : {}),
      action_block: block, action_scope: context.encodeScope(scope),
      ...(paths ? { condition_scope_paths: paths } : {}),
      config_value: Buffer.from(safe.msgpack ?? []).toString('base64'),
      ...(sensitive !== '[]' ? { sensitive_paths: sensitive } : {}), trigger,
    });
  };

  if (context.invokeAction) {
    for (const [address, block] of actions) {
      if (context.invokeAction !== address && !context.invokeAction.startsWith(`${address}[`)) continue;
      for (const instance of expandBlockInstances(block, { ...context.scope })) {
        const instanceAddress = actionInstanceAddress(block.labels[0]!, block.labels[1]!, instance.key, context.moduleAddress);
        if (context.invokeAction !== address && context.invokeAction !== instanceAddress) continue;
        const usesCaller = referencesInBody(block).some((reference) => reference.root === 'caller');
        const callers = usesCaller ? context.blocks.filter((candidate) => candidate.type === 'resource'
          && candidate.body.items.some((item) => item.kind === 'block' && item.type === 'lifecycle'
            && item.body.items.some((nested) => nested.kind === 'block' && nested.type === 'action_trigger'
              && parseActionTrigger(nested).actions.some((reference) =>
                reference.type === block.labels[0] && reference.name === block.labels[1])))) : [];
        if (!callers.length) {
          await plan(block, instance.key, instance.scope, { kind: 'invoke' });
          continue;
        }
        for (const caller of callers) {
          const existing = (context.existingCallers ?? []).filter((entry) => entry.block === caller);
          if (!existing.length) {
            throw new PlanningError(`Caller ${caller.labels.join('.')} was not found for action ${instanceAddress}. Run a complete plan and apply first.`, caller);
          }
          for (const entry of existing) {
            await plan(block, instance.key, { ...instance.scope, caller: entry.value }, { kind: 'invoke', caller_address: entry.address });
          }
        }
      }
    }
    return planned;
  }

  for (const resource of context.resources) {
    let resourceScope = resource.scope;
    if (resource.action === 'delete' && resource.instanceKey) {
      const key = resource.instanceKey;
      const instance = expandBlockInstances(resource.block, { ...resource.scope }).find((entry) =>
        entry.key?.kind === key.kind && entry.key.value === key.value);
      resourceScope = instance?.scope ?? {
        ...resource.scope,
        ...(key.kind === 'number'
          ? { count: objectValue(new Map([['index', numberValue(BigInt(key.value))]])) }
          : { each: objectValue(new Map([['key', stringValue(key.value)]])) }),
      };
    }
    const lifecycle = resource.block.body.items.find((item): item is Block => item.kind === 'block' && item.type === 'lifecycle');
    const triggers = (lifecycle?.body.items ?? []).filter((item): item is Block => item.kind === 'block' && item.type === 'action_trigger');
    for (const [blockIndex, block] of triggers.entries()) {
      const trigger = parseActionTrigger(block);
      const events = actionEventsForChange(trigger.events, resource.action);
      if (!events.length) continue;
      if (trigger.condition) {
        const value = convertValueToType(evaluateExpression(trigger.condition, { scope: { ...resourceScope } }), boolType);
        if (value.state === 'known' && value.value === false) continue;
        if (value.state === 'null') throw new PlanningError('An action trigger condition must be a boolean.', trigger.condition);
      }
      for (const event of events) {
        for (const [actionIndex, reference] of trigger.actions.entries()) {
          const key = actionReferenceKey(reference, resourceScope);
          const base = actionInstanceAddress(reference.type, reference.name, undefined, context.moduleAddress);
          const action = actions.get(base);
          if (!action) throw new PlanningError(`Action ${base} is not declared in this module.`, reference.expression);
          const instances = expandBlockInstances(action, { ...context.scope });
          if (!key && instances.some((instance) => instance.key)) throw new PlanningError('An expanded action must be referenced with an instance key.', reference.expression);
          const instance = instances.find((entry) => entry.key?.kind === key?.kind && entry.key?.value === key?.value);
          if (!instance) throw new PlanningError(`Action instance ${actionInstanceAddress(reference.type, reference.name, key, context.moduleAddress)} does not exist.`, reference.expression);
          const caller = event.endsWith('_destroy') ? resource.before : resource.after;
          await plan(action, key, { ...instance.scope, caller }, {
            kind: 'lifecycle', resource_address: resource.address, event,
            block_index: blockIndex, action_index: actionIndex, on_failure: trigger.onFailure,
            ...(trigger.condition ? { condition: trigger.condition } : {}),
          });
        }
      }
    }
  }
  return planned;
}

function containsUnknownValue(value: TerraformValue): boolean {
  if (value.state === 'unknown') return true;
  if (value.state !== 'known') return false;
  if (value.type.kind === 'object' || value.type.kind === 'map') {
    return [...(value.value as ReadonlyMap<string, TerraformValue>).values()].some(containsUnknownValue);
  }
  if (value.type.kind === 'tuple' || value.type.kind === 'list' || value.type.kind === 'set') {
    return (value.value as readonly TerraformValue[]).some(containsUnknownValue);
  }
  return false;
}
