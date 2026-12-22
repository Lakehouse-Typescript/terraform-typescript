import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl, parseHclExpression } from '../dist/hcl/parser.js';
import { expectedTestFailures, matchingExpectedFailure } from '../dist/commands/test-expected-failures.js';
import {
  testModuleBlock,
  testModuleKey,
  testModuleSource,
  testOverrideDuring,
  testParallel,
  testStateKey,
} from '../dist/commands/test-run-values.js';
import { createTestSchedule, resolveTestVariables } from '../dist/commands/test-schedule.js';
import { testOverridesForBodies } from '../dist/commands/test-overrides.js';

function expression(source) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.expression);
  return parsed.expression;
}

function blocks(source) {
  const parsed = parseHcl(source);
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.body.items.filter((item) => item.kind === 'block');
}

test('test run helpers validate constants and module sources', () => {
  assert.equal(testStateKey(undefined), '');
  assert.equal(testStateKey(expression('"shared"')), 'shared');
  assert.throws(() => testStateKey(expression('null')), /known, non-null string/);

  assert.equal(testParallel(undefined), false);
  assert.equal(testParallel(undefined, true), true);
  assert.equal(testParallel(expression('true')), true);
  assert.throws(() => testParallel(expression('null')), /known, non-null boolean/);

  assert.equal(testOverrideDuring(undefined), 'apply');
  assert.equal(testOverrideDuring(expression('plan')), 'plan');
  assert.equal(testOverrideDuring(expression('apply')), 'apply');
  assert.throws(() => testOverrideDuring(expression('"plan"')), /unquoted keyword/);

  const module = blocks(`run "module_run" {
  module "child" {
    source = "./child"
  }
}`)[0];
  assert.equal(testModuleBlock(module).labels[0], 'child');
  assert.equal(testModuleBlock(blocks('run "plain" {}')[0]), undefined);
  assert.equal(testModuleSource(testModuleBlock(module)), './child');
  assert.throws(() => testModuleSource(blocks('module "missing" {}')[0]), /requires a source argument/);
  assert.throws(() => testModuleSource(blocks('module "empty" { source = "" }')[0]), /non-empty constant string/);
  assert.equal(testModuleKey('/project', '/project/tests/basic.tftest.hcl', blocks('run "valid_name" {}')[0]),
    'test.tests.basic.valid_name');
  assert.throws(() => testModuleKey('/project', '/project/tests/basic.tftest.hcl', blocks('run {}')[0]), /valid name/);
});

