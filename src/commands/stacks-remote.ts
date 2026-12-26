import { cliName } from '../cli-name.js';
import { lstat, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withHcpConfigurationArchive } from '../operations/hcp-configuration.js';
import { readStackSourceBundle } from '../stacks/bundle.js';
import { StackRemote, stackRecord, stackRelationship, stackText, type StackResource } from '../stacks/remote.js';
import { stackTemplateDirectory, writeStackTemplate } from '../stacks/template.js';
import { printDiagnostic, standardOutput, type StackLockOutput } from './stacks-lock.js';

const names = ['organization-name', 'project-name', 'stack-name'];
const groupNames = [...names, 'deployment-group-name', 'deployment-group-id'];
const specifications: Readonly<Record<string, { readonly flags: readonly string[]; readonly description: string }>> = {
  create: { flags: [...names, 'working-directory', 'with-template', 'json'], description: 'Create a Stack' },
  list: { flags: ['organization-name', 'project-name', 'json'], description: 'List Stacks' },
  'configuration list': { flags: [...names, 'stack-id', 'json'], description: 'List Stack configurations' },
  'configuration show': { flags: [...names, 'configuration-id', 'json'], description: 'Show a Stack configuration' },
  'configuration watch': { flags: [...names, 'configuration-id'], description: 'Watch a Stack configuration' },
  'configuration fetch': { flags: [...names, 'stack-id', 'json'], description: 'Fetch the latest VCS configuration' },
  'configuration upload': { flags: [...names, 'stack-id', 'speculative', 'json'], description: 'Upload the current Stack configuration' },
  'deployment-group list': { flags: [...names, 'configuration-id', 'json'], description: 'List deployment groups' },
  'deployment-group show': { flags: [...groupNames, 'json'], description: 'Show a deployment group' },
  'deployment-group watch': { flags: groupNames, description: 'Watch a deployment group' },
  'deployment-group approve-all-plans': { flags: groupNames, description: 'Approve all plans in a deployment group' },
  'deployment-group rerun': { flags: [...groupNames, 'deployment-names'], description: 'Rerun deployments in a group' },
  'deployment-run list': { flags: [...groupNames, 'json'], description: 'List deployment runs' },
  'deployment-run show': { flags: ['deployment-run-id', 'json'], description: 'Show a deployment run' },
  'deployment-run watch': { flags: ['deployment-run-id'], description: 'Watch a deployment run' },
  'deployment-run approve-all-plans': { flags: ['deployment-run-id'], description: 'Approve all plans in a deployment run' },
  'deployment-run cancel': { flags: ['deployment-run-id'], description: 'Cancel a deployment run' },
  'deployment-step show': { flags: ['deployment-step-id', 'json'], description: 'Show a deployment step' },
  'deployment-step artifacts': { flags: ['deployment-step-id', 'artifact-name'], description: 'Read a deployment step artifact' },
  diagnostics: { flags: ['id', 'json'], description: 'Show Stack diagnostics' },
};
const booleanFlags = new Set(['json', 'with-template', 'speculative']);

function parseOptions(args: readonly string[], allowed: readonly string[]): Map<string, string | boolean> {
  const options = new Map<string, string | boolean>();
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    const match = /^--?([^=]+)(?:=(.*))?$/u.exec(argument);
    if (!match || !allowed.includes(match[1]!)) throw new Error('Unknown option ' + JSON.stringify(argument) + '.');
    const key = match[1]!;
    const inline = match[2];
    if (booleanFlags.has(key)) {
      if (inline !== undefined && inline !== 'true' && inline !== 'false') throw new Error('Option -' + key + ' requires a boolean.');
      options.set(key, inline !== 'false');
    } else {
      const value = inline ?? args[++index];
      if (!value || inline === undefined && value.startsWith('-')) throw new Error('Option -' + key + ' requires a value.');
      options.set(key, value);
    }
  }
  return options;
}

