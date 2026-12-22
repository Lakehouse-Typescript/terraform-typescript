import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createHcpServiceClient,
  createHcpStateLocation,
  downloadHcpServiceArtifact,
  ensureHcpWorkspace,
  hcpApiRequest,
  hcpServiceRequest,
  hcpStateLocationForWorkspace,
  readHcpApiResource,
  readHcpDownload,
  readHcpRunLog,
  uploadHcpServiceConfiguration,
  acquireHcpStateLock,
  writeHcpState,
} from '../dist/state/hcp-backend.js';

const base = 'https://example.test/api/v2/';
const settings = { hostname: 'example.test', organization: 'org', token: 'fixture-token' };

function useFetch(t, handler) {
  const original = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === '/.well-known/terraform.json') {
      return Response.json({ 'tfe.v2': base });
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
