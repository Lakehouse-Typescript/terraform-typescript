import { cliName } from '../cli-name.js';
import { lstat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadQueryConfiguration } from '../config/query-loader.js';
import { loadAutomaticVariableValues, loadVariableFile } from '../config/variables.js';
import { formatDiagnostic } from '../hcl/diagnostic.js';
import { parseVariableOverride, PlanningError } from '../operations/planning.js';
import { QueryError, runResourceQueries, type QueryResult, type QueryStart } from '../operations/query.js';
import { renderPlannedDataReadEvent, renderTerraformUiDiagnostic, renderTerraformUiVersion } from '../operations/plan-ui-output.js';
import { numberToString, type TerraformNumber } from '../runtime/number.js';
import { formatValue, isSensitiveMark, sensitiveValuePaths, toJsonText, type TerraformValue } from '../runtime/value.js';
import { currentWorkspace } from '../state/local-backend.js';
import { TERRAFORM_CORE_VERSION } from '../version.js';

const usage = `Usage: ${cliName} query [options]\n`;

export async function queryCommand(args: readonly string[]): Promise<number> {
  let json = args.some((arg) => /^(?:--?json)(?:=(?:1|t|T|true|TRUE|True))?$/.test(arg));
  let versionWritten = false;
  try {
    const variableArgs: Array<{ kind: 'value' | 'file'; value: string }> = [];
    let generatePath: string | undefined;
    const policies: string[] = [];
    for (let index = 0; index < args.length; index++) {
      const argument = args[index]!;
      if (argument === '-help' || argument === '--help' || argument === '-h') {
        process.stdout.write(usage + '\nQuery provider resources from .tfquery.hcl and .tfquery.json files.\n'
          + 'Options include -var, -var-file, -json, -no-color, and -generate-config-out.\n');
        return 0;
      }
      if (/^--?no-color$/.test(argument)) continue;
      const boolean = /^--?json(?:=(.*))?$/.exec(argument);
      if (boolean) {
        const value = boolean[1] ?? 'true';
        if (!/^(?:1|t|T|TRUE|true|True|0|f|F|FALSE|false|False)$/.test(value)) throw new Error(`Invalid value ${JSON.stringify(value)} for -json.`);
        json = ['1', 't', 'T', 'TRUE', 'true', 'True'].includes(value);
        continue;
      }
      const option = /^--?(var|var-file|generate-config-out|policies)(?:=(.*))?$/.exec(argument);
      if (!option) throw new Error(argument.startsWith('-') ? `Unknown option ${JSON.stringify(argument)}.`
        : 'Too many command line arguments. Use -chdir to select a working directory.');
      const value = option[2] ?? args[++index];
      if (!value) throw new Error(`Option -${option[1]} requires a value.`);
      if (option[1] === 'var') variableArgs.push({ kind: 'value', value });
      else if (option[1] === 'var-file') variableArgs.push({ kind: 'file', value });
      else if (option[1] === 'policies') policies.push(value);
      else generatePath = value;
    }
    if (json) {
      process.stdout.write(renderTerraformUiVersion(TERRAFORM_CORE_VERSION));
      versionWritten = true;
    }
    if (policies.length) throw new Error('Query policy evaluation is unavailable in this version.');
    const directory = process.cwd();
    if (generatePath) {
      try {
        await lstat(resolve(directory, generatePath));
        throw new Error(`The generated configuration file ${JSON.stringify(generatePath)} already exists.`);
      } catch (error) {
        if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')) throw error;
      }
    }
    const configuration = await loadQueryConfiguration(directory);
    if (!configuration.files.length) {
      throw new QueryError('No configuration files', 'Query requires a query configuration to be present. Create a Terraform query configuration file (.tfquery.hcl file) and try again.');
    }
    if (configuration.diagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
      for (const diagnostic of configuration.diagnostics) {
        if (json) process.stdout.write(renderTerraformUiDiagnostic(diagnostic));
        else process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      }
      return 1;
    }
    const variables = await loadAutomaticVariableValues(directory);
    const cliVariableNames = new Set<string>();
    for (const argument of variableArgs) {
      if (argument.kind === 'value') {
        const { name, value } = parseVariableOverride(argument.value);
        variables.set(name, value);
        cliVariableNames.add(name);
      } else {
        for (const [name, value] of await loadVariableFile(resolve(directory, argument.value))) {
          variables.set(name, value);
          cliVariableNames.add(name);
        }
      }
    }
    const empty: string[] = [];
    const results = await runResourceQueries({
      configuration, directory, workspace: await currentWorkspace(directory), variables, cliVariableNames,
      generateConfig: !!generatePath,
      callbacks: {
        dataRead: (event) => { process.stdout.write(renderPlannedDataReadEvent(event, json)); },
        start: (query) => { if (json) process.stdout.write(queryStartJson(query)); },
        result: (result) => { if (json) process.stdout.write(queryResultJson(result)); },
        complete: (query, found) => {
          if (json) process.stdout.write(queryCompleteJson(query, found.length));
          else if (!found.length) empty.push(query.address);
          else process.stdout.write(queryHuman(query.address, found));
        },
        warning: (summary, detail) => {
          const diagnostic = { severity: 'warning', summary, ...(detail ? { detail } : {}) } as const;
          if (json) process.stdout.write(renderTerraformUiDiagnostic(diagnostic));
          else process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
        },
      },
    });
    if (empty.length) process.stdout.write(`Warning: list block(s) [${empty.join(', ')}] returned 0 results.\n`);
    if (generatePath && !json) {
      const groups = new Map<string, string[]>();
      for (const result of results) {
        if (!result.config || !result.importConfig) continue;
        const entries = groups.get(result.address) ?? [];
        entries.push(`${result.config}\n\n${result.importConfig}`);
        groups.set(result.address, entries);
      }
      if (groups.size) {
        const contents = '# __generated__ by Terraform\n# Please review these resources and move them into your main configuration files.\n'
          + [...groups.values()].map((entries) => `\n# __generated__ by Terraform\n${entries.join('\n\n')}\n\n\n`).join('');
        await writeFile(resolve(directory, generatePath), contents, { flag: 'wx' });
      }
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const detail = error instanceof QueryError ? error.detail : undefined;
    if (json) {
      if (!versionWritten) process.stdout.write(renderTerraformUiVersion(TERRAFORM_CORE_VERSION));
      process.stdout.write(renderTerraformUiDiagnostic({ severity: 'error', summary: message,
        ...(detail ? { detail } : {}),
        ...(error instanceof PlanningError && error.source ? { range: error.source.range } : {}) }));
    } else {
      process.stderr.write(`Error: ${message}\n${detail ? `\n${detail}\n` : ''}`);
      if (message.startsWith('Unknown option') || message.startsWith('Option ')) process.stderr.write(usage);
    }
    return 1;
  }
}

function queryStartJson(query: QueryStart): string {
  const paths = sensitiveValuePaths(query.config).map((path) => path.map((step) => step.kind === 'attribute'
    ? `.${step.name}` : `[${formatValue(step.key)}]`).join('')).sort();
  const fields = [`"address":${JSON.stringify(query.address)}`, `"resource_type":${JSON.stringify(query.resourceType)}`];
  if (query.config.state === 'known') fields.push(`"input_config":${toJsonText(query.config)}`);
  if (paths.length) fields.push(`"sensitive_attribute_paths":${JSON.stringify(paths)}`);
  return queryEvent('list_start', 'list_start', `{${fields.join(',')}}`, `${query.address}: Starting query...`);
}

function queryResultJson(result: QueryResult): string {
  const fields = [
    `"address":${JSON.stringify(result.address)}`, `"display_name":${JSON.stringify(result.displayName)}`,
    `"identity":${toJsonText(result.identity)}`, `"identity_version":${result.identityVersion}`,
    `"resource_type":${JSON.stringify(result.resourceType)}`,
  ];
  if (result.state.state === 'known') fields.push(`"resource_object":${toJsonText(result.state)}`);
  if (result.config) fields.push(`"config":${JSON.stringify(result.config)}`);
  if (result.importConfig) fields.push(`"import_config":${JSON.stringify(result.importConfig)}`);
  return queryEvent('list_resource_found', 'list_resource_found', `{${fields.join(',')}}`, `${result.address}: Result found`);
}

function queryCompleteJson(query: QueryStart, total: number): string {
  return queryEvent('list_complete', 'list_complete', JSON.stringify({ address: query.address, resource_type: query.resourceType, total }),
    `${query.address}: List complete`);
}

function queryEvent(type: string, field: string, payload: string, message: string): string {
  return `{"@level":"info","@message":${JSON.stringify(message)},"@module":"terraform.ui",`
    + `"@timestamp":${JSON.stringify(new Date().toISOString())},${JSON.stringify(field)}:${payload},"type":${JSON.stringify(type)}}\n`;
}

function queryHuman(address: string, results: readonly QueryResult[]): string {
  const identities = results.map((result) => identityString(result.identity));
  const width = Math.max(...identities.map((identity) => Buffer.byteLength(identity)));
  return results.map((result, index) => `${address}   ${identities[index]!.padEnd(width)}   ${result.displayName}\n`).join('') + '\n';
}

function identityString(value: TerraformValue): string {
  if (value.state === 'null') return '<null>';
  if (value.state === 'unknown') return '<unknown>';
  if (value.type.kind !== 'object' && value.type.kind !== 'map') return '<unknown type>';
  const values = value.value as ReadonlyMap<string, TerraformValue>;
  const entries = [...values.keys()].sort().map((key): [string, TerraformValue] => [key, values.get(key)!]);
  if (!entries.length) return '<empty>';
  return entries.map(([name, child]) => `${name}=${identityPart(child)}`).join(',');
}

function identityPart(value: TerraformValue): string {
  if (value.state === 'null') return '<null>';
  if (isSensitiveMark(value)) return '<sensitive>';
  if (value.state === 'unknown') return '<unknown>';
  if (value.type.kind === 'string' || value.type.kind === 'bool') return String(value.value);
  if (value.type.kind === 'number') return numberToString(value.value as TerraformNumber);
  if (value.type.kind === 'list') return `[${(value.value as readonly TerraformValue[]).map(identityPart).join(',')}]`;
  return '<unknown type>';
}
