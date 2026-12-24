import assert from 'node:assert/strict';
import test from 'node:test';
import { createHcpStateLocation } from '../dist/state/hcp-backend.js';
import {
  approveHcpRun, assertHcpRunSucceeded, discardHcpRun, hcpPlanJson, hcpRemoteWorkspace, hcpRunLogs, readHcpRun,
  waitHcpRun,
} from '../dist/operations/hcp-remote.js';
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

test('handles workspace modes, terminal run states and runs without plan artifacts', async (t) => {
  const { state, context, run } = await fixture(t);

  state.workspaces.production.mode = 'local';
  assert.equal(await hcpRemoteWorkspace(context.location), undefined);
  state.workspaces.production.mode = 'agent';
  assert.equal((await hcpRemoteWorkspace(context.location)).workspace.id, 'ws-production');
  state.workspaces.production.mode = 'unknown';
  await assert.rejects(hcpRemoteWorkspace(context.location), /unknown workspace execution mode/);

  state.omitRunStatus = true;
  await assert.rejects(readHcpRun(context, 'run-1'), /without a status/);
  state.omitRunStatus = false;
  state.invalidRunActions = true;
  const withoutActions = await readHcpRun(context, 'run-1');
  assert.equal(withoutActions.confirmable, false);
  assert.equal(withoutActions.discardable, false);
  assert.equal(withoutActions.cancelable, false);
  state.invalidRunActions = false;
  state.omitLogUrl = true;
  assert.equal(await hcpRunLogs(context, run, 'plan', false), '');
  state.omitLogUrl = false;

  assert.doesNotThrow(() => assertHcpRunSucceeded({ ...run, status: 'applied' }));
  assert.throws(() => assertHcpRunSucceeded({ ...run, status: 'errored' }), /ended or requires attention/);
  await discardHcpRun(context, { ...run, discardable: false });
  assert.equal(state.events.some((event) => event.path.endsWith('/actions/discard')), false);
  context.workspace.attributes.permissions = [];
  await assert.rejects(approveHcpRun(context, run), /no longer available for approval/);

  state.runs['run-1'].status = 'unrecognized';
  await assert.rejects(waitHcpRun(context, await readHcpRun(context, 'run-1'), 'plan'), /unrecognized run status/);

  state.omitRunPlan = true;
  const withoutPlan = await readHcpRun(context, 'run-1');
  assert.equal(withoutPlan.planId, undefined);
  assert.equal(await hcpRunLogs(context, withoutPlan, 'plan', false), '');
  assert.equal(await hcpRunLogs(context, withoutPlan, 'apply', false), '');
  await assert.rejects(hcpPlanJson(context, withoutPlan, false), /run has no plan/);
});
