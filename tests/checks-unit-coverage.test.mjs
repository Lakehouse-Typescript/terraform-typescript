import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import {
  checkDataFailure,
  checkResultsFromState,
  checkResultsJson,
  checkResultsState,
  evaluateChecks,
} from '../dist/operations/checks.js';
import { PlanningError } from '../dist/operations/planning-error.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';
import { boolType, objectValue, stringValue, unknownValue, withEphemeral, withSensitive } from '../dist/runtime/value.js';

function check(source) {
  const parsed = parseHcl(`check "health" {\n${source}\n}`, 'checks-unit.tf');
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.body.items.find((item) => item.kind === 'block' && item.type === 'check');
}

function assertion(condition, errorMessage = '"Check failed."') {
  return `assert {\n  condition = ${condition}\n  error_message = ${errorMessage}\n}`;
}

function stateWithCheckResults(value) {
  const parsed = parseStateFile(emptyStateSource());
  assert.ok(parsed.state);
  const document = parsed.state.document;
  const property = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 0,
    lineage: '',
    outputs: {},
    resources: [],
    check_results: value,
  })).state?.document.properties.find((item) => item.key === 'check_results');
  assert.ok(property);
  document.properties.push(property);
  return parsed.state;
}

test('formats check data failures and records destroy and dependency failures', () => {
  const block = check(assertion('true', '"ready"'));
  assert.deepEqual(checkDataFailure(new Error('Provider local: Read failed: missing file'), block), {
    severity: 'warning',
    summary: 'Read failed',
    detail: 'missing file',
    range: block.range,
  });
  assert.equal(checkDataFailure('unavailable', block).summary, 'unavailable');

  const destroyed = evaluateChecks([block], {}, undefined, 'destroy');
  assert.deepEqual(destroyed.results, [{
    address: 'check.health', config_address: 'check.health', status: 'unknown', problems: [], instance: false,
  }]);
  assert.deepEqual(checkResultsJson(destroyed.results), [{
    address: { kind: 'check', name: 'health', to_display: 'check.health' }, status: 'unknown',
  }]);
  assert.deepEqual(checkResultsState(destroyed.results), [{
    object_kind: 'check', config_addr: 'check.health', status: 'unknown', objects: [],
  }]);

  const failure = { severity: 'warning', summary: 'Read failed', detail: 'missing file' };
  const dependent = evaluateChecks([block], {}, 'module.child["blue"]', 'plan', new Map([['health', failure]]));
  assert.equal(dependent.results[0].address, 'module.child["blue"].check.health');
  assert.equal(dependent.results[0].config_address, 'module.child.check.health');
  assert.deepEqual(dependent.diagnostics, [failure]);
  assert.deepEqual(dependent.results[0].problems, ['Read failed: missing file']);
});

test('evaluates known, unknown, sensitive, ephemeral, and invalid check expressions', () => {
  const passing = evaluateChecks([check(assertion('true', '"  ready  "'))], {}, undefined, 'apply');
  assert.equal(passing.results[0].status, 'pass');
  assert.deepEqual(passing.diagnostics, []);
  assert.deepEqual(passing.results[0].problems, []);

  const pending = evaluateChecks([check(assertion('var.pending'))], {
    var: objectValue(new Map([['pending', unknownValue(boolType)]])),
  }, undefined, 'apply');
  assert.equal(pending.results[0].status, 'unknown');
  assert.deepEqual(pending.diagnostics, []);
  const plannedPending = evaluateChecks([check(assertion('var.pending'))], {
    var: objectValue(new Map([['pending', unknownValue(boolType)]])),
  }, undefined, 'plan');
  assert.equal(plannedPending.results[0].status, 'unknown');
  assert.match(plannedPending.diagnostics[0].summary, /known after apply/u);

  const sensitiveMessage = evaluateChecks([check(assertion('false', 'var.message'))], {
    var: objectValue(new Map([['message', withSensitive(stringValue('private'), true)]])),
  }, undefined, 'plan');
  assert.equal(sensitiveMessage.results[0].status, 'fail');
  assert.match(sensitiveMessage.diagnostics[0].summary, /sensitive values/u);
  assert.deepEqual(sensitiveMessage.results[0].problems, []);

  const ephemeralMessage = evaluateChecks([check(assertion('false', 'var.message'))], {
    var: objectValue(new Map([['message', withEphemeral(stringValue('temporary'), true)]])),
  }, undefined, 'apply');
  assert.match(ephemeralMessage.diagnostics[0].summary, /ephemeral values/u);

  assert.throws(() => evaluateChecks([check(assertion('true', 'null'))], {}, undefined, 'plan'),
    (error) => error instanceof PlanningError && /must be a non-null string/u.test(error.message));
  assert.throws(() => evaluateChecks([check(assertion('null', '"message"'))], {}, undefined, 'apply'),
    (error) => error instanceof PlanningError && /not null/u.test(error.message));
  assert.throws(() => evaluateChecks([check(assertion('missing()'))], {}, undefined, 'plan'),
    (error) => error instanceof PlanningError && /unknown function/u.test(error.message));
  assert.throws(() => evaluateChecks([check(assertion('true', 'missing()'))], {}, undefined, 'plan'),
    (error) => error instanceof PlanningError && /Invalid error message/u.test(error.message));
});

test('loads state check results and filters malformed entries and objects', () => {
  assert.deepEqual(checkResultsFromState(parseStateFile(emptyStateSource()).state), []);
  assert.deepEqual(checkResultsFromState(stateWithCheckResults('not an array')), []);
  const state = stateWithCheckResults([
    null,
    { object_kind: 'output', config_addr: 'output.result', objects: [] },
    { object_kind: 'check', config_addr: 'check.health', objects: [
      null,
      { object_addr: 42, status: 'pass' },
      { object_addr: 'check.health[0]', status: 'stale' },
      { object_addr: 'check.health["west"]', status: 'fail', failure_messages: ['bad', 4] },
      { object_addr: 'check.health["east"]', status: 'pass' },
    ] },
    { object_kind: 'check', config_addr: 'check.empty', objects: [] },
  ]);
  assert.deepEqual(checkResultsFromState(state), [
    { address: 'check.health["west"]', config_address: 'check.health', status: 'fail', problems: ['bad'] },
    { address: 'check.health["east"]', config_address: 'check.health', status: 'pass', problems: [] },
  ]);
  const json = checkResultsJson([
    { address: 'module.z.check.health[1]', config_address: 'module.z.check.health', status: 'pass', problems: [] },
    { address: 'module.z.check.health[0]', config_address: 'module.z.check.health', status: 'fail', problems: ['bad'] },
  ]);
  assert.equal(json[0].status, 'fail');
  assert.deepEqual(json[0].instances.map((item) => item.address.to_display), [
    'module.z.check.health[0]', 'module.z.check.health[1]',
  ]);
});
