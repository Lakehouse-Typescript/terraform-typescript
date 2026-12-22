import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  acquireHcpStateLock, assertHcpLocalExecution, createHcpStateLocation, deleteHcpWorkspace,
  ensureHcpWorkspace, forceUnlockHcpState, hcpStateLocationForWorkspace, listHcpWorkspaces,
  readHcpState, writeHcpState,
} from '../dist/state/hcp-backend.js';
import { fixtureFetch } from './fixtures/hcp-api.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fixtureModule = fileURLToPath(new URL('./fixtures/hcp-api.mjs', import.meta.url));
const settings = { hostname: 'example.test', organization: 'org', token: 'fixture-token' };
const stateSource = JSON.stringify({
  version: 4, terraform_version: '1.17.3', serial: 1, lineage: 'lineage',
  outputs: { answer: { value: 42, type: 'number', sensitive: false } }, resources: [],
});

function fixture(t, workspaces = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-hcp-'));
  const config = join(directory, 'cli.tfrc');
  writeFileSync(config, '');
  const previous = process.env.TF_CLI_CONFIG_FILE;
  process.env.TF_CLI_CONFIG_FILE = config;
  const fetch = globalThis.fetch;
  const data = { workspaces, events: [] };
  globalThis.fetch = fixtureFetch(() => data, () => {});
  t.after(() => {
    globalThis.fetch = fetch;
    if (previous === undefined) delete process.env.TF_CLI_CONFIG_FILE;
    else process.env.TF_CLI_CONFIG_FILE = previous;
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, data };
}

test('maps named, prefixed, and tagged workspaces', () => {
  const named = createHcpStateLocation({ ...settings, workspaces: { name: 'production' } }, 'default', true);
  assert.equal(named.workspace, 'production');
  assert.equal(named.remoteName, 'production');
  assert.throws(() => hcpStateLocationForWorkspace(named, 'other'), /single workspace/);
  const prefix = createHcpStateLocation({ ...settings, workspaces: { prefix: 'app-' } }, 'blue', false);
  assert.equal(prefix.remoteName, 'app-blue');
  assert.equal(hcpStateLocationForWorkspace(prefix, 'green').remoteName, 'app-green');
  const tags = createHcpStateLocation({ ...settings, workspaces: { tags: { env: 'prod' } } }, 'blue', true);
  assert.equal(tags.remoteName, 'blue');
  assert.throws(() => createHcpStateLocation({ ...settings, workspaces: { name: 'a', tags: ['b'] } }, 'a', true));
  assert.throws(() => createHcpStateLocation({ ...settings, workspaces: { prefix: 'a' } }, 'a', true));
  assert.throws(() => createHcpStateLocation({ ...settings, hostname: 'https://example.test' }, 'default', false));
  assert.throws(() => createHcpStateLocation({ ...settings, workspaces: { name: 'a/b' } }, 'default', true));
});

test('locks, writes, downloads, and preserves the lock after an upload failure', async (t) => {
  const { data } = fixture(t, { blue: { name: 'blue' } });
  const location = createHcpStateLocation({ ...settings, workspaces: { name: 'blue' } }, 'default', false);
  assert.equal(await readHcpState(location), undefined);
  await assert.rejects(writeHcpState(location, stateSource), /require a workspace lock/);
  const unlock = await acquireHcpStateLock(location, 'apply', 0);
  const other = createHcpStateLocation({ ...settings, workspaces: { name: 'blue' } }, 'default', false);
  await assert.rejects(acquireHcpStateLock(other, 'plan', 0), /org\/blue/);
  await writeHcpState(location, stateSource);
  assert.equal(await readHcpState(location), stateSource);
  const download = data.events.find((event) => event.path === '/state/blue');
  assert.equal(download.authorized, false);
  const upload = data.events.find((event) => event.path.endsWith('/state-versions'));
  assert.equal(JSON.parse(Buffer.from(upload.body.data.attributes['json-state-outputs'], 'base64')).answer.value, 42);
  await unlock();
  assert.equal(data.workspaces.blue.locked, false);
  const unlockAgain = await acquireHcpStateLock(location, 'apply', 0);
  data.failUpload = true;
  await assert.rejects(writeHcpState(location, stateSource), /remains locked/);
  await unlockAgain();
  assert.equal(data.workspaces.blue.locked, true);
  await assert.rejects(forceUnlockHcpState(location, 'wrong'), /must match/);
  await forceUnlockHcpState(other, 'org/blue');
  assert.equal(data.workspaces.blue.locked, false);
});

test('lists paginated workspaces and creates projects and local workspaces', async (t) => {
  const { data } = fixture(t, {
    'app-blue': { name: 'app-blue' }, 'app-green': { name: 'app-green' }, other: { name: 'other' },
    blue: { name: 'blue', tags: ['prod'] }, green: { name: 'green', tags: ['prod'] },
  });
  data.pageSize = 2;
  const prefix = createHcpStateLocation({ ...settings, workspaces: { prefix: 'app-' } }, 'blue', false);
  assert.deepEqual(await listHcpWorkspaces(prefix), ['blue', 'green']);
  const tags = createHcpStateLocation({ ...settings, workspaces: { tags: ['prod'], project: 'platform' } }, 'new', true);
  assert.deepEqual(await listHcpWorkspaces(tags), []);
  await ensureHcpWorkspace(tags, true);
  assert.equal(data.projects.platform, 'prj-platform');
  assert.equal(data.workspaces.new.mode, 'local');
  assert.deepEqual(data.workspaces.new.tags, ['prod']);
  assert.deepEqual(await listHcpWorkspaces(tags), ['new']);
  await assert.rejects(ensureHcpWorkspace(tags, true), /already exists/);
  await deleteHcpWorkspace(tags, false);
  assert.equal(data.workspaces.new, undefined);
});

test('adds configured tags to existing workspaces and enforces tag mappings', async (t) => {
  const { data } = fixture(t, { blue: { name: 'blue' } });
  const flat = createHcpStateLocation({ ...settings, workspaces: { tags: ['prod'] } }, 'blue', true);
  await assert.rejects(readHcpState(flat), /does not match/);
  await ensureHcpWorkspace(flat, false);
  assert.deepEqual(data.workspaces.blue.tags, ['prod']);
  assert.equal(await readHcpState(flat), undefined);
  const mapped = createHcpStateLocation({ ...settings, workspaces: { tags: { env: 'prod' } } }, 'blue', true);
  await ensureHcpWorkspace(mapped, false);
  assert.deepEqual(data.workspaces.blue.bindings, { env: 'prod' });
  assert.equal(await readHcpState(mapped), undefined);
});

test('rejects remote execution and unreadable state', async (t) => {
  const { data } = fixture(t, { blue: { name: 'blue', mode: 'remote', canRead: false } });
  const location = createHcpStateLocation({ ...settings, workspaces: { name: 'blue' } }, 'default', false);
  await assert.rejects(assertHcpLocalExecution(location), /Local execution mode/);
  await assert.rejects(readHcpState(location), /permission to read/);
  data.workspaces.blue.mode = 'local';
  await assertHcpLocalExecution(location);
});

test('follows secure discovery redirects without forwarding credentials', async (t) => {
  fixture(t, { blue: { name: 'blue' } });
  const original = globalThis.fetch;
  let redirected = false;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'example.test' && url.pathname === '/.well-known/terraform.json') {
      return new Response(null, { status: 302, headers: { location: 'https://discovery.example.test/document' } });
    }
    if (url.hostname === 'discovery.example.test') {
      assert.equal(new Headers(options.headers).has('authorization'), false);
      redirected = true;
      return Response.json({ 'tfe.v2': 'https://example.test/api/v2/' });
    }
    return original(input, options);
  };
  const location = createHcpStateLocation({ ...settings, workspaces: { name: 'blue' } }, 'default', false);
  assert.equal(await readHcpState(location), undefined);
  assert.equal(redirected, true);
  globalThis.fetch = async () => new Response(null, { status: 302, headers: { location: 'http://example.test/insecure' } });
  const insecure = createHcpStateLocation({ ...settings, workspaces: { name: 'blue' } }, 'default', false);
  await assert.rejects(readHcpState(insecure), /HTTPS/);
});

