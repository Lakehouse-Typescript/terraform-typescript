import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Attribute, Block, BodyItem, Expression } from '../hcl/ast.js';
import { formatDiagnostic, type Diagnostic } from '../hcl/diagnostic.js';
import { parseHcl } from '../hcl/parser.js';
import { parseHclJson } from '../hcl/json.js';
import { decodeJsonTestFile } from '../config/json-model.js';
import { validateTestFiles } from './test-file-validation.js';
import { loadAutomaticVariableValues, loadVariableFile, resolveVariableInput } from '../config/variables.js';
import { loadConfiguration } from '../config/loader.js';
import {
  applyTestExecutionPlan,
  createTestExecutionPlan,
} from './planning.js';
import { currentWorkspace, type LocalStateLocation } from '../state/local-backend.js';
import { normalizeStateAddress, stateAddressDetails } from '../state/move.js';
import { emptyStateSource } from '../state/statefile.js';
import { decodeDynamicValue, terraformTypeFromConstraintJson } from '../providers/dynamic-value.js';
import { dynamicType, objectValue, unknownValue, type TerraformValue } from '../runtime/value.js';
import { evaluateExpression, EvaluationError, type EvaluationContext } from '../runtime/evaluator.js';
import { convertValueToType, parseTypeConstraint } from '../runtime/type-constraints.js';
import { withProviderFunctionRuntime, withProviderFunctionScope } from '../runtime/provider-functions.js';
import { evaluateOutputs, parseVariableOverride, renderPlan, type ExecutionPlan } from '../operations/planning.js';
import { providerMockKey, type ProviderMockConfiguration, type ProviderMockDefaults, type MockOverrideDuring } from '../operations/provider-mocks.js';
import type { ProviderConfigurationReference, TestProviderMapping } from '../operations/provider-planning.js';
import { parseTargetAddress, type TargetAddress } from '../operations/targeting.js';
import { renderTargetingWarning } from '../operations/plan-ui-output.js';
import { createTestSchedule, resolveTestVariables, type ScheduledTestRun } from './test-schedule.js';
import { runDependencyTasks } from '../operations/dependency-execution.js';
import { testOverridesForBodies, testOverridesForRun } from './test-overrides.js';
import { loadMockProviderData } from './test-mock-data.js';
import type { TestOverrides } from '../operations/test-overrides.js';
import { CustomConditionFailure, PlanningError } from '../operations/planning-error.js';
import { expectedFailureForRun, matchingExpectedFailure } from './test-expected-failures.js';
import { testModuleBlock, testModuleKey, testModuleSource } from './test-run-values.js';
import { selectInstalledTestModule, type TestModuleSelection } from '../modules/installer.js';
import { TestUi } from './test-ui.js';
import type { StateFileV4 } from '../state/statefile.js';

interface TestOptions {
  readonly directory: string;
  readonly testDirectory: string;
  readonly filters: readonly string[];
  readonly verbose: boolean;
  readonly json: boolean;
  readonly parallelism: number;
  readonly runParallelism: number;
  readonly variableArguments: readonly ({ readonly kind: 'assignment'; readonly name: string; readonly value: TerraformValue }
    | { readonly kind: 'file'; readonly filename: string })[];
}

interface TestState {
  readonly location: LocalStateLocation;
  readonly ready: Promise<void>;
  lastRunOrder?: number;
  lastApply?: {
    readonly runName: string;
    readonly variables: ReadonlyMap<string, TerraformValue>;
    readonly testVariables: ReadonlyMap<string, TerraformValue>;
    readonly overrides: TestOverrides;
    readonly mockProviders: ReadonlyMap<string, ProviderMockConfiguration>;
    readonly providerMappings?: readonly TestProviderMapping[];
    readonly runValues: ReadonlyMap<string, TerraformValue>;
    readonly module?: TestModuleSelection;
  };
}

