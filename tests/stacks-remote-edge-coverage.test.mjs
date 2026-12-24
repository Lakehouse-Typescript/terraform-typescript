import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stacksRemoteCommand } from '../dist/commands/stacks-remote.js';
import { StackRemote } from '../dist/stacks/remote.js';

const relation = (type, id) => ({ data: { type, id } });
const item = (id, attributes = {}, relationships = {}) => ({ id, attributes, relationships });

function capture() {
  const result = { stdout: '', stderr: '' };
  return {
    result,
    output: {
      stdout(value) { result.stdout += value; },
      stderr(value) { result.stderr += value; },
    },
  };
}

function call(args, remote, output = capture().output) {
  return stacksRemoteCommand(args, output, () => remote);
}

test('remote Stacks commands cover configuration lookup, listing, creation, and fallback failures', async () => {
  const stack = item('st-123', { name: 'demo' });
  const configuration = item('stc-456');
  const remote = {
    async stack() { return stack; },
    async read(path) { return path === 'stacks/st-123' ? stack : configuration; },
    async list(path) {
      if (path.endsWith('/stack-configurations')) return [configuration];
      return [];
    },
  };
  const names = ['-organization-name=org', '-project-name=project', '-stack-name=demo'];
  const fallback = capture();
  assert.equal(await call(['configuration', 'show', ...names], remote, fallback.output), 0);
  assert.match(fallback.result.stdout, /stc-456/);

  const listed = capture();
  assert.equal(await call(['configuration', 'list', '-stack-id=st-123'], remote, listed.output), 0);
  assert.match(listed.result.stdout, /stc-456/);

  const empty = capture();
  assert.equal(await call(['configuration', 'show', ...names], {
    ...remote,
    async list() { return []; },
  }, empty.output), 1);
  assert.match(empty.result.stderr, /has no latest configuration/);

  const created = capture();
  const createRemote = { async project() { return { id: 'prj-1' }; }, async create() { return stack; } };
  assert.equal(await call(['create', ...names], createRemote, created.output), 0);
  assert.match(created.result.stdout, /Created stack/);
});

test('remote Stacks commands report fetch, upload, parsing, and target errors in each output format', async (t) => {
  const originalDirectory = process.cwd();
  const root = mkdtempSync(join(tmpdir(), 'terraform-stacks-remote-edge-'));
  t.after(() => {
    process.chdir(originalDirectory);
    rmSync(root, { recursive: true, force: true });
  });
  process.chdir(root);

  const noVcs = { async read() { return item('st-123'); } };
  const textFetch = capture();
  assert.equal(await call(['configuration', 'fetch', '-stack-id=st-123'], noVcs, textFetch.output), 1);
  assert.match(textFetch.result.stderr, /VCS connection is required/);
  const jsonFetch = capture();
  assert.equal(await call(['configuration', 'fetch', '-stack-id=st-123', '-json'], noVcs, jsonFetch.output), 1);
  assert.match(jsonFetch.result.stdout, /stack_configuration_fetch_failure/);
  const fetchText = capture();
  assert.equal(await call(['configuration', 'fetch', '-stack-id=st-123'], {
    async read() { return item('st-123', { 'vcs-repo': { identifier: 'org/repo' } }); },
    async action() {},
  }, fetchText.output), 0);
  assert.match(fetchText.result.stdout, /completed for st-123/);

  writeFileSync(join(root, '.terraform-version'), 'invalid\n');
  const upload = capture();
  assert.equal(await call(['configuration', 'upload', '-stack-id=st-123', '-json'], noVcs, upload.output), 1);
  assert.match(upload.result.stdout, /Invalid \.terraform-version file/);
  assert.match(upload.result.stdout, /Failed to open source bundle/);

  const parseError = capture();
  assert.equal(await call(['list', '-json=true', '-unknown'], {}, parseError.output), 1);
  assert.match(parseError.result.stderr, /Unknown option/);
  const stringFailure = capture();
  assert.equal(await stacksRemoteCommand(['list', '-json'], stringFailure.output, () => { throw 'raw failure'; }), 1);
  assert.match(stringFailure.result.stdout, /raw failure/);
  assert.match(stringFailure.result.stderr, /raw failure/);

  const invalidRerun = capture();
  assert.equal(await call(['deployment-group', 'rerun', '-deployment-group-id=sdg-123', '-deployment-names=one,,two'], {}, invalidRerun.output), 1);
  assert.match(invalidRerun.result.stderr, /comma-separated list/);
  const badOptions = capture();
  assert.equal(await call(['list', '-json=maybe'], {}, badOptions.output), 1);
  assert.match(badOptions.result.stderr, /requires a boolean/);

  rmSync(join(root, '.terraform-version'));
  const missingVersion = capture();
  assert.equal(await call(['configuration', 'upload', '-stack-id=st-123'], noVcs, missingVersion.output), 1);
  assert.match(missingVersion.result.stderr, /Missing \.terraform-version file/);

  const templateCreated = capture();
  const createRemote = { async project() { return { id: 'prj-1' }; }, async create() { return item('st-456'); } };
  assert.equal(await call(['create', '-organization-name=org', '-project-name=project', '-stack-name=example', '-with-template'], createRemote, templateCreated.output), 0);
  assert.match(templateCreated.result.stdout, /Created example stack configuration/);
  const longTemplateName = capture();
  assert.equal(await call(['create', '-organization-name=org', '-project-name=project', `-stack-name=${'x'.repeat(300)}`, '-with-template'], {}, longTemplateName.output), 1);
  assert.match(longTemplateName.result.stderr, /Error:/);

  const help = capture();
  assert.equal(await stacksRemoteCommand(['deployment-step', '-help'], help.output, () => { throw new Error('not reached'); }), 0);
  assert.match(help.result.stdout, /artifacts/);
  const commandHelp = capture();
  assert.equal(await stacksRemoteCommand(['list', '-help'], commandHelp.output, () => { throw new Error('not reached'); }), 0);
  assert.match(commandHelp.result.stdout, /organization-name/);
  const missingCommand = capture();
  assert.equal(await stacksRemoteCommand([], missingCommand.output, () => { throw new Error('not reached'); }), 1);
  assert.match(missingCommand.result.stderr, /Unknown Stacks command/);
});

