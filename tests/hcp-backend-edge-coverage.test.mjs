import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createHcpServiceClient,
  createHcpStateLocation,
  assertHcpLocalExecution,
  deleteHcpWorkspace,
  downloadHcpServiceArtifact,
  ensureHcpWorkspace,
  forceUnlockHcpState,
  hcpApiRequest,
  hcpExecutionWorkspace,
  hcpStateDisplayName,
  hcpStateLocationForWorkspace,
  hcpServiceRequest,
  listHcpWorkspaces,
  readHcpApiResource,
  readHcpDownload,
  readHcpState,
  readHcpRunLog,
  uploadHcpServiceConfiguration,
  acquireHcpStateLock,
  writeHcpState,
} from '../dist/state/hcp-backend.js';

const base = 'https://example.test/api/v2/';
const settings = { hostname: 'example.test', organization: 'org', token: 'fixture-token' };

function useFetch(t, handler, discovery = () => Response.json({ 'tfe.v2': base })) {
  const original = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === '/.well-known/terraform.json') {
      return discovery(url, options);
    }
    return handler(url, options);
  };
  t.after(() => { globalThis.fetch = original; });
  return (next) => {
    handler = next;
  };
}

function location(workspaces = { name: 'blue' }) {
  return createHcpStateLocation({ ...settings, workspaces }, 'default', false);
}

test('reports failed artifact, log, upload, and plan downloads', async (t) => {
  useFetch(t, async (url) => {
    if (url.pathname.endsWith('/upload')) return new Response(null, { status: 503 });
    if (url.pathname.endsWith('/artifact') || url.pathname.endsWith('/logs/plan')) {
      return new Response('unavailable', { status: 502 });
    }
    if (url.pathname.endsWith('/plan')) return new Response(null, { status: 204 });
    return new Response(null, { status: 404 });
  });
  const client = createHcpServiceClient('example.test', 'fixture-token');
  const stateLocation = location();
  const setHandler = useFetch(t, async () => new Response('artifact-bytes'));
  const serviceResponse = await hcpServiceRequest(client, 'ping');
  assert.equal(serviceResponse.status, 200);
  assert.equal(Buffer.from(await downloadHcpServiceArtifact(client, base + 'artifact', new URLSearchParams())).toString(), 'artifact-bytes');

  setHandler(async (url) => {
    if (url.pathname.endsWith('/upload')) return new Response(null, { status: 503 });
    if (url.pathname.endsWith('/artifact') || url.pathname.endsWith('/logs/plan')) {
      return new Response('unavailable', { status: 502 });
    }
    if (url.pathname.endsWith('/plan')) return new Response(null, { status: 204 });
    return new Response(null, { status: 404 });
  });
  await assert.rejects(uploadHcpServiceConfiguration(client, base + 'upload', new Blob(['archive'])), /upload failed with HTTP 503/);
  await assert.rejects(downloadHcpServiceArtifact(client, base + 'artifact', new URLSearchParams()), /artifact download failed with HTTP 502/);
  await assert.rejects(readHcpRunLog(stateLocation, base + 'logs/plan'), /log download failed with HTTP 502/);
  await assert.rejects(readHcpDownload(stateLocation, base + 'plan'), /plan download failed with HTTP 204/);
  await assert.rejects(readHcpDownload(stateLocation, 'https://outside.example.test/plan'), /Invalid HCP Terraform API path/);
  await assert.rejects(downloadHcpServiceArtifact(client, 'https://outside.example.test/artifact', new URLSearchParams()), /Invalid HCP Terraform API path/);
});

test('handles HCP request failures and secure redirect limits', async (t) => {
  const client = createHcpServiceClient('example.test', 'fixture-token');
  const setHandler = useFetch(t, async () => { throw new Error('connection refused'); });
  await assert.rejects(hcpApiRequest(location(), 'workspaces/blue'), /request failed/);

  let redirects = 0;
  setHandler(async () => {
    redirects += 1;
    return new Response(null, { status: 302, headers: { location: base + `redirect-${redirects}` } });
  });
  await assert.rejects(downloadHcpServiceArtifact(client, base + 'start', new URLSearchParams()), /redirect limit/);
  assert.equal(redirects, 6);

  setHandler(async () => new Response(null, { status: 302 }));
  await assert.rejects(readHcpRunLog(location(), base + 'missing-location'), /without a location/);

  setHandler(async () => new Response(null, { status: 302, headers: { location: 'http://example.test/insecure' } }));
  await assert.rejects(readHcpDownload(location(), base + 'insecure-redirect'), /HTTPS/);
});

