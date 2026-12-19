import type { Attribute, Block, BodyItem } from '../hcl/ast.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import type { TerraformValue } from '../runtime/value.js';
import { overrideTarget, type TestOverride, type TestOverrides } from '../operations/test-overrides.js';
import { testOverrideDuring } from './test-run-values.js';
import type { MockOverrideDuring } from '../operations/provider-mocks.js';

export function testOverridesForRun(items: readonly BodyItem[], run: Block, directory: string): TestOverrides {
  return testOverridesForBodies([items, run.body.items], directory);
}

export function testOverridesForBodies(
  bodies: readonly (readonly BodyItem[])[],
  directory: string,
  defaultDuring: MockOverrideDuring = 'apply',
  existing?: TestOverrides,
): TestOverrides {
  const overrides = new Map<string, TestOverride>();
  for (const body of bodies) {
    for (const block of body) {
      if (block.kind !== 'block' || !['override_resource', 'override_data', 'override_module'].includes(block.type)) continue;
      const kind = block.type === 'override_resource' ? 'resource' : block.type === 'override_data' ? 'data' : 'module';
      const attribute = (name: string): Attribute | undefined => block.body.items.find(
        (item): item is Attribute => item.kind === 'attribute' && item.name === name,
      );
      const targetExpression = attribute('target')?.value;
      if (!targetExpression) throw new Error(`${block.type} requires a target.`);
      const { address, target } = overrideTarget(targetExpression);
      if (target.mode !== kind) throw new Error(`${block.type} cannot target ${JSON.stringify(address)}.`);
      if (existing?.has(address)) continue;
      const expression = attribute(kind === 'module' ? 'outputs' : 'values')?.value;
      const value = expression ? evaluateExpression(expression, { moduleDirectory: directory }) : undefined;
      if (value && (value.state !== 'known' || value.type.kind !== 'object')) {
        throw new Error(`The ${kind === 'module' ? 'outputs' : 'values'} argument in ${block.type} must be an object.`);
      }
      const values = value ? value.value as ReadonlyMap<string, TerraformValue> : new Map<string, TerraformValue>();
      const during = attribute('override_during')?.value;
      overrides.set(address, { kind, address, target, values, during: during ? testOverrideDuring(during) : defaultDuring });
    }
  }
  return overrides;
}