export async function testCommand(args: readonly string[] = []): Promise<number> {
  let options: TestOptions;
  try {
    options = parseTestOptions(args);
  } catch (error) {
    process.stderr.write(`Error parsing test options: ${errorMessage(error)}\n`);
    return 1;
  }
  const ui = new TestUi(options.json);
  ui.version();

  const validation = await validateTestFiles(options.directory, options.testDirectory);
  if (validation.diagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
    for (const diagnostic of validation.diagnostics) {
      if (options.json) ui.diagnostic(diagnostic);
      else process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
    }
    return 1;
  }

  const filenames = [...validation.sources.keys()]
    .filter((filename) => matchesFilter(options.directory, filename, options.filters))
    .sort((left, right) => left.localeCompare(right));
  if (options.json) {
    const files: Record<string, string[]> = {};
    for (const filename of filenames) {
      const source = validation.sources.get(filename)!;
      const path = relativeName(options.directory, filename);
      const parsed = filename.endsWith('.tftest.json') ? parseTestJson(source, path) : parseHcl(source, path);
      files[path] = parsed.body.items.flatMap((item) =>
        item.kind === 'block' && item.type === 'run' && item.labels[0] ? [item.labels[0]] : []);
    }
    ui.abstract(files);
  }

  const configuration = await loadConfiguration(options.directory);
  const rootBlocks = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .filter((item): item is Block => item.kind === 'block');
  const variableBlocks = rootBlocks.filter((item) => item.type === 'variable');

  let passed = 0;
  let failed = 0;
  let errored = 0;
  let skipped = 0;
  let workspace: string;
  try {
    workspace = await currentWorkspace(options.directory);
  } catch (error) {
    if (options.json) ui.diagnostic({ severity: 'error', summary: 'Error reading the selected workspace', detail: errorMessage(error) });
    else process.stderr.write(`Error reading the selected workspace: ${errorMessage(error)}\n`);
    return 1;
  }
  for (const filename of filenames) {
    const source = validation.sources.get(filename)!;
    const relativeFilename = relativeName(options.directory, filename);
    const parsed = filename.endsWith('.tftest.json')
      ? parseTestJson(source, relativeFilename)
      : parseHcl(source, relativeFilename);
    if (parsed.diagnostics.length > 0) {
      for (const diagnostic of parsed.diagnostics) {
        if (options.json) ui.diagnostic(diagnostic);
        else process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      }
      errored += 1;
      continue;
    }
    if (options.json) ui.file(relativeFilename, 'starting');
    try {
      const fileResult = await withProviderFunctionRuntime(() => withProviderFunctionScope(configuration, options.directory,
        () => runTestFile(options, ui, filename, parsed.body.items, workspace, variableBlocks, rootBlocks)));
      passed += fileResult.passed;
      failed += fileResult.failed;
      errored += fileResult.errored;
      skipped += fileResult.skipped;
      if (options.json) ui.file(relativeFilename, 'complete', fileResult.errored ? 'error' : fileResult.failed ? 'fail' : 'pass');
    } catch (error) {
      if (options.json) {
        ui.file(relativeFilename, 'complete', 'error');
        ui.diagnostic(testErrorDiagnostic(error), { file: relativeFilename });
      } else process.stderr.write(`${relativeName(options.directory, filename)}: ${errorMessage(error)}\n`);
      errored += 1;
    }
  }

  if (options.json) ui.summary(passed, failed, errored, skipped);
  else process.stdout.write(`\n${failed + errored === 0 ? 'Success' : 'Failure'}! ${passed} passed, ${failed + errored} failed${skipped ? `, ${skipped} skipped` : ''}.\n`);
  return failed + errored === 0 ? 0 : 1;
}

export function parseTestJson(source: string, filename: string): ReturnType<typeof parseHcl> {
  const json = parseHclJson(source, filename);
  const decoded = decodeJsonTestFile(json.value, filename);
  return {
    ...decoded,
    diagnostics: [...json.diagnostics, ...decoded.diagnostics],
  };
}

export function parseTestOptions(args: readonly string[]): TestOptions {
  let directory = process.cwd();
  let testDirectory = 'tests';
  let verbose = false;
  let json = false;
  let parallelism = 10;
  let runParallelism = 10;
  const filters: string[] = [];
  const variableArguments: TestOptions['variableArguments'][number][] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '-test-directory') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) throw new Error('Option -test-directory requires a directory path.');
      testDirectory = value;
      index += 1;
    } else if (argument.startsWith('-test-directory=')) {
      testDirectory = argument.slice('-test-directory='.length);
      if (!testDirectory) throw new Error('Option -test-directory requires a directory path.');
    } else if (argument === '-filter') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) throw new Error('Option -filter requires a test file path.');
      filters.push(value);
      index += 1;
    } else if (argument.startsWith('-filter=')) {
      const value = argument.slice('-filter='.length);
      if (!value) throw new Error('Option -filter requires a test file path.');
      filters.push(value);
    } else if (argument === '-verbose') {
      verbose = true;
    } else if (argument === '-json') {
      json = true;
    } else if (argument === '-parallelism' || argument.startsWith('-parallelism=')
      || argument === '-run-parallelism' || argument.startsWith('-run-parallelism=')) {
      const flag = argument.split('=', 1)[0]!;
      const parallelValue = argument === flag ? args[++index] : argument.slice(flag.length + 1);
      if (!parallelValue || !/^[+-]?\d+$/.test(parallelValue) || !Number.isSafeInteger(Number(parallelValue))) {
        throw new Error(`Option ${flag} requires an integer.`);
      }
      if (flag === '-run-parallelism') runParallelism = Number(parallelValue) > 0 ? Number(parallelValue) : 10;
      else parallelism = Number(parallelValue) > 0 ? Number(parallelValue) : 10;
    } else if (argument === '-no-color') {
      continue;
    } else if (argument === '-var') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) throw new Error('Option -var requires a name=value assignment.');
      variableArguments.push({ kind: 'assignment', ...parseVariableOverride(value) });
      index += 1;
    } else if (argument.startsWith('-var=')) {
      variableArguments.push({ kind: 'assignment', ...parseVariableOverride(argument.slice(5)) });
    } else if (argument === '-var-file') {
      const value = args[index + 1];
      if (!value || value.startsWith('-')) throw new Error('Option -var-file requires a path.');
      variableArguments.push({ kind: 'file', filename: value });
      index += 1;
    } else if (argument.startsWith('-var-file=')) {
      const value = argument.slice(10);
      if (!value) throw new Error('Option -var-file requires a path.');
      variableArguments.push({ kind: 'file', filename: value });
    } else if (argument.startsWith('-chdir=')) {
      directory = resolve(argument.slice(7));
    } else if (argument === '-chdir') {
      const value = args[index + 1];
      if (!value) throw new Error('Option -chdir requires a directory.');
      directory = resolve(value);
      index += 1;
    } else if (argument.startsWith('-')) {
      throw new Error(`Option ${JSON.stringify(argument)} is not supported yet.`);
    } else {
      throw new Error(`Unexpected positional argument ${JSON.stringify(argument)}.`);
    }
  }
  const absoluteDirectory = resolve(directory);
  const testRoot = resolve(absoluteDirectory, testDirectory);
  const relativeTestRoot = relative(absoluteDirectory, testRoot);
  if (relativeTestRoot === '..' || relativeTestRoot.startsWith(`..${sep}`) || isAbsolute(relativeTestRoot)) {
    throw new Error('Option -test-directory must select a directory beneath the configuration directory.');
  }
  return { directory: absoluteDirectory, testDirectory, filters, verbose, json, parallelism, runParallelism, variableArguments };
}