function option(options: ReadonlyMap<string, string | boolean>, name: string): string | undefined {
  const value = options.get(name);
  if (typeof value === 'string') return value;
  const environment: Readonly<Record<string, string>> = {
    'organization-name': 'TF_STACKS_ORGANIZATION_NAME',
    'project-name': 'TF_STACKS_PROJECT_NAME',
    'stack-name': 'TF_STACKS_STACK_NAME',
  };
  return environment[name] ? process.env[environment[name]!] || undefined : undefined;
}

function required(options: ReadonlyMap<string, string | boolean>, name: string): string {
  const value = option(options, name);
  if (!value) throw new Error('The -' + name + ' option is required.');
  return value;
}

function id(value: string, prefix: string): string {
  if (!new RegExp('^' + prefix + '-[A-Za-z0-9]+$', 'u').test(value)) {
    throw new Error('Invalid ' + prefix + ' ID ' + JSON.stringify(value) + '.');
  }
  return value;
}

function jsonFields(resource: StackResource, fields: readonly string[]): Record<string, unknown> {
  const result: Record<string, unknown> = { id: resource.id };
  for (const field of fields) {
    const key = field.replace(/_/gu, '-');
    if (resource.attributes[key] !== undefined && resource.attributes[key] !== null) result[field] = resource.attributes[key];
  }
  return result;
}

const dates = ['created_at', 'updated_at'];
const groupFields = ['name', 'status', ...dates];
const runFields = ['status', ...dates];
const stepFields = ['status', 'operation_type', ...dates];

function configurationFields(resource: StackResource): Record<string, unknown> {
  const values = jsonFields(resource, ['status', 'sequence_number', 'speculative', ...dates]);
  delete values.id;
  values.speculative ??= false;
  values.configuration_diagnostics_count = Number(resource.attributes['diagnostics-count'] ?? 0);
  return values;
}

function elapsed(resource: StackResource): string {
  const start = Date.parse(stackText(resource.attributes['created-at']) ?? '');
  const end = Date.parse(stackText(resource.attributes['updated-at']) ?? '');
  const ms = Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0;
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  return '[' + (hours ? hours + 'h' : '') + (hours || minutes ? minutes + 'm' : '')
    + (seconds % 60) + 's]';
}

function event(output: StackLockOutput, type: string, message: string, fields: Record<string, unknown> = {}, error = false): void {
  output.stdout(JSON.stringify({ '@level': error ? 'error' : 'info', '@message': message,
    '@module': 'terraform.stacks.ui', '@timestamp': new Date().toISOString(), format_version: '1.0', ...fields, type }) + '\n');
}

function printResult(output: StackLockOutput, json: boolean, result: Record<string, unknown>, human: string): void {
  output.stdout(json ? JSON.stringify({ ...result, format_version: '1.0' }) + '\n' : human + '\n');
}

function table(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const values = rows.map((row) => row.map((value) => String(value ?? '')));
  const widths = headers.map((header, index) => Math.max(header.length, ...values.map((row) => (row[index] ?? '').length)));
  const line = (row: readonly string[]): string => row.map((value, index) => value.padEnd(widths[index]!)).join('  |  ');
  return [line(headers), line(widths.map((width) => '-'.repeat(width))), ...values.map(line)].join('\n');
}

