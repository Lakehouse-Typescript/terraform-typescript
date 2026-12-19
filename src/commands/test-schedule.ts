import type { Attribute, Block, BodyItem, Expression, TraversalExpression } from '../hcl/ast.js';
import { referencesInBody, referencesInExpression } from '../hcl/references.js';
import { evaluateExpression } from '../runtime/evaluator.js';
import { objectValue, type TerraformValue } from '../runtime/value.js';
import { declaredProviderSources } from '../providers/schema.js';
import { testModuleBlock, testModuleSource, testParallel, testStateKey } from './test-run-values.js';

export interface ScheduledTestRun {
  readonly block: Block;
  readonly name: string;
  readonly index: number;
  readonly stateKey: string;
  readonly dependencies: readonly string[];
  readonly variables: ReadonlySet<string>;
}

export interface TestSchedule {
  readonly runs: readonly ScheduledTestRun[];
  readonly variables: ReadonlyMap<string, Expression>;
}

function attribute(block: Block | undefined, name: string): Expression | undefined {
  return block?.body.items.find((item): item is Attribute => item.kind === 'attribute' && item.name === name)?.value;
}

function firstName(reference: TraversalExpression): string | undefined {
  const step = reference.steps[0];
  if (step?.kind === 'attribute') return step.name;
  if (step?.kind === 'index' && step.expression.kind === 'literal' && step.expression.literalType === 'string') {
    return String(step.expression.value);
  }
  return undefined;
}

function referencesForExpression(expression: Expression): TraversalExpression[] {
  return referencesInExpression(expression, new Set(['var', 'run']));
}

function referenceKey(expression: Expression | undefined): string | undefined {
  if (expression?.kind === 'variable') return expression.name;
  if (expression?.kind !== 'traversal') return undefined;
  const names = [expression.root];
  for (const step of expression.steps) {
    if (step.kind !== 'attribute') return undefined;
    names.push(step.name);
  }
  return names.join('.');
}

function providerKey(block: Block): string {
  const alias = attribute(block, 'alias');
  return (block.labels[0] ?? '') + (alias?.kind === 'literal' && typeof alias.value === 'string' ? `.${alias.value}` : '');
}

function usedTestProviders(run: Block, providers: readonly Block[], root: readonly Block[]): Block[] {
  const mapping = attribute(run, 'providers');
  if (mapping?.kind === 'object' && mapping.items.length) {
    const keys = new Set(mapping.items.map((item) => referenceKey(item.value)));
    return providers.filter((provider) => keys.has(providerKey(provider)));
  }
  const sources = declaredProviderSources(root);
  const keys = new Set<string>();
  let hasModules = false;
  const visit = (block: Block): void => {
    if (block.type === 'module') {
      hasModules = true;
      return;
    }
    if (block.type === 'check') {
      for (const item of block.body.items) if (item.kind === 'block' && item.type === 'data') visit(item);
      return;
    }
    if (!['resource', 'data', 'ephemeral', 'action'].includes(block.type)) return;
    const type = block.labels[0];
    if (!type || type === 'terraform_data' || type === 'terraform_remote_state') return;
    const explicit = referenceKey(attribute(block, 'provider'));
    if (explicit) {
      keys.add(explicit);
      return;
    }
    const prefix = type.split('_', 1)[0]!;
    const local = [...sources].find(([name, source]) => name === prefix || source.split('/').at(-1) === prefix)?.[0] ?? prefix;
    keys.add(local);
  };
  root.forEach(visit);
  return providers.filter((provider) => hasModules || keys.has(providerKey(provider)));
}

