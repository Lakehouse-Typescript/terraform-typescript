import type { LocalPlanOptions, LocalPlanResult } from '../plan.js';
import { TERRAFORM_CORE_VERSION } from '../version.js';
import { lstat, open, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import type { JsonValue } from '../hcl/json.js';
import type { Block, BodyItem, Attribute, Expression } from '../hcl/ast.js';
import { loadConfiguration, type ConfigurationFile, type ConfigurationLoadResult } from '../config/loader.js';
import { loadAutomaticVariableValues, loadVariableFile, parseVariableValue, resolveVariableInput } from '../config/variables.js';
import { installModuleTree, loadInstalledModuleTree, type ModuleNode, type TestModuleSelection } from '../modules/installer.js';
import { buildProviderModuleExecutionPlan } from '../modules/planning.js';
import { evaluateModuleOutputs, moduleTreeHasChecks, moduleTreeHasProviderOperations, moduleTreeHasStateTransitions, moduleTreeHasTerraformData } from '../modules/outputs.js';
import { terraformModuleAddress } from '../modules/address.js';
import { configurationMayUseProviderFunctions } from '../runtime/provider-functions.js';
import { formatCompactWarnings, formatDiagnostic, type Diagnostic } from '../hcl/diagnostic.js';
import {
  applySavedPlan,
  buildExecutionPlan,
  collectVariables,
  parseSavedPlan,
  parseVariableOverride,
  PlanningError,
  renderPlan,
  type ExecutionPlan,
  type PlanConfigurationModuleSnapshot,
} from '../operations/planning.js';
import { decodeDynamicValue } from '../providers/dynamic-value.js';
import {
  buildProviderExecutionPlan,
  type ProviderConfigurationReference,
  type TestProviderMapping,
} from '../operations/provider-planning.js';
import { applyProviderExecutionPlan } from '../operations/provider-apply.js';
import { checkResultsFromState } from '../operations/checks.js';
import { planCreateBeforeDestroy } from '../operations/create-before-destroy.js';
import { runPlainRemovedProvisioners } from '../operations/provisioners.js';
import { planImportBlocks, type ModuleImportScope } from '../operations/import-blocks.js';
import { generateImportConfiguration, type GeneratedImportConfiguration } from '../operations/generated-import-config.js';
import { applyImpliedCountMoves, applyMovedBlocks, compactMovedAddresses, validateMovedBlocks, validateTargetedModuleMoves, validateTargetedStateMoves } from '../operations/moved-blocks.js';
import { combineRemovedBlocks, finishRemovedBlocks, prepareRemovedBlocks, type PreparedRemovedBlocks } from '../operations/removed-blocks.js';
import { currentWorkspace, localStateLocation, stateLocationForBackend, type LocalStateLocation } from '../state/local-backend.js';
import { isLocalStateLocation, legacyStateLocations, type LegacyStatePaths } from '../state/legacy-paths.js';
import { normalizeStateAddress, stateAddressDetails } from '../state/move.js';
import { acquireStateLocationLock, acquireStateWriteLocks, readStateLocation, writeStateLocation } from '../state/backend.js';
import { assertHcpLocalExecution } from '../state/hcp-backend.js';
import { readSavedBackendConfiguration } from '../state/backend-config.js';
import {
  approveHcpRun, assertHcpRunSucceeded, discardHcpRun, hcpPlanBookmark, hcpPlanJson, hcpRemoteWorkspace,
  hcpRunLogs, hcpRunUrl, parseHcpPlanBookmark, readHcpRun, renderHcpPlan, startHcpRun, waitHcpRun,
  type HcpRemoteRun, type HcpRemoteWorkspace,
} from '../operations/hcp-remote.js';
import { parseTypeConstraint, convertValueToType } from '../runtime/type-constraints.js';
import { renderExpression } from '../runtime/terraform-provider-functions.js';
import { parseStateLockTimeout } from './lock-timeout.js';
import { advanceStateSerial, parseStateFile, renderJson, type StateFileV4 } from '../state/statefile.js';
import { renderStateJsonOutput } from '../state/json-output.js';
import { renderStateHuman } from '../state/human-output.js';
import { decodeStateProviderValues, loadStateProviderSchemas, renderPlanHumanDetails, renderPlanJsonOutput } from '../operations/plan-json-output.js';
import { formatHumanPlanDetails } from '../operations/plan-human-output.js';
import { isTerraformPlanArchive, readTerraformPlanArchive } from '../operations/terraform-plan-archive.js';
import { createPortableTerraformPlan, readEmbeddedTerraformPlan } from '../operations/terraform-plan-write.js';
import { readNativeApplyPlan, readNativePlanHeader } from '../operations/terraform-native-apply.js';
import { inspectTerraformPlan } from '../operations/terraform-plan-json.js';
import { renderActionApplyEvent, renderApplyTerraformUiOutput, renderConfigGenerationWarning, renderPlanTerraformUiOutput, renderTargetingWarning, renderTerraformUiDiagnostic, renderTerraformUiLog, renderTerraformUiVersion } from '../operations/plan-ui-output.js';
import { dynamicType, terraformValuesEqual } from '../runtime/value.js';
import { withTerraformPlanEvaluation } from '../runtime/evaluator.js';
import { numberToString, parseTerraformNumber } from '../runtime/number.js';
import { providerMockKey, type ProviderMockConfiguration } from '../operations/provider-mocks.js';
import { collectProviderRequirements } from '../providers/schema.js';
import { parseInvokeActionAddress } from '../operations/action-triggers.js';
import { createTargetSelection, formatTargetAddress, parseTargetAddress, targetContainsAddress, validateTargetedMoves, type TargetAddress, type TargetSelection } from '../operations/targeting.js';
import type { TestOverrides } from '../operations/test-overrides.js';

interface CommandOptions extends LegacyStatePaths {
  readonly directory: string;
  readonly stateLocationOverride?: LocalStateLocation;
  readonly testMockProviders?: ReadonlyMap<string, ProviderMockConfiguration>;
  readonly testProviderBlocks?: readonly Block[];
  readonly testProviderMappings?: readonly TestProviderMapping[];
  readonly testRunValues?: ReadonlyMap<string, import('../runtime/value.js').TerraformValue>;
  readonly testVariableValues?: ReadonlyMap<string, import('../runtime/value.js').TerraformValue>;
  readonly testOverrides?: TestOverrides;
  readonly testModule?: TestModuleSelection;
  readonly output?: string;
  readonly generateConfigPath?: string;
  readonly autoApprove: boolean;
  readonly detailedExitCode: boolean;
  readonly jsonUi: boolean;
  readonly compactWarnings: boolean;
  readonly input: boolean;
  readonly parallelism: number;
  readonly destroy: boolean;
  readonly refreshOnly: boolean;
  readonly refresh: boolean;
  readonly minimalRefresh: boolean;
  readonly lock: boolean;
  readonly lockTimeoutMs: number;
  readonly forceReplaceAddresses: readonly string[];
  readonly targets: readonly TargetAddress[];
  readonly invokeAction?: string;
  readonly variableArguments: readonly VariableArgument[];
  readonly positional: readonly string[];
}

type VariableArgument =
  | { readonly kind: 'assignment'; readonly name: string; readonly value: import('../runtime/value.js').TerraformValue }
  | { readonly kind: 'file'; readonly filename: string };

export async function planCommand(args: readonly string[] = []): Promise<number> {
  return planAndMaybeSave(args, false);
}

export async function destroyCommand(args: readonly string[] = []): Promise<number> {
  return applyCommand(args, true);
}

export async function refreshCommand(args: readonly string[] = []): Promise<number> {
  try {
    const options = parseOptions(args, false, false, false, true, true);
    if (options.minimalRefresh) throw new PlanningError('The -minimal-refresh option is not valid for "terraform refresh".');
    if (options.positional.length > 0) throw new PlanningError('Terraform refresh does not accept a saved plan file.');
    if (options.destroy) throw new PlanningError('Terraform refresh always uses refresh-only mode and does not accept -destroy.');
    if (options.forceReplaceAddresses.length > 0) throw new PlanningError('Terraform refresh cannot be combined with -replace.');
    if (!options.refresh) throw new PlanningError('Terraform refresh cannot be combined with -refresh=false.');
    return await applyCommand([...args, '-refresh-only', '-auto-approve']);
  } catch (error) {
    process.stderr.write(`Error refreshing state: ${message(error)}\n`);
    return 1;
  }
}

export async function applyCommand(args: readonly string[] = [], destroy = false): Promise<number> {
  let jsonUi = jsonUiRequested(args);
  let versionWritten = false;
  try {
    const options = parseOptions(args, destroy, false, false, true, true, false, true);
    jsonUi = options.jsonUi;
    if (jsonUi) {
      process.stdout.write(renderTerraformUiVersion(TERRAFORM_CORE_VERSION));
      versionWritten = true;
    }
    const planPath = options.positional[0];
    if (jsonUi && !planPath && !options.autoApprove) {
      process.stdout.write(renderTerraformUiDiagnostic({
        severity: 'error',
        summary: 'Plan file or auto-approve required',
        detail: 'Terraform cannot ask for interactive approval when -json is set. You can either apply a saved plan file, or enable the -auto-approve option.',
      }));
      return 1;
    }
    if (planPath) {
      if (options.invokeAction || options.targets.length) throw new PlanningError('Options -invoke and -target cannot be used with a saved plan file.');
      if (!options.refresh) throw new PlanningError('Option -refresh=false cannot be used with a saved plan file.');
      if (options.forceReplaceAddresses.length > 0) {
        throw new PlanningError('Option -replace cannot be used with a saved plan file.');
      }
      const contents = await readFile(resolve(options.directory, planPath));
      const archive = isTerraformPlanArchive(contents) ? await readTerraformPlanArchive(contents) : undefined;
      const source = archive ? '' : contents.toString('utf8');
      const bookmark = archive ? undefined : parseHcpPlanBookmark(source);
      if (bookmark) {
        if (options.variableArguments.length) throw new PlanningError('Variables cannot be changed when applying a saved HCP Terraform plan.');
        if (!options.lock || options.parallelism !== 10) throw new PlanningError('HCP Terraform applies use workspace locking and parallelism.');
        const remote = await remoteHcpContext(options.directory);
        if (!remote) throw new PlanningError('The saved HCP Terraform plan requires its remote workspace configuration.');
        if (bookmark.hostname !== remote.context.location.client.settings.hostname) {
          throw new PlanningError('The saved HCP Terraform plan belongs to a different hostname.');
        }
        const run = await readHcpRun(remote.context, bookmark.run_id);
        if (options.refreshOnly && run.mode !== 'refresh-only' || options.destroy && run.mode !== 'destroy') {
          throw new PlanningError('The saved HCP Terraform plan was created in a different planning mode.');
        }
        return finishRemoteHcpApply(remote.context, run, jsonUi);
      }
      const embedded = archive ? readEmbeddedTerraformPlan(archive) : undefined;
      const native = archive && !embedded ? readNativePlanHeader(archive, options.directory) : undefined;
      let plan = embedded ?? native?.plan ?? parseSavedPlan(source);
      printDiagnostics(plan.condition_diagnostics ?? [], jsonUi, options.compactWarnings);
      const savedMode = plan.planning_mode ?? 'normal';
      if (options.refreshOnly && savedMode !== 'refresh-only') {
        throw new PlanningError('The saved plan was created in a different planning mode than -refresh-only.');
      }
      if (options.destroy && savedMode !== 'destroy') {
        throw new PlanningError('The saved plan was created in a different planning mode than -destroy.');
      }
      let rootVariables = await resolveSavedPlanVariables(plan, options, !!native);
      const workspace = await currentWorkspace(plan.directory);
      const configuration = native ? undefined : await loadConfiguration(plan.directory, { checkCoreVersion: true });
      if (configuration?.diagnostics.length) return printDiagnostics(configuration.diagnostics, jsonUi);
      const configured = native ? stateLocationForBackend(plan.directory, native.backendType, native.backend, workspace)
        : localStateLocation(plan.directory, configuration!, workspace);
      const { input: location, output, backup } = await legacyStateLocations(configured, options.directory, options);
      if (location.hcp) await assertHcpLocalExecution(location.hcp);
      if (location.filename !== plan.state_file && !(isLocalStateLocation(location) && isAbsolute(plan.state_file)
        && (options.statePath || plan.legacy_state_path))) {
        throw new PlanningError('Saved plan targets a different state backend than the selected configuration.');
      }
      if (location.hcp && !options.lock) throw new PlanningError('HCP Terraform state writes require locking.');
      const releaseLock = options.lock ? await acquireStateWriteLocks(location, output, options.lockTimeoutMs, 'apply') : undefined;
      try {
        const currentState = await readStateLocation(location);
        if (currentState.diagnostics.length || !currentState.state) return printDiagnostics(currentState.diagnostics, jsonUi);
        let resultingState = applySavedPlan(plan, currentState.state, workspace);
        let executionState = currentState.state;
        if (native && archive) {
          plan = (await readNativeApplyPlan(archive, options.directory, rootVariables)).plan;
          rootVariables = await resolveSavedPlanVariables(plan, options, true);
          resultingState = applySavedPlan(plan, currentState.state, workspace);
          if (plan.native_refreshed_state) {
            const refreshed = parseStateFile(archive.state, 'tfstate').state;
            const advanced = refreshed && parseStateFile(advanceStateSerial(refreshed), 'tfstate').state;
            if (!advanced) throw new PlanningError('The saved plan contains an invalid refreshed state.');
            executionState = advanced;
          }
        }
        if (!plan.changed && !hasConditionChecks(plan) && !hasPendingApplyWork(plan)) {
          await copyLegacyState(location, output, currentState.source, backup);
          if (jsonUi) {
            const parsedState = parseStateFile(resultingState, plan.state_file);
            if (parsedState.diagnostics.length) return printDiagnostics(parsedState.diagnostics, true);
            process.stdout.write(renderApplyTerraformUiOutput(plan, parsedState.state!));
          } else {
            process.stdout.write('Apply complete! No changes were made.\n');
          }
          return 0;
        }
        const appliedState = await applyPlanAndPersist(plan, executionState, workspace, resultingState, output, rootVariables, jsonUi, options.parallelism, backup, options.compactWarnings);
        if (!plan.changed) await copyLegacyState(location, output, appliedState, backup);
        const parsedState = parseStateFile(appliedState, plan.state_file);
        if (parsedState.diagnostics.length) return printDiagnostics(parsedState.diagnostics, jsonUi);
        if (jsonUi) process.stdout.write(renderApplyTerraformUiOutput(plan, parsedState.state!));
        else printApplyComplete(plan);
        return 0;
      } finally {
        if (releaseLock) await releaseLock();
      }
    }

    const remote = await remoteHcpContext(options.directory);
    if (remote) return executeRemoteHcp(options, remote, 'apply');
    const plan = await createPlan(options, options.destroy);
    if (!plan) return 1;
    const displayPlan = { ...plan, check_diagnostics: [] };
    process.stdout.write(jsonUi ? renderPlanTerraformUiOutput(displayPlan)
      : renderPlan(displayPlan, [], await renderPlanHumanDetails(displayPlan), options.compactWarnings));
    if (plan.targeted) process.stdout.write(renderTargetingWarning(jsonUi));
    const unchanged = !plan.changed && !hasConditionChecks(plan) && !hasPendingApplyWork(plan);
    if (unchanged && !options.stateOutPath) {
      if (jsonUi) {
        const parsedState = parseStateFile(plan.resulting_state, plan.state_file);
        if (parsedState.diagnostics.length) return printDiagnostics(parsedState.diagnostics, true);
        process.stdout.write(renderApplyTerraformUiOutput(plan, parsedState.state!));
      } else {
        process.stdout.write('Apply complete! No changes were made.\n');
      }
      return 0;
    }
    const approved = !plan.changed || options.autoApprove || await requestApproval(options.input);
    if (!approved) {
      process.stderr.write('Apply cancelled.\n');
      return 1;
    }
    const configuration = await loadConfiguration(plan.directory, { checkCoreVersion: true });
    if (configuration.diagnostics.length) return printDiagnostics(configuration.diagnostics, jsonUi);
    const workspace = await currentWorkspace(plan.directory);
    const configured = localStateLocation(plan.directory, configuration, workspace);
    const { input: location, output, backup } = await legacyStateLocations(configured, options.directory, options);
    if (location.hcp) await assertHcpLocalExecution(location.hcp);
    if (location.filename !== plan.state_file) throw new PlanningError('Plan targets a different state backend than the selected configuration.');
    if (location.hcp && !options.lock) throw new PlanningError('HCP Terraform state writes require locking.');
    const releaseLock = options.lock ? await acquireStateWriteLocks(location, output, options.lockTimeoutMs, 'apply') : undefined;
    try {
      const stateResult = await readStateLocation(location);
      if (stateResult.diagnostics.length || !stateResult.state) return printDiagnostics(stateResult.diagnostics, jsonUi);
      if (unchanged) {
        await copyLegacyState(location, output, stateResult.source, backup);
        if (jsonUi) process.stdout.write(renderApplyTerraformUiOutput(plan, stateResult.state));
        else process.stdout.write('Apply complete! No changes were made.\n');
        return 0;
      }
      const rootVariables = await resolveSavedPlanVariables(plan, options);
      const plannedState = applySavedPlan(plan, stateResult.state, workspace);
      const appliedState = await applyPlanAndPersist(plan, stateResult.state, workspace, plannedState, output, rootVariables, jsonUi, options.parallelism, backup, options.compactWarnings);
      if (!plan.changed) await copyLegacyState(location, output, appliedState, backup);
      const parsedState = parseStateFile(appliedState, plan.state_file);
      if (parsedState.diagnostics.length) return printDiagnostics(parsedState.diagnostics, jsonUi);
      if (jsonUi) process.stdout.write(renderApplyTerraformUiOutput(plan, parsedState.state!));
      else printApplyComplete(plan);
      return 0;
    } finally {
      if (releaseLock) await releaseLock();
    }
  } catch (error) {
    if (error instanceof PlanningError) printDiagnostics(error.diagnostics ?? [], jsonUi);
    if (jsonUi) {
      if (!versionWritten) process.stdout.write(renderTerraformUiVersion(TERRAFORM_CORE_VERSION));
      process.stdout.write(renderTerraformUiDiagnostic(applyUiErrorDiagnostic(error)));
    } else {
      process.stderr.write(`Error applying plan: ${message(error)}\n`);
    }
    return 1;
  }
}

export async function showCommand(args: readonly string[] = []): Promise<number> {
  try {
    const options = parseOptions(args);
    const json = args.includes('-json');
    const filename = options.positional[0];
    if (filename) {
      const contents = await readFile(resolve(options.directory, filename));
      const bookmark = contents.toString('utf8', 0, Math.min(contents.length, 64)).trimStart().startsWith('{')
        ? parseHcpPlanBookmark(contents.toString('utf8')) : undefined;
      if (bookmark) {
        const remote = await remoteHcpContext(options.directory);
        if (!remote) throw new PlanningError('The saved HCP Terraform plan requires its remote workspace configuration.');
        if (bookmark.hostname !== remote.context.location.client.settings.hostname) {
          throw new PlanningError('The saved HCP Terraform plan belongs to a different hostname.');
        }
        const run = await readHcpRun(remote.context, bookmark.run_id);
        const source = await hcpPlanJson(remote.context, run, !json);
        process.stdout.write(json ? source + (source.endsWith('\n') ? '' : '\n') : renderHcpPlan(source, remote.context, false, run.mode));
        return 0;
      }
      if (isTerraformPlanArchive(contents)) {
        const archive = await readTerraformPlanArchive(contents);
        const embedded = readEmbeddedTerraformPlan(archive);
        if (embedded) {
          if (json && embedded.refresh === false) {
            throw new PlanningError('JSON output requires a plan created with resource refresh enabled.');
          }
          process.stdout.write(json ? await renderPlanJsonOutput(embedded)
            : renderPlan(embedded, [], await renderPlanHumanDetails(embedded)));
          return 0;
        }
        const inspected = await inspectTerraformPlan(archive, options.directory);
        if (json) process.stdout.write(inspected.json + '\n');
        else {
          const changes: ExecutionPlan['changes'][number][] = [];
          const reads: string[] = [];
          for (const change of inspected.changes) {
            const action = change.actions[0];
            if (action === 'read') reads.push(change.address);
            else if (change.actions.length > 1) changes.push({
              address: change.address, action: 'replace', create_before_destroy: action === 'create',
              ...(change.deposedKey ? { deposed_key: change.deposedKey } : {}),
            });
            else if (action === 'create' || action === 'update' || action === 'delete' || action === 'forget') {
              changes.push({ address: change.address, action, ...(change.deposedKey ? { deposed_key: change.deposedKey } : {}) });
            }
          }
          process.stdout.write(renderPlan({
            format_version: 1, terraform_version: TERRAFORM_CORE_VERSION, directory: options.directory,
            workspace: inspected.workspace, state_file: '', prior_serial: '0', prior_lineage: '',
            changes, data_reads: reads, outputs_changed: inspected.outputsChanged,
            changed: inspected.applyable, resulting_state: '',
          }, inspected.actions, formatHumanPlanDetails(inspected.resourceChanges, inspected.outputChanges, inspected.schemas)));
        }
        return 0;
      }
      const source = contents.toString('utf8');
      let plan: ExecutionPlan | undefined;
      try {
        plan = parseSavedPlan(source);
      } catch { /* Try the file as a state snapshot below. */ }
      if (plan) {
        if (json && plan.refresh === false) {
          throw new PlanningError('JSON output requires a plan created with resource refresh enabled.');
        }
        process.stdout.write(`${json ? await renderPlanJsonOutput(plan)
          : renderPlan(plan, [], await renderPlanHumanDetails(plan))}`);
        return 0;
      }
      const parsed = parseStateFile(source, filename);
      if (parsed.diagnostics.length) return printDiagnostics(parsed.diagnostics);
      process.stdout.write(await renderShownState(parsed.state!, options.directory, json));
      return 0;
    }
    const loaded = await loadConfiguration(options.directory);
    if (loaded.diagnostics.length) return printDiagnostics(loaded.diagnostics);
    const workspace = await currentWorkspace(options.directory);
    const location = localStateLocation(options.directory, loaded, workspace);
    const state = await readStateLocation(location);
    if (state.diagnostics.length || !state.state) return printDiagnostics(state.diagnostics);
    process.stdout.write(await renderShownState(state.state, options.directory, json));
    return 0;
  } catch (error) {
    process.stderr.write(`Error showing state or plan: ${message(error)}\n`);
    return 1;
  }
}

async function renderShownState(state: StateFileV4, directory: string, json: boolean): Promise<string> {
  const schemas = await loadStateProviderSchemas(directory, state);
  const values = decodeStateProviderValues(state, schemas);
  return json ? renderStateJsonOutput(state, values) + '\n' : renderStateHuman(state, values, schemas);
}

export async function outputCommand(args: readonly string[] = []): Promise<number> {
  try {
    const options = parseOptions(args, false, true);
    const raw = args.includes('-raw');
    const json = args.includes('-json');
    if (raw && json) throw new PlanningError('Options -raw and -json cannot be used together.');
    if (raw && options.positional.length !== 1) {
      throw new PlanningError('The -raw option requires exactly one output name.');
    }
    if (options.positional.length > 1) throw new PlanningError('Terraform output accepts at most one output name.');
    const loaded = await loadConfiguration(options.directory);
    if (loaded.diagnostics.length) return printDiagnostics(loaded.diagnostics);
    const workspace = await currentWorkspace(options.directory);
    const location = localStateLocation(options.directory, loaded, workspace);
    const state = await readStateLocation(location);
    if (state.diagnostics.length || !state.state) return printDiagnostics(state.diagnostics);
    const outputProperties = state.state.outputs.properties;
    const name = options.positional[0];
    if (name) {
      const selected = outputProperties.find((property) => property.key === name)?.value;
      if (selected?.kind !== 'object') {
        process.stderr.write(`Output ${JSON.stringify(name)} is not present in state.\n`);
        return 1;
      }
      const value = selected.properties.find((property) => property.key === 'value')?.value;
      if (!value) return 1;
      if (raw) {
        const result = rawOutputString(value);
        if (result === undefined) {
          process.stderr.write('The -raw option only supports string, number, and boolean output values.\n');
          return 1;
        }
        process.stdout.write(result);
        return 0;
      }
      process.stdout.write(`${renderJson(value, json ? 2 : 0)}\n`);
      return 0;
    }
    if (json) {
      process.stdout.write(`${renderJson(state.state.outputs)}\n`);
      return 0;
    }
    for (const property of outputProperties) {
      const output = property.value;
      if (output.kind !== 'object') continue;
      const value = output.properties.find((entry) => entry.key === 'value')?.value;
      const sensitive = output.properties.find((entry) => entry.key === 'sensitive')?.value;
      process.stdout.write(`${property.key} = ${sensitive?.kind === 'boolean' && sensitive.value ? '(sensitive value)' : value ? renderJson(value, 0) : 'null'}\n`);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`Error reading outputs: ${message(error)}\n`);
    return 1;
  }
}

function rawOutputString(value: JsonValue): string | undefined {
  switch (value.kind) {
    case 'string': return value.value;
    case 'number': return numberToString(parseTerraformNumber(value.raw));
    case 'boolean': return String(value.value);
    default: return undefined;
  }
}

async function writeSavedPlanFile(filename: string, contents: string | Buffer): Promise<void> {
  const file = await open(filename, 'w', 0o600);
  try {
    await file.chmod(0o600);
    await file.writeFile(contents);
  } finally {
    await file.close();
  }
}

async function planAndMaybeSave(args: readonly string[], destroy: boolean): Promise<number> {
  let jsonUi = jsonUiRequested(args);
  let versionWritten = false;
  try {
    const options = parseOptions(args, destroy, false, true, true, true, true);
    jsonUi = options.jsonUi;
    if (jsonUi) {
      process.stdout.write(renderTerraformUiVersion(TERRAFORM_CORE_VERSION));
      versionWritten = true;
    }
    if (options.positional.length > 0) throw new PlanningError('Terraform plan does not accept a directory argument; use -chdir=DIR.');
    if (options.generateConfigPath) {
      const filename = resolve(options.directory, options.generateConfigPath);
      if (options.output && filename === resolve(options.directory, options.output)) throw new PlanningError('The generated configuration and plan paths must differ.');
      try {
        await lstat(filename);
        throw new PlanningError('Target generated file already exists. Choose a new file for generated configuration.');
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
      }
    }
    const remote = await remoteHcpContext(options.directory);
    if (remote) return executeRemoteHcp(options, remote, 'plan');
    const plan = await createPlan(options, options.destroy);
    if (!plan) return 1;
    process.stdout.write(jsonUi ? renderPlanTerraformUiOutput(plan)
      : renderPlan(plan, [], await renderPlanHumanDetails(plan), options.compactWarnings));
    if (plan.targeted) process.stdout.write(renderTargetingWarning(jsonUi));
    if (plan.changes.some((change) => change.generated_config)) process.stdout.write(renderConfigGenerationWarning(jsonUi));
    if (options.output) {
      const filename = resolve(options.directory, options.output);
      const portable = await createPortableTerraformPlan(plan);
      if ('reason' in portable) {
        const diagnostic = {
          severity: 'warning' as const,
          summary: 'Saved plan uses the TypeScript format',
          detail: portable.reason + '.',
        };
        if (jsonUi) process.stdout.write(renderTerraformUiDiagnostic(diagnostic));
        else process.stderr.write('Warning: ' + diagnostic.summary + '\n' + diagnostic.detail + '\n');
        await writeSavedPlanFile(filename, JSON.stringify(plan, null, 2) + '\n');
      } else {
        await writeSavedPlanFile(filename, portable.archive);
      }
      process.stdout.write(jsonUi
        ? renderTerraformUiLog(`Saved the plan to: ${filename}`)
        : `Saved the plan to: ${filename}\n`);
    }
    return options.detailedExitCode && plan.changed ? 2 : 0;
  } catch (error) {
    if (error instanceof PlanningError) printDiagnostics(error.diagnostics ?? [], jsonUi);
    if (jsonUi) {
      if (!versionWritten) process.stdout.write(renderTerraformUiVersion(TERRAFORM_CORE_VERSION));
      process.stdout.write(renderTerraformUiDiagnostic(planUiErrorDiagnostic(error)));
    } else {
      process.stderr.write(`Error creating plan: ${message(error)}\n`);
    }
    return 1;
  }
}

interface RemoteHcpContext {
  readonly context: HcpRemoteWorkspace;
  readonly configuration: ConfigurationLoadResult;
}

async function remoteHcpContext(directory: string): Promise<RemoteHcpContext | undefined> {
  const saved = readSavedBackendConfiguration(directory);
  if (saved?.type !== 'cloud' && saved?.type !== 'remote') return undefined;
  const configuration = await loadConfiguration(directory, { checkCoreVersion: true });
  if (configuration.diagnostics.length) return undefined;
  const workspace = await currentWorkspace(directory);
  const location = localStateLocation(directory, configuration, workspace);
  if (!location.hcp) return undefined;
  const context = await hcpRemoteWorkspace(location.hcp);
  return context ? { context, configuration } : undefined;
}

async function remoteHcpVariables(options: CommandOptions, configuration: ConfigurationLoadResult) {
  const inputs = new Map<string, import('../runtime/value.js').TerraformValue>();
  const explicit = new Set<string>();
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith('TF_VAR_')) inputs.set(name.slice(7), parseVariableValue(value ?? ''));
  }
  for (const name of (await loadAutomaticVariableValues(options.directory, { includeEnvironment: false })).keys()) inputs.delete(name);
  for (const argument of options.variableArguments) {
    if (argument.kind === 'file') {
      for (const [name, value] of await loadVariableFile(resolve(options.directory, argument.filename))) inputs.set(name, value);
    } else {
      inputs.set(argument.name, argument.value);
      explicit.add(argument.name);
    }
  }
  const definitions = new Map<string, Block>();
  for (const file of configuration.files) {
    for (const item of file.parseResult?.body.items ?? []) {
      if (item.kind === 'block' && item.type === 'variable' && item.labels[0]) definitions.set(item.labels[0], item);
    }
  }
  const result: { key: string; value: string }[] = [];
  for (const [name, input] of inputs) {
    const definition = definitions.get(name);
    if (!definition) {
      if (explicit.has(name)) throw new PlanningError('Value assigned to undeclared variable ' + JSON.stringify(name) + '.');
      continue;
    }
    const constraint = definition.body.items.find((item): item is Attribute => item.kind === 'attribute' && item.name === 'type')?.value;
    try {
      let value = resolveVariableInput(input, constraint, name);
      if (constraint) value = convertValueToType(value, parseTypeConstraint(constraint));
      result.push({ key: name, value: renderExpression(value) });
    } catch (error) {
      throw new PlanningError('Invalid value for variable ' + JSON.stringify(name) + ': ' + message(error), constraint ?? definition);
    }
  }
  return result;
}