function humanDate(value: unknown): string {
  const date = new Date(String(value ?? ''));
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('en-US', {
    month: 'short', day: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).replace(' at ', ' ');
}

function title(value: unknown): string {
  return String(value ?? '').replace(/(^|[-_])(\w)/gu, (_all, _prefix: string, letter: string) => ' ' + letter.toUpperCase()).trim();
}

function targetNames(options: ReadonlyMap<string, string | boolean>): [string, string, string] {
  return [required(options, 'organization-name'), required(options, 'project-name'), required(options, 'stack-name')];
}

async function stackId(remote: StackRemote, options: ReadonlyMap<string, string | boolean>): Promise<string> {
  const direct = option(options, 'stack-id');
  return direct ? id(direct, 'st') : (await remote.stack(...targetNames(options))).id;
}

async function configurationId(remote: StackRemote, options: ReadonlyMap<string, string | boolean>): Promise<string> {
  const direct = option(options, 'configuration-id');
  if (direct) return id(direct, 'stc');
  const names = targetNames(options);
  const stack = await remote.stack(...names);
  const current = await remote.read('stacks/' + encodeURIComponent(stack.id));
  const latest = stackRelationship(current, 'latest-stack-configuration');
  if (latest) return latest;
  const configurations = await remote.list('stacks/' + encodeURIComponent(stack.id) + '/stack-configurations');
  if (!configurations[0]) throw new Error('Stack ' + JSON.stringify(names[2]) + ' has no latest configuration.');
  return configurations[0].id;
}

async function groupId(remote: StackRemote, options: ReadonlyMap<string, string | boolean>): Promise<string> {
  const direct = option(options, 'deployment-group-id');
  if (direct) return id(direct, 'sdg');
  const name = required(options, 'deployment-group-name');
  const configuration = await configurationId(remote, options);
  return (await remote.read('stack-configurations/' + encodeURIComponent(configuration) + '/stack-deployment-groups/' + encodeURIComponent(name))).id;
}

async function ensureTemplateAvailable(name: string): Promise<void> {
  const path = stackTemplateDirectory(process.cwd(), name);
  try { await lstat(path); } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error('The template directory already exists: ' + path + '.');
}

async function uploadPrerequisites(output: StackLockOutput, json: boolean): Promise<boolean> {
  const diagnostics: import('../hcl/diagnostic.js').Diagnostic[] = [];
  try {
    const version = await readFile(join(process.cwd(), '.terraform-version'), 'utf8');
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/u.test(version.trim())) {
      diagnostics.push({ severity: 'error', summary: 'Invalid .terraform-version file',
        detail: 'The .terraform-version file must contain a valid semantic version number.' });
    }
  } catch {
    diagnostics.push({ severity: 'error', summary: 'Missing .terraform-version file',
      detail: 'Terraform Stacks requires a .terraform-version file alongside the root .tfcomponent.hcl files.' });
  }
  try { await readStackSourceBundle(process.cwd()); } catch (error) {
    diagnostics.push({ severity: 'error', summary: 'Failed to open source bundle',
      detail: 'Failed to open source bundle: ' + (error instanceof Error ? error.message : String(error)) + '. You may need to run terraform stacks init.' });
  }
  for (const diagnostic of diagnostics) printDiagnostic(diagnostic, json, output);
  return !diagnostics.length;
}