async function runTestFile(
  options: TestOptions,
  ui: TestUi,
  filename: string,
  items: readonly BodyItem[],
  workspace: string,
  variableBlocks: readonly Block[],
  rootBlocks: readonly Block[],
): Promise<{ readonly passed: number; readonly failed: number; readonly errored: number; readonly skipped: number }> {
  const relativeFilename = relativeName(options.directory, filename);
  if (!options.json) process.stdout.write(`${relativeFilename}...\n`);
  const modules = new Map<string, { readonly selection: TestModuleSelection; readonly blocks: readonly Block[] }>();
  for (const run of items) {
    if (run.kind !== 'block' || run.type !== 'run') continue;
    const module = testModuleBlock(run);
    if (!module) continue;
    const selection = await selectInstalledTestModule(options.directory, testModuleKey(options.directory, filename, run), testModuleSource(module));
    const configuration = await loadConfiguration(selection.directory, { checkCoreVersion: true });
    if (configuration.diagnostics.length) throw new Error(configuration.diagnostics[0]!.summary);
    const blocks = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
      .filter((item): item is Block => item.kind === 'block');
    modules.set(run.labels[0]!, { selection, blocks });
  }
  const schedule = createTestSchedule(items, rootBlocks, new Map([...modules].map(([name, module]) => [name, module.blocks])));
  const testProviderBlocks = items.filter((item): item is Block => item.kind === 'block' && item.type === 'provider');
  const fileVariables = await loadAutomaticVariableValues(options.directory);
  const pathFromTestDirectory = relative(resolve(options.directory, options.testDirectory), filename);
  if (pathFromTestDirectory !== '..' && !pathFromTestDirectory.startsWith(`..${sep}`) && !isAbsolute(pathFromTestDirectory)) {
    for (const [name, value] of await loadAutomaticVariableValues(
      resolve(options.directory, options.testDirectory), { includeEnvironment: false },
    )) {
      fileVariables.set(name, value);
    }
  }
  for (const argument of options.variableArguments) {
    if (argument.kind === 'assignment') fileVariables.set(argument.name, argument.value);
    else {
      for (const [name, value] of await loadVariableFile(resolve(options.directory, argument.filename))) fileVariables.set(name, value);
    }
  }
  const tempDirectory = await mkdtemp(join(tmpdir(), 'terraform-ts-test-'));
  const states = new Map<string, TestState>();
  const stateFor = async (key: string): Promise<TestState> => {
    let state = states.get(key);
    if (!state) {
      const index = states.size;
      const location: LocalStateLocation = {
        workspace, filename: join(tempDirectory, index === 0 ? 'terraform.tfstate' : `terraform-${index}.tfstate`),
      };
      state = { location, ready: writeFile(location.filename, `${emptyStateSource(randomUUID())}\n`, 'utf8') };
      states.set(key, state);
    }
    await state.ready;
    return state;
  };
  const previousRuns = new Map<string, TerraformValue>();
  let runOrder = 0;
  let passed = 0;
  let failed = 0;
  let errored = 0;
  let skipped = 0;
  let keepState = false;
  const statuses = new Map<string, 'pass' | 'fail' | 'error' | 'skip'>();

  try {
    await runDependencyTasks({
      tasks: schedule.runs,
      key: (task) => task.name,
      dependencies: (task) => task.dependencies,
      parallelism: options.runParallelism,
      execute: async (task: ScheduledTestRun) => {
        const { block: run, name } = task;
        if (task.dependencies.some((dependency) => {
          const status = statuses.get(dependency);
          return status === 'error' || status === 'skip';
        })) {
          statuses.set(name, 'skip');
          skipped += 1;
          if (options.json) ui.run(relativeFilename, name, 'complete', 'skip');
          else process.stdout.write(`  ${name}... skip\n`);
          return;
        }
        if (options.json) ui.run(relativeFilename, name, 'starting');
        const runValues = new Map(previousRuns);
        let details = '';
        try {
          const module = modules.get(name);
          const blocks = module?.blocks ?? rootBlocks;
          const declarations = module ? blocks.filter((block) => block.type === 'variable') : variableBlocks;
          const declaredVariables = new Set(declarations.map((block) => block.labels[0]));
          const baseVariables = typedTestVariables(fileVariables, declarations);
          const variables = resolveTestVariables(baseVariables, schedule.variables, task.variables, runValues);
          const runVariables = run.body.items.find((item): item is Block => item.kind === 'block' && item.type === 'variables');
          if (runVariables) assignVariables(variables, runVariables, runEvaluationContext(variables, runValues));
          const planVariables = new Map([...variables].filter(([name]) => declaredVariables.has(name)));
          const commandExpression = findAttribute(run, 'command')?.value;
          const command = commandExpression?.kind === 'variable' ? commandExpression.name : 'apply';
          if (command !== 'plan' && command !== 'apply') throw new Error('The run command must be plan or apply.');
          const state = await stateFor(task.stateKey);
          state.lastRunOrder = runOrder++;
          const { location } = state;
          const providerMappings = parseTestProviderMappings(run);
          const planningOptions = parseTestPlanOptions(run, runEvaluationContext(variables, runValues));
          const mockProviders = await parseMockProviders(items, runEvaluationContext(variables, runValues), options.directory);
          const overrides = testOverridesForRun(items, run, options.directory);
          const testPlanOptions = {
            mockProviders,
            variableValues: variables,
            overrides,
            ...(module ? { module: module.selection } : {}),
            providerBlocks: testProviderBlocks,
            ...(providerMappings ? { providerMappings } : {}),
            ...planningOptions,
            parallelism: options.parallelism,
            runValues,
          };
          const expected = expectedFailureForRun(run);
          let failure: CustomConditionFailure | undefined;
          let plan: ExecutionPlan | undefined;
          try {
            plan = await createTestExecutionPlan(options.directory, location, planVariables, false, testPlanOptions);
          } catch (error) {
            if (command !== 'plan' || !(error instanceof CustomConditionFailure)
              || !matchingExpectedFailure(error.address, expected)) throw error;
            failure = error;
          }
          if (!plan && !failure) throw new Error('Terraform could not create a plan for this run.');
          if (plan?.targeted) details += renderTargetingWarning(false);
          if (options.verbose && plan && !options.json) details += `\n${renderPlan(plan)}`;
          let assertionPlan = plan;
          let appliedState: StateFileV4 | undefined;
          if (command === 'apply' && plan) {
            state.lastApply = { runName: name, variables: planVariables, testVariables: variables, mockProviders, runValues, overrides,
              ...(module ? { module: module.selection } : {}), ...(providerMappings ? { providerMappings } : {}) };
            try {
              appliedState = await applyTestExecutionPlan(plan, location, planVariables, options.parallelism);
            } catch (error) {
              if (!(error instanceof CustomConditionFailure) || !matchingExpectedFailure(error.address, expected)) throw error;
              failure = error;
            }
            if (!failure) {
              const refreshed = await createTestExecutionPlan(options.directory, location, planVariables, false, testPlanOptions);
              if (!refreshed) throw new Error('Terraform could not read the applied resources for assertions.');
              assertionPlan = refreshed;
            }
          }
          const scope: Record<string, TerraformValue> = failure
            ? { ...failure.scope, run: objectValue(runValues), output: objectValue(new Map(blocks
              .filter((block) => block.type === 'output' && block.labels[0])
              .map((block) => [block.labels[0]!, unknownValue(dynamicType)]))) }
            : planScope(assertionPlan!, runValues);
          const plannedVariables = scope.var;
          const resolvedVariables = new Map(variables);
          if (plannedVariables?.state === 'known' && plannedVariables.type.kind === 'object') {
            for (const [key, value] of plannedVariables.value as ReadonlyMap<string, TerraformValue>) resolvedVariables.set(key, value);
          }
          scope.var = objectValue(resolvedVariables);
          const outputValues = failure ? new Map<string, TerraformValue>() : testOutputs(assertionPlan!, scope);
          const assertionFailures: Diagnostic[] = [
            ...checkTestFailures(run, failure ? undefined : assertionPlan, failure?.address)
              .map((detail): Diagnostic => ({ severity: 'error', summary: 'Check assertion failed', detail })),
            ...assertRun(run, { scope }),
          ];
          if (assertionFailures.length > 0) {
            failed += 1;
            statuses.set(name, 'fail');
            if (options.json) ui.run(relativeFilename, name, 'complete', 'fail');
            else process.stdout.write(`  ${name}... fail\n${details}`);
          } else {
            passed += 1;
            statuses.set(name, 'pass');
            if (options.json) ui.run(relativeFilename, name, 'complete', 'pass');
            else process.stdout.write(`  ${name}... pass\n${details}`);
          }
          if (options.json && options.verbose && plan && !failure) {
            try { await ui.verbose(relativeFilename, name, plan, appliedState); }
            catch (error) {
              ui.diagnostic({ severity: 'warning', summary: 'Failed to render test output', detail: errorMessage(error) },
                { file: relativeFilename, run: name });
            }
          }
          for (const diagnostic of assertionFailures) {
            if (options.json) ui.diagnostic(diagnostic, { file: relativeFilename, run: name });
            else process.stderr.write(`    ${diagnostic.detail ?? diagnostic.summary}\n`);
          }
          previousRuns.set(name, objectValue(outputValues));
        } catch (error) {
          errored += 1;
          statuses.set(name, 'error');
          if (options.json) {
            ui.run(relativeFilename, name, 'complete', 'error');
            ui.diagnostic(testErrorDiagnostic(error), { file: relativeFilename, run: name });
          } else {
            process.stdout.write(`  ${name}... fail\n${details}`);
            process.stderr.write(`    ${errorMessage(error)}\n`);
          }
        }
      },
    });

    if (options.json) ui.file(relativeFilename, 'teardown');
    const appliedStates = [...states.values()].filter((state) => state.lastApply)
      .sort((left, right) => (right.lastRunOrder ?? 0) - (left.lastRunOrder ?? 0));
    for (const state of appliedStates) {
      const lastApply = state.lastApply!;
      const { location } = state;
      if (options.json) ui.run(relativeFilename, lastApply.runName, 'teardown');
      else process.stdout.write('  cleanup... ');
      try {
        const destroyPlan = await createTestExecutionPlan(options.directory, location, lastApply.variables, true, {
          mockProviders: lastApply.mockProviders,
          variableValues: lastApply.testVariables,
          overrides: lastApply.overrides,
          ...(lastApply.module ? { module: lastApply.module } : {}),
          providerBlocks: testProviderBlocks,
          ...(lastApply.providerMappings ? { providerMappings: lastApply.providerMappings } : {}),
          runValues: lastApply.runValues,
          parallelism: options.parallelism,
        });
        if (!destroyPlan) throw new Error('Terraform could not create a cleanup plan.');
        if (destroyPlan.changed) await applyTestExecutionPlan(destroyPlan, location, lastApply.variables, options.parallelism);
        if (!options.json) process.stdout.write('pass\n');
      } catch (error) {
        keepState = true;
        errored += 1;
        if (options.json) ui.diagnostic(testErrorDiagnostic(error), { file: relativeFilename, run: lastApply.runName });
        else {
          process.stdout.write('fail\n');
          process.stderr.write(`    ${errorMessage(error)}\n    Test state is available at ${location.filename}.\n`);
        }
      }
    }
  } finally {
    if (!keepState) await rm(tempDirectory, { recursive: true, force: true });
  }
  return { passed, failed, errored, skipped };
}