function remoteHcpTarget(target: TargetAddress): string {
  const key = (value: import('../operations/planning.js').InstanceKey | undefined): string =>
    value ? '[' + JSON.stringify(value.value) + ']' : '';
  const modules = target.modules.map((step) => 'module.' + step.name + key(step.key));
  if (target.mode === 'module') return modules.join('.');
  const prefix = target.mode === 'resource' ? '' : target.mode + '.';
  return [...modules, prefix + target.type + '.' + target.name + key(target.key)].join('.');
}

function remoteHcpMessage(messageText: string, jsonUi: boolean): void {
  process.stdout.write(jsonUi ? renderTerraformUiLog(messageText) : messageText + '\n');
}

async function executeRemoteHcp(options: CommandOptions, remote: RemoteHcpContext, operation: 'plan' | 'apply'): Promise<number> {
  if (options.parallelism !== 10) throw new PlanningError('HCP Terraform remote runs use the workspace parallelism setting.');
  if (!options.lock) throw new PlanningError('HCP Terraform remote runs require workspace locking.');
  if (!options.destroy && remote.configuration.files.length === 0) {
    throw new PlanningError('A Terraform configuration is required for a remote run.');
  }
  const context = remote.context;
  const run = await startHcpRun(context, {
    directory: options.directory, operation,
    mode: options.destroy ? 'destroy' : options.refreshOnly ? 'refresh-only' : 'normal',
    savedPlan: operation === 'plan' && !!options.output, refresh: options.refresh,
    ...(options.minimalRefresh ? { minimalRefresh: true } : {}),
    targets: options.targets.map(remoteHcpTarget), replacements: options.forceReplaceAddresses,
    variables: await remoteHcpVariables(options, remote.configuration),
    ...(options.invokeAction ? { invokeAction: options.invokeAction } : {}),
    ...(options.generateConfigPath ? { generateConfig: true } : {}),
  });
  remoteHcpMessage('Running HCP Terraform plan: ' + hcpRunUrl(context, run.id), options.jsonUi);
  const planned = await waitHcpRun(context, run, 'plan', options.lockTimeoutMs);
  let planSource: string | undefined;
  let planError: unknown;
  if (planned.planId) {
    try {
      planSource = await hcpPlanJson(context, planned, true);
    } catch (error) {
      planError = error;
    }
  }
  const logs = await hcpRunLogs(context, planned, 'plan', options.jsonUi, !!planSource);
  if (logs) process.stdout.write(logs);
  if (!options.generateConfigPath) assertHcpRunSucceeded(planned);
  if (planError && (operation === 'apply' || options.generateConfigPath || !logs)) throw planError;
  if (operation === 'apply' && planned.changed && !planSource) {
    throw new PlanningError('HCP Terraform did not return a plan for approval.');
  }
  if (planSource) process.stdout.write(renderHcpPlan(planSource, context, options.jsonUi, planned.mode, planned.changed));
  if (options.generateConfigPath) {
    if (!planSource) throw new PlanningError('HCP Terraform did not return generated configuration.');
    const document = JSON.parse(planSource) as { resource_changes?: { change?: { generated_config?: string } }[] };
    const generated = (document.resource_changes ?? []).flatMap((item) => item.change?.generated_config ? [item.change.generated_config] : []);
    if (generated.length) await writeFile(resolve(options.directory, options.generateConfigPath), generated.join('\n'), { encoding: 'utf8', flag: 'wx' });
  }
  assertHcpRunSucceeded(planned);
  if (operation === 'plan') {
    if (options.output) {
      const filename = resolve(options.directory, options.output);
      await writeSavedPlanFile(filename, JSON.stringify(hcpPlanBookmark(context, planned)));
      remoteHcpMessage('Saved the plan to: ' + filename, options.jsonUi);
    }
    return options.detailedExitCode && planned.changed ? 2 : 0;
  }
  if (!planned.changed && !planned.confirmable) {
    remoteHcpMessage('Apply complete! No changes were made.', options.jsonUi);
    return 0;
  }
  if (!planned.confirmable) throw new PlanningError('The HCP Terraform run is not ready for approval.');
  if (!options.autoApprove && !(await requestApproval(options.input))) {
    await discardHcpRun(context, planned);
    process.stderr.write('Apply cancelled.\n');
    return 1;
  }
  const approved = await approveHcpRun(context, planned);
  return finishRemoteHcpApply(context, approved, options.jsonUi, true);
}