test('preserves exact numbers in uploaded output metadata', async (t) => {
  const { data } = fixture(t, { blue: { name: 'blue' } });
  const location = createHcpStateLocation({ ...settings, workspaces: { name: 'blue' } }, 'default', false);
  const release = await acquireHcpStateLock(location, 'apply', 0);
  const source = stateSource.replace('"value":42', '"value":9007199254740993');
  try { await writeHcpState(location, source); } finally { await release(); }
  const upload = data.events.find((event) => event.path.endsWith('/state-versions'));
  assert.match(Buffer.from(upload.body.data.attributes['json-state-outputs'], 'base64').toString(), /9007199254740993/);
  assert.equal(await readHcpState(location), source);
});

function cliFixture(t, configuration) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-hcp-cli-'));
  const dataPath = join(directory, 'api.json');
  const config = join(directory, 'cli.tfrc');
  writeFileSync(dataPath, JSON.stringify({ workspaces: {}, events: [] }));
  writeFileSync(config, '');
  writeFileSync(join(directory, 'main.tf'), configuration);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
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
  return { directory, run, read: () => JSON.parse(readFileSync(dataPath, 'utf8')),
    save: (data) => writeFileSync(dataPath, JSON.stringify(data)) };
}

test('runs init, plan, apply, state and output against a local HCP workspace', (t) => {
  const { directory, run, read, save } = cliFixture(t, `
terraform {
  cloud {
    hostname = "example.test"
    organization = "org"
    workspaces { name = "production" }
  }
}
resource "terraform_data" "example" { input = "hello" }
output "message" { value = terraform_data.example.output }
`);
  run(['init']);
  assert.equal(read().workspaces.production.mode, 'local');
  run(['plan', '-out=plan']);
  run(['apply', 'plan']);
  assert.equal(run(['output', '-raw', 'message']).stdout, 'hello');
  assert.match(run(['state', 'show', 'terraform_data.example']).stdout, /hello/);
  const pulled = JSON.parse(run(['state', 'pull']).stdout);
  assert.equal(pulled.outputs.message.value, 'hello');
  assert.match(run(['plan']).stdout, /No changes/);
  assert.match(run(['apply', '-lock=false', 'plan'], 1).stderr, /require locking/);
  const data = read();
  assert.equal(data.workspaces.production.locked, false);
  assert.ok(data.events.some((event) => event.path.endsWith('/actions/lock')));
  assert.ok(data.events.some((event) => event.path.endsWith('/actions/unlock')));
  data.workspaces.production.mode = 'remote';
  save(data);
  assert.match(run(['plan']).stdout, /Running HCP Terraform plan/);
  assert.equal(run(['output', '-raw', 'message']).stdout, 'hello');
  run(['plan', '-out=remote-plan']);
  const remotePlanPath = join(directory, 'remote-plan');
  assert.match(run(['show', 'remote-plan']).stdout, /terraform_data\.example/);
  assert.match(run(['show', '-json', 'remote-plan']).stdout, /resource_changes/);
  const bookmark = JSON.parse(readFileSync(remotePlanPath, 'utf8'));
  writeFileSync(remotePlanPath, JSON.stringify({ ...bookmark, hostname: 'other.example.test' }));
  assert.match(run(['apply', 'remote-plan'], 1).stderr, /different hostname/);
  assert.match(run(['show', 'remote-plan'], 1).stderr, /different hostname/);
  writeFileSync(remotePlanPath, JSON.stringify(bookmark));
  assert.match(run(['apply', '-refresh-only', 'remote-plan'], 1).stderr, /different planning mode/);
  assert.match(run(['apply', '-destroy', 'remote-plan'], 1).stderr, /different planning mode/);
  run(['apply', '-auto-approve', 'remote-plan']);
});

