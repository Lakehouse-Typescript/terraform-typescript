import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { list } from 'tar';
import { hcpConfigurationRoot, withHcpConfigurationArchive } from '../dist/operations/hcp-configuration.js';
import { parseHcpPlanBookmark, renderHcpPlan } from '../dist/operations/hcp-remote.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fixtureModule = fileURLToPath(new URL('./fixtures/hcp-api.mjs', import.meta.url));
const configuration = `
terraform {
  cloud {
    hostname = "example.test"
    organization = "org"
    workspaces { name = "production" }
  }
}
variable "message" { type = string }
variable "replicas" { type = number }
resource "terraform_data" "example" { input = var.message }
output "message" { value = terraform_data.example.output }
`;

function fixture(t, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-hcp-remote-'));
  const dataPath = join(directory, 'api.json');
  const config = join(directory, 'cli.tfrc');
  writeFileSync(dataPath, JSON.stringify({
    workspaces: {}, events: [], defaultExecutionMode: 'remote', ...overrides,
  }));
  writeFileSync(config, '');
  writeFileSync(join(directory, 'main.tf'), configuration);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const read = () => JSON.parse(readFileSync(dataPath, 'utf8'));
  const save = (data) => writeFileSync(dataPath, JSON.stringify(data));
  const run = (args, status = 0, extra = {}) => {
    const result = spawnSync(process.execPath, ['--import', fixtureModule, cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, TF_CLI_CONFIG_FILE: config, TF_TOKEN_example_test: 'fixture-token',
        TERRAFORM_HCP_FIXTURE: dataPath, TF_IN_AUTOMATION: '1', ...extra },
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result;
  };
  return { directory, read, save, run };
}

test('archives the configuration root with ignore rules and safe links', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'terraform-hcp-archive-'));
  const outside = await mkdtemp(join(tmpdir(), 'terraform-hcp-outside-'));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); });
  const files = {
    'main.tf': 'resource "terraform_data" "example" {}',
    '.terraformignore': 'secret*\n!secret-allowed\n*.tmp\nignored/\n!ignored/keep.tf\nfolder/private.tf\n',
    'secret.txt': 'private', 'secret-allowed': 'allowed', 'notes.tmp': 'ignored',
    '.git/config': 'ignored', '.terraform/providers/provider': 'ignored',
    '.terraform/modules/example/main.tf': 'module', '.terraform/terraform.tfstate': 'ignored',
    'nested/file.tf': 'nested', '@literal.tf': 'literal',
    'nested/.terraform/providers/provider': 'ignored', 'nested/.terraform/modules/example/main.tf': 'module',
    'ignored/keep.tf': 'allowed', 'ignored/drop.tf': 'ignored', 'nested/folder/private.tf': 'ignored',
  };
  for (const [name, value] of Object.entries(files)) {
    await mkdir(dirname(join(directory, name)), { recursive: true });
    await writeFile(join(directory, name), value);
  }
  await symlink('main.tf', join(directory, 'main-link.tf'));
  const archiveFile = join(outside, 'configuration.tar.gz');
  await withHcpConfigurationArchive(directory, async (archive) => {
    await writeFile(archiveFile, Buffer.from(await archive.arrayBuffer()));
  });
  const entries = new Map();
  await list({ file: archiveFile, onReadEntry: (entry) => entries.set(entry.path.replace(/^\.\//u, ''), entry.linkpath) });
  for (const name of ['main.tf', 'secret-allowed', '.terraform/modules/example/main.tf', 'nested/file.tf', '@literal.tf',
    'main-link.tf', 'nested/.terraform/modules/example/main.tf', 'ignored/keep.tf']) {
    assert.ok(entries.has(name), name + ' missing from ' + [...entries.keys()].join(', '));
  }
  for (const name of ['secret.txt', 'notes.tmp', '.git/config', '.terraform/providers/provider', '.terraform/terraform.tfstate',
    'nested/.terraform/providers/provider', 'ignored/drop.tf', 'nested/folder/private.tf']) {
    assert.equal(entries.has(name), false, name + ' should be excluded');
  }
  assert.equal(entries.get('main-link.tf'), 'main.tf');
  await writeFile(join(outside, 'external.tf'), 'external');
  await symlink(join(outside, 'external.tf'), join(directory, 'external-link'));
  await assert.rejects(withHcpConfigurationArchive(directory, async () => {}), /absolute symbolic link/);
  await rm(join(directory, 'external-link'));
  await symlink(relative(directory, join(outside, 'external.tf')), join(directory, 'external-link'));
  await assert.rejects(withHcpConfigurationArchive(directory, async () => {}), /outside the configuration directory/);
});

test('maps the workspace working directory to the upload root', () => {
  assert.equal(hcpConfigurationRoot('/repo/env/prod', 'env/prod'), '/repo');
  assert.equal(hcpConfigurationRoot('/repo', ''), '/repo');
  assert.throws(() => hcpConfigurationRoot('/repo/env', 'other'), /does not match/);
  for (const path of ['../env', '/env', 'C:\\env']) {
    assert.throws(() => hcpConfigurationRoot('/repo/env', path), /relative path/);
  }
});

test('runs speculative plans, saves bookmarks, shows and applies the saved plan', (t) => {
  const { directory, read, run } = fixture(t);
  run(['init']);
  assert.match(run(['plan', '-var=unknown=value'], 1).stderr, /undeclared variable/);
  assert.match(run(['plan', '-var=replicas=not-a-number'], 1).stderr, /Invalid value for variable/);
  const plan = run(['plan', '-detailed-exitcode', '-var=message=hello', '-var=replicas=9007199254740993'], 2);
  assert.match(plan.stdout, /Running HCP Terraform plan/);
  assert.match(plan.stdout, /terraform_data.example/);
  let data = read();
  let request = data.events.find((event) => event.method === 'POST' && event.path === '/api/v2/runs').body.data;
  assert.equal(request.attributes['plan-only'], true);
  assert.equal(request.attributes['save-plan'], false);
  assert.deepEqual(request.attributes.variables, [
    { key: 'message', value: '"hello"' }, { key: 'replicas', value: '9007199254740993' },
  ]);
  const upload = data.events.find((event) => event.path.startsWith('/configuration/'));
  assert.equal(upload.authorized, false);
  assert.ok(data.configurationVersions['cv-1'].size > 0);
  const saved = run(['plan', '-out=plan', '-var=message=hello']);
  assert.match(saved.stdout, /Saved the plan/);
  const bookmark = JSON.parse(readFileSync(join(directory, 'plan'), 'utf8'));
  assert.deepEqual(bookmark, { remote_plan_format: 1, run_id: 'run-2', hostname: 'example.test' });
  data = read();
  assert.equal(data.runs['run-2'].attributes['save-plan'], true);
  assert.equal(data.configurationVersions['cv-2'].status, 'uploaded');
  assert.match(run(['apply', '-var=message=changed', 'plan'], 1).stderr, /cannot be changed/);
  assert.match(run(['apply', '-lock=false', 'plan'], 1).stderr, /workspace locking and parallelism/);
  assert.match(run(['apply', '-parallelism=2', 'plan'], 1).stderr, /workspace locking and parallelism/);
  assert.match(run(['apply', '-refresh-only', 'plan'], 1).stderr, /different planning mode/);
  assert.match(run(['apply', '-destroy', 'plan'], 1).stderr, /different planning mode/);
  assert.equal(JSON.parse(run(['show', '-json', 'plan']).stdout).format_version, '1.2');
  assert.match(run(['show', 'plan']).stdout, /terraform_data.example/);
  assert.match(run(['apply', 'plan']).stdout, /Apply complete/);
  assert.equal(read().runs['run-2'].status, 'applied');
});

test('handles no-change and non-confirmable remote applies', (t) => {
  const noChanges = fixture(t, { remoteNoChanges: true });
  noChanges.run(['init']);
  assert.match(noChanges.run(['apply', '-auto-approve']).stdout, /No changes were made/);

  const nonConfirmable = fixture(t, { remoteStatus: 'planned_and_finished' });
  nonConfirmable.run(['init']);
  assert.match(nonConfirmable.run(['apply', '-auto-approve'], 1).stderr, /not ready for approval/);
  nonConfirmable.run(['plan', '-out=plan']);
  assert.match(nonConfirmable.run(['apply', 'plan'], 1).stderr, /no longer available for approval/);
});

test('handles remote runs that do not return a plan relationship', (t) => {
  const { run } = fixture(t, { omitRunPlan: true });
  run(['init']);
  assert.match(run(['apply', '-auto-approve'], 1).stderr, /did not return a plan for approval/);
  assert.match(run(['plan', '-generate-config-out=generated.tf'], 1).stderr, /did not return generated configuration/);
  assert.match(run(['plan']).stdout, /Running HCP Terraform plan/);
});

test('forwards run modes, targets, replacements, variables and JSON output', (t) => {
  const { directory, read, run } = fixture(t);
  writeFileSync(join(directory, 'terraform.tfvars'), 'message = "automatic"\n');
  writeFileSync(join(directory, 'extra.tfvars'), 'replicas = 3\n');
  run(['init']);
  const output = run(['plan', '-json', '-refresh=false', '-target=terraform_data.example',
    '-replace=terraform_data.example', '-var-file=extra.tfvars'], 0, { TF_VAR_message: 'environment' });
  const messages = output.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(messages[0].type, 'version');
  assert.ok(messages.some((message) => message.type === 'change_summary'));
  const data = read();
  const attributes = data.runs['run-1'].attributes;
  assert.equal(attributes.refresh, false);
  assert.deepEqual(attributes['target-addrs'], ['terraform_data.example']);
  assert.deepEqual(attributes['replace-addrs'], ['terraform_data.example']);
  assert.deepEqual(attributes.variables, [{ key: 'replicas', value: '3' }]);
  assert.match(run(['destroy', '-auto-approve']).stdout, /Apply complete/);
  assert.equal(read().runs['run-2'].attributes['is-destroy'], true);
  run(['refresh']);
  assert.equal(read().runs['run-3'].attributes['refresh-only'], true);
  run(['apply', '-auto-approve', '-json']);
  assert.equal(read().runs['run-4'].status, 'applied');
});

test('discards an unapproved run and protects saved plans and VCS workspaces', (t) => {
  const { directory, read, save, run } = fixture(t);
  run(['init']);
  assert.match(run(['apply', '-input=false'], 1).stderr, /cancelled/);
  assert.equal(read().runs['run-1'].status, 'discarded');
  run(['plan', '-out=plan']);
  const bookmark = JSON.parse(readFileSync(join(directory, 'plan'), 'utf8'));
  writeFileSync(join(directory, 'bad-host'), JSON.stringify({ ...bookmark, hostname: 'other.test' }));
  assert.match(run(['apply', 'bad-host'], 1).stderr, /different hostname/);
  writeFileSync(join(directory, 'bad-id'), JSON.stringify({ ...bookmark, run_id: '../run-2' }));
  assert.match(run(['show', 'bad-id'], 1).stderr, /run ID is invalid/);
  const data = read();
  data.runs['run-2'].workspace = 'ws-other';
  save(data);
  assert.match(run(['apply', 'plan'], 1).stderr, /different workspace/);
  data.workspaces.production.vcsRepo = { identifier: 'org/repo' };
  save(data);
  assert.match(run(['apply', '-auto-approve'], 1).stderr, /VCS workflow/);
  run(['plan']);
  assert.match(run(['plan', '-out=other'], 1).stderr, /VCS workflow/);
});

test('checks permissions and requires a readable plan before approval', (t) => {
  const { read, save, run } = fixture(t);
  run(['init']);
  const data = read();
  data.workspaces.production.canPlan = false;
  save(data);
  assert.match(run(['plan'], 1).stderr, /plan permission/);
  data.workspaces.production.canPlan = true;
  data.workspaces.production.canApply = false;
  save(data);
  assert.match(run(['apply', '-auto-approve'], 1).stderr, /apply permission/);
  data.workspaces.production.canApply = true;
  data.failPlanDownload = true;
  save(data);
  assert.match(run(['apply', '-auto-approve'], 1).stderr, /plan download failed/);
  assert.equal(read().runs['run-1'].status, 'policy_checked');
  assert.match(run(['plan', '-lock=false'], 1).stderr, /workspace locking/);
  assert.match(run(['plan', '-parallelism=2'], 1).stderr, /parallelism setting/);
});

test('reports missing upload URLs and configuration processing failures', (t) => {
  const missingUrl = fixture(t, { omitConfigurationUploadUrl: true });
  missingUrl.run(['init']);
  assert.match(missingUrl.run(['plan'], 1).stderr, /did not provide a configuration upload URL/);

  const failedProcessing = fixture(t, { failConfigurationProcessing: true });
  failedProcessing.run(['init']);
  assert.match(failedProcessing.run(['plan'], 1).stderr, /could not process the configuration/);
});

test('keeps numeric precision and hides sensitive plan values', () => {
  const source = '{"resource_changes":[{"address":"example.item","type":"example","name":"item","mode":"managed",'
    + '"change":{"actions":["create"],"before":null,"after":{"number":9007199254740993,"secret":"do-not-display"},'
    + '"before_sensitive":{},"after_sensitive":{"secret":true},"after_unknown":{}}}],"output_changes":{}}';
  const result = renderHcpPlan(source, { location: { workspace: 'production' } }, false);
  assert.match(result, /9007199254740993/);
  assert.match(result, /sensitive value/);
  assert.doesNotMatch(result, /do-not-display/);
  assert.equal(parseHcpPlanBookmark('{"hello":"world"}'), undefined);
  assert.throws(() => parseHcpPlanBookmark('{"remote_plan_format":2,"run_id":"run-1","hostname":"example.test"}'), /invalid/);
});

test('renders moves, imports, drift, actions and output changes', () => {
  const source = JSON.stringify({
    resource_changes: [
      { address: 'terraform_data.new', previous_address: 'terraform_data.old', mode: 'managed',
        type: 'terraform_data', name: 'new', change: { actions: ['no-op'] } },
      { address: 'terraform_data.imported', mode: 'managed', type: 'terraform_data', name: 'imported',
        change: { actions: ['no-op'], importing: { id: 'existing' } } },
    ],
    resource_drift: [{ address: 'terraform_data.drift', mode: 'managed', type: 'terraform_data', name: 'drift',
      change: { actions: ['update'], before: { input: 'before' }, after: { input: 'after' },
        before_sensitive: {}, after_sensitive: {} } }],
    action_invocations: [{ address: 'action.example.deploy', invoke_action_trigger: {} }],
    output_changes: { result: { actions: ['create'], after: 'secret', after_sensitive: true } },
  });
  const context = { location: { workspace: 'production' } };
  const human = renderHcpPlan(source, context, false);
  assert.match(human, /changed outside of Terraform/);
  assert.match(human, /terraform_data.old has moved to terraform_data.new/);
  assert.match(human, /terraform_data.imported will be imported/);
  assert.match(human, /action.example.deploy will be invoked/);
  assert.match(human, /sensitive value/);
  assert.doesNotMatch(human, /"secret"/);
  const messages = renderHcpPlan(source, context, true).trim().split('\n').map(JSON.parse);
  assert.ok(messages.some((item) => item.type === 'resource_drift'));
  assert.ok(messages.some((item) => item.type === 'planned_action_invocation'));
  assert.equal(messages.find((item) => item.type === 'change_summary').changes.action_invocation, 1);
  assert.deepEqual(messages.find((item) => item.type === 'outputs').outputs.result, { action: 'create', sensitive: true });
  assert.throws(() => renderHcpPlan('{"resource_changes":[]}', context, false, 'normal', true), /could not be displayed/);
});

test('validates HCP bookmarks and renders the supported resource change shapes', () => {
  assert.equal(parseHcpPlanBookmark('{'), undefined);
  assert.throws(() => parseHcpPlanBookmark('{"remote_plan_format":1,"run_id":"invalid","hostname":"example.test"}'), /run ID is invalid/u);
  assert.throws(() => parseHcpPlanBookmark('{"remote_plan_format":1,"run_id":"run-1"}'), /bookmark is invalid/u);

  const context = { location: { workspace: 'production' } };
  assert.throws(() => renderHcpPlan('[]', context, false), /invalid plan/u);
  assert.doesNotThrow(() => renderHcpPlan('{}', context, false));
  const source = JSON.stringify({
    resource_changes: [
      { address: 'example.read', change: { actions: ['read'] } },
      { address: 'example.noop', change: { actions: ['no-op'] } },
      { address: 'example.imported', previous_address: 'example.old', deposed: 'deposed-1',
        change: { actions: ['no-op'], importing: { id: 'existing' }, generated_config: 'resource "example" "imported" {}' } },
      { address: 'example.reverse', change: { actions: ['delete', 'create'] } },
      { address: 'example.create', change: { actions: ['create'] } },
      { address: 'example.update', change: { actions: ['update'] } },
      { address: 'example.delete', change: { actions: ['delete'] } },
      { address: 'example.forget', change: { actions: ['forget'] } },
    ],
    resource_drift: [
      { address: 'example.new_drift', change: { actions: ['create'] } },
      { address: 'example.gone_drift', change: { actions: ['delete'] } },
    ],
    action_invocations: [
      { address: 'action.example.deploy', lifecycle_action_trigger: {
        triggering_resource_address: 'terraform_data.item', action_trigger_event: 'after_create',
        action_trigger_block_index: 0, actions_list_index: 1, on_failure: 'continue',
      } },
      { address: 'action.example.cleanup', lifecycle_action_trigger: null },
    ],
    output_changes: {
      created: { actions: ['create'], after_sensitive: true },
      updated: { actions: ['update'], before_sensitive: true },
      deleted: { actions: ['delete'] },
      unchanged: { actions: ['no-op'] },
      malformed: 'ignored',
    },
  });

  assert.doesNotThrow(() => renderHcpPlan(source, context, false, 'refresh-only'));
  const messages = renderHcpPlan(source, context, true, 'refresh-only').trim().split('\n').map(JSON.parse);
  assert.ok(messages.some((item) => item.type === 'resource_drift' && item.change.action === 'create'));
  assert.ok(messages.some((item) => item.type === 'resource_drift' && item.change.action === 'delete'));
  assert.ok(messages.some((item) => item.type === 'planned_action_invocation'));
  const summary = messages.find((item) => item.type === 'change_summary');
  assert.equal(summary.changes.action_invocation, 2);
  assert.deepEqual(messages.find((item) => item.type === 'outputs').outputs, {
    created: { action: 'create', sensitive: true },
    updated: { action: 'update', sensitive: true },
    deleted: { action: 'delete', sensitive: false },
  });
  assert.throws(() => renderHcpPlan('{"resource_changes":[{"address":"bad","change":{"actions":["move"]}}]}', context, true),
    /unsupported resource change/u);
  assert.throws(() => renderHcpPlan('{"resource_changes":[{}]}', context, false), /invalid resource change/u);
  assert.throws(() => renderHcpPlan('{"action_invocations":[{}]}', context, false), /invalid action invocation/u);
});

test('requests configuration generation and saves it when planning reports an error', (t) => {
  const { directory, read, save, run } = fixture(t);
  run(['init']);
  const data = read();
  data.remoteStatus = 'errored';
  data.remotePlan = { resource_changes: [{ address: 'example_item.existing', mode: 'managed', type: 'example_item',
    name: 'existing', change: { actions: ['no-op'], importing: { id: 'existing' },
      generated_config: 'resource "example_item" "existing" {}\n' } }], output_changes: {} };
  save(data);
  assert.match(run(['plan', '-generate-config-out=generated.tf'], 1).stderr, /errored/);
  assert.equal(readFileSync(join(directory, 'generated.tf'), 'utf8'), 'resource "example_item" "existing" {}\n');
  const request = read().events.find((event) => event.method === 'POST' && event.path === '/api/v2/runs');
  assert.equal(request.body.data.attributes['allow-config-generation'], true);
});

test('forwards action invocations and checks saved-plan permissions again', (t) => {
  const { directory, read, save, run } = fixture(t);
  run(['init']);
  run(['plan', '-invoke=action.example.deploy', '-out=plan']);
  assert.deepEqual(read().runs['run-1'].attributes['invoke-action-addrs'], ['action.example.deploy']);
  const data = read();
  data.workspaces.production.vcsRepo = { identifier: 'org/repo' };
  save(data);
  assert.match(run(['apply', 'plan'], 1).stderr, /VCS workflow/);
  data.workspaces.production.vcsRepo = null;
  data.workspaces.production.canApply = false;
  save(data);
  assert.match(run(['apply', 'plan'], 1).stderr, /apply permission/);
  assert.equal(read().runs['run-1'].status, 'planned_and_saved');
  const bookmark = JSON.parse(readFileSync(join(directory, 'plan'), 'utf8'));
  writeFileSync(join(directory, 'spaced-plan'), '  \n' + JSON.stringify(bookmark));
  assert.match(run(['show', 'spaced-plan']).stdout, /terraform_data.example/);
});