async function finishRemoteHcpApply(context: HcpRemoteWorkspace, run: HcpRemoteRun, jsonUi: boolean, approved = false): Promise<number> {
  if (!approved) {
    assertHcpRunSucceeded(run);
    if (!run.confirmable) throw new PlanningError('The saved HCP Terraform plan is no longer available for approval.');
    run = await approveHcpRun(context, run);
  }
  const applied = await waitHcpRun(context, run, 'apply');
  const logs = await hcpRunLogs(context, applied, 'apply', jsonUi);
  if (logs) process.stdout.write(logs);
  assertHcpRunSucceeded(applied);
  return 0;
}

export async function planLocalConfiguration(directory: string, settings: LocalPlanOptions): Promise<LocalPlanResult> {
  const diagnostics: Diagnostic[] = [];
  const lockTimeoutMs = settings.lockTimeoutMs ?? 0;
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 0) {
    return { ok: false, diagnostics: [{ severity: 'error', summary: 'lockTimeoutMs must be a non-negative integer.' }] };
  }
  try {
    const options: CommandOptions = {
      directory, input: false, autoApprove: false, jsonUi: false, detailedExitCode: false,
      compactWarnings: false, parallelism: 10, destroy: false, refreshOnly: false,
      refresh: settings.refresh ?? true, minimalRefresh: false, lock: true, lockTimeoutMs,
      ...(settings.statePath === undefined ? {} : { statePath: settings.statePath }),
      targets: [], forceReplaceAddresses: [], positional: [],
      variableArguments: Array.from(settings.variables ?? [], ([name, value]) => ({ kind: 'assignment', name, value })),
    };
    const plan = await createPlan(options, false, {
      localOnly: true, report: (items) => diagnostics.push(...items),
    });
    if (!plan) return { ok: false, diagnostics };
    diagnostics.push(...(plan.condition_diagnostics ?? []), ...(plan.check_diagnostics ?? []));
    return {
      ok: true, diagnostics,
      plan: {
        workspace: plan.workspace, changed: plan.changed, outputsChanged: plan.outputs_changed,
        moves: (plan.moved_addresses ?? []).map(({ from, to }) => ({ from, to })),
        changes: plan.changes.map(({ address, action, imported }) => ({
          address, action, ...(imported === undefined ? {} : { imported }),
        })),
      },
    };
  } catch (error) {
    if (error instanceof PlanningError) diagnostics.push(...(error.diagnostics ?? []));
    diagnostics.push(planUiErrorDiagnostic(error));
    return { ok: false, diagnostics };
  }
}

