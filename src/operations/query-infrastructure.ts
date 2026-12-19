import type { ConfigurationLoadResult } from '../config/loader.js';
import type { Block, Expression, TraversalExpression } from '../hcl/ast.js';
import { referencesInExpression } from '../hcl/references.js';
import { loadInstalledModuleTree } from '../modules/installer.js';
import { buildProviderModuleExecutionPlan } from '../modules/planning.js';
import { withTerraformPlanEvaluation } from '../runtime/evaluator.js';
import type { TerraformValue } from '../runtime/value.js';
import { acquireStateLocationLock, readStateLocation } from '../state/backend.js';
import { localStateLocation } from '../state/local-backend.js';
import { assertHcpLocalExecution } from '../state/hcp-backend.js';
import { collectLocals } from './planning.js';
import type { PlannedDataReadEvent } from './provider-planning.js';
import { createTargetSelection, parseTargetAddress } from './targeting.js';

export function queryInfrastructureReferences(blocks: readonly Block[], locals: ReadonlyMap<string, Expression>): {
  readonly targetFor: (reference: TraversalExpression) => string | undefined;
  readonly blockFor: (target: string) => Block | undefined;
  readonly usesUnavailableList: (references: readonly TraversalExpression[], available: ReadonlySet<string>) => boolean;
} {
  const addresses = new Map<string, Block>();
  for (const block of blocks) {
    const [type, name] = block.labels;
    if (block.type === 'resource' && type && name) addresses.set(`${type}.${name}`, block);
    if ((block.type === 'data' || block.type === 'ephemeral') && type && name) addresses.set(`${block.type}.${type}.${name}`, block);
    if (block.type === 'module' && type) addresses.set(`module.${type}`, block);
  }
  const attribute = (reference: TraversalExpression, index: number): string | undefined => {
    const step = reference.steps[index];
    return step?.kind === 'attribute' ? step.name : undefined;
  };
  const targetFor = (reference: TraversalExpression): string | undefined => {
    const first = attribute(reference, 0);
    const second = attribute(reference, 1);
    let address: string | undefined;
    if ((reference.root === 'data' || reference.root === 'ephemeral') && first && second) address = `${reference.root}.${first}.${second}`;
    else if (reference.root === 'module' && first) address = `module.${first}`;
    else if (reference.root === 'resource' && first && second) address = `${first}.${second}`;
    else if (first) address = `${reference.root}.${first}`;
    return address && addresses.has(address) ? address : undefined;
  };
  const visit = (references: readonly TraversalExpression[], seen: Set<string>, collect: (reference: TraversalExpression) => boolean): boolean => {
    for (const reference of references) {
      if (collect(reference)) return true;
      const name = reference.root === 'local' ? attribute(reference, 0) : undefined;
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const expression = locals.get(name);
      if (expression && visit(referencesInExpression(expression), seen, collect)) return true;
    }
    return false;
  };
  return {
    targetFor,
    blockFor: (target) => addresses.get(target),
    usesUnavailableList: (references, available) => visit(references, new Set(), (reference) => {
      if (reference.root !== 'list') return false;
      const type = attribute(reference, 0);
      const name = attribute(reference, 1);
      return !type || !name || !available.has(`${type}.${name}`);
    }),
  };
}

export async function planQueryInfrastructure(options: {
  readonly configuration: ConfigurationLoadResult;
  readonly directory: string;
  readonly workspace: string;
  readonly variables: ReadonlyMap<string, TerraformValue>;
  readonly cliVariableNames: ReadonlySet<string>;
  readonly targets: readonly string[];
  readonly listValues: ReadonlyMap<string, TerraformValue>;
  readonly queryListValues: TerraformValue;
  readonly onDataRead?: (event: PlannedDataReadEvent) => void;
}): Promise<Readonly<Record<string, TerraformValue>>> {
  const items = options.configuration.files.flatMap((file) => file.parseResult?.body.items ?? []);
  const blocks = items.filter((item): item is Block => item.kind === 'block');
  const references = queryInfrastructureReferences(blocks, collectLocals(items));
  const available = new Set(options.listValues.keys());
  const configuration: ConfigurationLoadResult = {
    ...options.configuration,
    files: options.configuration.files.map((file) => {
      const parsed = file.parseResult;
      if (!parsed) return file;
      const items = parsed.body.items.filter((item) => item.kind !== 'block' || item.type !== 'list').map((item) => {
        if (item.kind !== 'block' || item.type !== 'locals') return item;
        return { ...item, body: { ...item.body, items: item.body.items.filter((entry) =>
          entry.kind !== 'attribute' || !references.usesUnavailableList(referencesInExpression(entry.value), available)) } };
      });
      return { ...file, parseResult: { ...parsed, body: { ...parsed.body, items } } };
    }),
  };
  const installation = await loadInstalledModuleTree(configuration, { directory: options.directory, variables: options.variables });
  const location = localStateLocation(options.directory, configuration, options.workspace);
  if (location.hcp) await assertHcpLocalExecution(location.hcp);
  const release = await acquireStateLocationLock(location, 0, 'query');
  try {
    const state = await readStateLocation(location);
    if (state.diagnostics.length || !state.state) throw new Error(`Unable to read query state: ${state.diagnostics.map((item) => item.summary).join(', ')}`);
    const targetSelection = createTargetSelection(installation.root, options.targets.map(parseTargetAddress), false, state.state);
    let scope: Readonly<Record<string, TerraformValue>> | undefined;
    await withTerraformPlanEvaluation(() => buildProviderModuleExecutionPlan({
      directory: options.directory, workspace: options.workspace, stateFile: location.filename,
      installation, state: state.state!, targetSelection, variables: options.variables,
      cliVariableNames: options.cliVariableNames, onRootScope: (value) => { scope = value; },
      queryListValues: options.queryListValues,
      ...(options.onDataRead ? { onDataRead: options.onDataRead } : {}),
    }));
    if (!scope) throw new Error('The query dependency plan produced no root scope.');
    return scope;
  } finally {
    await release();
  }
}