export async function stacksRemoteCommand(
  args: readonly string[], output: StackLockOutput = standardOutput,
  remoteFactory: () => StackRemote | Promise<StackRemote> = () => StackRemote.forEnvironment(),
): Promise<number> {
  const first = args[0] ?? '';
  const nested = ['configuration', 'deployment-group', 'deployment-run', 'deployment-step'].includes(first);
  if (nested && (!args[1] || ['-help', '--help', '-h', '-usage'].includes(args[1]))) {
    const children = Object.entries(specifications).filter(([name]) => name.startsWith(first + ' '));
    output.stdout(`Usage: ${cliName} stacks ` + first + ' <command> [options]\n\n'
      + children.map(([name, specification]) => '  ' + name.slice(first.length + 1) + '  ' + specification.description).join('\n') + '\n');
    return 0;
  }
  const command = nested ? first + ' ' + (args[1] ?? '') : first;
  const specification = specifications[command];
  const remaining = args.slice(nested ? 2 : 1);
  if (!specification) {
    output.stderr('Unknown Stacks command ' + JSON.stringify(command.trim()) + '.\n');
    return 1;
  }
  if (remaining.some((argument) => ['-help', '--help', '-h', '-usage'].includes(argument))) {
    output.stdout(`Usage: ${cliName} stacks ` + command + ' [options]\n\n' + specification.description + '.\n\n'
      + specification.flags.map((flag) => '  -' + flag + (booleanFlags.has(flag) ? '' : '=VALUE')).join('\n') + '\n');
    return 0;
  }
  let json = false;
  try {
    const options = parseOptions(remaining.filter((argument) => !['-no-color', '-no-color=true', '-no-color=false'].includes(argument)), specification.flags);
    json = options.get('json') === true;
    const remote = await remoteFactory();
    const size = json ? 100 : 20;
    if (command === 'list') {
      const organization = required(options, 'organization-name');
      const project = option(options, 'project-name');
      const projectId = project ? (await remote.project(organization, project)).id : '';
      const query = new URLSearchParams();
      if (projectId) query.set('filter[project][id]', projectId);
      const stacks = await remote.list('organizations/' + encodeURIComponent(organization) + '/stacks', query, size);
      const rows = stacks.map((stack) => jsonFields(stack, ['name', ...dates]));
      printResult(output, json, { organization_name: organization, project_id: projectId, stacks: rows },
        table(['Stack Name', 'Stack ID', 'Created At', 'Updated At'], stacks.map((stack) => [
          stack.attributes.name, stack.id, humanDate(stack.attributes['created-at']), humanDate(stack.attributes['updated-at']),
        ])));
    } else if (command === 'create') {
      const [organization, project, name] = targetNames(options);
      const template = options.get('with-template') === true;
      if (template) await ensureTemplateAvailable(name);
      const projectId = (await remote.project(organization, project)).id;
      const workingDirectory = option(options, 'working-directory');
      if (json) event(output, 'create_in_progress', 'Creating stack');
      else output.stdout('Creating stack...\n');
      const stack = await remote.create('stacks', { data: {
        type: 'stacks', attributes: { name, 'trigger-patterns': null, 'vcs-repo': null,
          ...(workingDirectory ? { 'working-directory': workingDirectory } : {}) },
        relationships: { 'agent-pool': { data: null }, project: { data: { type: 'projects', id: projectId } } },
      } });
      if (json) event(output, 'create_success', 'Created stack', { stack_id: stack.id, stack_name: name });
      else output.stdout('Created stack ' + JSON.stringify(name) + ' (' + stack.id + ').\n');
      if (template) {
        if (json) event(output, 'create_example_stacks_configuration_in_progress', 'Creating example stack configuration');
        else output.stdout('Creating example stack configuration...\n');
        await writeStackTemplate(process.cwd(), name);
        if (json) event(output, 'create_example_stacks_configuration_success', 'Created example stack configuration');
        else output.stdout('Created example stack configuration in ' + name + '.\n');
      }
    } else if (command === 'configuration list') {
      const stack = await stackId(remote, options);
      const configurations = await remote.list('stacks/' + encodeURIComponent(stack) + '/stack-configurations', undefined, size);
      printResult(output, json, { stack_id: stack, configurations: configurations.map((item) => jsonFields(item, ['sequence_number'])) },
        table(['Configuration ID', 'Sequence Number'], configurations.map((item) => [item.id, item.attributes['sequence-number']])));
    } else if (command === 'configuration fetch' || command === 'configuration upload') {
      const stack = await stackId(remote, options);
      const current = await remote.read('stacks/' + encodeURIComponent(stack));
      const operation = command.endsWith('fetch') ? 'fetch' : 'upload';
      const message = 'Stack configuration ' + operation;
      if (json) event(output, 'stack_configuration_' + operation + '_in_progress', message + ' in progress', { stack_id: stack });
      else output.stdout(message + ' in progress...\n');
      if (operation === 'fetch') {
        if (!current.attributes['vcs-repo'] && !stackRelationship(current, 'vcs-repo')) {
          throw new Error("VCS connection is required to fetch stack configuration for stack '" + stack + "'");
        }
        await remote.action('stacks/' + encodeURIComponent(stack) + '/fetch-latest-from-vcs');
      } else {
        if (!await uploadPrerequisites(output, json)) throw new Error('failed to upload stack configuration');
        await withHcpConfigurationArchive(process.cwd(), (archive) => remote.upload(stack, archive, options.get('speculative') === true));
      }
      if (json) event(output, 'stack_configuration_' + operation + '_success', message + ' completed', { stack_id: stack });
      else output.stdout(message + ' completed for ' + stack + '.\n');
    } else if (command.startsWith('configuration ')) {
      const configuration = await configurationId(remote, options);
      if (command.endsWith('watch')) return await watch(remote, 'stack-configurations/' + encodeURIComponent(configuration), 'configuration', output);
      const item = await remote.read('stack-configurations/' + encodeURIComponent(configuration), new URLSearchParams({ include: 'ingress_attributes' }));
      const groups = await remote.list('stack-configurations/' + encodeURIComponent(configuration) + '/stack-deployment-groups', undefined, size);
      const summaries = groups.map((group) => ({ ...jsonFields(group, ['name', 'status']), elapsed: elapsed(group) }));
      printResult(output, json, { stack_id: configuration, configuration: configurationFields(item), deployment_groups: summaries },
        'Configuration ID: ' + item.id + '\nSequence Number: ' + String(item.attributes['sequence-number'] ?? '')
          + '\nStatus: ' + title(item.attributes.status) + '\n'
          + table(['Deployment Group Name', 'Deployment Group ID', 'Status', 'Time Elapsed'], groups.map((group) => [
            group.attributes.name, group.id, title(group.attributes.status), elapsed(group),
          ])));
    } else if (command === 'deployment-group list') {
      const configuration = await configurationId(remote, options);
      const item = await remote.read('stack-configurations/' + encodeURIComponent(configuration));
      const groups = await remote.list('stack-configurations/' + encodeURIComponent(configuration) + '/stack-deployment-groups', undefined, size);
      printResult(output, json, { configuration_id: configuration, configuration_sequence: item.attributes['sequence-number'] ?? 0,
        configuration_status: item.attributes.status ?? '', configuration_diagnostics_count: Number(item.attributes['diagnostics-count'] ?? 0),
        deployment_groups: groups.map((group) => jsonFields(group, groupFields)) },
      'Deployment Groups for configuration ' + configuration + ':\n'
        + table(['Name', 'ID', 'Status', 'Created At'], groups.map((group) => [
          group.attributes.name, group.id, title(group.attributes.status), humanDate(group.attributes['created-at']),
        ])));
    } else if (command.startsWith('deployment-group ') || command === 'deployment-run list') {
      if (command.endsWith('rerun') && !required(options, 'deployment-names').split(',').every((name) => name.trim())) {
        throw new Error('The -deployment-names option must contain a comma-separated list of names.');
      }
      const group = await groupId(remote, options);
      const path = 'stack-deployment-groups/' + encodeURIComponent(group);
      if (command.endsWith('watch')) return await watch(remote, path, 'group', output);
      if (command.endsWith('approve-all-plans') || command.endsWith('rerun')) {
        const rerun = command.endsWith('rerun');
        const query = rerun ? new URLSearchParams({ deployments: required(options, 'deployment-names').split(',').map((name) => name.trim()).join(',') }) : undefined;
        output.stdout(rerun ? 'Rerunning deployment group...\n' : 'Approving all plans for deployment group...\n');
        await remote.action(path + (rerun ? '/rerun' : '/approve-all-plans'), query);
        output.stdout(rerun ? 'Successfully reran deployments (' + query!.get('deployments') + ') within deployment group: ' + group + '.\n'
          : "Deployment Group: '" + group + "' approved all plans.\n");
      } else {
        const item = await remote.read(path);
        const runs = await remote.list(path + '/stack-deployment-runs', undefined, command === 'deployment-run list' ? size : 100);
        if (command === 'deployment-run list') {
          printResult(output, json, { configuration_id: stackRelationship(item, 'stack-configuration') ?? '',
            deployment_group_name: item.attributes.name ?? '', deployment_runs: runs.map((run) => jsonFields(run, dates)) },
          table(['Deployment Run ID', 'Created At', 'Updated At'], runs.map((run) => [
            run.id, humanDate(run.attributes['created-at']), humanDate(run.attributes['updated-at']),
          ])));
        } else {
          const count = (status: string): number => runs.filter((run) => run.attributes.status === status).length;
          const succeeded = count('succeeded');
          const failed = count('failed');
          printResult(output, json, { stack_id: stackRelationship(item, 'stack-configuration') ?? '',
            deployment_group: jsonFields(item, groupFields), deployment_runs: runs.map((run) => ({
              ...jsonFields(run, ['status']), elapsed: elapsed(run),
            })), summary: { total_runs: runs.length, succeeded, failed, pending: runs.length - succeeded - failed } },
          'Deployment Group: ' + String(item.attributes.name ?? '') + ' (ID: ' + group + ')\nStatus: ' + title(item.attributes.status)
            + '\n' + table(['Deployment Run ID', 'Status', 'Time Elapsed'], runs.map((run) => [
              run.id, title(run.attributes.status), elapsed(run),
            ])));
        }
      }
    } else if (command.startsWith('deployment-run ')) {
      const run = id(required(options, 'deployment-run-id'), 'sdr');
      const path = 'stack-deployment-runs/' + encodeURIComponent(run);
      if (command.endsWith('watch')) return await watch(remote, path, 'run', output);
      if (command.endsWith('cancel') || command.endsWith('approve-all-plans')) {
        const cancel = command.endsWith('cancel');
        output.stdout(cancel ? 'Cancelling deployment run...\n' : 'Approving all plans for deployment run...\n');
        await remote.action(path + (cancel ? '/cancel' : '/approve-all-plans'));
        output.stdout("Deployment Run: '" + run + (cancel ? "' cancelled.\n" : "' approved all plans.\n"));
      } else {
        const item = await remote.read(path);
        const steps = await remote.list(path + '/stack-deployment-steps', undefined, size);
        printResult(output, json, { deployment_run: jsonFields(item, runFields),
          deployment_steps: steps.map((step) => ({ ...jsonFields(step, ['status', 'operation_type']), elapsed: elapsed(step) })) },
        'Deployment Run: ' + run + '\nStatus: ' + title(item.attributes.status) + '\n'
          + table(['Deployment Step ID', 'Status', 'Operation Type', 'Time Elapsed'], steps.map((step) => [
            step.id, title(step.attributes.status), step.attributes['operation-type'], elapsed(step),
          ])));
      }
    } else if (command.startsWith('deployment-step ')) {
      const step = id(required(options, 'deployment-step-id'), 'sds');
      const path = 'stack-deployment-steps/' + encodeURIComponent(step);
      if (command.endsWith('artifacts')) {
        const artifact = required(options, 'artifact-name');
        if (!['plan-description', 'apply-description', 'plan-debug-log', 'apply-debug-log'].includes(artifact)) {
          throw new Error('Invalid deployment step artifact name ' + JSON.stringify(artifact) + '.');
        }
        const bytes = await remote.raw(path + '/artifacts', new URLSearchParams({ name: artifact }));
        if (output === standardOutput) process.stdout.write(bytes);
        else output.stdout(Buffer.from(bytes).toString('utf8'));
      } else {
        const item = await remote.read(path);
        printResult(output, json, { deployment_step: jsonFields(item, stepFields) },
          'Deployment Step: ' + step + '\nStatus: ' + title(item.attributes.status)
            + '\nOperation Type: ' + String(item.attributes['operation-type'] ?? ''));
      }
    } else if (command === 'diagnostics') {
      const target = required(options, 'id');
      const configuration = target.startsWith('stc-');
      if (!configuration && !target.startsWith('sds-')) throw new Error('The diagnostic target must be a configuration or deployment step ID.');
      id(target, configuration ? 'stc' : 'sds');
      const path = (configuration ? 'stack-configurations/' : 'stack-deployment-steps/') + encodeURIComponent(target);
      const diagnostics = await remote.list(path + '/stack-diagnostics');
      const values = diagnostics.map((diagnostic) => {
        const fields: Record<string, unknown> = {};
        for (const name of ['severity', 'summary', 'detail', 'diags', 'acknowledged', 'acknowledged-at', 'created-at']) {
          if (diagnostic.attributes[name] !== undefined && diagnostic.attributes[name] !== null) {
            fields[name.replace(/-/gu, '_')] = diagnostic.attributes[name];
          }
        }
        return fields;
      });
      printResult(output, json, { [configuration ? 'configuration_id' : 'deployment_step_id']: target, diagnostics: values },
        values.length ? values.map((value) => [value.severity, value.summary, value.detail].filter(Boolean).join(': ')).join('\n') : 'No diagnostics found.');
    }
    return 0;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (json) {
      if (command === 'configuration fetch' || command === 'configuration upload') {
        const operation = command.endsWith('fetch') ? 'fetch' : 'upload';
        event(output, 'stack_configuration_' + operation + '_failure', 'Stack configuration failed to be ' + (operation === 'fetch' ? 'fetched' : 'uploaded'),
          { '@error': detail }, true);
        output.stderr(JSON.stringify({ error: 'failed to ' + operation + ' stack configuration' }) + '\n');
      } else {
        printDiagnostic({ severity: 'error', summary: 'Stacks command failed', detail }, true, output);
        output.stderr(JSON.stringify({ error: detail }) + '\n');
      }
    } else output.stderr('Error: ' + detail + '\n');
    return 1;
  }
}

