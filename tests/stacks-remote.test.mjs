import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';
import { stacksRemoteCommand } from '../dist/commands/stacks-remote.js';
import { StackRemote } from '../dist/stacks/remote.js';
import { credentialsFilePath } from '../dist/providers/cli-config.js';

const date = '2026-01-01T00:00:00Z';
const relation = (type, id) => ({ data: { type, id } });
const resource = (type, id, attributes, relationships = {}) => ({ type, id, attributes, relationships });
const project = resource('projects', 'prj-123', { name: 'Default Project' });
const stack = resource('stacks', 'st-123', { name: 'demo', 'created-at': date, 'updated-at': date,
  'vcs-repo': { identifier: 'org/repo' } }, {
  project: relation('projects', project.id), 'latest-stack-configuration': relation('stack-configurations', 'stc-123'),
});
const configuration = resource('stack-configurations', 'stc-123', {
  status: 'completed', 'sequence-number': 1, 'created-at': date, 'updated-at': date,
});
const group = resource('stack-deployment-groups', 'sdg-123', {
  name: 'main', status: 'succeeded', 'created-at': date, 'updated-at': date,
}, { 'stack-configuration': relation('stack-configurations', configuration.id) });
const run = resource('stack-deployment-runs', 'sdr-123', {
  status: 'succeeded', 'created-at': date, 'updated-at': date,
}, { 'stack-deployment-group': relation('stack-deployment-groups', group.id) });
const step = resource('stack-deployment-steps', 'sds-123', {
  status: 'completed', 'operation-type': 'plan', 'created-at': date, 'updated-at': date,
}, { 'stack-deployment-run': relation('stack-deployment-runs', run.id) });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'terraform-stacks-remote-'));
  const cwd = process.cwd();
  const env = { ...process.env };
  const fetch = globalThis.fetch;
  const requests = [];
  process.env.TF_STACKS_HOSTNAME = 'stack.example.test';
  process.env.TF_STACKS_TOKEN = 'local-test-token';
  process.env.TF_CLI_CONFIG_FILE = join(root, 'cli.hcl');
  writeFileSync(process.env.TF_CLI_CONFIG_FILE, '');
  globalThis.fetch = async (target, options = {}) => {
    const url = new URL(target);
    const method = options.method ?? 'GET';
    requests.push({ url, method, options });
    if (url.pathname === '/.well-known/terraform.json') {
      return Response.json({ 'tfe.v2': 'https://stack.example.test/api/v2/' });
    }
    if (url.hostname === 'uploads.example.test') {
      assert.equal(method, 'PUT');
      assert.equal(options.headers?.authorization, undefined);
      const archive = gunzipSync(Buffer.from(await options.body.arrayBuffer()));
      assert.ok(archive.includes(Buffer.from('main.tfcomponent.hcl')));
      assert.ok(!archive.includes(Buffer.from('private-provider')));
      return new Response(null, { status: 200 });
    }
    if (url.hostname === 'downloads.example.test') {
      assert.equal(options.headers?.authorization, undefined);
      return new Response('artifact contents');
    }
    assert.equal(url.hostname, 'stack.example.test');
    assert.equal(options.headers.authorization, 'Bearer local-test-token');
    const path = url.pathname.replace('/api/v2/', '');
    let data;
    if (path === 'organizations/example/projects') data = [project];
    else if (path === 'organizations/example/stacks') {
      data = [stack];
      if (url.searchParams.get('page[number]') === '1') {
        return Response.json({ data, meta: { pagination: { 'next-page': 2 } } });
      }
      return Response.json({ data: [], meta: { pagination: { 'next-page': null } } });
    } else if (path === 'stacks' && method === 'POST') data = stack;
    else if (path === 'stacks/st-123') data = stack;
    else if (path === 'stacks/st-123/fetch-latest-from-vcs') return new Response(null, { status: 204 });
    else if (path === 'stacks/st-123/stack-configurations') data = method === 'POST' ? configuration : [configuration];
    else if (path === 'stack-configurations/stc-123/upload-url') data = { 'source-upload-url': 'https://uploads.example.test/config' };
    else if (path === 'stack-configurations/stc-123') data = configuration;
    else if (path === 'stack-configurations/stc-123/stack-deployment-groups') data = [group];
    else if (path === 'stack-configurations/stc-123/stack-deployment-groups/main') data = group;
    else if (path === 'stack-deployment-groups/sdg-123') data = group;
    else if (path === 'stack-deployment-groups/sdg-123/stack-deployment-runs') data = [run];
    else if (path === 'stack-deployment-runs/sdr-123') data = run;
    else if (path === 'stack-deployment-runs/sdr-123/stack-deployment-steps') data = [step];
    else if (path === 'stack-deployment-steps/sds-123') data = step;
    else if (path.endsWith('/stack-diagnostics')) data = [];
    else if (path.endsWith('/artifacts')) return new Response(null, {
      status: 302, headers: { location: 'https://downloads.example.test/artifact' },
    });
    else if (method === 'POST') return new Response(null, { status: 204 });
    else throw new Error('Unexpected request ' + method + ' ' + path);
    return Response.json({ data, meta: { pagination: { 'next-page': null } } });
  };
  t.after(() => {
    process.chdir(cwd);
    globalThis.fetch = fetch;
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, requests };
}