export function checkTestFailures(run: Block, plan?: ExecutionPlan, failure?: string): string[] {
  const expected = new Set(expectedFailureForRun(run));
  if (failure) {
    const matched = matchingExpectedFailure(failure, [...expected]);
    if (matched) expected.delete(matched);
  }
  const failed = (plan?.check_results ?? []).filter((result) => result.status === 'fail' || result.status === 'error');
  const messages = failed.filter((result) => !expected.delete(result.address))
    .flatMap((result) => result.problems.length ? result.problems : [`${result.address}: check failed.`]);
  for (const address of expected) messages.push(`The checkable object, ${address}, was expected to report an error but did not.`);
  return messages;
}

export function typedTestVariables(
  values: ReadonlyMap<string, TerraformValue>,
  declarations: readonly Block[],
): Map<string, TerraformValue> {
  const result = new Map(values);
  for (const block of declarations) {
    const name = block.labels[0];
    const supplied = name ? values.get(name) : undefined;
    if (!name || !supplied) continue;
    const type = findAttribute(block, 'type')?.value;
    try {
      const value = resolveVariableInput(supplied, type, name);
      result.set(name, type ? convertValueToType(value, parseTypeConstraint(type)) : value);
    } catch {
      // The plan reports invalid values after run variables have been applied.
    }
  }
  return result;
}