interface PlanEnvironment {
  readonly localOnly: boolean;
  readonly report: (diagnostics: readonly Diagnostic[]) => void;
}

async function createPlan(
  options: CommandOptions,
  destroy: boolean,
  environment: PlanEnvironment = { localOnly: false, report: (items) => printDiagnostics(items, options.jsonUi) },
): Promise<ExecutionPlan | undefined> {
  let release: (() => Promise<void>) | undefined;
  try {
    const plan = await withTerraformPlanEvaluation(() => createPlanInPlanningContext(options, destroy, environment, async (location) => {
      if (options.lock) release = await acquireStateLocationLock(location, options.lockTimeoutMs, 'plan');
    }));
    return plan && options.statePath && isAbsolute(plan.state_file) ? { ...plan, legacy_state_path: true as const } : plan;
  } finally {
    if (release) await release();
  }
}

export async function createTestExecutionPlan(
  directory: string,
  location: LocalStateLocation,
  variables: ReadonlyMap<string, import('../runtime/value.js').TerraformValue>,
  destroy = false,
  testOptions: {
    readonly mockProviders?: ReadonlyMap<string, ProviderMockConfiguration>;
    readonly providerBlocks?: readonly Block[];
    readonly providerMappings?: readonly TestProviderMapping[];
    readonly runValues?: ReadonlyMap<string, import('../runtime/value.js').TerraformValue>;
    readonly variableValues?: ReadonlyMap<string, import('../runtime/value.js').TerraformValue>;
    readonly overrides?: TestOverrides;
    readonly module?: TestModuleSelection;
    readonly refreshOnly?: boolean;
    readonly refresh?: boolean;
    readonly replaceAddresses?: readonly string[];
    readonly targets?: readonly TargetAddress[];
    readonly parallelism?: number;
  } = {},
): Promise<ExecutionPlan | undefined> {
  const options = testCommandOptions(directory, location, variables, destroy, testOptions);
  return createPlan(options, destroy);
}

export async function applyTestExecutionPlan(
  plan: ExecutionPlan,
  location: LocalStateLocation,
  variables: ReadonlyMap<string, import('../runtime/value.js').TerraformValue>,
  parallelism = 10,
): Promise<StateFileV4> {
  const options = testCommandOptions(plan.directory, location, variables, false, { parallelism });
  const releaseLock = await acquireStateLocationLock(location, 0, 'test apply');
  try {
    const current = await readStateLocation(location);
    if (current.diagnostics.length > 0 || !current.state) {
      throw new PlanningError(current.diagnostics.map((diagnostic) => formatDiagnostic(diagnostic)).join('\n') || 'Unable to read test state.');
    }
    const resulting = applySavedPlan(plan, current.state, location.workspace);
    if (!plan.changed && !hasConditionChecks(plan) && !hasPendingApplyWork(plan)) return current.state;
    const applied = await applyPlanAndPersist(plan, current.state, location.workspace, resulting, location,
      await resolveSavedPlanVariables(plan, options), undefined, parallelism);
    const parsed = parseStateFile(applied, location.filename);
    if (parsed.diagnostics.length > 0) {
      throw new PlanningError(parsed.diagnostics.map((diagnostic) => formatDiagnostic(diagnostic)).join('\n') || 'Unable to read applied test state.');
    }
    return parsed.state!;
  } finally {
    await releaseLock();
  }
}

function testCommandOptions(
  directory: string,
  location: LocalStateLocation,
  variables: ReadonlyMap<string, import('../runtime/value.js').TerraformValue>,
  destroy = false,
  testOptions: {
    readonly mockProviders?: ReadonlyMap<string, ProviderMockConfiguration>;
    readonly providerBlocks?: readonly Block[];
    readonly providerMappings?: readonly TestProviderMapping[];
    readonly runValues?: ReadonlyMap<string, import('../runtime/value.js').TerraformValue>;
    readonly variableValues?: ReadonlyMap<string, import('../runtime/value.js').TerraformValue>;
    readonly overrides?: TestOverrides;
    readonly module?: TestModuleSelection;
    readonly refreshOnly?: boolean;
    readonly refresh?: boolean;
    readonly replaceAddresses?: readonly string[];
    readonly targets?: readonly TargetAddress[];
    readonly parallelism?: number;
  } = {},
): CommandOptions {
  return {
    directory,
    stateLocationOverride: location,
    ...(testOptions.mockProviders ? { testMockProviders: testOptions.mockProviders } : {}),
    ...(testOptions.providerBlocks ? { testProviderBlocks: testOptions.providerBlocks } : {}),
    ...(testOptions.providerMappings ? { testProviderMappings: testOptions.providerMappings } : {}),
    ...(testOptions.runValues ? { testRunValues: testOptions.runValues } : {}),
    ...(testOptions.variableValues ? { testVariableValues: testOptions.variableValues } : {}),
    ...(testOptions.overrides ? { testOverrides: testOptions.overrides } : {}),
    ...(testOptions.module ? { testModule: testOptions.module } : {}),
    autoApprove: true,
    detailedExitCode: false,
    jsonUi: false,
    compactWarnings: false,
    input: false,
    parallelism: testOptions.parallelism ?? 10,
    destroy,
    refreshOnly: testOptions.refreshOnly ?? false,
    refresh: testOptions.refresh ?? true,
    minimalRefresh: false,
    lock: false,
    lockTimeoutMs: 0,
    forceReplaceAddresses: [...new Set(testOptions.replaceAddresses ?? [])],
    targets: testOptions.targets ?? [],
    variableArguments: [...variables].map(([name, value]) => ({ kind: 'assignment', name, value })),
    positional: [],
  };
}