test('remote Stacks diagnostics and watches handle complete and malformed responses', async () => {
  const diagnosticRemote = {
    async list() {
      return [item('diag-1', {
        severity: 'warning', summary: 'A warning', detail: 'A detail', diags: [], acknowledged: false,
        'acknowledged-at': null, 'created-at': '2026-01-01T00:00:00Z', ignored: 'extra',
      })];
    },
  };
  const diagnostics = capture();
  assert.equal(await call(['diagnostics', '-id=sds-123', '-json'], diagnosticRemote, diagnostics.output), 0);
  assert.match(diagnostics.result.stdout, /acknowledged/);
  assert.doesNotMatch(diagnostics.result.stdout, /ignored/);

  const groupRemote = {
    async read(path) { return item(path, { status: 'failed' }); },
    async list() { return [item('sdr-1', { name: 'one', status: 'failed' })]; },
  };
  const watched = capture();
  assert.equal(await call(['deployment-group', 'watch', '-deployment-group-id=sdg-123'], groupRemote, watched.output), 0);
  assert.match(watched.result.stdout, /Deployment runs/);

  const malformed = capture();
  assert.equal(await call(['deployment-run', 'watch', '-deployment-run-id=sdr-123'], {
    async read() { return item('sdr-123', { status: 1 }); },
  }, malformed.output), 1);
  assert.match(malformed.result.stderr, /without a status/);
});

test('configuration watch waits for completed deployment groups', async () => {
  let reads = 0;
  const remote = {
    async read() { return item('stc-123', { status: 'completed' }); },
    async list() {
      const status = reads++ === 0 ? 'pending' : 'succeeded';
      return [item('sdg-123', { name: 'main', status })];
    },
  };
  const watched = capture();
  assert.equal(await call(['configuration', 'watch', '-configuration-id=stc-123'], remote, watched.output), 0);
  assert.equal(reads, 2);
  assert.equal((watched.result.stdout.match(/completed/giu) ?? []).length, 2);
});