async function watch(remote: StackRemote, path: string, kind: 'configuration' | 'group' | 'run', output: StackLockOutput): Promise<number> {
  let previous = '';
  const terminal = new Set(['completed', 'succeeded', 'failed', 'errored', 'canceled', 'cancelled', 'abandoned',
    'pending-operator', 'pending-structural-approval', 'pre-deploying-pending-operator', 'deploying-pending-operator']);
  const finishedStatus = (status: unknown): boolean => terminal.has(String(status).replace(/_/gu, '-'));
  const childPath = kind === 'configuration' ? '/stack-deployment-groups'
    : kind === 'group' ? '/stack-deployment-runs' : '/stack-deployment-steps';
  const label = kind === 'configuration' ? 'Deployment groups' : kind === 'group' ? 'Deployment runs' : 'Deployment steps';
  for (;;) {
    const item = await remote.read(path);
    const status = item.attributes.status;
    if (typeof status !== 'string') throw new Error('HCP Terraform returned a Stack resource without a status.');
    const children = await remote.list(path + childPath);
    const states = children.map((child) => [child.id, child.attributes.name, child.attributes.status]);
    const current = JSON.stringify([status, states]);
    if (current !== previous) {
      output.stdout(item.id + ' ' + title(status) + '\n' + label + ':\n'
        + children.map((child) => '  ' + child.id + (child.attributes.name ? ' ' + child.attributes.name : '')
          + ' ' + title(child.attributes.status)).join('\n') + '\n');
      previous = current;
    }
    const finished = finishedStatus(status);
    if (finished && (kind !== 'configuration' || status !== 'completed'
      || children.every((child) => finishedStatus(child.attributes.status)))) return 0;
    await delay(3_000);
  }
}
