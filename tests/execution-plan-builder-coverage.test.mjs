import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { buildExecutionPlanWithOutputs, readStoredOutputs } from '../dist/operations/planning.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';
import { numberType, unknownValue } from '../dist/runtime/value.js';

function configuration(source) {
  const parseResult = parseHcl(source, 'builder.tf');
  assert.deepEqual(parseResult.diagnostics, []);
  return { diagnostics: [], files: [{ parseResult }] };
}

function state(source = emptyStateSource()) {
  const result = parseStateFile(source);
  assert.ok(result.state);
  return result.state;
}

function build(source, planState = state(), options = {}) {
  return buildExecutionPlanWithOutputs(
    '/project',
    'default',
    '/project/terraform.tfstate',
    configuration(source),
    planState,
    options,
  );
}

test('validates planner mode and supported configuration blocks', () => {
  assert.throws(() => build('', state(), { refresh: false, refreshOnly: true }), /cannot be used together/);
  assert.throws(() => build('resource "example_item" "one" {}'), /requires a provider plugin/);
  assert.throws(() => build('unsupported "one" {}'), /Block type "unsupported" is not supported/);
  assert.throws(() => build('resource {}'), /requires a type and name label/);
  assert.throws(() => build('resource "terraform_data" "one" {}\nresource "terraform_data" "one" {}'), /declared more than once/);
  assert.throws(() => build('resource "terraform_data" "one" { input = module.missing.output }'), /depends on an undeclared module/);
});

test('defers unknown expansions and preserves instances excluded by targeting', () => {
  const deferred = build(`variable "count" { type = number }
resource "terraform_data" "item" {
  count = var.count
  input = "ready"
}
`, state(), {
    variables: new Map([['count', unknownValue(numberType)]]),
    deferUnknownExpansions: true,
  });
  assert.equal(deferred.plan.changes.length, 0);
  assert.equal(deferred.plan.changed, false);

  const initial = build('resource "terraform_data" "item" { input = "ready" }');
  const priorState = state(initial.plan.resulting_state);
  const excluded = build('resource "terraform_data" "item" { input = "changed" }', priorState, {
    targetSelection: {
      allowsBlock: () => true,
      allows: () => false,
      allowsVariable: () => true,
    },
  });
  assert.equal(excluded.plan.changes.length, 0);
  assert.equal(excluded.plan.changed, false);
});

test('builds destroy and refresh-only plans from stored terraform_data state', () => {
  const initial = build('resource "terraform_data" "item" { input = "ready" }');
  const priorState = state(initial.plan.resulting_state);
  const destroy = build('', priorState, { destroy: true });
  assert.deepEqual(destroy.plan.changes.map((change) => [change.address, change.action]), [
    ['terraform_data.item', 'delete'],
  ]);

  const refreshed = build('resource "terraform_data" "item" { input = "ready" }', priorState, { refreshOnly: true });
  assert.equal(refreshed.plan.planning_mode, 'refresh-only');
  assert.equal(refreshed.plan.changes.length, 0);
});

test('expands counted and keyed resources and honors forced replacement', () => {
  const counted = build(`resource "terraform_data" "item" {
  count = 2
  input = "ready"
}
`);
  assert.deepEqual(counted.plan.changes.map((change) => change.address), [
    'terraform_data.item[0]',
    'terraform_data.item[1]',
  ]);
  assert.ok(counted.plan.terraform_data_operations.every((operation) => operation.each_mode === 'list'));

  const keyed = build(`resource "terraform_data" "item" {
  for_each = { east = "one", west = "two" }
  input = each.value
}
`);
  assert.deepEqual(keyed.plan.changes.map((change) => change.address), [
    'terraform_data.item["east"]',
    'terraform_data.item["west"]',
  ]);
  assert.ok(keyed.plan.terraform_data_operations.every((operation) => operation.each_mode === 'map'));

  const priorState = state(build('resource "terraform_data" "item" { input = "ready" }').plan.resulting_state);
  const forced = build('resource "terraform_data" "item" { input = "ready" }', priorState, {
    forceReplaceAddresses: ['terraform_data.item'],
  });
  assert.equal(forced.plan.changes[0].action, 'replace');
  assert.equal(forced.plan.changes[0].reason, 'replace by request');
});

test('reads typed output snapshots and skips output values without an object payload', () => {
  const source = JSON.parse(emptyStateSource());
  source.outputs = {
    scalar: 'ignored',
    missing: { type: 'string' },
    secret: { value: 'hidden', type: 'string', sensitive: true },
  };
  const parsed = parseStateFile(JSON.stringify(source));
  assert.ok(parsed.state);
  const outputs = readStoredOutputs(parsed.state);
  assert.deepEqual([...outputs.keys()], ['secret']);
  assert.equal(outputs.get('secret').value.value, 'hidden');
  assert.equal(outputs.get('secret').sensitive, true);
});

test('ignores configuration files without a parsed body during local planning', () => {
  const projectState = state();
  const plan = build('', projectState);
  const withoutParsedFiles = buildExecutionPlanWithOutputs(
    '/project',
    'default',
    '/project/terraform.tfstate',
    { diagnostics: [], files: [{ filename: 'generated.tf', format: 'hcl', diagnostics: [] }] },
    projectState,
  );

  assert.deepEqual(withoutParsedFiles.plan.changes, plan.plan.changes);
  assert.deepEqual([...withoutParsedFiles.outputs], [...plan.outputs]);
});