test('creates, lists, selects and deletes tagged workspaces', (t) => {
  const { run, read } = cliFixture(t, `
terraform {
  cloud {
    hostname = "example.test"
    organization = "org"
    workspaces { tags = ["production"] }
  }
}
output "name" { value = terraform.workspace }
`);
  const env = { TF_WORKSPACE: 'blue' };
  run(['init'], 0, env);
  run(['workspace', 'new', 'green'], 0, env);
  assert.deepEqual(read().workspaces.green.tags, ['production']);
  assert.match(run(['workspace', 'list'], 0, env).stdout, /\* blue[\s\S]*green/);
  run(['workspace', 'select', 'green'], 0, env);
  run(['workspace', 'delete', 'green'], 0, env);
  assert.equal(read().workspaces.green, undefined);
});

test('migrates state between local and HCP storage', (t) => {
  const local = 'output "message" { value = "original" }\n';
  const cloud = `
terraform {
  cloud {
    hostname = "example.test"
    organization = "org"
    workspaces { name = "production" }
  }
}
`;
  const { directory, run, read } = cliFixture(t, local);
  run(['init']);
  run(['apply', '-auto-approve']);
  writeFileSync(join(directory, 'main.tf'), cloud + local.replace('original', 'updated'));
  run(['init', '-migrate-state', '-force-copy']);
  assert.equal(run(['output', '-raw', 'message']).stdout, 'original');
  run(['apply', '-auto-approve']);
  assert.equal(run(['output', '-raw', 'message']).stdout, 'updated');
  writeFileSync(join(directory, 'main.tf'), local.replace('original', 'updated'));
  run(['init', '-migrate-state', '-force-copy']);
  assert.equal(run(['output', '-raw', 'message']).stdout, 'updated');
  assert.equal(readFileSync(join(directory, '.terraform', 'environment'), 'utf8').trim(), 'default');
  assert.ok(read().workspaces.production.state);
});

