import type { Diagnostic } from '../hcl/diagnostic.js';
import { parseTerraformProviderAddress } from '../modules/address.js';
import { renderPlanJsonOutput } from '../operations/plan-json-output.js';
import type { ExecutionPlan } from '../operations/planning.js';
import { renderTerraformUiVersion } from '../operations/plan-ui-output.js';
import { builtinTerraformProviderSchema } from '../providers/builtin-terraform-schema.js';
import { startProviderPlugin } from '../providers/process.js';
import {
  builtinTerraformProviderSource,
  findVerifiedInstalledProvider,
  providerSchemaRepresentation,
  readLockedProviderVersions,
} from '../providers/schema.js';
import { renderStateJsonOutput } from '../state/json-output.js';
import { parseStateFile, type StateFileV4 } from '../state/statefile.js';
import { TERRAFORM_CORE_VERSION } from '../version.js';

type TestStatus = 'pass' | 'fail' | 'error' | 'skip';
type Metadata = { readonly file?: string; readonly run?: string };

export class TestUi {
  constructor(readonly json: boolean) {}

  version(): void {
    if (this.json) process.stdout.write(renderTerraformUiVersion(TERRAFORM_CORE_VERSION));
  }

  abstract(files: Readonly<Record<string, readonly string[]>>): void {
    const count = Object.values(files).reduce((total, runs) => total + runs.length, 0);
    const size = Object.keys(files).length;
    this.message('test_abstract', { test_abstract: files },
      `Found ${size} ${size === 1 ? 'file' : 'files'} and ${count} ${count === 1 ? 'run block' : 'run blocks'}`);
  }

  file(path: string, progress: 'starting' | 'teardown' | 'complete', status?: TestStatus): void {
    const message = progress === 'starting' ? 'in progress' : progress === 'teardown' ? 'tearing down' : status === 'error' ? 'fail' : status;
    this.message('test_file', { test_file: { path, progress, ...(status ? { status } : {}) } },
      `${path}... ${message}`, { file: path });
  }

  run(path: string, run: string, progress: 'starting' | 'teardown' | 'complete', status?: TestStatus): void {
    const message = progress === 'starting' ? 'in progress' : progress === 'teardown' ? 'tearing down' : status === 'error' ? 'fail' : status;
    this.message('test_run', {
      test_run: { path, run, progress, ...(status ? { status } : { elapsed: 0 }) },
    }, `  ${JSON.stringify(run)}... ${message}`, { file: path, run });
  }

  diagnostic(diagnostic: Diagnostic, metadata: Metadata = {}): void {
    const range = diagnostic.range;
    this.message('diagnostic', { diagnostic: {
      severity: diagnostic.severity,
      summary: diagnostic.summary,
      detail: diagnostic.detail ?? '',
      ...(range ? { range: {
        filename: range.filename,
        start: { line: range.start.line, column: range.start.column, byte: range.start.offset },
        end: { line: range.end.line, column: range.end.column, byte: range.end.offset },
      } } : {}),
    } }, `${diagnostic.severity === 'error' ? 'Error' : 'Warning'}: ${diagnostic.summary}`,
    metadata, diagnostic.severity === 'error' ? 'error' : 'warn');
  }

  summary(passed: number, failed: number, errored: number, skipped: number): void {
    const status = errored ? 'error' : failed ? 'fail' : passed ? 'pass' : skipped ? 'skip' : 'pass';
    const message = `${status === 'fail' || status === 'error' ? 'Failure' : 'Success'}! ${passed} passed, ${failed + errored} failed${skipped ? `, ${skipped} skipped` : ''}.`;
    this.message('test_summary', { test_summary: { status, passed, failed, errored, skipped } }, message);
  }

  async verbose(path: string, run: string, plan: ExecutionPlan, state?: StateFileV4): Promise<void> {
    if (!this.json) return;
    const schemas = await testProviderSchemas(plan, state);
    const providerSchemas = Object.keys(schemas).length ? { provider_schemas: schemas } : {};
    if (state) {
      const rendered = JSON.parse(renderStateJsonOutput(state)) as { values?: { root_module?: unknown; outputs?: unknown } };
      this.message('test_state', { test_state: {
        state_format_version: '1.0', root_module: rendered.values?.root_module ?? {},
        ...(rendered.values?.outputs ? { outputs: rendered.values.outputs } : {}),
        provider_format_version: '1.0', ...providerSchemas,
      } }, '-verbose flag enabled, printing state', { file: path, run });
      return;
    }
    const rendered = JSON.parse(await renderPlanJsonOutput(plan)) as Record<string, unknown>;
    const fields = ['output_changes', 'resource_changes', 'resource_drift', 'relevant_attributes', 'action_invocations', 'deferred_changes'];
    this.message('test_plan', { test_plan: {
      plan_format_version: '1.2',
      ...Object.fromEntries(fields.filter((field) => rendered[field] !== undefined).map((field) => [field, rendered[field]])),
      provider_format_version: '1.0', ...providerSchemas,
    } }, '-verbose flag enabled, printing plan', { file: path, run });
  }

  private message(
    type: string,
    fields: Record<string, unknown>,
    message: string,
    metadata: Metadata = {},
    level = 'info',
  ): void {
    if (!this.json) return;
    process.stdout.write(`${JSON.stringify({
      '@level': level, '@message': message, '@module': 'terraform.ui',
      ...(metadata.file ? { '@testfile': metadata.file } : {}),
      ...(metadata.run ? { '@testrun': metadata.run } : {}),
      '@timestamp': new Date().toISOString(), ...fields, type,
    })}\n`);
  }
}

async function testProviderSchemas(plan: ExecutionPlan, state?: StateFileV4): Promise<Record<string, unknown>> {
  const versions = await readLockedProviderVersions(plan.directory);
  const sources = new Set<string>();
  for (const operation of [
    ...(plan.provider_operations ?? []), ...(plan.provider_data_operations ?? []),
    ...(plan.provider_ephemeral_operations ?? []), ...(plan.action_invocations ?? []),
  ]) {
    sources.add(operation.source);
    versions.set(operation.source, operation.provider_version);
  }
  const planned = parseStateFile(plan.resulting_state).state;
  for (const resource of [...(state?.resources ?? []), ...(planned?.resources ?? [])]) {
    const source = parseTerraformProviderAddress(resource.provider)?.source;
    if (source) sources.add(source);
  }

  const schemas: Record<string, unknown> = {};
  for (const source of [...sources].sort()) {
    if (source === builtinTerraformProviderSource) {
      schemas[source] = builtinTerraformProviderSchema;
      continue;
    }
    const installed = await findVerifiedInstalledProvider(plan.directory, source, versions.get(source));
    if (!installed) throw new Error(`Provider ${JSON.stringify(source)} is not installed.`);
    const plugin = await startProviderPlugin(installed.executable);
    try {
      const response = await plugin.getProviderSchema();
      let identities: Record<string, unknown> = {};
      try {
        identities = await plugin.getResourceIdentitySchemas();
      } catch (error) {
        let current: unknown = error;
        while (current instanceof Error && (current as Error & { code?: unknown }).code !== 12
          && (current as Error & { code?: unknown }).code !== 'UNIMPLEMENTED'
          && !current.message.includes('does not support the getResourceIdentitySchemas RPC')) current = current.cause;
        if (!(current instanceof Error)) throw error;
      }
      schemas[source] = providerSchemaRepresentation(response, plugin.protocolVersion, identities);
    } finally {
      await plugin.close();
    }
  }
  return schemas;
}