async function createPlanInPlanningContext(
  options: CommandOptions,
  destroy: boolean,
  environment: PlanEnvironment,
  prepareLocation: (location: LocalStateLocation) => Promise<void>,
): Promise<ExecutionPlan | undefined> {
  const loadedConfiguration = await loadConfiguration(options.testModule?.directory ?? options.directory, { checkCoreVersion: true });
  if (loadedConfiguration.diagnostics.length) {
    environment.report(loadedConfiguration.diagnostics);
    return undefined;
  }
  let configuration = withTestProviderConfiguration(
    loadedConfiguration,
    options.testProviderBlocks,
    options.testProviderMappings,
    options.testMockProviders,
  );
  const hasImportBlocks = configuration.files.some((file) =>
    (file.parseResult?.body.items ?? []).some((item) => item.kind === 'block' && item.type === 'import'));
  const hasRemovedBlocks = configuration.files.some((file) =>
    (file.parseResult?.body.items ?? []).some((item) => item.kind === 'block' && item.type === 'removed'));
  const hasRemovedProvisioners = configuration.files.some((file) =>
    (file.parseResult?.body.items ?? []).some((item) => item.kind === 'block' && item.type === 'removed'
      && item.body.items.some((nested) => nested.kind === 'block' && nested.type === 'provisioner')));
  const hasModules = configuration.files.some((file) => (file.parseResult?.body.items ?? []).some((item) =>
    item.kind === 'block' && item.type === 'module'));
  const workspace = await currentWorkspace(options.directory);
  const configured = options.stateLocationOverride ?? localStateLocation(options.directory, configuration, workspace);
  const { input: location } = await legacyStateLocations(configured, options.directory, options);
  if (environment.localOnly && !isLocalStateLocation(location)) {
    throw new PlanningError('planLocal requires a local state backend.');
  }
  if (location.hcp) await assertHcpLocalExecution(location.hcp);
  await prepareLocation(location);
  const stateResult = await readStateLocation(location);
  if (stateResult.diagnostics.length || !stateResult.state) {
    environment.report(stateResult.diagnostics);
    return undefined;
  }
  const impliedMoves = applyImpliedCountMoves(configuration, stateResult.state);
  const explicitMoves = applyMovedBlocks(configuration, impliedMoves.state);
  const moved = {
    ...explicitMoves,
    ...(explicitMoves.source ?? impliedMoves.source ? { source: explicitMoves.source ?? impliedMoves.source } : {}),
    addresses: [...impliedMoves.addresses, ...explicitMoves.addresses],
  };
  const activeTargets = options.invokeAction ? [] : options.targets;
  validateTargetedMoves(activeTargets, moved.addresses);
  validateTargetedStateMoves(stateResult.state, activeTargets, moved.providerMigrations ?? []);
  const refreshOnly = options.refreshOnly || !!options.invokeAction;
  const removed = prepareRemovedBlocks(configuration, moved.state, destroy || refreshOnly, undefined,
    activeTargets.length ? (address) => activeTargets.some((target) => targetContainsAddress(target, address)) : undefined);
  const planningState = removed.state;
  const moduleImportScopes: ModuleImportScope[] = [];
  const moduleRemovedBlocks: PreparedRemovedBlocks[] = [];
  let configurationSnapshot = snapshotConfigurationRoot(configuration);
  let generated: GeneratedImportConfiguration | undefined;
  const finishPlan = async (
    plan: ExecutionPlan,
    rebuild: (state: StateFileV4) => Promise<ExecutionPlan>,
    targetSelection?: TargetSelection,
  ): Promise<ExecutionPlan> => {
    validateTargetedMoves(activeTargets, plan.moved_addresses ?? []);
    if (options.invokeAction) {
      const invocations = plan.action_invocations ?? [];
      if (!invocations.length) throw new PlanningError(`Invoke target ${options.invokeAction} was not found.`);
      return {
        ...plan, planning_mode: 'normal', invoke_action: options.invokeAction, changed: true, outputs_changed: false,
        changes: [], provider_operations: [], provider_data_operations: [], terraform_data_operations: [],
        condition_operations: [], provider_data_removals: [], prior_state_snapshot: stateResult.source,
        plan_timestamp: new Date().toISOString(), configuration_snapshot: configurationSnapshot,
        ...(options.refresh ? {} : { refresh: false }),
      };
    }
    let result = (hasImportBlocks || moduleImportScopes.length > 0) && !destroy && !refreshOnly
      ? await planImportBlocks({
        configuration,
        moduleScopes: [...moduleImportScopes],
        directory: options.directory,
        state: planningState,
        plan,
        rebuild,
        ...(targetSelection ? { targetSelection } : {}),
        ...(generated?.resources.size ? { generatedAddresses: new Set(generated.resources.keys()) } : {}),
      })
      : plan;
    if ((hasRemovedBlocks || moduleRemovedBlocks.length) && !destroy && !refreshOnly) {
      const combined = combineRemovedBlocks([removed, ...moduleRemovedBlocks], moved.state);
      result = finishRemovedBlocks(result, combined, stateResult.state!);
    }
    const allMovedAddresses = compactMovedAddresses([...new Map([
      ...(moved.addresses ?? []),
      ...(result.moved_addresses ?? []),
    ].map((address) => [`${address.from}\u0000${address.to}`, address])).values()]);
    const movedAddresses = allMovedAddresses.filter((address) => stateAddressDetails(address.to).mode === 'managed');
    const movedState = result.moved_state ?? moved.source;
    if (movedAddresses.length > 0) {
      result = {
        ...result,
        prior_serial: stateResult.state!.serial.toString(),
        prior_lineage: stateResult.state!.lineage,
        ...(result.imported_state === undefined && movedState ? { moved_state: movedState } : {}),
        moved_addresses: movedAddresses,
        changed: options.refreshOnly ? result.changed : true,
      };
    } else if (allMovedAddresses.length && movedState && result.imported_state === undefined) {
      result = {
        ...result,
        prior_serial: stateResult.state!.serial.toString(),
        prior_lineage: stateResult.state!.lineage,
        moved_state: movedState,
        moved_addresses: [],
      };
    }
    validateForceReplaceRequests(result, options.forceReplaceAddresses);
    const lifecycleStateSource = result.imported_state ?? result.moved_state;
    const lifecycleState = lifecycleStateSource ? parseStateFile(lifecycleStateSource).state : planningState;
    if (!lifecycleState) throw new PlanningError('The planned lifecycle state is invalid.');
    result = planCreateBeforeDestroy(result, configurationSnapshot, lifecycleState);
    if (generated?.resources.size && options.generateConfigPath) {
      const resources = generated.resources;
      result = { ...result, changes: result.changes.map((change) => {
        const resource = resources.get(change.address);
        return resource ? { ...change, generated_config: resource.config } : change;
      }) };
      const header = '# __generated__ by Terraform\n# Please review these resources and move them into your main configuration files.\n';
      const content = [...resources.values()].map((resource) => `\n# __generated__ by Terraform${resource.id === undefined ? '' : ` from ${JSON.stringify(resource.id)}`}\n${resource.config}\n`).join('');
      await writeFile(resolve(options.directory, options.generateConfigPath), header + content, { flag: 'wx', mode: 0o600 });
    }
    return {
      ...result,
      ...(activeTargets.length ? { targeted: true, target_addresses: activeTargets.map(formatTargetAddress) } : {}),
      ...(options.refresh ? {} : { refresh: false }),
      prior_state_snapshot: stateResult.source,
      plan_timestamp: new Date().toISOString(),
      configuration_snapshot: configurationSnapshot,
    };
  };
  const hasModuleState = planningState.resources.some((resource) => !!resource.module);
  const hasModuleTerraformDataState = planningState.resources.some((resource) =>
    !!resource.module && resource.mode === 'managed' && resource.type === 'terraform_data');
  const hasModuleProviderState = planningState.resources.some((resource) =>
    !!resource.module && (resource.mode === 'data' || resource.mode === 'managed' && resource.type !== 'terraform_data'));
  const variables = await loadAutomaticVariableValues(options.directory);
  const cliVariableNames = new Set<string>();
  for (const argument of options.variableArguments) {
    if (argument.kind === 'file') {
      for (const [name, value] of await loadVariableFile(resolve(options.directory, argument.filename))) variables.set(name, value);
    } else {
      variables.set(argument.name, argument.value);
      cliVariableNames.add(argument.name);
    }
  }
  if (options.generateConfigPath && !destroy && !refreshOnly) {
    generated = await generateImportConfiguration({ configuration, state: planningState, directory: options.directory,
      workspace, variables, cliVariableNames, targets: activeTargets });
    configuration = generated.configuration;
    configurationSnapshot = snapshotConfigurationRoot(configuration);
  }
  let moduleValues = new Map<string, import('../runtime/value.js').TerraformValue>();
  if (hasModules || hasModuleState || configurationMayUseProviderFunctions(configuration)) {
    const installation = options.testModule
      ? await loadInstalledModuleTree(configuration, {
        directory: options.directory, variables,
        moduleDirectory: options.testModule.directory, manifestPrefix: options.testModule.manifestPrefix,
      })
      : await installModuleTree(configuration, { directory: options.directory, variables });
    for (const moduleConfiguration of installation.configurations.slice(1)) validateMovedBlocks(moduleConfiguration, false);
    validateTargetedModuleMoves(installation.root, moved.state, activeTargets);
    const targetSelection = options.targets.length && !options.invokeAction
      ? createTargetSelection(installation.root, options.targets, destroy, planningState) : undefined;
    configurationSnapshot = snapshotConfigurationNode(installation.root);
    const hasRootProviderOperations = configuration.files.some((file) =>
      (file.parseResult?.body.items ?? []).some((item) => item.kind === 'block'
        && ((item.type === 'resource' && item.labels[0] !== 'terraform_data')
          || ['data', 'ephemeral', 'action'].includes(item.type))));
    const hasRootProviderState = planningState.resources.some((resource) =>
      !resource.module && (resource.mode === 'data' || resource.mode === 'managed' && resource.type !== 'terraform_data'));
    const hasRootTerraformData = configuration.files.some((file) =>
      (file.parseResult?.body.items ?? []).some((item) => item.kind === 'block'
        && item.type === 'resource' && item.labels[0] === 'terraform_data'))
      || planningState.resources.some((resource) => !resource.module && resource.mode === 'managed' && resource.type === 'terraform_data');
    const hasProviderOperations = moduleTreeHasProviderOperations(installation)
      || installation.configurations.some(configurationMayUseProviderFunctions)
      || hasModuleProviderState || hasRootProviderOperations || hasRootProviderState
      || (moved.providerMigrations?.length ?? 0) > 0;
    if (hasProviderOperations || [...(options.testOverrides?.values() ?? [])].some((override) => override.kind === 'module')
      || moduleTreeHasChecks(installation) || moduleTreeHasStateTransitions(installation) || moduleTreeHasTerraformData(installation)
      || hasModuleTerraformDataState || hasRootTerraformData) {
      const rebuild = (state: StateFileV4): Promise<ExecutionPlan> => {
        moduleImportScopes.length = 0;
        moduleRemovedBlocks.length = 0;
        return buildProviderModuleExecutionPlan({
          directory: options.directory,
          workspace,
          stateFile: location.filename,
          installation,
          state,
          priorMoveState: stateResult.state!,
          ...(options.testMockProviders ? { testMockProviders: options.testMockProviders } : {}),
          ...(options.testProviderMappings ? { testProviderMappings: options.testProviderMappings } : {}),
          ...(options.testRunValues ? { testRunValues: options.testRunValues } : {}),
          ...(options.testVariableValues ? { testVariableValues: options.testVariableValues } : {}),
          ...(options.testOverrides ? { testOverrides: options.testOverrides } : {}),
          variables,
          cliVariableNames,
          destroy,
          refreshOnly,
          ...(targetSelection ? { targetSelection } : {}),
          ...(options.invokeAction ? { invokeAction: options.invokeAction } : {}),
          refresh: options.refresh,
          minimalRefresh: options.minimalRefresh,
          parallelism: options.parallelism,
          forceReplaceAddresses: options.forceReplaceAddresses,
          includeExecutionScope: hasRemovedProvisioners && !refreshOnly,
          onModuleImportScope: (scope) => moduleImportScopes.push(scope),
          onModuleRemovedBlocks: (blocks) => moduleRemovedBlocks.push(blocks),
          ...(moved.providerMigrations ? { providerStateMigrations: moved.providerMigrations } : {}),
        });
      };
      return finishPlan(await rebuild(planningState), rebuild, targetSelection);
    }
    if (!destroy) {
      moduleValues = new Map(evaluateModuleOutputs(installation, {
        directory: options.directory,
        workspace,
        variables,
        cliVariableNames,
      }).modules);
    }
  }
  const targetSelection = activeTargets.length ? createTargetSelection({
    address: '', name: '', source: '', directory: options.directory, configuration, children: [],
  }, activeTargets, destroy, planningState) : undefined;
  const planOptions = {
    variables,
    ...(options.testModule ? {
      moduleDirectory: options.testModule.directory,
      rootDirectory: options.directory,
      rootModuleDirectory: options.testModule.directory,
    } : {}),
    ...(options.testOverrides ? { testOverrides: options.testOverrides } : {}),
    parallelism: options.parallelism,
    ...(targetSelection ? { targetSelection } : {}),
    cliVariableNames,
    destroy,
    refreshOnly,
    refresh: options.refresh,
    minimalRefresh: options.minimalRefresh,
    forceReplaceAddresses: options.forceReplaceAddresses,
    ...(options.invokeAction ? { invokeAction: options.invokeAction } : {}),
    moduleValues,
    includeExecutionScope: hasRemovedProvisioners && !refreshOnly,
    ...(moved.providerMigrations ? { providerStateMigrations: moved.providerMigrations } : {}),
  };
  const hasProviderResources = configuration.files.some((file) =>
    (file.parseResult?.body.items ?? []).some((item) => item.kind === 'block'
      && ((item.type === 'resource' && item.labels[0] !== 'terraform_data') || item.type === 'data' || item.type === 'ephemeral' || item.type === 'action')));
  const hasProviderState = planningState.resources.some((resource) =>
    resource.mode === 'data' || resource.mode === 'managed' && resource.type !== 'terraform_data');
  const hasChecks = checkResultsFromState(planningState).length > 0 || configuration.files.some((file) => (file.parseResult?.body.items ?? [])
    .some((item) => item.kind === 'block' && item.type === 'check'));
  if (hasProviderResources || hasProviderState || hasChecks || options.invokeAction || (moved.providerMigrations?.length ?? 0) > 0) {
    const rebuild = (state: StateFileV4): Promise<ExecutionPlan> => buildProviderExecutionPlan({
      ...planOptions,
      directory: options.directory,
      workspace,
      stateFile: location.filename,
      configuration,
      state,
      ...(options.testMockProviders ? { testMockProviders: options.testMockProviders } : {}),
      ...(options.testProviderMappings ? { testProviderMappings: options.testProviderMappings } : {}),
      ...(options.testRunValues ? { testRunValues: options.testRunValues } : {}),
      ...(options.testVariableValues ? { testVariableValues: options.testVariableValues } : {}),
    });
    return finishPlan(await rebuild(planningState), rebuild, targetSelection);
  }
  const rebuild = async (state: StateFileV4): Promise<ExecutionPlan> =>
    buildExecutionPlan(options.directory, workspace, location.filename, configuration, state, planOptions);
  return finishPlan(await rebuild(planningState), rebuild, targetSelection);
}

