import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { checkConditions, lifecycleConditions, outputPreconditions } from '../dist/operations/conditions.js';
import { PlanningError } from '../dist/operations/planning-error.js';
import { booleanValue, objectValue, stringValue } from '../dist/runtime/value.js';

function precondition(condition, errorMessage) {
  const parsed = parseHcl(`output "result" {
  value = "ready"
  precondition {
    condition = ${condition}
    error_message = ${errorMessage}
  }
}`);
  assert.deepEqual(parsed.diagnostics, []);
  const output = parsed.body.items.find((item) => item.kind === 'block');
  const block = output?.body.items.find((item) => item.kind === 'block' && item.type === 'precondition');
  assert.ok(block);
  return block;
}

test('condition evaluation reports invalid types and failed expression evaluation', () => {
  assert.throws(() => checkConditions(
    [precondition('self', '"The condition failed."')], 'resource', 'precondition', {}, 'plan', stringValue('not-boolean'),
  ), /condition must be a boolean/);

  assert.throws(() => checkConditions(
    [precondition('self.flag', 'self')], 'resource', 'precondition', {}, 'plan',
    objectValue(new Map([['flag', booleanValue(true)]])),
  ), /error_message must be a string/);

  assert.throws(() => checkConditions(
    [precondition('self.missing.attribute', '"The condition failed."')], 'resource', 'precondition', {}, 'plan', stringValue('scalar'),
  ), /attribute|object|value/i);
});

test('lifecycle and output conditions reject malformed declarations and self references', () => {
  const resource = (body) => {
    const formatted = body.replace(/\s*;\s*/g, '\n').replace(/{/g, '{\n').replace(/}/g, '\n}\n');
    const parsed = parseHcl(`resource "terraform_data" "item" {\n  ${formatted}\n}`);
    assert.deepEqual(parsed.diagnostics, []);
    return parsed.body.items.find((item) => item.kind === 'block');
  };

  for (const body of [
    'lifecycle { create_before_destroy = var.enabled }',
    'lifecycle { prevent_destroy = var.enabled }',
    'lifecycle { unsupported = true }',
    'lifecycle { unsupported {} }',
    'lifecycle { precondition {} }',
    'lifecycle { precondition { condition = terraform_data.item.id != ""; error_message = "bad" } }',
    'lifecycle { precondition { condition = self.id != ""; error_message = "bad" } }',
    'lifecycle {} lifecycle {}',
  ]) {
    assert.throws(() => lifecycleConditions(resource(body)), PlanningError);
  }

  const outputSource = parseHcl(`output "result" {
  value = "ready"
  precondition {
    condition = self.value != ""
    error_message = "bad"
  }
}`);
  assert.deepEqual(outputSource.diagnostics, []);
  const output = outputSource.body.items.find((item) => item.kind === 'block');
  assert.throws(() => outputPreconditions(output), /self object is available only in postconditions/);
});