async function command(...args) {
  let stdout = '';
  let stderr = '';
  const code = await stacksRemoteCommand(args, { stdout: (value) => { stdout += value; }, stderr: (value) => { stderr += value; } });
  return { code, stdout, stderr };
}

function json(result) {
  assert.equal(result.code, 0, result.stderr + result.stdout);
  return JSON.parse(result.stdout);
}

const names = ['-organization-name=example', '-project-name=Default Project', '-stack-name=demo'];

test('lists and resolves Stacks with pagination and native JSON fields', async (t) => {
  const { requests } = fixture(t);
  const listed = json(await command('list', ...names.slice(0, 2), '-json'));
  assert.deepEqual(listed, { organization_name: 'example', project_id: 'prj-123',
    stacks: [{ id: 'st-123', name: 'demo', created_at: date, updated_at: date }], format_version: '1.0' });
  const result = json(await command('configuration', 'show', ...names, '-json'));
  assert.equal(result.stack_id, 'stc-123');
  assert.equal(result.configuration.sequence_number, 1);
  assert.deepEqual(result.deployment_groups, [{ id: 'sdg-123', name: 'main', status: 'succeeded', elapsed: '[0s]' }]);
  assert.ok(requests.some(({ url }) => url.searchParams.get('page[number]') === '2'));
  assert.ok(requests.some(({ url }) => url.searchParams.get('search[name]') === 'demo'));
  const groups = json(await command('deployment-group', 'list', '-configuration-id=stc-123', '-json'));
  assert.equal(groups.configuration_id, 'stc-123');
  assert.equal(groups.deployment_groups[0].id, 'sdg-123');
  const detail = json(await command('deployment-group', 'show', ...names, '-deployment-group-name=main', '-json'));
  assert.deepEqual(detail.summary, { total_runs: 1, succeeded: 1, failed: 0, pending: 0 });
  const runs = json(await command('deployment-run', 'list', '-deployment-group-id=sdg-123', '-json'));
  assert.equal(runs.configuration_id, 'stc-123');
  assert.equal(runs.deployment_runs[0].id, 'sdr-123');
  const runDetail = json(await command('deployment-run', 'show', '-deployment-run-id=sdr-123', '-json'));
  assert.equal(runDetail.deployment_steps[0].operation_type, 'plan');
  assert.equal(json(await command('deployment-step', 'show', '-deployment-step-id=sds-123', '-json')).deployment_step.id, 'sds-123');
  assert.deepEqual(json(await command('diagnostics', '-id=sds-123', '-json')).diagnostics, []);
});