test('reads HCP state through terraform_remote_state', (t) => {
  const { run, read, save } = cliFixture(t, `
data "terraform_remote_state" "source" {
  backend = "remote"
  config = {
    hostname = "example.test"
    organization = "org"
    workspaces = { name = "production" }
  }
}
output "answer" { value = data.terraform_remote_state.source.outputs.answer }
`);
  const data = read();
  data.workspaces.production = { name: 'production', state: stateSource };
  save(data);
  run(['init']);
  run(['apply', '-auto-approve']);
  assert.equal(run(['output', '-raw', 'answer']).stdout, '42');
});

test('passes force when pushing a state with a different lineage', (t) => {
  const { directory, run, read } = cliFixture(t, `
terraform {
  backend "remote" {
    hostname = "example.test"
    organization = "org"
    workspaces { name = "production" }
  }
}
output "answer" { value = 42 }
`);
  run(['init']);
  run(['apply', '-auto-approve']);
  const state = JSON.parse(run(['state', 'pull']).stdout);
  state.lineage = 'replacement';
  state.serial = 0;
  const filename = join(directory, 'replacement.json');
  writeFileSync(filename, JSON.stringify(state));
  assert.match(run(['state', 'push', filename], 1).stderr, /lineage/);
  run(['state', 'push', '-force', filename]);
  const uploads = read().events.filter((event) => event.path.endsWith('/state-versions'));
  assert.equal(uploads.at(-1).body.data.attributes.force, true);
  assert.equal(JSON.parse(run(['state', 'pull']).stdout).lineage, 'replacement');
});

test('migrates the selected local workspace to a single remote workspace', (t) => {
  const { directory, run } = cliFixture(t, 'output "name" { value = terraform.workspace }\n');
  run(['init']);
  run(['workspace', 'new', 'blue']);
  run(['apply', '-auto-approve']);
  assert.equal(run(['output', '-raw', 'name']).stdout, 'blue');
  writeFileSync(join(directory, 'main.tf'), `
terraform {
  backend "remote" {
    hostname = "example.test"
    organization = "org"
    workspaces { name = "production" }
  }
}
output "name" { value = terraform.workspace }
`);
  run(['init', '-migrate-state', '-force-copy']);
  assert.equal(run(['workspace', 'show']).stdout.trim(), 'default');
  assert.equal(run(['output', '-raw', 'name']).stdout, 'blue');
});