function assignVariables(
  variables: Map<string, TerraformValue>,
  block: Block,
  context: EvaluationContext,
): void {
  for (const item of block.body.items) {
    if (item.kind === 'attribute') variables.set(item.name, evaluateExpression(item.value, context));
  }
}

export function parseTestProviderMappings(run: Block): readonly TestProviderMapping[] | undefined {
  const attribute = findAttribute(run, 'providers');
  if (!attribute) return undefined;
  if (attribute.value.kind !== 'object') {
    throw new Error(`The providers argument in run ${JSON.stringify(run.labels[0] ?? '')} must be an object of provider references.`);
  }
  const mappings: TestProviderMapping[] = [];
  const seen = new Set<string>();
  for (const item of attribute.value.items) {
    const configuration = providerConfigurationReference(item.key, 'run provider mapping key');
    const testConfiguration = providerConfigurationReference(item.value, 'run provider mapping value');
    const key = providerConfigurationKey(configuration);
    if (seen.has(key)) throw new Error(`Provider configuration ${JSON.stringify(key)} is mapped more than once in run ${JSON.stringify(run.labels[0] ?? '')}.`);
    seen.add(key);
    mappings.push({ configuration, testConfiguration, range: item.range });
  }
  return mappings;
}

export function parseTestPlanOptions(
  run: Block,
  context: EvaluationContext,
): {
  readonly refreshOnly: boolean;
  readonly refresh: boolean;
  readonly replaceAddresses: readonly string[];
  readonly targets: readonly TargetAddress[];
} {
  const block = run.body.items.find((item): item is Block => item.kind === 'block' && item.type === 'plan_options');
  if (!block) return { refreshOnly: false, refresh: true, replaceAddresses: [], targets: [] };

  const modeAttribute = findAttribute(block, 'mode');
  if (modeAttribute && modeAttribute.value.kind !== 'variable') {
    throw new Error('The plan_options mode must be the unquoted keyword normal or refresh-only.');
  }
  const mode = modeAttribute?.value.kind === 'variable' ? modeAttribute.value.name : 'normal';
  if (mode !== 'normal' && mode !== 'refresh-only') {
    throw new Error('The plan_options mode must be normal or refresh-only.');
  }
  const refreshOnly = mode === 'refresh-only';
  const refreshAttribute = findAttribute(block, 'refresh');
  const refreshValue = refreshAttribute ? evaluateExpression(refreshAttribute.value, context) : undefined;
  if (refreshValue && (refreshValue.state !== 'known' || refreshValue.type.kind !== 'bool')) {
    throw new Error('The plan_options refresh value must evaluate to a known boolean.');
  }
  const refresh = refreshValue ? refreshValue.value as boolean : true;
  const replaceAttribute = findAttribute(block, 'replace');
  if (replaceAttribute && replaceAttribute.value.kind !== 'tuple') {
    throw new Error('The plan_options replace value must be a list of resource addresses.');
  }
  const replaceAddresses = replaceAttribute?.value.kind === 'tuple'
    ? [...new Set(replaceAttribute.value.items.map((expression) => testResourceAddress(expression, 'replace')))]
    : [];
  const targetAttribute = findAttribute(block, 'target');
  if (targetAttribute && targetAttribute.value.kind !== 'tuple') {
    throw new Error('The plan_options target value must be a list of resource or module addresses.');
  }
  const targets = targetAttribute?.value.kind === 'tuple'
    ? targetAttribute.value.items.map((expression) => {
      const address = testAddressString(expression, 'target');
      try { return parseTargetAddress(address); }
      catch (error) { throw new Error(`Invalid target address in plan_options: ${errorMessage(error)}`); }
    }) : [];
  if (refreshOnly && !refresh) throw new Error('The plan_options refresh-only mode cannot be combined with refresh = false.');
  if (refreshOnly && replaceAddresses.length > 0) throw new Error('The plan_options replace option cannot be used in refresh-only mode.');
  return { refreshOnly, refresh, replaceAddresses, targets };
}

