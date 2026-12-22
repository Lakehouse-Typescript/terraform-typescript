import { decodeStateProviderValues, loadStateProviderSchemas } from '../operations/plan-json-output.js';
import type { Block } from '../hcl/ast.js';
import { collectLocals, collectVariables, evaluateOutputs, expandBlockInstances, resolveLocals, terraformDataResourceValues } from '../operations/planning.js';
import { objectValue, tupleValue, unknownValue, dynamicType, type TerraformValue } from '../runtime/value.js';
import { readTerraformRemoteStateAttributes } from '../state/terraform-remote-state.js';
import type { StateFileV4, StateInstanceV4 } from '../state/statefile.js';
import { terraformModuleAddress } from './address.js';
import type { ModuleNode } from './installer.js';
import { configurationItems, evaluateModuleInputs, instantiateModuleNode, makeModuleScope, moduleBlockEachMode, moduleInstanceGroupValue, orderModulesByInput } from './outputs.js';

export function storedModuleOutputs(directory: string, workspace: string, state: StateFileV4, rootDirectory: string):
  (node: ModuleNode, inputs: ReadonlyMap<string, TerraformValue>) => Promise<ReadonlyMap<string, TerraformValue>> {
  const values = new Map<StateInstanceV4, TerraformValue>();
  const loaded = new Set<string>();
  const loadValues = async (address: string): Promise<void> => {
    if (loaded.has(address)) return;
    const stateAddress = address || undefined;
    const resources = state.resources.filter((resource) => (resource.module || undefined) === stateAddress);
    const subset = { ...state, resources };
    const schemas = await loadStateProviderSchemas(directory, subset);
    for (const [instance, value] of decodeStateProviderValues(subset, schemas)) values.set(instance, value);
    loaded.add(address);
  };

  const evaluate = async (node: ModuleNode, inputs: ReadonlyMap<string, TerraformValue>): Promise<ReadonlyMap<string, TerraformValue>> => {
    const address = terraformModuleAddress(node.address);
    await loadValues(address);
    const items = configurationItems(node);
    const variables = collectVariables(items, inputs);
    const locals = collectLocals(items);
    const resources = new Map<string, TerraformValue>();
    const data = new Map<string, Map<string, TerraformValue>>();
    const stateAddress = address || undefined;
    for (const [name, value] of terraformDataResourceValues(state, stateAddress)) resources.set(name, value);
    for (const resource of state.resources.filter((entry) => (entry.module || undefined) === stateAddress && entry.type !== 'terraform_data')) {
      const instances = resource.instances.filter((instance) => !instance.deposed).flatMap((instance) => {
        const value = resource.type === 'terraform_remote_state' && instance.attributes?.kind === 'object'
          ? readTerraformRemoteStateAttributes(instance.attributes, instance.sensitiveAttributes) : values.get(instance);
        return value ? [{ key: instance.indexKey, value }] : [];
      });
      if (!instances.length) continue;
      const group = instances[0]!.key?.kind === 'number'
        ? tupleValue(instances.sort((a, b) => Number(a.key?.kind === 'number' ? a.key.raw : 0)
          - Number(b.key?.kind === 'number' ? b.key.raw : 0)).map((instance) => instance.value))
        : instances[0]!.key?.kind === 'string'
          ? objectValue(new Map(instances.flatMap((instance) => instance.key?.kind === 'string'
            ? [[instance.key.value, instance.value] as const] : []))) : instances[0]!.value;
      if (resource.mode === 'data') {
        const type = data.get(resource.type) ?? new Map<string, TerraformValue>();
        type.set(resource.name, group);
        data.set(resource.type, type);
      } else if (resource.mode === 'managed') resources.set(`${resource.type}.${resource.name}`, group);
    }
    for (const item of items) {
      if (item.kind !== 'block' || !item.labels[0] || !item.labels[1]) continue;
      if (item.type === 'resource' && !resources.has(item.labels.join('.'))) resources.set(item.labels.join('.'), unknownValue(dynamicType));
      if (item.type === 'data') {
        const type = data.get(item.labels[0]) ?? new Map<string, TerraformValue>();
        if (!type.has(item.labels[1])) type.set(item.labels[1], unknownValue(dynamicType));
        data.set(item.labels[0], type);
      }
    }
    const resourceTypes = new Map<string, Map<string, TerraformValue>>();
    for (const [name, value] of resources) {
      const [type, label] = name.split('.');
      if (!type || !label) continue;
      const group = resourceTypes.get(type) ?? new Map<string, TerraformValue>();
      group.set(label, value);
      resourceTypes.set(type, group);
    }
    const scope: Record<string, TerraformValue> = {
      ...makeModuleScope(directory, node.directory, workspace, variables, new Map(), new Map(), rootDirectory),
      ...Object.fromEntries([...resourceTypes].map(([type, group]) => [type, objectValue(group)])),
      resource: objectValue(new Map([...resourceTypes].map(([type, group]) => [type, objectValue(group)]))),
      data: objectValue(new Map([...data].map(([type, group]) => [type, objectValue(group)]))),
    };
    const modules = new Map<string, TerraformValue>();
    for (const child of orderModulesByInput(node.children, locals, items)) {
      if (!child.callBlock) continue;
      const childScope: Record<string, TerraformValue> = { ...scope, module: objectValue(modules) };
      childScope.local = objectValue(resolveLocals(locals, childScope, true));
      const expanded = expandBlockInstances(child.callBlock, childScope);
      const instances = [];
      for (const entry of expanded) {
        const instance = instantiateModuleNode(child, node.address, entry.key, entry.eachMode);
        const output = await evaluate(instance, evaluateModuleInputs(child.callBlock, instance, entry.scope));
        instances.push({ ...(entry.key ? { key: entry.key } : {}), value: objectValue(output) });
      }
      modules.set(child.name, moduleInstanceGroupValue(moduleBlockEachMode(child.callBlock), instances, child));
    }
    const finalScope: Record<string, TerraformValue> = { ...scope, module: objectValue(modules) };
    finalScope.local = objectValue(resolveLocals(locals, finalScope, true));
    const outputs = evaluateOutputs(items.filter((item): item is Block => item.kind === 'block' && item.type === 'output'), finalScope, true, 'skip');
    return new Map([...outputs].map(([name, output]) => [name, output.value]));
  };
  return evaluate;
}