test('validates HCP host names and cloud workspace selection', async (t) => {
  assert.throws(() => createHcpStateLocation({ ...settings, hostname: 'example..test' }, 'default', false), /Invalid HCP Terraform hostname/);
  assert.throws(() => createHcpStateLocation({ ...settings, organization: '..' }, 'default', false), /valid organization name/);
  await assert.rejects(readHcpApiResource(Response.json({ data: { attributes: {} } })), /HCP Terraform returned an invalid resource/);

  const original = process.env.TF_WORKSPACE;
  t.after(() => {
    if (original === undefined) delete process.env.TF_WORKSPACE;
    else process.env.TF_WORKSPACE = original;
  });
  delete process.env.TF_WORKSPACE;
  assert.throws(() => createHcpStateLocation({ ...settings, workspaces: {} }, 'default', true), /workspace name or tags/);
  process.env.TF_WORKSPACE = 'development';
  assert.equal(createHcpStateLocation({ ...settings, workspaces: {} }, 'default', true).workspace, 'development');
  process.env.TF_WORKSPACE = 'other';
  assert.throws(() => createHcpStateLocation({ ...settings, workspaces: { name: 'production' } }, 'default', true), /TF_WORKSPACE must match/);
  assert.throws(() => hcpStateLocationForWorkspace(location(), 'bad/name'), /workspace names may contain/);
  const invalidState = location();
  invalidState.lockId = 'active-lock';
  await assert.rejects(writeHcpState(invalidState, '{}'), /valid serial and lineage/);
});

test('rejects invalid workspace mapping shapes and filters prefixed workspaces', async (t) => {
  for (const workspaces of [null, [], 'blue']) {
    assert.throws(() => createHcpStateLocation({ ...settings, workspaces }, 'default', false), /workspaces setting must be an object/);
  }
  assert.throws(() => createHcpStateLocation({ ...settings, workspaces: { tags: 'production' } }, 'default', true), /tags must be a nonempty list/);
  assert.throws(() => createHcpStateLocation({ ...settings, workspaces: { name: 'blue', prefix: 'team-' } }, 'default', false), /Configure only one/);
  assert.throws(() => createHcpStateLocation({ ...settings, workspaces: { prefix: 'team-' } }, 'default', true), /cloud backend uses/);
  assert.throws(() => createHcpStateLocation({ ...settings, workspaces: { tags: [] } }, 'default', true), /tags must be a nonempty list/);

  const tagList = createHcpStateLocation({ ...settings, workspaces: { tags: ['production'] } }, 'default', true);
  assert.equal(tagList.client.settings.mapping, 'tags');
  assert.deepEqual(tagList.client.settings.tags, ['production']);
  const tagMap = createHcpStateLocation({ ...settings, token: undefined, workspaces: { tags: { team: 'platform' } } }, 'default', true);
  assert.deepEqual(tagMap.client.settings.tags, { team: 'platform' });
  assert.equal(tagMap.client.settings.token, undefined);

  useFetch(t, async (url) => {
    if (url.pathname.endsWith('/workspaces')) return Response.json({ data: [
      { id: 'valid', attributes: { name: 'team-dev' } },
      { id: 'invalid', attributes: { name: 'team-!' } },
      { id: 'other', attributes: { name: 'unrelated' } },
      { id: 'missing-name', attributes: {} },
      null,
    ] });
    return new Response(null, { status: 404 });
  });
  const prefixed = createHcpStateLocation({ ...settings, workspaces: { prefix: 'team-' } }, 'default', false);
  assert.deepEqual(await listHcpWorkspaces(prefixed), ['dev']);
});