test('creates templates, uploads archives, and sends requested actions', async (t) => {
  const { root, requests } = fixture(t);
  process.chdir(root);
  const created = await command('create', ...names, '-with-template', '-working-directory=demo', '-json');
  assert.equal(created.code, 0, created.stderr);
  assert.deepEqual(created.stdout.trim().split('\n').map((line) => JSON.parse(line).type), [
    'create_in_progress', 'create_success', 'create_example_stacks_configuration_in_progress', 'create_example_stacks_configuration_success',
  ]);
  assert.match(readFileSync(join(root, 'demo/components.tfcomponent.hcl'), 'utf8'), /component "example"/);
  assert.ok(existsSync(join(root, 'demo/example/main.tf')));
  const createRequest = requests.find(({ url, method }) => url.pathname === '/api/v2/stacks' && method === 'POST');
  assert.equal(JSON.parse(createRequest.options.body).data.relationships.project.data.id, 'prj-123');
  const duplicate = await command('create', ...names, '-with-template');
  assert.equal(duplicate.code, 1);
  writeFileSync(join(root, '.terraform-version'), '1.17.3\n');
  writeFileSync(join(root, 'main.tfcomponent.hcl'), '');
  mkdirSync(join(root, '.terraform/modules'), { recursive: true });
  writeFileSync(join(root, '.terraform/modules/terraform-sources.json'), '{"terraform_source_bundle":1}');
  writeFileSync(join(root, '.terraform/private-provider'), 'excluded');
  assert.equal((await command('configuration', 'upload', '-stack-id=st-123', '-speculative', '-json')).code, 0);
  const upload = requests.find(({ url, method }) => url.pathname.endsWith('/stack-configurations') && method === 'POST');
  assert.equal(JSON.parse(upload.options.body).data.attributes.speculative, true);
  assert.ok(requests.some(({ url, method }) => url.hostname === 'uploads.example.test' && method === 'PUT'));
  assert.equal((await command('configuration', 'fetch', '-stack-id=st-123', '-json')).code, 0);
  for (const args of [
    ['deployment-group', 'approve-all-plans', '-deployment-group-id=sdg-123'],
    ['deployment-group', 'rerun', '-deployment-group-id=sdg-123', '-deployment-names=one,two'],
    ['deployment-run', 'approve-all-plans', '-deployment-run-id=sdr-123'],
    ['deployment-run', 'cancel', '-deployment-run-id=sdr-123'],
    ['deployment-run', 'watch', '-deployment-run-id=sdr-123'],
  ]) assert.equal((await command(...args)).code, 0);
  assert.ok(requests.some(({ url, method }) => method === 'POST' && url.searchParams.get('deployments') === 'one,two'));
  assert.equal((await command('deployment-step', 'artifacts', '-deployment-step-id=sds-123', '-artifact-name=plan-description')).stdout, 'artifact contents');
});

test('rejects invalid targets and repeated pagination', async (t) => {
  fixture(t);
  assert.equal((await command('configuration', 'show', '-configuration-id=../bad')).code, 1);
  assert.equal((await command('deployment-step', 'artifacts', '-deployment-step-id=sds-123', '-artifact-name=other')).code, 1);
  assert.equal((await command('deployment-group', 'rerun', '-deployment-group-id=sdg-123')).code, 1);
  assert.equal((await command('diagnostics', '-id=bad')).code, 1);
  const remote = new StackRemote('stack.example.test', 'local-test-token');
  const fetch = globalThis.fetch;
  globalThis.fetch = async (target, options) => {
    if (new URL(target).pathname === '/api/v2/stacks') {
      return Response.json({ data: [], meta: { pagination: { 'next-page': 1 } } });
    }
    return fetch(target, options);
  };
  await assert.rejects(remote.list('stacks'), /invalid pagination/);
});

test('stops watching when approval is required', async (t) => {
  fixture(t);
  const fetch = globalThis.fetch;
  for (const [args, path, item, status] of [
    [['configuration', 'watch', '-configuration-id=stc-123'], '/api/v2/stack-configurations/stc-123', configuration, 'pending_structural_approval'],
    [['deployment-run', 'watch', '-deployment-run-id=sdr-123'], '/api/v2/stack-deployment-runs/sdr-123', run, 'pre_deploying_pending_operator'],
  ]) {
    let reads = 0;
    globalThis.fetch = async (target, options) => {
      if (new URL(target).pathname === path) {
        if (++reads > 1) throw new Error('The status should have stopped the watch.');
        return Response.json({ data: { ...item, attributes: { ...item.attributes, status } } });
      }
      return fetch(target, options);
    };
    const result = await command(...args);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(reads, 1);
  }
  globalThis.fetch = fetch;
});

test('selects the credentials host when no Stack hostname is configured', async (t) => {
  const { root } = fixture(t);
  delete process.env.TF_STACKS_HOSTNAME;
  delete process.env.TF_CLOUD_HOSTNAME;
  process.env.HOME = root;
  process.env.APPDATA = root;
  const filename = credentialsFilePath();
  mkdirSync(dirname(filename), { recursive: true });
  writeFileSync(filename, JSON.stringify({ credentials: { 'stack.example.test': { token: 'local-test-token' } } }));
  const remote = await StackRemote.forEnvironment();
  assert.equal((await remote.read('stacks/st-123')).id, 'st-123');
  writeFileSync(filename, JSON.stringify({ credentials: {
    'stack.example.test': { token: 'local-test-token' }, 'other.example.test': { token: 'another-token' },
  } }));
  await assert.rejects(StackRemote.forEnvironment(), /Multiple hostnames/);
});
