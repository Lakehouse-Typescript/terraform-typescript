import type { Attribute, Block, Expression, TraversalExpression, TraversalStep } from '../hcl/ast.js';
import { referencesInExpression } from '../hcl/references.js';
import { formatTerraformModuleAddress, parseTerraformModuleAddress, type TerraformModuleStep } from '../modules/address.js';
import type { ProviderProtocolSchema } from '../providers/schema-model.js';
import { dynamicType, stringType, type TerraformType } from '../runtime/value.js';
import { stateAddressDetails } from '../state/move.js';
import { terraformDataStoreType } from '../state/terraform-data.js';
import { REMOTE_STATE_SCHEMA } from './remote-state.js';
import type { ExecutionPlan, PlanConfigurationModuleSnapshot } from './planning.js';

type Path = readonly (string | number)[];

export interface RelevantAttribute {
  readonly resource: string;
  readonly attribute: Path;
}

interface ModuleContext {
  readonly config: PlanConfigurationModuleSnapshot;
  readonly steps: readonly TerraformModuleStep[];
  readonly address: string;
}

const dataType: TerraformType = {
  kind: 'object',
  attributes: new Map([
    ['id', stringType], ['input', dynamicType], ['output', dynamicType],
    ['triggers_replace', dynamicType], ['store', terraformDataStoreType],
  ]),
};

const resourceMetaArguments = new Set(['count', 'for_each', 'depends_on', 'provider']);
const resourceMetaBlocks = new Set(['lifecycle', 'provisioner', 'connection', 'action_trigger']);

export function relevantAttributes(
  plan: ExecutionPlan,
  changedOutputs: readonly string[],
  schemas: ReadonlyMap<string, ProviderProtocolSchema>,
): RelevantAttribute[] {
  const rootConfig = plan.configuration_snapshot;
  if (!rootConfig) return [];
  const root: ModuleContext = { config: rootConfig, steps: [], address: '' };
  const found = new Map<string, RelevantAttribute>();
  const visited = new Set<string>();

  const moduleContext = (address: string | undefined): ModuleContext | undefined => {
    if (!address) return root;
    const steps = parseTerraformModuleAddress(address);
    if (!steps) return undefined;
    let config = rootConfig;
    for (const step of steps) {
      const child = config.children.find((candidate) => candidate.name === step.name);
      if (!child) return undefined;
      config = child;
    }
    return { config, steps, address: formatTerraformModuleAddress(steps) };
  };

  const childContext = (parent: ModuleContext, name: string, key?: TerraformModuleStep['key']): ModuleContext | undefined => {
    const config = parent.config.children.find((child) => child.name === name);
    if (!config) return undefined;
    const steps = [...parent.steps, { name, ...(key ? { key } : {}) }];
    return { config, steps, address: formatTerraformModuleAddress(steps) };
  };

  const resourceType = (block: Block): TerraformType | undefined => {
    const type = block.labels[0];
    if (type === 'terraform_data' && block.type === 'resource') return dataType;
    if (type === 'terraform_remote_state' && block.type === 'data') return REMOTE_STATE_SCHEMA.valueType;
    if (!type) return undefined;
    for (const schema of schemas.values()) {
      const resource = block.type === 'data' ? schema.dataSources.get(type) : schema.resources.get(type);
      if (resource) return resource.valueType;
    }
    return undefined;
  };

  const visitExpression = (expression: Expression, context: ModuleContext, resource?: Block): void => {
    for (const ref of referencesInExpression(expression)) visitReference(ref, context, resource);
  };

  const visitBody = (block: Block, context: ModuleContext, path: Path, resource: Block): void => {
    const selected = path[0];
    const nestedIndexes = new Map<string, number>();
    for (const item of block.body.items) {
      if (item.kind === 'attribute') {
        if (block === resource && resourceMetaArguments.has(item.name) || selected !== undefined && item.name !== selected) continue;
        visitExpression(item.value, context, resource);
      } else {
        if (block === resource && resourceMetaBlocks.has(item.type)) continue;
        const nestedType = item.type === 'dynamic' ? item.labels[0] : item.type;
        const index = nestedIndexes.get(nestedType ?? '') ?? 0;
        nestedIndexes.set(nestedType ?? '', index + 1);
        if (selected !== undefined && nestedType !== selected) continue;
        if (item.type === 'dynamic') {
          for (const part of item.body.items) {
            if (part.kind === 'attribute') visitExpression(part.value, context, resource);
            else visitBody(part, context, [], resource);
          }
        } else {
          const next = path[1];
          if (selected !== undefined && typeof next === 'number' && index !== next) continue;
          if (selected !== undefined && item.labels.length && typeof next === 'string' && item.labels[0] !== next) continue;
          const offset = selected === undefined ? 0
            : typeof next === 'number' || item.labels.length && item.labels[0] === next ? 2 : 1;
          visitBody(item, context, path.slice(offset), resource);
        }
      }
    }
  };

  const visitReference = (ref: TraversalExpression, context: ModuleContext, resource?: Block): void => {
    const first = attributeStep(ref.steps[0]);
    const signature = JSON.stringify([context.address, resource?.labels, ref.root,
      ref.steps.map((step) => step.kind === 'attribute' ? step.name
        : step.kind === 'index' ? literalIndex(step) ?? '?' : '*')]);
    if (visited.has(signature)) return;
    visited.add(signature);

    if (ref.root === 'local' && first) {
      for (const locals of context.config.blocks.filter((block) => block.type === 'locals')) {
        const expression = argument(locals, first);
        if (expression) visitExpression(expression, context);
      }
      return;
    }
    if (ref.root === 'var' && first) {
      const parentSteps = context.steps.slice(0, -1);
      const parent = context.steps.length ? moduleContext(formatTerraformModuleAddress(parentSteps)) : undefined;
      const name = context.steps.at(-1)?.name;
      const call = name ? parent?.config.blocks.find((block) => block.type === 'module' && block.labels[0] === name) : undefined;
      const expression = call && argument(call, first);
      if (expression && parent) visitExpression(expression, parent, call);
      return;
    }
    if ((ref.root === 'count' || ref.root === 'each') && resource) {
      const expression = argument(resource, ref.root === 'count' ? 'count' : 'for_each');
      if (expression) visitExpression(expression, context);
      return;
    }
    if (ref.root === 'module' && first) {
      let rest = ref.steps.slice(1);
      const key = instanceKey(rest[0]);
      if (key) rest = rest.slice(1);
      const output = attributeStep(rest[0]);
      const child = childContext(context, first, key);
      if (!child) return;
      const outputs = child.config.blocks.filter((block) => block.type === 'output'
        && (!output || block.labels[0] === output));
      for (const block of outputs) {
        const expression = argument(block, 'value');
        if (expression) visitExpression(expression, child);
      }
      return;
    }

    let mode: 'resource' | 'data' = 'resource';
    let type = ref.root;
    let steps = [...ref.steps];
    if (ref.root === 'data' || ref.root === 'resource') {
      mode = ref.root === 'data' ? 'data' : 'resource';
      type = attributeStep(steps.shift()) ?? '';
    }
    const name = attributeStep(steps.shift());
    if (!type || !name) return;
    const block = context.config.blocks.find((item) => item.type === mode && item.labels[0] === type && item.labels[1] === name);
    if (!block) return;

    let key: TerraformModuleStep['key'];
    if (argument(block, 'count') || argument(block, 'for_each')) {
      key = instanceKey(steps[0]);
      if (key) steps.shift();
      else if (steps[0]?.kind === 'index' || steps[0]?.kind === 'splat') steps = [];
    }
    const path = validPath(resourceType(block), steps);
    const base = `${mode === 'data' ? 'data.' : ''}${type}.${name}`;
    const suffix = key ? `[${key.kind === 'number' ? key.value : JSON.stringify(key.value)}]` : '';
    const address = `${context.address ? `${context.address}.` : ''}${base}${suffix}`;
    const entry = { resource: address, attribute: path };
    found.set(JSON.stringify(entry), entry);
    visitBody(block, context, path, block);
  };

  for (const address of [...plan.changes.map((change) => change.address), ...(plan.data_reads ?? [])]) {
    let details: ReturnType<typeof stateAddressDetails>;
    try { details = stateAddressDetails(address); } catch { continue; }
    const context = moduleContext(details.module);
    const block = context?.config.blocks.find((item) => item.type === (details.mode === 'data' ? 'data' : 'resource')
      && item.labels[0] === details.type && item.labels[1] === details.name);
    if (context && block) visitBody(block, context, [], block);
  }
  for (const name of changedOutputs) {
    const block = root.config.blocks.find((item) => item.type === 'output' && item.labels[0] === name);
    const expression = block && argument(block, 'value');
    if (expression) visitExpression(expression, root);
  }
  for (const output of plan.provider_module_outputs ?? []) {
    if (plan.targeted || output.destroy_scope || plan.planning_mode === 'destroy') continue;
    const context = moduleContext(output.module_address);
    if (!context) continue;
    for (const block of output.blocks) {
      const expression = argument(block, 'value');
      if (expression && !(output.unselected_output_names ?? []).includes(block.labels[0] ?? '')) {
        visitExpression(expression, context);
      }
    }
  }
  return [...found.values()].sort((a, b) => a.resource.localeCompare(b.resource, 'en')
    || JSON.stringify(a.attribute).localeCompare(JSON.stringify(b.attribute), 'en'));
}