function withTestProviderConfiguration(
  configuration: ConfigurationLoadResult,
  testProviderBlocks: readonly Block[] | undefined,
  testProviderMappings: readonly TestProviderMapping[] | undefined,
  testMockProviders: ReadonlyMap<string, ProviderMockConfiguration> | undefined,
): ConfigurationLoadResult {
  if (!testProviderBlocks && !testProviderMappings) return configuration;

  const originalProviderBlocks = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .filter((item): item is Block => item.kind === 'block' && item.type === 'provider');
  const testProviderKeys = new Set((testProviderBlocks ?? []).map((block) =>
    providerConfigurationKey(block.labels[0] ?? '', providerBlockAlias(block))));
  const availableProviderBlocks = [
    ...originalProviderBlocks.filter((block) => !testProviderKeys.has(
      providerConfigurationKey(block.labels[0] ?? '', providerBlockAlias(block)))),
    ...(testProviderBlocks ?? []),
  ];

  let effectiveProviderBlocks = availableProviderBlocks;
  if (testProviderMappings) {
    const providersByKey = new Map(availableProviderBlocks.map((block) => [
      providerConfigurationKey(block.labels[0] ?? '', providerBlockAlias(block)),
      block,
    ]));
    const sourcesByName = new Map(collectProviderRequirements(configuration)
      .map((requirement) => [requirement.localName, requirement.source]));
    const mappedConfigurations = new Set<string>();
    effectiveProviderBlocks = [];

    for (const mapping of testProviderMappings) {
      const slotKey = providerConfigurationKey(mapping.configuration.localName, mapping.configuration.alias);
      if (mappedConfigurations.has(slotKey)) {
        throw new Error(`Provider configuration ${JSON.stringify(slotKey)} is mapped more than once in this test run.`);
      }
      mappedConfigurations.add(slotKey);

      const requiredSource = sourcesByName.get(mapping.configuration.localName)
        ?? `registry.terraform.io/hashicorp/${mapping.configuration.localName}`;
      const configuredSource = sourcesByName.get(mapping.testConfiguration.localName)
        ?? `registry.terraform.io/hashicorp/${mapping.testConfiguration.localName}`;
      if (requiredSource !== configuredSource) {
        throw new Error(`Provider configuration ${JSON.stringify(slotKey)} requires ${JSON.stringify(requiredSource)}, but the test mapping supplies ${JSON.stringify(configuredSource)}.`);
      }

      const targetKey = providerConfigurationKey(mapping.testConfiguration.localName, mapping.testConfiguration.alias);
      const targetBlock = providersByKey.get(targetKey);
      const targetIsMocked = testMockProviders?.has(providerMockKey(
        mapping.testConfiguration.localName,
        mapping.testConfiguration.alias,
      )) === true;
      if (mapping.testConfiguration.alias && !targetBlock && !targetIsMocked) {
        throw new Error(`Provider configuration ${JSON.stringify(targetKey)} is not declared in this test file or configuration.`);
      }

      if (targetBlock) {
        effectiveProviderBlocks.push(cloneProviderBlockForConfiguration(targetBlock, mapping.configuration));
      } else if (mapping.configuration.alias) {
        effectiveProviderBlocks.push(emptyProviderBlock(mapping.configuration, mapping.range));
      }
    }
  }

  const files = configuration.files.map((file) => {
    if (!file.parseResult) return file;
    const body = file.parseResult.body;
    return {
      ...file,
      parseResult: {
        ...file.parseResult,
        body: {
          ...body,
          items: body.items.filter((item) => !(item.kind === 'block' && item.type === 'provider')),
        },
      },
    };
  });
  if (effectiveProviderBlocks.length > 0) {
    const range = effectiveProviderBlocks[0]!.range;
    const testProviderFile: ConfigurationFile = {
      filename: '<test-provider-config>',
      format: 'hcl',
      parseResult: {
        body: { items: effectiveProviderBlocks, range },
        diagnostics: [],
      },
      diagnostics: [],
    };
    files.push(testProviderFile);
  }
  return { ...configuration, files };
}

function cloneProviderBlockForConfiguration(
  block: Block,
  configuration: ProviderConfigurationReference,
): Block {
  const items = block.body.items.filter((item) => !(item.kind === 'attribute' && item.name === 'alias'));
  if (configuration.alias) items.push(providerAliasAttribute(configuration.alias, block.range));
  return {
    ...block,
    labels: [configuration.localName],
    body: { ...block.body, items },
  };
}

function emptyProviderBlock(configuration: ProviderConfigurationReference, range: Block['range']): Block {
  return {
    kind: 'block',
    type: 'provider',
    labels: [configuration.localName],
    body: {
      items: configuration.alias ? [providerAliasAttribute(configuration.alias, range)] : [],
      range,
    },
    range,
  };
}

function providerAliasAttribute(alias: string, range: Block['range']): Attribute {
  const value: Expression = { kind: 'literal', literalType: 'string', value: alias, range };
  return { kind: 'attribute', name: 'alias', value, range };
}

function providerBlockAlias(block: Block): string | undefined {
  const attribute = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'alias');
  if (!attribute) return undefined;
  if (attribute.kind !== 'attribute' || attribute.value.kind !== 'literal' || attribute.value.literalType !== 'string') {
    throw new Error(`Provider ${JSON.stringify(block.labels[0] ?? '')} alias must be a string literal.`);
  }
  return String(attribute.value.value);
}