export function createTestSchedule(
  items: readonly BodyItem[],
  root: readonly Block[],
  runRoots: ReadonlyMap<string, readonly Block[]> = new Map(),
): TestSchedule {
  const blocks = items.filter((item): item is Block => item.kind === 'block');
  const runs = blocks.filter((block) => block.type === 'run');
  const providers = blocks.filter((block) => block.type === 'provider');
  const globalParallel = testParallel(attribute(blocks.find((block) => block.type === 'test'), 'parallel'));
  const definitions = new Map<string, Expression>();
  for (const block of blocks.filter((item) => item.type === 'variables')) {
    for (const item of block.body.items) if (item.kind === 'attribute') definitions.set(item.name, item.value);
  }
  const parallel = runs.map((run) => testParallel(attribute(run, 'parallel'), globalParallel));
  const stateKeys = runs.map((run) => {
    const explicit = attribute(run, 'state_key');
    const module = testModuleBlock(run);
    return explicit ? testStateKey(explicit) : module ? testModuleSource(module) : '';
  });
  const names = new Set(runs.map((run) => run.labels[0] ?? '<unnamed>'));
  const scheduled = runs.map((block, index): ScheduledTestRun => {
    const name = block.labels[0] ?? '<unnamed>';
    const runRoot = runRoots.get(name) ?? root;
    const dependencies = new Set<string>();
    const variables = new Set<string>();
    for (let prior = 0; prior < index; prior += 1) {
      if (!parallel[index] || !parallel[prior] || stateKeys[index] === stateKeys[prior]) {
        dependencies.add(runs[prior]!.labels[0] ?? '<unnamed>');
      }
    }
    const addReferences = (references: readonly TraversalExpression[], overridden: ReadonlySet<string> = new Set()): void => {
      for (const reference of references) {
        if (reference.root !== 'run' && reference.root !== 'var') continue;
        const target = firstName(reference);
        if (!target) throw new Error(`A test ${reference.root} reference must name a specific object.`);
        if (reference.root === 'run') {
          if (!names.has(target)) throw new Error(`Reference to unknown test run ${JSON.stringify(target)}.`);
          dependencies.add(target);
        } else if (!overridden.has(target)) variables.add(target);
      }
    };
    const runVariables = block.body.items.find((item): item is Block => item.kind === 'block' && item.type === 'variables');
    const overridden = new Set(runVariables?.body.items.filter((item): item is Attribute => item.kind === 'attribute').map((item) => item.name));
    for (const variable of runRoot.filter((item) => item.type === 'variable')) {
      if (variable.labels[0] && !overridden.has(variable.labels[0])) variables.add(variable.labels[0]);
    }
    for (const item of block.body.items) {
      if (item.kind !== 'block' || !['variables', 'assert', 'plan_options'].includes(item.type)) continue;
      addReferences(referencesInBody(item), item.type === 'variables' ? new Set() : overridden);
    }
    for (const provider of usedTestProviders(block, providers, runRoot)) addReferences(referencesInBody(provider));

    const visited = new Set<string>();
    const visiting = new Set<string>();
    const visitVariable = (variable: string): void => {
      if (visited.has(variable)) return;
      if (visiting.has(variable)) throw new Error(`Cycle in test variables involving var.${variable}.`);
      visiting.add(variable);
      const expression = definitions.get(variable);
      if (expression) {
        const references = referencesForExpression(expression);
        addReferences(references);
        for (const reference of references) {
          if (reference.root === 'var') {
            const target = firstName(reference);
            if (target) visitVariable(target);
          }
        }
      }
      visiting.delete(variable);
      visited.add(variable);
    };
    for (const variable of variables) visitVariable(variable);
    return { block, name, index, stateKey: stateKeys[index]!, dependencies: [...dependencies], variables };
  });

  const byName = new Map(scheduled.map((run) => [run.name, run]));
  const complete = new Set<string>();
  const visiting: string[] = [];
  const visitRun = (name: string): void => {
    if (complete.has(name)) return;
    const cycleStart = visiting.indexOf(name);
    if (cycleStart >= 0) throw new Error(`Cycle in test runs: ${[...visiting.slice(cycleStart), name].join(' -> ')}.`);
    visiting.push(name);
    for (const dependency of byName.get(name)!.dependencies) visitRun(dependency);
    visiting.pop();
    complete.add(name);
  };
  for (const run of scheduled) visitRun(run.name);
  return { runs: scheduled, variables: definitions };
}

export function resolveTestVariables(
  base: ReadonlyMap<string, TerraformValue>,
  definitions: ReadonlyMap<string, Expression>,
  required: ReadonlySet<string>,
  runs: ReadonlyMap<string, TerraformValue>,
): Map<string, TerraformValue> {
  const values = new Map(base);
  const complete = new Set<string>();
  const visiting = new Set<string>();
  const resolve = (name: string): void => {
    if (complete.has(name)) return;
    if (visiting.has(name)) throw new Error(`Cycle in test variables involving var.${name}.`);
    visiting.add(name);
    const expression = definitions.get(name);
    if (expression) {
      for (const reference of referencesForExpression(expression)) {
        if (reference.root === 'var') {
          const target = firstName(reference);
          if (target) resolve(target);
        }
      }
      values.set(name, evaluateExpression(expression, { scope: { var: objectValue(values), run: objectValue(runs) } }));
    }
    visiting.delete(name);
    complete.add(name);
  };
  for (const name of required) resolve(name);
  return values;
}
