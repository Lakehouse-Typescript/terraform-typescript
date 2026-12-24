import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { checkConditions, lifecycleConditions, outputPreconditions } from '../dist/operations/conditions.js';
import { PlanningError } from '../dist/operations/planning-error.js';
import { boolType, booleanValue, nullValue, objectValue, stringValue, unknownValue, withEphemeral } from '../dist/runtime/value.js';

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
    'lifecycle "named" {}',
  ]) {
    assert.throws(() => lifecycleConditions(resource(body)), PlanningError);
  }

  for (const argument of ['create_before_destroy', 'prevent_destroy', 'ignore_changes', 'replace_triggered_by']) {
    const duplicate = parseHcl(`resource "terraform_data" "item" {
  lifecycle {
    ${argument} = ${argument === 'ignore_changes' || argument === 'replace_triggered_by' ? '[]' : 'true'}
    ${argument} = ${argument === 'ignore_changes' || argument === 'replace_triggered_by' ? '[]' : 'false'}
  }
}`);
    const block = duplicate.body.items.find((item) => item.kind === 'block');
    assert.ok(block);
    assert.throws(() => lifecycleConditions(block), /specified more than once/);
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

  const nestedSource = parseHcl(`output "result" {
  value = "ready"
  precondition {
    condition = true
    error_message = "bad"
    nested {}
  }
}`);
  assert.deepEqual(nestedSource.diagnostics, []);
  const nestedOutput = nestedSource.body.items.find((item) => item.kind === 'block');
  assert.throws(() => outputPreconditions(nestedOutput), /accepts only condition and error_message arguments/);

  const labeledCondition = parseHcl(`output "result" {
  value = "ready"
  precondition "named" {
    condition = self.value != ""
    error_message = "bad"
  }
}`);
  const labeledOutput = labeledCondition.body.items.find((item) => item.kind === 'block');
  assert.throws(() => outputPreconditions(labeledOutput), /condition block does not accept labels/);

  const duplicateSource = parseHcl(`output "result" {
  value = "ready"
  precondition {
    condition = true
    condition = false
    error_message = "bad"
  }
}`);
  assert.deepEqual(duplicateSource.diagnostics.map((diagnostic) => diagnostic.summary), ['Duplicate argument']);
  const duplicateOutput = duplicateSource.body.items.find((item) => item.kind === 'block');
  assert.throws(() => outputPreconditions(duplicateOutput), /Argument "condition" is specified more than once/);
});

test('condition evaluation rejects nulls and unknown apply-time results', () => {
  assert.throws(() => checkConditions(
    [precondition('self', '"The message cannot be null."')], 'resource', 'precondition', {}, 'plan', nullValue(),
  ), /condition must be a boolean, not null/);

  assert.throws(() => checkConditions(
    [precondition('var.ready', 'var.message')], 'resource', 'precondition', {
      var: objectValue(new Map([['ready', booleanValue(true)], ['message', nullValue()]])),
    }, 'plan', undefined,
  ), /error_message cannot be null/);

  assert.throws(() => checkConditions(
    [precondition('var.ready', '"Still pending."')], 'resource', 'precondition', {
      var: objectValue(new Map([['ready', unknownValue(boolType)]])),
    }, 'apply',
  ), /still unknown during apply/);
});

test('reports ephemeral messages and rejects self-references for non-resource owners', () => {
  const diagnostics = [];
  const self = objectValue(new Map([
    ['flag', booleanValue(true)],
    ['message', withEphemeral(stringValue('private'), true)],
  ]));
  assert.equal(checkConditions(
    [precondition('self.flag', 'self.message')], 'resource', 'precondition', {}, 'plan', self, diagnostics,
  ), false);
  assert.deepEqual(diagnostics.map((item) => item.summary), ['Error message refers to ephemeral values']);

  const parsed = parseHcl(`data "example" "item" {
  lifecycle {
    postcondition {
      condition = data.example.item.id != ""
      error_message = "The data source must contain an ID."
    }
  }
}`);
  assert.deepEqual(parsed.diagnostics, []);
  const data = parsed.body.items.find((item) => item.kind === 'block');
  assert.throws(() => lifecycleConditions(data), /may not refer to itself/);
});

test('requires the condition argument when evaluating an unchecked condition block', () => {
  const parsed = parseHcl(`output "result" {
  precondition { error_message = "unreachable" }
}`);
  const output = parsed.body.items.find((item) => item.kind === 'block');
  const condition = output.body.items.find((item) => item.kind === 'block');
  assert.throws(() => checkConditions([condition], 'output', 'precondition', {}, 'plan'), /requires the condition argument/);
});