export function testResourceAddress(expression: Expression, option: string): string {
  const address = testAddressString(expression, option);
  try {
    const normalized = normalizeStateAddress(address);
    if (stateAddressDetails(normalized).mode !== 'managed') {
      throw new Error(`Plan_options ${option} requires a managed resource address.`);
    }
    return normalized;
  } catch (error) {
    throw new Error(`Invalid resource address in plan_options ${option}: ${errorMessage(error)}`);
  }
}

export function testAddressString(expression: Expression, option: string): string {
  if (expression.kind === 'group') return testAddressString(expression.expression, option);
  if (expression.kind !== 'traversal') {
    throw new Error(`Each plan_options ${option} entry must be a resource address reference.`);
  }
  let address = expression.root;
  for (const step of expression.steps) {
    if (step.kind === 'attribute') {
      address += `.${step.name}`;
      continue;
    }
    if (step.kind !== 'index') throw new Error(`Plan_options ${option} does not accept splat resource addresses.`);
    if (step.expression.kind === 'literal' && step.expression.literalType === 'string') {
      address += `[${JSON.stringify(String(step.expression.value))}]`;
    } else if (step.expression.kind === 'literal' && step.expression.literalType === 'number') {
      const index = Number(step.expression.value);
      if (!Number.isSafeInteger(index) || index < 0) {
        throw new Error(`Plan_options ${option} instance indexes must be non-negative integers.`);
      }
      address += `[${index}]`;
    } else {
      throw new Error(`Plan_options ${option} instance indexes must be known strings or non-negative integers.`);
    }
  }
  return address;
}

