import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { resolveSavedPlanVariables } from '../dist/commands/planning.js';
import { parseVariableValue } from '../dist/config/variables.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { dynamicType, nullValue, objectValue, stringValue, unknownValue } from '../dist/runtime/value.js';

function directoryFor(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-saved-plan-variable-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function blocks(source) {
  const parsed = parseHcl(source, 'variables.tf');
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.body.items.filter((item) => item.kind === 'block');
}

function variableValues(values) {
  return Buffer.from(encodeDynamicValue(objectValue(new Map(Object.entries(values))), dynamicType).msgpack).toString('base64');
}

function dynamicValue(value) {
  return Buffer.from(encodeDynamicValue(value, dynamicType).msgpack).toString('base64');
}

function argument(name, value) {
  return { kind: 'argument', name, value: typeof value === 'string' ? parseVariableValue(value) : value };
}

test('saved plans without variable metadata distinguish no inputs from invalid supplied inputs', async (t) => {
  const directory = directoryFor(t);
  const noInputs = await resolveSavedPlanVariables({ directory }, { directory, variableArguments: [] });
  assert.equal(noInputs, undefined);

  await assert.rejects(resolveSavedPlanVariables({ directory }, {
    directory,
    variableArguments: [argument('name', 'value')],
  }), /does not include variable metadata/u);
  await assert.rejects(resolveSavedPlanVariables({ directory, ephemeral_values_present: true }, {
    directory,
    variableArguments: [],
  }), /runtime metadata needed for ephemeral values/u);
  await assert.rejects(resolveSavedPlanVariables({ directory, apply_time_variables: ['token'] }, {
    directory,
    variableArguments: [],
  }), /runtime metadata needed for ephemeral values/u);
});

test('saved plans reject stale, malformed, and invalid native variable metadata', async (t) => {
  const directory = directoryFor(t);
  const variableBlocks = blocks(`variable "name" {
  type = string
  default = "one"
}`);
  const base = {
    directory,
    variable_blocks: variableBlocks,
    variable_values: variableValues({ name: stringValue('one') }),
  };
  const options = { directory, variableArguments: [] };

  await assert.rejects(resolveSavedPlanVariables({
    ...base,
    ephemeral_values_present: true,
  }, options), /predates safe ephemeral-value handling/u);
  await assert.rejects(resolveSavedPlanVariables({
    ...base,
    variable_values: dynamicValue(unknownValue()),
  }, options), /invalid variable metadata/u);
  await assert.rejects(resolveSavedPlanVariables({ ...base, ephemeral_variables: ['token'] }, {
    directory,
    variableArguments: [argument('not_declared', 'value')],
  }, true), /Cannot set variable "not_declared"/u);
  await assert.rejects(resolveSavedPlanVariables({ ...base }, {
    directory,
    variableArguments: [argument('name', 'one')],
  }, true), /Variables cannot be changed/u);
  await assert.rejects(resolveSavedPlanVariables({ ...base }, {
    directory,
    variableArguments: [argument('name', 'two')],
  }), /Cannot change variable "name"/u);

  const same = await resolveSavedPlanVariables({ ...base }, {
    directory,
    variableArguments: [argument('name', 'one')],
  });
  assert.equal(same.get('name').value, 'one');
});

test('saved plans validate apply-time ephemeral variables and explicit file inputs', async (t) => {
  const directory = directoryFor(t);
  const variableBlocks = blocks(`variable "name" {
  type = string
  default = "one"
}
variable "token" {
  type = string
  ephemeral = true
}
`);
  const base = {
    directory,
    variable_blocks: variableBlocks,
    variable_values: variableValues({ name: stringValue('one'), token: nullValue() }),
    ephemeral_variables: ['token'],
    apply_time_variables: ['token'],
    ephemeral_values_scrubbed: true,
  };

  await assert.rejects(resolveSavedPlanVariables(base, { directory, variableArguments: [] }),
    /Ephemeral variable "token" must be set again/u);
  await assert.rejects(resolveSavedPlanVariables(base, {
    directory,
    variableArguments: [argument('token', nullValue())],
  }), /Ephemeral variable "token" must be set again/u);
  const applied = await resolveSavedPlanVariables(base, {
    directory,
    variableArguments: [argument('token', 'secret')],
  });
  assert.equal(applied.get('token').value, 'secret');

  const plannedTime = { ...base, apply_time_variables: [] };
  await assert.rejects(resolveSavedPlanVariables(plannedTime, {
    directory,
    variableArguments: [argument('token', 'late')],
  }), /was not set during planning/u);
  const file = join(directory, 'apply.tfvars');
  writeFileSync(file, 'token = "from-file"\n');
  const fromFile = await resolveSavedPlanVariables(base, {
    directory,
    variableArguments: [{ kind: 'file', filename: 'apply.tfvars' }],
  });
  assert.equal(fromFile.get('token').value, 'from-file');

  const nativePlan = {
    ...base,
    variable_values: variableValues({ name: stringValue('one'), token: nullValue() }),
  };
  const nativeApplied = await resolveSavedPlanVariables(nativePlan, {
    directory,
    variableArguments: [argument('token', 'native-secret')],
  }, true);
  assert.equal(nativeApplied.get('token').value, 'native-secret');

  const untypedVariable = {
    ...base,
    variable_blocks: blocks(`variable "inferred_token" {
  ephemeral = true
}`),
    variable_values: variableValues({ inferred_token: nullValue() }),
    ephemeral_variables: ['inferred_token'],
    apply_time_variables: ['inferred_token'],
  };
  const inferred = await resolveSavedPlanVariables(untypedVariable, {
    directory,
    variableArguments: [argument('inferred_token', 'inferred-secret')],
  });
  assert.equal(inferred.get('inferred_token').value, 'inferred-secret');

  const previous = process.env.TF_VAR_token;
  process.env.TF_VAR_token = 'automatic-secret';
  try {
    const automatic = await resolveSavedPlanVariables(base, { directory, variableArguments: [] });
    assert.equal(automatic.get('token').value, 'automatic-secret');
  } finally {
    if (previous === undefined) delete process.env.TF_VAR_token;
    else process.env.TF_VAR_token = previous;
  }

  const withoutApplyTimeList = { ...base };
  delete withoutApplyTimeList.apply_time_variables;
  const automaticWithDefaultTime = await resolveSavedPlanVariables(withoutApplyTimeList, {
    directory,
    variableArguments: [],
  });
  assert.equal(automaticWithDefaultTime.get('token').state, 'null');
});