test('test schedules follow run references, variable chains, and mapped providers', () => {
  const testFile = blocks(`
variables {
  first = "east"
  second = var.first
}
provider "example" {
  alias = "west"
  region = var.second
}
run "explicit" {
  state_key = "shared"
}
run "module" {
  module "child" {
    source = "./child"
  }
}
run "first" {
  command = plan
  parallel = true
}
run "second" {
  parallel = true
  providers = { example = example.west }
  assert {
    condition = run["first"].output == var.second
    error_message = "the earlier run and variable should be available"
  }
}
`);
  const root = blocks(`
terraform {
  required_providers {
    example = { source = "registry.terraform.io/acme/example" }
  }
}
provider "example" {
  alias = "west"
  region = var.region
}
provider "example" {
  region = var.region
}
provider "custom" {
  region = var.region
}
provider "example" {
  alias = var.region
}
resource "example_item" "item" {
  provider = example.west
}
resource "example_item" "inferred" {}
resource "unrelated_item" "unmatched" {}
terraform {
  required_providers {
    custom = { source = "registry.terraform.io/acme/example" }
  }
}
check "source_check" {
  data "example_lookup" "probe" {
    name = "probe"
  }
  assert {
    condition = data.example_lookup.probe.id != ""
    error_message = "the data source should be checked"
  }
}
`);
  const schedule = createTestSchedule(testFile, root);
  const second = schedule.runs.find((run) => run.name === 'second');
  assert.equal(schedule.runs.find((run) => run.name === 'explicit').stateKey, 'shared');
  assert.equal(schedule.runs.find((run) => run.name === 'module').stateKey, './child');
  assert.deepEqual(second.dependencies, ['explicit', 'module', 'first']);
  assert.deepEqual([...second.variables].sort(), ['first', 'second']);

  const values = resolveTestVariables(new Map(), schedule.variables, second.variables, new Map());
  assert.equal(values.get('first').value, 'east');
  assert.equal(values.get('second').value, 'east');
  assert.throws(() => resolveTestVariables(new Map(), new Map([
    ['left', expression('var.right')], ['right', expression('var.left')],
  ]), new Set(['left']), new Map()), /Cycle in test variables/);

  const invalidReference = blocks(`run "bad" {
  assert {
    condition = run[0].output == "value"
    error_message = "run indexes must be named"
  }
}`);
  assert.throws(() => createTestSchedule(invalidReference, []), /must name a specific object/);
  const unnamed = createTestSchedule(blocks(`run {}
run "after" {}`), []);
  assert.equal(unnamed.runs[0].name, '<unnamed>');
  assert.deepEqual(unnamed.runs[1].dependencies, ['<unnamed>']);
  createTestSchedule(blocks('run "mapped" { providers = { example = example } }'),
    blocks('provider "example" {}'));
  createTestSchedule(blocks(`provider "example" {}
provider "example" { alias = var.region }
run "mapped" { providers = { example = example } }`), []);
  const unlabeledProvider = { ...blocks('provider "example" {}')[0], labels: [] };
  createTestSchedule([unlabeledProvider, ...blocks('run "mapped" { providers = { example = example } }')], []);
  createTestSchedule(blocks('run "indexed" { providers = { example = example["west"] } }'),
    blocks('provider "example" { alias = "west" }'));
  assert.throws(() => createTestSchedule(blocks(`run "missing" {
  assert {
    condition = run.unknown.output == "value"
    error_message = "unknown run references should fail"
  }
}`), []), /unknown test run/);
  assert.throws(() => createTestSchedule(blocks(`variables {
  first = var.second
  second = var.first
}
run "cycle" {
  assert {
    condition = var.first != ""
    error_message = "variable cycles should fail"
  }
}`), []), /Cycle in test variables/);
  assert.throws(() => createTestSchedule(blocks(`run "first" {
  assert {
    condition = run.second.output == "value"
    error_message = "run cycles should fail"
  }
}
run "second" {
  assert {
    condition = run.first.output == "value"
    error_message = "run cycles should fail"
  }
}`), []), /Cycle in test runs/);
});

test('test override and expected-failure helpers reject invalid object targets', () => {
  const overrideItems = parseHcl(`override_resource {
  target = terraform_data.item
  values = null
}`).body.items;
  assert.throws(() => testOverridesForBodies([overrideItems], '/project'), /must be an object/);
  assert.throws(() => testOverridesForBodies([parseHcl('override_resource {\n  values = {}\n}').body.items], '/project'),
    /requires a target/);
  assert.throws(() => testOverridesForBodies([parseHcl(`override_resource {
  target = data.example_lookup.item
}`).body.items], '/project'), /cannot target/);
  assert.throws(() => testOverridesForBodies([parseHcl(`override_module {
  target = module.child
  outputs = null
}`).body.items], '/project'), /outputs argument.*must be an object/);
  const withoutValues = testOverridesForBodies([parseHcl(`override_resource {
  target = terraform_data.empty
}`).body.items], '/project', 'plan');
  assert.equal(withoutValues.get('terraform_data.empty').values.size, 0);
  assert.equal(withoutValues.get('terraform_data.empty').during, 'plan');
  assert.equal(testOverridesForBodies([overrideItems], '/project', 'apply', new Map([['terraform_data.item', {}]])).size, 0);
  assert.throws(() => expectedTestFailures(expression('[module.child.terraform_data.item]')),
    /root module/);
  assert.throws(() => expectedTestFailures(expression('[1]')), /refer to a checkable object/);
  assert.equal(matchingExpectedFailure('module.child.terraform_data.item', ['terraform_data.item']), undefined);
  assert.equal(matchingExpectedFailure('terraform_data.item[0]', ['terraform_data.item']), 'terraform_data.item');
  assert.equal(matchingExpectedFailure('terraform_data.other', ['terraform_data.item']), undefined);
});
