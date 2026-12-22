import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyTestExecutionPlan } from '../dist/commands/planning.js';
import { loadConfiguration } from '../dist/config/loader.js';
import { buildExecutionPlanWithOutputs } from '../dist/operations/planning.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';
import { stateLocationForBackend } from '../dist/state/local-backend.js';

test('reports invalid local state before applying a test plan', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-test-plan-state-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const location = stateLocationForBackend(directory, 'local', {}, 'default');
  writeFileSync(location.filename, '');

  await assert.rejects(
    applyTestExecutionPlan({ directory }, location, new Map()),
    /error: Expected a JSON value/u,
  );
});

test('returns the current state for an unchanged test plan', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-test-plan-noop-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'terraform {}\n');
  const configuration = await loadConfiguration(directory);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const location = stateLocationForBackend(directory, 'local', {}, 'default');
  const plan = buildExecutionPlanWithOutputs(directory, 'default', location.filename, configuration, state).plan;
  assert.equal(plan.changed, false);

  const applied = await applyTestExecutionPlan(plan, location, new Map());
  assert.equal(applied.resources.length, 0);
});