test('reports missing workspaces, invalid lists, unavailable state, and delete modes', async (t) => {
  let currentStateStatus = 404;
  let stateVersionAttributes = {};
  useFetch(t, async (url, options) => {
    if (url.pathname.endsWith('/organizations/org/workspaces/blue')) {
      return Response.json({ data: { id: 'ws-blue', attributes: {}, relationships: {
        'current-state-version': { data: { id: 'version-current' } },
      } } });
    }
    if (url.pathname.endsWith('/current-state-version')) {
      return currentStateStatus === 404 ? new Response(null, { status: 404 })
        : Response.json({ data: { id: 'version-current', attributes: stateVersionAttributes } });
    }
    if (url.pathname.endsWith('/projects')) return Response.json({ data: 'invalid' });
    if (url.pathname.endsWith('/workspaces') && options.method !== 'POST') return Response.json({});
    if (url.pathname.endsWith('/workspaces') && options.method === 'POST') return new Response(null, { status: 204 });
    if (url.pathname.endsWith('/workspaces/ws-blue') && options.method === 'DELETE') return new Response(null, { status: 204 });
    if (url.pathname.endsWith('/workspaces/ws-blue/actions/safe-delete')) return new Response(null, { status: 204 });
    return new Response(null, { status: 404 });
  });

  const stateLocation = location();
  await assert.rejects(readHcpState(stateLocation), /could not read the current state version/);
  const prefixed = createHcpStateLocation({ ...settings, workspaces: { prefix: 'team-' } }, 'default', false);
  await assert.rejects(readHcpState(prefixed), /does not exist or is inaccessible/);
  await assert.rejects(listHcpWorkspaces(createHcpStateLocation({ ...settings, workspaces: {
    prefix: 'team-', project: 'platform',
  } }, 'default', false)), /invalid project list/);
  await assert.rejects(listHcpWorkspaces(prefixed), /invalid workspace list/);

  currentStateStatus = 200;
  stateVersionAttributes = {};
  await assert.rejects(readHcpState(stateLocation), /did not return a state download URL/);
  await deleteHcpWorkspace(location(), true);
  await deleteHcpWorkspace(location(), false);
});

test('retries HCP locks and pending unlocks while preserving lock failure details', async (t) => {
  let lockAttempts = 0;
  let unlockAttempts = 0;
  const setHandler = useFetch(t, async (url, options) => {
    if (url.pathname.endsWith('/organizations/org/workspaces/blue')) {
      return Response.json({ data: { id: 'ws-blue', attributes: {}, relationships: {} } });
    }
    if (url.pathname.endsWith('/actions/lock')) {
      lockAttempts += 1;
      return new Response(null, { status: lockAttempts === 1 ? 409 : 200 });
    }
    if (url.pathname.endsWith('/actions/unlock')) {
      unlockAttempts += 1;
      if (unlockAttempts === 1) return new Response('busy', { status: 503 });
      if (unlockAttempts === 2) return new Response('latest state version is still pending', { status: 422 });
      return new Response(null, { status: 200 });
    }
    return new Response(null, { status: 404 });
  });
  const stateLocation = location();
  const unlock = await acquireHcpStateLock(stateLocation, 'apply', 100);
  await unlock();
  assert.equal(lockAttempts, 2);
  assert.equal(unlockAttempts, 3);
  assert.equal(stateLocation.lockId, undefined);

  let errorUnlockCalls = 0;
  setHandler(async (url) => {
    if (url.pathname.endsWith('/organizations/org/workspaces/blue')) {
      return Response.json({ data: { id: 'ws-blue', attributes: {}, relationships: {} } });
    }
    if (url.pathname.endsWith('/actions/lock')) return new Response(null, { status: 200 });
    if (url.pathname.endsWith('/actions/unlock')) {
      errorUnlockCalls += 1;
      return new Response('invalid unlock', { status: 422 });
    }
    return new Response(null, { status: 404 });
  });
  const failed = location();
  const release = await acquireHcpStateLock(failed, 'apply', 0);
  await assert.rejects(release(), /unlock failed with HTTP 422/);
  assert.equal(errorUnlockCalls, 1);
  failed.lockId = 'replaced-lock';
  await release();
  assert.equal(errorUnlockCalls, 1);

  await assert.rejects(acquireHcpStateLock(location(), 'apply', Number.NaN), /non-negative duration/);
  const alreadyLocked = location();
  alreadyLocked.lockId = 'existing';
  await assert.rejects(acquireHcpStateLock(alreadyLocked, 'apply', 0), /already locked by this operation/);
});

test('reports a timed out HCP unlock with a fake clock', async (t) => {
  useFetch(t, async (url) => {
    if (url.pathname.endsWith('/organizations/org/workspaces/blue')) {
      return Response.json({ data: { id: 'ws-blue', attributes: {}, relationships: {} } });
    }
    if (url.pathname.endsWith('/actions/lock')) return new Response(null, { status: 200 });
    if (url.pathname.endsWith('/actions/unlock')) return new Response('busy', { status: 503 });
    return new Response(null, { status: 404 });
  });
  const originalNow = Date.now;
  let clockReads = 0;
  Date.now = () => clockReads++ < 2 ? 0 : 30_001;
  try {
    const stateLocation = location();
    const release = await acquireHcpStateLock(stateLocation, 'apply', 0);
    await assert.rejects(release(), /could not be unlocked while state is pending/);
  } finally {
    Date.now = originalNow;
  }
});