function argument(block: Block, name: string): Expression | undefined {
  const item = block.body.items.find((entry): entry is Attribute => entry.kind === 'attribute' && entry.name === name);
  return item?.value;
}

function attributeStep(step: TraversalStep | undefined): string | undefined {
  return step?.kind === 'attribute' ? step.name : undefined;
}

function literalIndex(step: TraversalStep | undefined): string | number | undefined {
  if (step?.kind !== 'index' || step.expression.kind !== 'literal') return undefined;
  const expression = step.expression;
  if (expression.literalType === 'string' && typeof expression.value === 'string'
    && !expression.value.includes('${')) return expression.value;
  if (expression.literalType === 'number' && typeof expression.value === 'string') {
    const number = Number(expression.value);
    if (Number.isSafeInteger(number) && number >= 0) return number;
  }
  return undefined;
}

function instanceKey(step: TraversalStep | undefined): TerraformModuleStep['key'] {
  const value = literalIndex(step);
  return typeof value === 'number' ? { kind: 'number', value }
    : typeof value === 'string' ? { kind: 'string', value } : undefined;
}

function validPath(type: TerraformType | undefined, steps: readonly TraversalStep[]): Path {
  const path: Array<string | number> = [];
  for (const step of steps) {
    if (!type) break;
    const key = attributeStep(step) ?? literalIndex(step);
    if (key === undefined) break;
    if (type.kind === 'object' && typeof key === 'string') {
      type = type.attributes.get(key);
    } else if (type.kind === 'map' && typeof key === 'string') {
      type = type.elementType;
    } else if (type.kind === 'list' && typeof key === 'number') {
      type = type.elementType;
    } else if (type.kind === 'tuple' && typeof key === 'number') {
      type = type.elements[key];
    } else break;
    if (!type) break;
    path.push(key);
  }
  return path;
}