test('remote Stacks text output handles defaults, missing metadata, and empty diagnostics', async (t) => {
  const previousProject = process.env.TF_STACKS_PROJECT_NAME;
  process.env.TF_STACKS_PROJECT_NAME = 'environment-project';
  t.after(() => {
    if (previousProject === undefined) delete process.env.TF_STACKS_PROJECT_NAME;
    else process.env.TF_STACKS_PROJECT_NAME = previousProject;
  });

  const listed = capture();
  const listRemote = {
    async project(organization, name) { assert.equal(name, 'environment-project'); return { id: 'prj-123' }; },
    async list() { return [item('st-123', { name: 'demo', 'created-at': 'invalid', 'updated-at': null })]; },
  };
  assert.equal(await call(['list', '-organization-name=org'], listRemote, listed.output), 0);
  assert.match(listed.result.stdout, /demo/);

  delete process.env.TF_STACKS_PROJECT_NAME;
  const withoutProject = capture();
  assert.equal(await call(['list', '-organization-name=org'], { async list() { return []; } }, withoutProject.output), 0);
  assert.match(withoutProject.result.stdout, /Stack Name/);

  for (const args of [
    ['list', '-organization-name'],
    ['list', '-organization-name', '-json'],
  ]) {
    const invalid = capture();
    assert.equal(await call(args, {}, invalid.output), 1);
    assert.match(invalid.result.stderr, /requires a value/);
  }

  const configurationList = capture();
  assert.equal(await call(['configuration', 'list', '-organization-name=org', '-project-name=project', '-stack-name=demo'], {
    async stack() { return item('st-123'); },
    async list() { return [item('stc-123')]; },
  }, configurationList.output), 0);
  assert.match(configurationList.result.stdout, /stc-123/);

  const runList = capture();
  assert.equal(await call(['deployment-run', 'list', '-deployment-group-id=sdg-123'], {
    async read() { return item('sdg-123', { name: null }); },
    async list() { return [item('sdr-123')]; },
  }, runList.output), 0);
  assert.match(runList.result.stdout, /sdr-123/);

  const groupDetail = capture();
  assert.equal(await call(['deployment-group', 'show', '-deployment-group-id=sdg-123'], {
    async read() { return item('sdg-123'); },
    async list() { return [
      item('sdr-1', { status: 'succeeded', 'created-at': '2026-01-01T00:00:00Z', 'updated-at': '2026-01-01T02:03:05Z' }),
      item('sdr-2', { status: 'failed' }),
    ]; },
  }, groupDetail.output), 0);
  assert.match(groupDetail.result.stdout, /2h/);

  const noDiagnostics = capture();
  assert.equal(await call(['diagnostics', '-id=stc-123'], { async list() { return []; } }, noDiagnostics.output), 0);
  assert.match(noDiagnostics.result.stdout, /No diagnostics found/);

  const groupList = capture();
  assert.equal(await call(['deployment-group', 'list', '-configuration-id=stc-123'], {
    async read() { return item('stc-123'); },
    async list() { return []; },
  }, groupList.output), 0);
  assert.match(groupList.result.stdout, /Deployment Groups for configuration/);

  const stepShow = capture();
  assert.equal(await call(['deployment-step', 'show', '-deployment-step-id=sds-123'], {
    async read() { return item('sds-123', { status: 'completed', 'operation-type': null }); },
  }, stepShow.output), 0);
  assert.match(stepShow.result.stdout, /Operation Type:/);
});

test('remote Stacks artifact output writes raw bytes to the standard stream', async (t) => {
  const originalWrite = process.stdout.write;
  let received = '';
  process.stdout.write = (chunk) => { received += String(chunk); return true; };
  t.after(() => { process.stdout.write = originalWrite; });
  const remote = { async raw() { return Buffer.from('artifact bytes'); } };
  assert.equal(await stacksRemoteCommand(['deployment-step', 'artifacts', '-deployment-step-id=sds-123', '-artifact-name=plan-description'], undefined, () => remote), 0);
  assert.equal(received, 'artifact bytes');
});