test('paginates HCP projects while checking existing tag-mapped workspaces', async (t) => {
  const requests = [];
  let projectId = 'prj-platform';
  useFetch(t, async (url, options) => {
    requests.push({ path: url.pathname, query: url.search, method: options.method ?? 'GET' });
    if (url.pathname.endsWith('/organizations/org/workspaces/blue')) {
      return Response.json({ data: { id: 'ws-blue', attributes: {}, relationships: {
        project: { data: { id: projectId, type: 'projects' } },
      } } });
    }
    if (url.pathname.endsWith('/organizations/org/workspaces')) {
      return Response.json({ data: [], meta: { pagination: { 'next-page': null } } });
    }
    if (url.pathname.endsWith('/organizations/org/projects')) {
      if (url.searchParams.get('page[number]') === '1') {
        return Response.json({ data: [], meta: { pagination: { 'next-page': 2 } } });
      }
      return Response.json({ data: [{ id: 'prj-platform', attributes: { name: 'platform' } }] });
    }
    if (url.pathname.endsWith('/workspaces/ws-blue/relationships/tags')) return new Response(null, { status: 204 });
    return new Response(null, { status: 404 });
  });

  const mapped = createHcpStateLocation({ ...settings, workspaces: { tags: ['prod'], project: 'platform' } }, 'blue', true);
  await ensureHcpWorkspace(mapped, false);
  assert.equal(requests.filter(({ path }) => path.endsWith('/organizations/org/projects')).length, 4);
  assert.ok(requests.some(({ path, method }) => path.endsWith('/workspaces/ws-blue/relationships/tags') && method === 'POST'));

  projectId = 'prj-other';
  const mismatch = createHcpStateLocation({ ...settings, workspaces: { tags: ['prod'], project: 'platform' } }, 'blue', true);
  await assert.rejects(ensureHcpWorkspace(mismatch, false), /belongs to a different project/);
});

test('uses cloud environment defaults and validates the resolved HCP workspace', async (t) => {
  const keys = ['TF_CLOUD_HOSTNAME', 'TF_CLOUD_ORGANIZATION', 'TF_CLOUD_PROJECT', 'TF_WORKSPACE'];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.TF_CLOUD_HOSTNAME = 'cloud.example.test:8443';
  process.env.TF_CLOUD_ORGANIZATION = 'environment-org';
  process.env.TF_CLOUD_PROJECT = 'platform';
  process.env.TF_WORKSPACE = 'development';

  const fromEnvironment = createHcpStateLocation({}, 'default', true);
  assert.equal(fromEnvironment.client.settings.hostname, 'cloud.example.test:8443');
  assert.equal(fromEnvironment.client.settings.organization, 'environment-org');
  assert.equal(fromEnvironment.client.settings.project, 'platform');
  assert.equal(fromEnvironment.remoteName, 'development');
  assert.match(hcpStateDisplayName(fromEnvironment), /^hcp:\/\/cloud\.example\.test:8443\/environment-org\/development$/u);
  process.env.TF_WORKSPACE = 'production';
  const named = createHcpStateLocation({ ...settings, workspaces: { name: 'production' } }, 'default', true);
  assert.equal(named.remoteName, 'production');
  assert.deepEqual(await listHcpWorkspaces(named), ['production']);

  assert.throws(() => createHcpStateLocation({ ...settings, workspaces: { prefix: '!team-' } }, 'blue', false),
    /configured HCP Terraform workspace name is invalid/u);
  assert.throws(() => createHcpStateLocation({ ...settings, workspaces: { tags: ['prod'] } }, 'default', false),
    /remote backend uses workspaces\.name or workspaces\.prefix/u);
  assert.equal(createHcpServiceClient('EXAMPLE.TEST').settings.hostname, 'example.test');
});