export function providerConfigurationReference(expression: Expression, role: string): ProviderConfigurationReference {
  if (expression.kind === 'variable') return { localName: expression.name };
  if (expression.kind === 'traversal') {
    if (expression.steps.some((step) => step.kind !== 'attribute') || expression.steps.length > 1) {
      throw new Error(`The ${role} has an unsupported provider configuration address.`);
    }
    const alias = expression.steps[0];
    return {
      localName: expression.root,
      ...(alias?.kind === 'attribute' ? { alias: alias.name } : {}),
    };
  }
  if (expression.kind === 'literal' && expression.literalType === 'string') {
    const parts = String(expression.value).split('.');
    if (parts.length < 1 || parts.length > 2 || !parts[0]
      || parts.some((part) => !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(part))) {
      throw new Error(`The ${role} is not a provider configuration reference.`);
    }
    return { localName: parts[0]!, ...(parts[1] ? { alias: parts[1] } : {}) };
  }
  throw new Error(`The ${role} is not a provider configuration reference.`);
}

export function providerConfigurationKey(reference: ProviderConfigurationReference): string {
  return `${reference.localName}.${reference.alias ?? ''}`;
}

export async function parseMockProviders(
  items: readonly BodyItem[],
  context: EvaluationContext,
  directory: string,
): Promise<Map<string, ProviderMockConfiguration>> {
  const providers = new Map<string, ProviderMockConfiguration>();
  for (const item of items) {
    if (item.kind !== 'block' || item.type !== 'mock_provider') continue;
    const localName = item.labels[0];
    if (!localName) throw new Error('Each mock_provider block requires a provider name label.');
    const aliasAttribute = findAttribute(item, 'alias');
    let alias: string | undefined;
    if (aliasAttribute) {
      const value = evaluateExpression(aliasAttribute.value, context);
      if (value.state !== 'known' || value.type.kind !== 'string') {
        throw new Error(`The alias for mock provider ${JSON.stringify(localName)} must evaluate to a known string.`);
      }
      alias = value.value as string;
    }
    const key = providerMockKey(localName, alias);
    if (providers.has(key)) throw new Error(`Mock provider ${JSON.stringify(`${localName}${alias ? `.${alias}` : ''}`)} is declared more than once.`);
    const overrideDuring = readMockOverrideDuring(item, 'apply');
    const resources = new Map<string, ProviderMockDefaults>();
    const dataSources = new Map<string, ProviderMockDefaults>();
    const overrides = new Map<string, import('../operations/test-overrides.js').TestOverride>();
    const external = await loadMockProviderData(item, directory);
    for (const body of [item.body.items, external]) {
      for (const nested of body) {
        if (nested.kind !== 'block' || nested.type !== 'mock_resource' && nested.type !== 'mock_data') continue;
        const typeName = nested.labels[0];
        if (!typeName) throw new Error(`Each ${nested.type} block requires a resource or data source type label.`);
        const target = nested.type === 'mock_resource' ? resources : dataSources;
        if (target.has(typeName)) continue;
        const nestedOverride = findAttribute(nested, 'override_during');
        target.set(typeName, {
          defaults: readMockDefaults(nested, context),
          ...(nestedOverride ? { overrideDuring: readMockOverrideDuring(nested, overrideDuring) } : {}),
        });
      }
      for (const [address, override] of testOverridesForBodies([body], directory, overrideDuring, overrides)) overrides.set(address, override);
    }
    providers.set(key, { overrideDuring, resources, dataSources, ...(overrides.size ? { overrides } : {}) });
  }
  return providers;
}

export function readMockDefaults(block: Block, context: EvaluationContext): ReadonlyMap<string, TerraformValue> {
  const attribute = findAttribute(block, 'defaults');
  if (!attribute) return new Map();
  const value = evaluateExpression(attribute.value, context);
  if (value.state !== 'known' || value.type.kind !== 'object' && value.type.kind !== 'map') {
    throw new Error(`The defaults argument in ${block.type} ${JSON.stringify(block.labels[0] ?? '')} must evaluate to a known object.`);
  }
  return new Map(value.value as ReadonlyMap<string, TerraformValue>);
}

