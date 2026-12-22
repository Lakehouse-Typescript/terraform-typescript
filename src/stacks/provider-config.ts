import type { Block } from '../hcl/ast.js';
import type { Diagnostic } from '../hcl/diagnostic.js';
import { providerDiagnostics } from '../commands/provider-validation.js';
import { builtinTerraformProviderSchema } from '../providers/builtin-terraform-schema.js';
import { evaluateProviderBlock } from '../providers/configuration.js';
import { encodeDynamicValue } from '../providers/dynamic-value.js';
import { prepareProviderConfiguration, startProviderPlugin, type ProviderPluginConnection } from '../providers/process.js';
import { builtinTerraformProviderSource, findVerifiedInstalledProvider, readLockedProviderVersions } from '../providers/schema.js';
import { parseProviderProtocolSchema, type ProviderBlockSchema } from '../providers/schema-model.js';
import type { TerraformValue } from '../runtime/value.js';

interface ProviderConfiguration {
  readonly source: string;
  readonly block: Block;
}

export async function validateStackProviderConfigurations(
  providers: Iterable<ProviderConfiguration>, scope: Readonly<Record<string, TerraformValue>>,
  directory: string, diagnostics: Diagnostic[],
): Promise<void> {
  const configurations = [...providers];
  if (!configurations.length) return;
  let locked: ReadonlyMap<string, string>;
  try { locked = await readLockedProviderVersions(directory); } catch (error) {
    diagnostics.push({ severity: 'error', summary: 'Could not read provider selections', detail: message(error) });
    return;
  }
  const runtimes = new Map<string, { schema: ProviderBlockSchema; connection?: ProviderPluginConnection } | undefined>();
  const connections: ProviderPluginConnection[] = [];
  try {
    for (const { source, block } of configurations) {
      if (!runtimes.has(source)) {
        try {
          if (source === builtinTerraformProviderSource) {
            runtimes.set(source, { schema: parseProviderProtocolSchema(builtinTerraformProviderSchema).provider });
          } else {
            const installed = await findVerifiedInstalledProvider(directory, source, locked.get(source));
            if (!installed) throw new Error('The provider has no installed executable for this platform. Run terraform stacks init.');
            const connection = await startProviderPlugin(installed.executable);
            connections.push(connection);
            const response = await connection.getProviderSchema();
            const reported = providerDiagnostics(response.diagnostics, source);
            diagnostics.push(...reported);
            if (reported.some((diagnostic) => diagnostic.severity === 'error')) runtimes.set(source, undefined);
            else runtimes.set(source, { schema: parseProviderProtocolSchema(response).provider, connection });
          }
        } catch (error) {
          diagnostics.push({ severity: 'error', summary: 'Could not load provider ' + JSON.stringify(source), detail: message(error), range: block.range });
          runtimes.set(source, undefined);
        }
      }
      const runtime = runtimes.get(source);
      if (!runtime) continue;
      const config = block.body.items.find((item): item is Block => item.kind === 'block' && item.type === 'config');
      let invalid = false;
      for (const item of config?.body.items ?? []) {
        if (item.kind === 'attribute' && !runtime.schema.attributes.has(item.name)) {
          diagnostics.push({ severity: 'error', summary: 'Unsupported argument',
            detail: 'An argument named ' + JSON.stringify(item.name) + ' is not expected here.', range: item.range });
          invalid = true;
        } else if (item.kind === 'block' && item.type !== 'dynamic' && !runtime.schema.nestedBlocks.has(item.type)) {
          diagnostics.push({ severity: 'error', summary: 'Unsupported block type',
            detail: 'Blocks of type ' + JSON.stringify(item.type) + ' are not expected here.', range: item.range });
          invalid = true;
        }
      }
      if (invalid) continue;
      try {
        const value = evaluateProviderBlock(config, runtime.schema, scope, { role: 'provider' });
        if (!runtime.connection) continue;
        const response = await prepareProviderConfiguration(runtime.connection, encodeDynamicValue(value, runtime.schema.valueType));
        diagnostics.push(...providerDiagnostics(response.diagnostics, source).map((diagnostic) => ({
          ...diagnostic, range: config?.range ?? block.range,
        })));
      } catch (error) {
        diagnostics.push({ severity: 'error', summary: 'Provider configuration validation failed',
          detail: message(error), range: config?.range ?? block.range });
      }
    }
  } finally {
    await Promise.all(connections.map((connection) => connection.close()));
  }
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