function providerConfigurationKey(localName: string, alias: string | undefined): string {
  return `${localName}.${alias ?? ''}`;
}

function snapshotConfigurationRoot(configuration: Awaited<ReturnType<typeof loadConfiguration>>): PlanConfigurationModuleSnapshot {
  return {
    address: '',
    name: '',
    source: '',
    blocks: configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
      .filter((item): item is import('../hcl/ast.js').Block => item.kind === 'block'),
    children: [],
  };
}

function snapshotConfigurationNode(node: ModuleNode): PlanConfigurationModuleSnapshot {
  return {
    address: terraformModuleAddress(node.address),
    name: node.name,
    source: node.source,
    ...(node.version ? { version: node.version } : {}),
    ...(node.callBlock ? { call_block: node.callBlock } : {}),
    blocks: node.configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
      .filter((item): item is import('../hcl/ast.js').Block => item.kind === 'block'),
    children: node.children.map(snapshotConfigurationNode),
  };
}

async function applyPlanAndPersist(
  plan: ExecutionPlan,
  currentState: import('../state/statefile.js').StateFileV4,
  workspace: string,
  plainState: string,
  location: import('../state/local-backend.js').LocalStateLocation,
  rootVariables?: ReadonlyMap<string, import('../runtime/value.js').TerraformValue>,
  jsonUi?: boolean,
  parallelism = 10,
  backup?: string | null,
  compactWarnings = false,
): Promise<string> {
  let wrote = false;
  const persist = async (source: string): Promise<void> => {
    await writeStateLocation(location, source, wrote ? null : backup);
    wrote = true;
  };
  if (plan.provider_operations === undefined && !plan.provider_outputs) {
    await runPlainRemovedProvisioners(plan, currentState);
    await persist(plainState);
    return plainState;
  }
  let persisted = false;
  const warnings: Diagnostic[] = [];
  let state: string;
  try {
    state = await applyProviderExecutionPlan(plan, currentState, async (source) => {
      await persist(source);
      persisted = true;
    }, rootVariables, jsonUi === undefined ? undefined : (diagnostic) => {
      if (compactWarnings && !jsonUi && diagnostic.severity === 'warning') warnings.push(diagnostic);
      else printDiagnostics([diagnostic], jsonUi);
    }, jsonUi === undefined ? undefined : (event) => { process.stdout.write(renderActionApplyEvent(event, jsonUi)); }, parallelism);
  } catch (error) {
    printDiagnostics(warnings, jsonUi);
    throw error;
  }
  printDiagnostics(warnings, false, compactWarnings);
  if (!persisted && (plan.changed || plan.native_refreshed_state) && !plan.invoke_action) await persist(state);
  return state;
}

async function copyLegacyState(input: LocalStateLocation, output: LocalStateLocation, source: string, backup?: string | null): Promise<void> {
  if (!isLocalStateLocation(input) || input.filename === output.filename) return;
  try {
    if ((await readFile(output.filename, 'utf8')).trim() === source.trim()) return;
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  await writeStateLocation(output, source, backup);
}

function hasConditionChecks(plan: ExecutionPlan): boolean {
  const hasPrecondition = (block: Block): boolean => block.body.items.some((item) => item.kind === 'block' && item.type === 'precondition');
  return plan.check_results !== undefined || plan.native_condition_results !== undefined || (plan.provider_outputs?.check_blocks?.length ?? 0) > 0
    || (plan.provider_module_outputs ?? []).some((output) => (output.check_blocks?.length ?? 0) > 0)
    || (plan.lifecycle_state_updates?.length ?? 0) > 0 || (plan.condition_operations?.length ?? 0) > 0
    || (plan.provider_outputs?.blocks.some(hasPrecondition) ?? false)
    || (plan.provider_module_outputs ?? []).some((output) => output.blocks.some(hasPrecondition));
}

function hasPendingApplyWork(plan: ExecutionPlan): boolean {
  return plan.native_refreshed_state === true || plan.moved_state !== undefined || (plan.provider_ephemeral_operations?.length ?? 0) > 0
    || (plan.dependency_state_updates?.length ?? 0) > 0
    || (plan.provider_data_operations?.length ?? 0) > 0 || (plan.provider_data_removals?.length ?? 0) > 0
    || (plan.provider_operations ?? []).some((operation) => operation.refresh_only);
}

function parseOptions(
  args: readonly string[],
  destroy = false,
  allowRaw = false,
  allowDetailedExitCode = false,
  allowJsonUi = false,
  allowPlanningModes = false,
  allowGenerateConfig = false,
  allowAutoApprove = false,
): CommandOptions {
  const forceDestroy = destroy;
  let directory = process.cwd();
  let output: string | undefined;
  let generateConfigPath: string | undefined;
  let autoApprove = false;
  let detailedExitCode = false;
  let jsonUi = false;
  let compactWarnings = false;
  let input = true;
  let refreshOnly = false;
  let refresh = true;
  let minimalRefresh = false;
  let lock = true;
  let lockTimeoutMs = 0;
  let parallelism = 10;
  let statePath: string | undefined;
  let stateOutPath: string | undefined;
  let backupPath: string | undefined;
  let invokeAction: string | undefined;
  const forceReplaceAddresses: string[] = [];
  const targets: TargetAddress[] = [];
  const variableArguments: VariableArgument[] = [];
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    const boolean = planningBooleanOption(argument);
    if (boolean && (boolean.name === 'auto-approve' ? allowAutoApprove
      : boolean.name === 'detailed-exitcode' ? allowDetailedExitCode
      : boolean.name === 'json' ? allowJsonUi : allowPlanningModes)) {
      switch (boolean.name) {
        case 'auto-approve': autoApprove = boolean.value; break;
        case 'detailed-exitcode': detailedExitCode = boolean.value; break;
        case 'json': jsonUi = boolean.value; break;
        case 'input': input = boolean.value; break;
        case 'destroy': destroy = forceDestroy || boolean.value; break;
        case 'refresh-only': refreshOnly = boolean.value; break;
        case 'refresh': refresh = boolean.value; break;
        case 'minimal-refresh': minimalRefresh = boolean.value; break;
        case 'lock': lock = boolean.value; break;
      }
      continue;
    }
    if (argument === '-compact-warnings' && allowPlanningModes) {
      compactWarnings = true;
    } else if ((argument === '-lock-timeout' || argument.startsWith('-lock-timeout=')) && allowPlanningModes) {
      const value = argument === '-lock-timeout' ? args[++index] : argument.slice('-lock-timeout='.length);
      if (value === undefined) throw new PlanningError('Option -lock-timeout requires a duration.');
      lockTimeoutMs = parseStateLockTimeout(value);
    } else if (allowPlanningModes && (['-state', '-state-out', '-backup'].includes(argument)
      || /^-(?:state|state-out|backup)=/.test(argument))) {
      const separator = argument.indexOf('=');
      const name = separator < 0 ? argument : argument.slice(0, separator);
      const value = separator < 0 ? args[++index] : argument.slice(separator + 1);
      if (value === undefined) throw new PlanningError(`Option ${name} requires a path.`);
      if (name === '-state') statePath = value;
      else if (name === '-state-out') stateOutPath = value;
      else backupPath = value;
    } else if (argument === '-replace' && allowPlanningModes) {
      const address = args[index + 1];
      if (!address || address.startsWith('-')) throw new PlanningError('Option -replace requires a resource instance address.');
      forceReplaceAddresses.push(parseForceReplaceAddress(address));
      index += 1;
    } else if (argument.startsWith('-replace=') && allowPlanningModes) {
      forceReplaceAddresses.push(parseForceReplaceAddress(argument.slice('-replace='.length)));
    } else if ((argument === '-generate-config-out' || argument.startsWith('-generate-config-out=')) && allowGenerateConfig) {
      generateConfigPath = argument === '-generate-config-out' ? args[++index] : argument.slice('-generate-config-out='.length);
      if (!generateConfigPath || generateConfigPath.startsWith('-')) throw new PlanningError('Option -generate-config-out requires a path.');
    } else if ((argument === '-parallelism' || argument.startsWith('-parallelism=')) && allowPlanningModes) {
      const value = argument === '-parallelism' ? args[++index] : argument.slice('-parallelism='.length);
      if (!value || !/^[+-]?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
        throw new PlanningError('Option -parallelism requires an integer.');
      }
      const count = Number(value);
      if (count < 0) throw new PlanningError(`The parallelism must be a positive value. Not ${count}.`);
      parallelism = count || 10;
    } else if ((argument === '-target' || argument.startsWith('-target=')) && allowPlanningModes) {
      const address = argument === '-target' ? args[++index] : argument.slice('-target='.length);
      if (!address || address.startsWith('-')) throw new PlanningError('Option -target requires a resource or module address.');
      targets.push(parseTargetAddress(address));
    } else if ((argument === '-invoke' || argument.startsWith('-invoke=')) && allowPlanningModes) {
      if (invokeAction) throw new PlanningError('Option -invoke may be specified only once.');
      const address = argument === '-invoke' ? args[++index] : argument.slice('-invoke='.length);
      if (!address || address.startsWith('-')) throw new PlanningError('Option -invoke requires an action instance address.');
      invokeAction = parseInvokeActionAddress(address);
    } else if (argument === '-no-color' || argument === '-json' || (allowRaw && argument === '-raw')) {
      continue;
    } else if (argument === '-out') {
      output = args[index + 1];
      if (!output) throw new PlanningError('Option -out requires a path.');
      index += 1;
    } else if (argument.startsWith('-out=')) {
      output = argument.slice(5);
    } else if (argument === '-var') {
      const assignment = args[index + 1];
      if (!assignment) throw new PlanningError('Option -var requires a name=value assignment.');
      const parsed = parseVariableOverride(assignment);
      variableArguments.push({ kind: 'assignment', name: parsed.name, value: parsed.value });
      index += 1;
    } else if (argument.startsWith('-var=')) {
      const parsed = parseVariableOverride(argument.slice(5));
      variableArguments.push({ kind: 'assignment', name: parsed.name, value: parsed.value });
    } else if (argument === '-var-file') {
      const filename = args[index + 1];
      if (!filename) throw new PlanningError('Option -var-file requires a path.');
      variableArguments.push({ kind: 'file', filename });
      index += 1;
    } else if (argument.startsWith('-var-file=')) {
      variableArguments.push({ kind: 'file', filename: argument.slice(10) });
    } else if (argument.startsWith('-chdir=')) {
      directory = resolve(argument.slice(7));
    } else if (argument.startsWith('-')) {
      throw new PlanningError(`Option ${JSON.stringify(argument)} is not supported yet.`);
    } else {
      positional.push(argument);
    }
  }
  if (jsonUi) input = false;
  if (destroy && refreshOnly) throw new PlanningError('The -destroy and -refresh-only planning modes cannot be used together.');
  if (generateConfigPath && (destroy || refreshOnly)) {
    throw new PlanningError('Config can only be generated during a normal plan operation, and not during a refresh-only or destroy plan.');
  }
  if (invokeAction && destroy) throw new PlanningError('The -invoke and -destroy planning modes cannot be used together.');
  if (invokeAction && forceReplaceAddresses.length) throw new PlanningError('The -invoke and -replace options cannot be used together.');
  if (forceReplaceAddresses.length > 0 && destroy) throw new PlanningError('The -replace option cannot be used with destroy planning.');
  if (forceReplaceAddresses.length > 0 && refreshOnly) throw new PlanningError('The -replace and -refresh-only options cannot be used together.');
  if (!refresh && refreshOnly) throw new PlanningError('The -refresh=false and -refresh-only options cannot be used together.');
  if (minimalRefresh && (refreshOnly || invokeAction)) {
    throw new PlanningError('The -minimal-refresh option can only be used in normal or destroy planning modes.');
  }
  if (minimalRefresh && !refresh) {
    throw new PlanningError('The -minimal-refresh and -refresh=false options are mutually exclusive.');
  }
  return {
    directory: resolve(directory),
    ...(output ? { output } : {}),
    ...(generateConfigPath ? { generateConfigPath } : {}),
    autoApprove,
    detailedExitCode,
    jsonUi,
    compactWarnings,
    input,
    parallelism,
    destroy,
    refreshOnly,
    refresh,
    minimalRefresh,
    lock,
    lockTimeoutMs,
    ...(statePath === undefined ? {} : { statePath }),
    ...(stateOutPath === undefined ? {} : { stateOutPath }),
    ...(backupPath === undefined ? {} : { backupPath }),
    forceReplaceAddresses: [...new Set(forceReplaceAddresses)],
    targets,
    ...(invokeAction ? { invokeAction } : {}),
    variableArguments,
    positional,
  };
}