export function readMockOverrideDuring(block: Block, fallback: MockOverrideDuring): MockOverrideDuring {
  const attribute = findAttribute(block, 'override_during');
  if (!attribute) return fallback;
  const value = attribute.value.kind === 'variable' ? attribute.value.name : undefined;
  if (value !== 'plan' && value !== 'apply') {
    throw new Error(`The override_during argument in ${block.type} must be the unquoted keyword plan or apply.`);
  }
  return value;
}

export function runEvaluationContext(
  variables: ReadonlyMap<string, TerraformValue>,
  previousRuns: ReadonlyMap<string, TerraformValue>,
): EvaluationContext {
  return { scope: { var: objectValue(variables), run: objectValue(previousRuns) } };
}

export function planScope(plan: ExecutionPlan, previousRuns: ReadonlyMap<string, TerraformValue>): Record<string, TerraformValue> {
  if (!plan.provider_outputs?.scope) throw new Error('The plan did not include an expression scope for test assertions.');
  const decoded = decodeDynamicValue({ msgpack: Buffer.from(plan.provider_outputs.scope, 'base64') }, dynamicType);
  if (decoded.state !== 'known' || decoded.type.kind !== 'object') {
    throw new Error('The test plan contains an invalid expression scope.');
  }
  const scope = Object.fromEntries(decoded.value as ReadonlyMap<string, TerraformValue>);
  scope.run = objectValue(previousRuns);
  return scope;
}

export function testOutputs(plan: ExecutionPlan, scope: Record<string, TerraformValue>): Map<string, TerraformValue> {
  let values: Map<string, TerraformValue>;
  if (plan.planned_outputs) {
    values = new Map(plan.planned_outputs.map((output) => {
      let type: unknown;
      try {
        type = JSON.parse(output.type) as unknown;
      } catch {
        throw new Error(`Output ${JSON.stringify(output.name)} has invalid saved type information.`);
      }
      return [output.name, decodeDynamicValue({ msgpack: Buffer.from(output.value, 'base64') }, terraformTypeFromConstraintJson(type))];
    }));
  } else {
    const outputs = evaluateOutputs(plan.provider_outputs?.blocks ?? [], scope);
    values = new Map([...outputs].map(([name, output]) => [name, output.value]));
  }
  scope.output = objectValue(values);
  return values;
}

export function assertRun(run: Block, context: EvaluationContext): Diagnostic[] {
  const failures: Diagnostic[] = [];
  const blocks = run.body.items.filter((item): item is Block => item.kind === 'block' && item.type === 'assert');
  for (const [index, block] of blocks.entries()) {
    const condition = findAttribute(block, 'condition');
    const message = findAttribute(block, 'error_message');
    if (!condition || !message) continue;
    try {
      const value = evaluateExpression(condition.value, context);
      if (value.state !== 'known' || value.type.kind !== 'bool') {
        failures.push({ severity: 'error', summary: 'Invalid assertion condition',
          detail: `assert ${index + 1}: condition did not evaluate to a known bool.`, range: condition.value.range });
        continue;
      }
      if (value.value === true) continue;
      const errorMessage = evaluateExpression(message.value, context);
      failures.push({ severity: 'error', summary: 'Test assertion failed', range: condition.value.range,
        detail: errorMessage.type.kind === 'string' && errorMessage.state === 'known'
          ? errorMessage.value as string : `assert ${index + 1}: condition evaluated to false.` });
    } catch (error) {
      failures.push({ severity: 'error', summary: 'Invalid assertion condition',
        detail: `assert ${index + 1}: ${errorMessage(error)}`, range: condition.value.range });
    }
  }
  return failures;
}

function findAttribute(block: Block, name: string): Attribute | undefined {
  return block.body.items.find((item): item is Attribute => item.kind === 'attribute' && item.name === name);
}

export function matchesFilter(root: string, filename: string, filters: readonly string[]): boolean {
  if (filters.length === 0) return true;
  const path = relativeName(root, filename);
  return filters.some((filter) => {
    const normalized = filter.split(/[\\/]/).filter(Boolean).join('/');
    return path === normalized || path.endsWith(`/${normalized}`) || basename(path) === basename(normalized);
  });
}

function relativeName(root: string, filename: string): string {
  return relative(root, filename).split(sep).join('/');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function testErrorDiagnostic(error: unknown): Diagnostic {
  if (error instanceof PlanningError && error.diagnostics?.length) return error.diagnostics[0]!;
  const range = error instanceof PlanningError ? error.source?.range
    : error instanceof EvaluationError ? error.range : undefined;
  return { severity: 'error', summary: errorMessage(error), ...(range ? { range } : {}) };
}