test('StackRemote reports timeout and structured or unreadable API error responses', async (t) => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  t.after(() => {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
  });

  let nowCalls = 0;
  Date.now = () => nowCalls++ < 2 ? 0 : 20_000;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('/.well-known/terraform.json')) {
      return new Response(JSON.stringify({ 'tfe.v2': 'https://app.terraform.io/api/v2/' }), { status: 200 });
    }
    if (url.endsWith('/stack-configurations')) {
      return new Response(JSON.stringify({ data: { id: 'stc-123', type: 'stack-configuration' } }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 });
  };
  await assert.rejects(new StackRemote('app.terraform.io', 'test-token').upload('stack-123', new Blob(), false),
    /Timed out waiting for the Stack configuration upload URL/);

  globalThis.fetch = async (input) => String(input).includes('/.well-known/terraform.json')
    ? new Response(JSON.stringify({ 'tfe.v2': 'https://app.terraform.io/api/v2/' }), { status: 200 })
    : new Response(JSON.stringify({ errors: [{ detail: 'denied' }, { title: 'missing' }, null] }), { status: 422 });
  await assert.rejects(new StackRemote('app.terraform.io', 'test-token').read('stacks/stack-123'), /denied missing/);

  globalThis.fetch = async (input) => String(input).includes('/.well-known/terraform.json')
    ? new Response(JSON.stringify({ 'tfe.v2': 'https://app.terraform.io/api/v2/' }), { status: 200 })
    : new Response('{', { status: 422 });
  await assert.rejects(new StackRemote('app.terraform.io', 'test-token').read('stacks/stack-123'),
    /HTTP 422\./);
});

test('StackRemote validates resource documents, list pagination, and project lookups', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let handler = async () => Response.json({ data: { id: 'stack-1' } });
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === '/.well-known/terraform.json') {
      return Response.json({ 'tfe.v2': 'https://app.terraform.io/api/v2' });
    }
    return handler(url, options);
  };

  const remote = () => new StackRemote('app.terraform.io', 'test-token');
  const valid = await remote().read('stacks/stack-1');
  assert.equal(valid.type, '');
  assert.deepEqual(valid.attributes, {});
  assert.deepEqual(valid.relationships, {});

  handler = async () => Response.json({});
  await assert.rejects(remote().read('stacks/stack-1'), /invalid Stack response/u);
  handler = async () => Response.json({ data: { id: '' } });
  await assert.rejects(remote().read('stacks/stack-1'), /invalid Stack resource/u);

  handler = async () => Response.json({ data: {} });
  await assert.rejects(remote().list('stacks'), /invalid Stack resource list/u);
  handler = async () => Response.json({ data: [], meta: { pagination: { 'next-page': Number.MAX_SAFE_INTEGER + 1 } } });
  await assert.rejects(remote().list('stacks'), /invalid pagination/u);
  let pageCalls = 0;
  handler = async () => {
    pageCalls += 1;
    return Response.json({ data: [], meta: { pagination: { 'next-page': 2 } } });
  };
  await assert.rejects(remote().list('stacks'), /invalid pagination/u);
  assert.equal(pageCalls, 2);

  handler = async () => Response.json({ data: [] });
  await assert.rejects(remote().project('org', 'missing'), /Project "missing" was not found/u);
  handler = async (url) => url.pathname.endsWith('/projects')
    ? Response.json({ data: [{ id: 'project-1', attributes: { name: 'platform' } }] })
    : Response.json({ data: [] });
  await assert.rejects(remote().stack('org', 'platform', 'missing'), /Stack "missing" was not found/u);
});

test('StackRemote creates optional request bodies and uploads a ready configuration', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const requests = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    requests.push({ url, options });
    if (url.pathname === '/.well-known/terraform.json') {
      return Response.json({ 'tfe.v2': 'https://app.terraform.io/api/v2/' });
    }
    if (url.pathname.endsWith('/stack-configurations') && options.method === 'POST') {
      return Response.json({ data: { id: 'configuration-1', attributes: { speculative: false } } });
    }
    if (url.pathname.endsWith('/upload-url')) {
      return Response.json({ data: { 'source-upload-url': 'https://app.terraform.io/api/v2/upload' } });
    }
    if (url.pathname.endsWith('/upload')) return new Response(null, { status: 204 });
    return Response.json({ data: { id: 'created-1' } });
  };

  const remote = new StackRemote('app.terraform.io', 'test-token');
  assert.equal((await remote.create('stacks', undefined)).id, 'created-1');
  const query = new URLSearchParams({ include: 'latest' });
  assert.equal((await remote.create('stacks', { data: {} }, query)).id, 'created-1');
  const configuration = await remote.upload('stack-1', new Blob(['configuration']), false);
  assert.equal(configuration.id, 'configuration-1');
  assert.equal(requests.some(({ url }) => url.pathname.endsWith('/upload')), true);
  const bodylessCreate = requests.find(({ url, options }) => url.pathname.endsWith('/stacks') && options.method === 'POST');
  assert.equal(bodylessCreate.options.body, undefined);
});