function isTrueBooleanValue(value: string): boolean {
  return ['1', 't', 'T', 'TRUE', 'true', 'True'].includes(value);
}

function planningBooleanOption(argument: string): { name: string; value: boolean } | undefined {
  const match = /^-(auto-approve|detailed-exitcode|json|input|destroy|refresh-only|refresh|minimal-refresh|lock)(?:=(.*))?$/u.exec(argument);
  if (!match) return undefined;
  const value = match[2];
  if (value === undefined || isTrueBooleanValue(value)) return { name: match[1]!, value: true };
  if (['0', 'f', 'F', 'FALSE', 'false', 'False'].includes(value)) return { name: match[1]!, value: false };
  throw new PlanningError(`Option -${match[1]} accepts true or false.`);
}

function parseForceReplaceAddress(address: string): string {
  if (!address) throw new PlanningError('Option -replace requires a resource instance address.');
  const normalized = normalizeStateAddress(address);
  if (stateAddressDetails(normalized).mode !== 'managed') {
    throw new PlanningError(`Option -replace requires a managed resource address, received ${JSON.stringify(address)}.`);
  }
  return normalized;
}

function validateForceReplaceRequests(plan: ExecutionPlan, addresses: readonly string[]): void {
  const missing = addresses.filter((address) => {
    const change = plan.changes.find((item) => item.address === address);
    return !change || change.action === 'delete' || change.action === 'forget';
  });
  if (missing.length > 0) {
    throw new PlanningError(`No configured managed resource instance matches replacement request ${JSON.stringify(missing[0])}.`);
  }
}

export async function resolveSavedPlanVariables(
  plan: ExecutionPlan,
  options: CommandOptions,
  native = false,
): Promise<Map<string, import('../runtime/value.js').TerraformValue> | undefined> {
  const ephemeralNames = plan.ephemeral_variables ?? [];
  if (native && !ephemeralNames.length && options.variableArguments.length) {
    throw new PlanningError('Variables cannot be changed when applying this saved plan.');
  }
  if (!plan.variable_blocks || !plan.variable_values) {
    if (plan.ephemeral_values_present || plan.apply_time_variables?.length) {
      throw new PlanningError('The saved plan does not include the runtime metadata needed for ephemeral values.');
    }
    if (options.variableArguments.length === 0) return undefined;
    throw new PlanningError('The saved plan does not include variable metadata needed to validate the supplied values.');
  }
  if ((plan.ephemeral_values_present || plan.apply_time_variables?.length)
    && plan.ephemeral_values_scrubbed !== true) {
    throw new PlanningError('This saved plan predates safe ephemeral-value handling and must be recreated.');
  }
  const automatic = await loadAutomaticVariableValues(plan.directory);
  const overrides = new Map([...automatic].filter(([name]) => ephemeralNames.includes(name)));
  const explicitNames = new Set<string>();
  for (const argument of options.variableArguments) {
    if (argument.kind === 'file') {
      for (const [name, value] of await loadVariableFile(resolve(options.directory, argument.filename))) {
        overrides.set(name, value);
        explicitNames.add(name);
      }
    } else {
      overrides.set(argument.name, argument.value);
      explicitNames.add(argument.name);
    }
  }
  const plannedValue = decodeDynamicValue(
    { msgpack: Buffer.from(plan.variable_values, 'base64') },
    dynamicType,
  );
  if (plannedValue.state !== 'known' || plannedValue.type.kind !== 'object') {
    throw new PlanningError('The saved plan has invalid variable metadata.');
  }
  const plannedVariables = plannedValue.value as ReadonlyMap<string, import('../runtime/value.js').TerraformValue>;
  if (native) {
    for (const name of explicitNames) {
      if (!ephemeralNames.includes(name) && !plannedVariables.has(name)) {
        throw new PlanningError(`Cannot set variable ${JSON.stringify(name)} when applying this saved plan.`);
      }
    }
  }
  const effectiveOverrides = new Map(plannedVariables);
  for (const [name, value] of overrides) effectiveOverrides.set(name, value);
  const currentVariables = collectVariables(plan.variable_blocks, effectiveOverrides, true, explicitNames);
  for (const name of ephemeralNames) {
    const value = currentVariables.get(name);
    const input = overrides.get(name);
    const definition = plan.variable_blocks.find((block) => block.labels[0] === name);
    const type = definition?.body.items.find((item) => item.kind === 'attribute' && item.name === 'type');
    const nullInput = input && resolveVariableInput(input, type?.kind === 'attribute' ? type.value : undefined, name).state === 'null';
    const wasSetForApply = plan.apply_time_variables?.includes(name) ?? false;
    if (wasSetForApply && (!input || nullInput || !value || value.state === 'null')) {
      throw new PlanningError(`Ephemeral variable ${JSON.stringify(name)} must be set again when applying this saved plan.`);
    }
    if (!wasSetForApply && input && !nullInput) {
      throw new PlanningError(`Ephemeral variable ${JSON.stringify(name)} was not set during planning and must remain unset during apply.`);
    }
  }
  const normalizedPlanned = native
    ? collectVariables(plan.variable_blocks, new Map([...plannedVariables,
      ...[...overrides].filter(([name]) => ephemeralNames.includes(name))]), true)
    : plannedVariables;
  for (const [name] of overrides) {
    if (ephemeralNames.includes(name)) continue;
    const expected = normalizedPlanned.get(name);
    const current = currentVariables.get(name);
    if (!expected || !current || !terraformValuesEqual(expected, current)) {
      throw new PlanningError(`Cannot change variable ${JSON.stringify(name)} when applying a saved plan.`);
    }
  }
  return currentVariables;
}

async function requestApproval(input: boolean): Promise<boolean> {
  if (!input || !stdin.isTTY) {
    process.stderr.write('Apply requires interactive approval; pass -auto-approve to continue.\n');
    return false;
  }
  const interfaceInstance = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await interfaceInstance.question('Do you want to perform these actions?\n  Only "yes" will be accepted to approve.\n\n  Enter a value: ');
    return answer.trim() === 'yes';
  } finally {
    interfaceInstance.close();
  }
}

function printApplyComplete(plan: ExecutionPlan): void {
  const imported = plan.changes.filter((change) => change.imported).length;
  const moved = plan.moved_addresses?.length ?? 0;
  const added = plan.changes.filter((change) => change.action === 'create' || change.action === 'replace').length;
  const changed = plan.changes.filter((change) => change.action === 'update').length;
  const destroyed = plan.changes.filter((change) => change.action === 'delete' || change.action === 'replace').length;
  const forgotten = plan.changes.filter((change) => change.action === 'forget').length;
  process.stdout.write(`Apply complete! Resources: ${added} added, ${changed} changed, ${destroyed} destroyed, ${forgotten} forgotten, ${imported} imported, ${moved} moved.${plan.action_invocations?.length ? ` Actions: ${plan.action_invocations.length} invoked.` : ''}\n`);
}

function printDiagnostics(
  diagnostics: readonly Diagnostic[],
  jsonUi = false,
  compactWarnings = false,
): number {
  const compact = !jsonUi && compactWarnings ? formatCompactWarnings(diagnostics) : undefined;
  if (compact) {
    process.stdout.write(compact + '\n');
    return 1;
  }
  for (const diagnostic of diagnostics) {
    process.stdout.write(jsonUi
      ? renderTerraformUiDiagnostic(diagnostic)
      : `${formatDiagnostic(diagnostic)}\n`);
  }
  return 1;
}

function planUiErrorDiagnostic(error: unknown): import('../hcl/diagnostic.js').Diagnostic {
  if (error instanceof PlanningError) {
    return {
      severity: 'error',
      summary: error.message,
      ...(error.source ? { range: error.source.range } : {}),
    };
  }
  return {
    severity: 'error',
    summary: 'Error creating plan',
    detail: error instanceof Error ? error.message : String(error),
  };
}

function applyUiErrorDiagnostic(error: unknown): import('../hcl/diagnostic.js').Diagnostic {
  if (error instanceof PlanningError) {
    return {
      severity: 'error',
      summary: error.message,
      ...(error.source ? { range: error.source.range } : {}),
    };
  }
  return {
    severity: 'error',
    summary: 'Error applying plan',
    detail: error instanceof Error ? error.message : String(error),
  };
}

function jsonUiRequested(args: readonly string[]): boolean {
  let enabled = false;
  for (const argument of args) {
    if (argument === '-json') enabled = true;
    else if (argument.startsWith('-json=')) enabled = isTrueBooleanValue(argument.slice('-json='.length));
  }
  return enabled;
}

function message(error: unknown): string {
  if (error instanceof PlanningError && error.source) {
    return formatDiagnostic({ severity: 'error', summary: error.message, range: error.source.range });
  }
  return error instanceof Error ? error.message : String(error);
}
