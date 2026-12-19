import assert from 'node:assert/strict';
import test from 'node:test';
import { createHcpStateLocation } from '../dist/state/hcp-backend.js';
import { hcpRemoteWorkspace, hcpRunLogs, readHcpRun, waitHcpRun } from '../dist/operations/hcp-remote.js';
import { fixtureFetch } from './fixtures/hcp-api.mjs';

async function fixture(t) {
  const state = {
    workspaces: { production: { name: 'production', mode: 'remote' } }, events: [],
    runs: { 'run-1': { id: 'run-1', workspace: 'ws-production', status: 'pending', changed: true, attributes: {} } },
    structuredPlanLogs: [
      { type: 'planned_change', '@message': 'Planned resource' },
      { type: 'diagnostic', '@message': 'Warning from provider' },
      { type: 'change_summary', '@message': 'Plan summary' },
    ].map(JSON.stringify).join('\n'),
  };
  const original = globalThis.fetch;
  globalThis.fetch = fixtureFetch(() => state, () => {});
  t.after(() => { globalThis.fetch = original; });
  const location = createHcpStateLocation({
    hostname: 'example.test', organization: 'org', token: 'fixture-token', workspaces: { name: 'production' },
  }, 'default', false);
  const context = await hcpRemoteWorkspace(location);
  return { state, context, run: await readHcpRun(context, 'run-1') };
}

test('cancels a pending run after the workspace lock timeout', async (t) => {
  const { state, context, run } = await fixture(t);
  await assert.rejects(waitHcpRun(context, run, 'plan', 5), /Timed out.*was canceled/);
  assert.equal(state.runs['run-1'].status, 'canceled');
  assert.ok(state.events.some((event) => event.path.endsWith('/actions/cancel')));
});

test('keeps diagnostics and avoids repeating structured plan events', async (t) => {
  const { context, run } = await fixture(t);
  const json = await hcpRunLogs(context, run, 'plan', true, true);
  assert.deepEqual(json.trim().split('\n').map(JSON.parse).map((item) => item.type), ['diagnostic']);
  const human = await hcpRunLogs(context, run, 'plan', false, true);
  assert.match(human, /Warning from provider/);
  assert.doesNotMatch(human, /Planned resource|Plan summary/);
  assert.match(await hcpRunLogs(context, run, 'plan', false), /Planned resource/);
});