test('validates HCP discovery, API paths, state permissions, and workspace execution mode', async (t) => {
  let discovery = () => Response.json({ 'tfe.v2': 'https://example.test/api/v2' });
  let handler = async (url) => {
    if (url.pathname === '/.well-known/terraform.json') return discovery;
    if (url.pathname.endsWith('/organizations/org/workspaces/blue')) {
      return Response.json({ data: { id: 'ws-blue', attributes: { 'execution-mode': 'remote' }, relationships: {} } });
    }
    return new Response(null, { status: 404 });
  };
  const setHandler = useFetch(t, (url, options) => handler(url, options), () => discovery());

  const client = createHcpServiceClient('example.test', 'fixture-token');
  const stateLocation = location();
  await assert.rejects(hcpServiceRequest(client, 'https://example.test/api/v2-outside/resource'), /Invalid HCP Terraform API path/u);
  await assert.rejects(assertHcpLocalExecution(stateLocation), /must use Local execution mode/u);
  assert.equal((await hcpExecutionWorkspace(stateLocation)).id, 'ws-blue');

  handler = async (url) => {
    return new Response(null, { status: 404 });
  };
  discovery = () => new Response(null, { status: 503 });
  await assert.rejects(hcpServiceRequest(createHcpServiceClient('example.test', 'fixture-token'), 'ping'),
    /service discovery failed with HTTP 503/u);

  discovery = () => Response.json({ 'tfe.v2': '' });
  handler = async () => new Response(null, { status: 404 });
  await assert.rejects(hcpServiceRequest(createHcpServiceClient('example.test', 'fixture-token'), 'ping'),
    /does not provide the HCP Terraform API/u);

  handler = async (url) => {
    if (url.pathname.endsWith('/organizations/org/workspaces/blue')) {
      return Response.json({ data: { id: 'ws-blue', attributes: { permissions: { 'can-read-state-versions': false } }, relationships: {} } });
    }
    return new Response(null, { status: 404 });
  };
  discovery = () => Response.json({ 'tfe.v2': base });
  setHandler(handler);
  await assert.rejects(readHcpState(location()), /permission to read state versions is required/u);
});

test('writes HCP state with force metadata and records failed uploads', async (t) => {
  let failUpload = false;
  let uploaded;
  useFetch(t, async (url, options) => {
    if (url.pathname === '/.well-known/terraform.json') return Response.json({ 'tfe.v2': base });
    if (url.pathname.endsWith('/organizations/org/workspaces/blue')) {
      return Response.json({ data: { id: 'ws-blue', attributes: {}, relationships: {} } });
    }
    if (url.pathname.endsWith('/state-versions')) {
      uploaded = JSON.parse(options.body);
      return failUpload ? new Response('denied', { status: 403 }) : new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  });

  const stateLocation = location();
  stateLocation.lockId = 'fixture-lock';
  const validState = JSON.stringify({ version: 4, terraform_version: '1.9.0', serial: 0,
    lineage: '00000000-0000-4000-8000-000000000000', outputs: {}, resources: [] });
  await writeHcpState(stateLocation, validState, true);
  assert.equal(uploaded.data.attributes.force, true);
  assert.equal(uploaded.data.attributes.lineage.length > 0, true);

  failUpload = true;
  const failed = location();
  failed.lockId = 'fixture-lock';
  await assert.rejects(writeHcpState(failed, validState), /State upload failed.*HTTP 403/u);
  assert.equal(failed.uploadFailed, true);

  await assert.rejects(forceUnlockHcpState(location(), 'wrong-lock'), /lock ID must match/u);
});

test('handles failed state downloads and response-body cancellation errors', async (t) => {
  let downloadsFail = false;
  let cancelResponseBody = false;
  useFetch(t, async (url) => {
    if (url.pathname.endsWith('/organizations/org/workspaces/blue')) {
      return Response.json({ data: { id: 'ws-blue', attributes: {}, relationships: {} } });
    }
    if (url.pathname.endsWith('/current-state-version')) {
      return Response.json({ data: { id: 'state-version', attributes: {
        'hosted-state-download-url': 'https://example.test/download',
      } } });
    }
    if (url.pathname.endsWith('/download')) return new Response('unavailable', { status: downloadsFail ? 502 : 200 });
    if (url.pathname.endsWith('/denied') && cancelResponseBody) {
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array([1])); },
        cancel() { throw new Error('cancel failed'); },
      }), { status: 503 });
    }
    return new Response(null, { status: 404 });
  });

  const stateLocation = location();
  assert.equal(await readHcpState(stateLocation), 'unavailable');
  downloadsFail = true;
  await assert.rejects(readHcpState(location()), /state download failed with HTTP 502/u);

  cancelResponseBody = true;
  await assert.rejects(hcpServiceRequest(createHcpServiceClient('example.test', 'fixture-token'), 'denied'),
    /API GET failed with HTTP 503/u);
});
