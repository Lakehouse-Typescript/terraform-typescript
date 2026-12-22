import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parseInvokeActionAddress, parseActionTrigger } from '../dist/operations/action-triggers.js';
import { parseHcl } from '../dist/hcl/parser.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const provider = process.env.TERRAFORM_TEST_ACTION_PROVIDER;
const reference = process.env.TERRAFORM_REFERENCE;

function run(directory, args, useReference = false, status = 0, extraEnv = {}) {
  const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1',
      TF_CLI_CONFIG_FILE: join(directory, 'cli.tfrc'), ...extraEnv },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

function fixture(t, config) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-actions-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = join(directory, '.terraform/providers/registry.terraform.io/example/test/0.1.0',
    `${process.platform === 'win32' ? 'windows' : process.platform}_${process.arch === 'x64' ? 'amd64' : process.arch}`);
  mkdirSync(bin, { recursive: true });
  const executable = join(bin, `terraform-provider-test_v0.1.0${process.platform === 'win32' ? '.exe' : ''}`);
  if (process.platform === 'win32') {
    cpSync(resolve(provider), executable);
  } else {
    const quoted = resolve(provider).replaceAll("'", "'\\''");
    writeFileSync(executable, `#!/bin/sh\nexec '${quoted}' "$@"\n`, { mode: 0o755 });
  }
  lockProviderFixture(directory, 'registry.terraform.io/example/test');
  writeFileSync(join(directory, 'cli.tfrc'), `provider_installation {\n  dev_overrides {\n    "registry.terraform.io/example/test" = ${JSON.stringify(bin)}\n  }\n  direct {}\n}\n`);
  writeFileSync(join(directory, 'main.tf'), `terraform {\n  required_providers {\n    test = { source = "example/test" }\n  }\n}\n${config.replaceAll('__EVENTS__', join(directory, 'events').replaceAll('\\', '/'))}`);
  return directory;
}

function events(directory) {
  try { return readFileSync(join(directory, 'events'), 'utf8').trim().split('\n'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

test('action addresses and trigger syntax are validated', () => {
  for (const address of ['action.test_record.run', 'action.test_record.run[2]',
    'module.child["a.b"].module.inner[0].action.test_record.run["x"]']) {
    assert.equal(parseInvokeActionAddress(address), address);
  }
  for (const address of ['test_record.run', 'action.test_record', 'action.test_record.run[var.key]',
    'module.child', 'action.test_record.run[*]']) {
    assert.throws(() => parseInvokeActionAddress(address));
  }
  const parse = (events, actions, failure = 'halt') => {
    const result = parseHcl(`resource "terraform_data" "x" {\n lifecycle {\n action_trigger {\n events = ${events}\n actions = ${actions}\n on_failure = ${failure}\n }\n }\n}`, 'test.tf');
    assert.deepEqual(result.diagnostics, []);
    return result.body.items[0].body.items[0].body.items[0];
  };
  assert.equal(parseActionTrigger(parse('[before_create, after_update]', '[action.test_record.run]')).events.length, 2);
  for (const [eventList, actionList, failure] of [
    ['[before_create, before_create]', '[action.test_record.run]', 'halt'],
    ['[unknown]', '[action.test_record.run]', 'halt'],
    ['[after_create]', '[]', 'halt'],
    ['[after_create]', '[test_record.run]', 'halt'],
    ['[after_create]', '[action.test_record.run]', 'invalid'],
  ]) assert.throws(() => parseActionTrigger(parse(eventList, actionList, failure)));
});

function lifecycle(t, useReference, protocol = '6') {
  const directory = fixture(t, `
variable "value" { default = "one" }
variable "generation" { default = 1 }
action "test_record" "before" {
  for_each = toset(["a", "b"])
  config {
    path = "__EVENTS__"
    message = "before-\${each.key}"
  }
}
action "test_record" "after" {
  for_each = toset(["a", "b"])
  config {
    path = "__EVENTS__"
    message = "after-\${each.key}-\${caller.input}"
  }
}
resource "terraform_data" "item" {
  for_each = toset(["a", "b"])
  input = var.value
  triggers_replace = var.generation
  lifecycle {
    action_trigger {
      events = [before_create, before_update, before_destroy]
      actions = [action.test_record.before[each.key]]
    }
    action_trigger {
      events = [after_create, after_update, after_destroy]
      actions = [action.test_record.after[each.key]]
    }
  }
}
`);
  const env = { FIXTURE_PROTOCOL: protocol };
  run(directory, ['validate'], useReference, 0, env);
  run(directory, ['plan', '-out=plan'], useReference, 0, env);
  const plan = JSON.parse(run(directory, ['show', '-json', 'plan'], useReference, 0, env).stdout);
  assert.equal(plan.action_invocations.length, 4);
  assert.deepEqual(plan.action_invocations.map((action) => action.lifecycle_action_trigger.action_trigger_event).sort(),
    ['AfterCreate', 'AfterCreate', 'BeforeCreate', 'BeforeCreate']);
  assert.ok(plan.action_invocations.find((action) => action.name === 'after').config_unknown);
  run(directory, ['apply', 'plan'], useReference, 0, env);
  const initial = events(directory);
  assert.equal(initial.length, 4);
  for (const key of ['a', 'b']) assert.ok(initial.indexOf(`before-${key}`) < initial.indexOf(`after-${key}-one`));
  run(directory, ['apply', '-auto-approve', '-var=value=two'], useReference, 0, env);
  const updated = events(directory).slice(4);
  assert.equal(updated.length, 4);
  for (const key of ['a', 'b']) assert.ok(updated.indexOf(`before-${key}`) < updated.indexOf(`after-${key}-two`));
  run(directory, ['destroy', '-auto-approve', '-var=value=two'], useReference, 0, env);
  const destroyed = events(directory).slice(8);
  assert.equal(destroyed.length, 4);
  for (const key of ['a', 'b']) assert.ok(destroyed.indexOf(`before-${key}`) < destroyed.indexOf(`after-${key}-two`));
}

function direct(t, useReference) {
  const directory = fixture(t, `
resource "terraform_data" "unrelated" { input = "initial" }
action "test_record" "run" {
  count = 2
  config {
    path = "__EVENTS__"
    message = "run-\${count.index}"
  }
}
`);
  run(directory, ['plan', '-invoke=action.test_record.run[1]', '-out=plan'], useReference);
  const plan = JSON.parse(run(directory, ['show', '-json', 'plan'], useReference).stdout);
  assert.equal(plan.action_invocations.length, 1);
  assert.equal(plan.action_invocations[0].address, 'action.test_record.run[1]');
  assert.deepEqual(plan.action_invocations[0].invoke_action_trigger, {});
  assert.deepEqual(plan.resource_changes ?? [], []);
  run(directory, ['apply', 'plan'], useReference);
  assert.deepEqual(events(directory), ['run-1']);
  run(directory, ['plan', '-invoke=action.test_record.missing'], useReference, 1);
}

test('provider actions run in lifecycle order', { skip: !provider }, (t) => lifecycle(t, false));
test('protocol 5 provider actions run in lifecycle order', { skip: !provider }, (t) => lifecycle(t, false, '5'));
test('direct action invocation runs only the selected instance', { skip: !provider }, (t) => direct(t, false));
test('Terraform lifecycle action behavior', { skip: !provider || !reference }, (t) => lifecycle(t, true));
test('Terraform direct action behavior', { skip: !provider || !reference }, (t) => direct(t, true));

function directWithTarget(t, useReference) {
  const directory = fixture(t, `
resource "terraform_data" "seed" { input = "seed" }
resource "terraform_data" "other" { input = "other" }
action "test_record" "run" {
  config {
    path = "__EVENTS__"
    message = terraform_data.seed.output
  }
}
`);
  run(directory, ['apply', '-auto-approve'], useReference);
  const planned = run(directory, ['plan', '-invoke=action.test_record.run', '-target=terraform_data.other', '-out=plan'], useReference);
  assert.doesNotMatch(planned.stdout + planned.stderr, /Resource targeting is in effect/);
  const plan = JSON.parse(run(directory, ['show', '-json', 'plan'], useReference).stdout);
  assert.equal(plan.action_invocations.length, 1);
  assert.deepEqual(plan.resource_changes ?? [], []);
  run(directory, ['apply', 'plan'], useReference);
  assert.deepEqual(events(directory), ['seed']);
}

test('direct action invocation follows its own dependency scope', { skip: !provider }, (t) => directWithTarget(t, false));
test('Terraform combines action invocation with targeting', { skip: !provider || !reference }, (t) => directWithTarget(t, true));

function directWithCaller(t, useReference) {
  const directory = fixture(t, `
action "test_record" "run" {
  config {
    path = "__EVENTS__"
    message = caller.input
  }
}
resource "terraform_data" "item" {
  count = 2
  input = count.index == 0 ? "one" : "two"
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.test_record.run]
    }
  }
}
`);
  run(directory, ['apply', '-auto-approve'], useReference);
  rmSync(join(directory, 'events'));
  run(directory, ['plan', '-invoke=action.test_record.run', '-out=direct'], useReference);
  const plan = JSON.parse(run(directory, ['show', '-json', 'direct'], useReference).stdout);
  assert.deepEqual(plan.action_invocations.map((action) => action.invoke_action_trigger.calling_resource_address).sort(),
    ['terraform_data.item[0]', 'terraform_data.item[1]']);
  run(directory, ['apply', 'direct'], useReference);
  assert.deepEqual(events(directory).sort(), ['one', 'two']);
}

test('direct action invocation resolves existing callers', { skip: !provider }, (t) => directWithCaller(t, false));
test('Terraform direct caller behavior', { skip: !provider || !reference }, (t) => directWithCaller(t, true));

function replacement(t, useReference, createBeforeDestroy) {
  const names = ['before_create', 'after_create', 'before_destroy', 'after_destroy'];
  const actionBlocks = names.map((name) => 'action "test_record" "' + name + '" {\n' +
    '  config {\n    path = "__EVENTS__"\n    message = format("' + name + ':%s", caller.input)\n  }\n}\n').join('');
  const triggers = names.map((name) => '    action_trigger {\n      events = [' + name + ']\n' +
    '      actions = [action.test_record.' + name + ']\n    }\n').join('');
  const directory = fixture(t, 'variable "generation" { default = 1 }\n' +
    'variable "value" { default = "one" }\n' + actionBlocks +
    'resource "terraform_data" "item" {\n  input = var.value\n  triggers_replace = var.generation\n' +
    '  lifecycle {\n    create_before_destroy = ' + createBeforeDestroy + '\n' + triggers + '  }\n}\n');
  run(directory, ['apply', '-auto-approve'], useReference);
  assert.deepEqual(events(directory), ['before_create:one', 'after_create:one']);
  run(directory, ['apply', '-auto-approve', '-var=generation=2', '-var=value=two'], useReference);
  const expected = createBeforeDestroy
    ? ['before_create:two', 'after_create:two', 'before_destroy:one', 'after_destroy:one']
    : ['before_destroy:one', 'after_destroy:one', 'before_create:two', 'after_create:two'];
  assert.deepEqual(events(directory).slice(2), expected);
  run(directory, ['destroy', '-auto-approve', '-var=value=two'], useReference);
  assert.deepEqual(events(directory).slice(2), [...expected, 'before_destroy:two', 'after_destroy:two']);
}

for (const cbd of [false, true]) {
  test('replacement action ordering, create_before_destroy=' + cbd, { skip: !provider }, (t) => replacement(t, false, cbd));
  test('Terraform replacement ordering, create_before_destroy=' + cbd, { skip: !provider || !reference },
    (t) => replacement(t, true, cbd));
}

function failureMode(t, useReference, mode) {
  const directory = fixture(t, `
action "test_record" "bad" {
  config {
    path = "__EVENTS__"
    message = "bad"
    fail = true
  }
}
action "test_record" "next" {
  config {
    path = "__EVENTS__"
    message = "next"
  }
}
resource "terraform_data" "item" {
  input = "value"
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.test_record.bad, action.test_record.next]
      on_failure = ` + mode + `
    }
  }
}
`);
  run(directory, ['apply', '-auto-approve'], useReference, mode === 'continue' ? 0 : 1);
  assert.deepEqual(events(directory), mode === 'continue' ? ['next'] : []);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.resources[0].instances[0].status === 'tainted', mode === 'taint');
}

for (const mode of ['halt', 'continue', 'taint']) {
  test('action failure mode ' + mode, { skip: !provider }, (t) => failureMode(t, false, mode));
  test('Terraform action failure mode ' + mode, { skip: !provider || !reference }, (t) => failureMode(t, true, mode));
}

function actionDependencies(t, useReference) {
  const directory = fixture(t, `
action "test_record" "run" {
  config {
    path = "__EVENTS__"
    message = terraform_data.z_source.output
  }
}
resource "terraform_data" "a_target" {
  input = "target"
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.test_record.run]
    }
  }
}
resource "terraform_data" "z_source" { input = "source" }
`);
  run(directory, ['plan', '-out=plan'], useReference);
  const plan = JSON.parse(run(directory, ['show', '-json', 'plan'], useReference).stdout);
  assert.equal(plan.action_invocations[0].config_unknown.message, true);
  run(directory, ['apply', 'plan'], useReference);
  assert.deepEqual(events(directory), ['source']);
}

test('action dependencies are applied first', { skip: !provider }, (t) => actionDependencies(t, false));
test('Terraform action dependency behavior', { skip: !provider || !reference }, (t) => actionDependencies(t, true));

function ephemeralVariable(t, useReference) {
  const directory = fixture(t, `
variable "secret" {
  type = string
  sensitive = true
  ephemeral = true
}
provider "test" { token = var.secret }
action "test_record" "run" {
  config {
    path = "__EVENTS__"
    message = "unused"
  }
}
`);
  run(directory, ['plan', '-invoke=action.test_record.run', '-var=secret=first-secret', '-out=plan'], useReference);
  assert.doesNotMatch(readFileSync(join(directory, 'plan'), 'utf8'), /first-secret/);
  run(directory, ['apply', '-var=secret=second-secret', 'plan'], useReference);
  assert.deepEqual(events(directory), ['second-secret']);
}

test('direct actions rehydrate ephemeral variables', { skip: !provider }, (t) => ephemeralVariable(t, false));
test('Terraform ephemeral action variable behavior', { skip: !provider || !reference }, (t) => ephemeralVariable(t, true));

function ephemeralResource(t, useReference, directInvoke) {
  const directory = fixture(t, `
ephemeral "random_password" "secret" {
  length = 16
  special = false
}
provider "test" { token = ephemeral.random_password.secret.result }
action "test_record" "run" {
  config {
    path = "__EVENTS__"
    message = "unused"
  }
}
resource "terraform_data" "item" {
  input = "value"
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.test_record.run]
    }
  }
}
`);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  const providerPath = '.terraform/providers/registry.terraform.io/hashicorp/random';
  cpSync(join(installed, providerPath), join(directory, providerPath), { recursive: true, mode: constants.COPYFILE_FICLONE });
  const lock = readFileSync(join(installed, '.terraform.lock.hcl'), 'utf8');
  writeFileSync(join(directory, '.terraform.lock.hcl'), lock.match(/^provider "registry\.terraform\.io\/hashicorp\/random" \{[\s\S]*?^\}/m)[0]);
  lockProviderFixture(directory, 'registry.terraform.io/example/test');
  const main = join(directory, 'main.tf');
  writeFileSync(main, readFileSync(main, 'utf8').replace('test = { source = "example/test" }',
    'test = { source = "example/test" }\n    random = { source = "hashicorp/random" }'));
  run(directory, ['plan', ...(directInvoke ? ['-invoke=action.test_record.run'] : []), '-out=plan'], useReference);
  run(directory, ['apply', 'plan'], useReference);
  assert.equal(events(directory).length, 1);
  assert.match(events(directory)[0], /^[A-Za-z0-9]{16}$/);
}

function rejectsEphemeralInput(t, useReference) {
  const directory = fixture(t, `
variable "secret" {
  type = string
  ephemeral = true
}
action "test_record" "run" {
  config {
    path = "__EVENTS__"
    message = var.secret
  }
}
`);
  const result = run(directory, ['plan', '-invoke=action.test_record.run', '-var=secret=private-value'], useReference, 1);
  assert.match(result.stdout + result.stderr, /ephemeral/i);
  assert.doesNotMatch(result.stdout + result.stderr, /private-value/);
}

test('actions reject ephemeral values in persisted attributes', { skip: !provider }, (t) => rejectsEphemeralInput(t, false));
test('Terraform rejects ephemeral action attributes', { skip: !provider || !reference }, (t) => rejectsEphemeralInput(t, true));

for (const invoke of [false, true]) {
  const enabled = provider && process.env.TERRAFORM_TEST_PROVIDER_DIR;
  test('actions use ephemeral resources, direct=' + invoke, { skip: !enabled }, (t) => ephemeralResource(t, false, invoke));
  test('Terraform ephemeral action resource, direct=' + invoke, { skip: !enabled || !reference },
    (t) => ephemeralResource(t, true, invoke));
}

function moduleActions(t, useReference) {
  const directory = fixture(t, `
module "child" {
  source = "./child"
  count = 2
  path = "__EVENTS__"
  value = count.index == 0 ? "one" : "two"
}
`);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child/main.tf'), `
terraform {
  required_providers {
    test = { source = "example/test" }
  }
}
variable "path" { type = string }
variable "value" { type = string }
action "test_record" "run" {
  config {
    path = var.path
    message = caller.input
  }
}
resource "terraform_data" "item" {
  input = var.value
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.test_record.run]
    }
  }
}
`);
  run(directory, ['get'], useReference);
  run(directory, ['apply', '-auto-approve'], useReference);
  assert.deepEqual(events(directory).sort(), ['one', 'two']);
  rmSync(join(directory, 'events'));
  run(directory, ['plan', '-invoke=module.child[1].action.test_record.run', '-out=direct'], useReference);
  const plan = JSON.parse(run(directory, ['show', '-json', 'direct'], useReference).stdout);
  assert.equal(plan.action_invocations.length, 1);
  assert.equal(plan.action_invocations[0].invoke_action_trigger.calling_resource_address, 'module.child[1].terraform_data.item');
  run(directory, ['apply', 'direct'], useReference);
  assert.deepEqual(events(directory), ['two']);
}

test('actions work in expanded child modules', { skip: !provider }, (t) => moduleActions(t, false));
test('Terraform child module action behavior', { skip: !provider || !reference }, (t) => moduleActions(t, true));

function conditionalAction(t, useReference) {
  const directory = fixture(t, `
variable "value" { default = "no" }
action "test_record" "run" {
  config {
    path = "__EVENTS__"
    message = "invoked"
  }
}
resource "terraform_data" "z_source" { input = var.value }
resource "terraform_data" "target" {
  input = var.value
  lifecycle {
    action_trigger {
      events = [after_create, after_update]
      actions = [action.test_record.run]
      condition = terraform_data.z_source.output == "yes"
    }
  }
}
`);
  run(directory, ['apply', '-auto-approve'], useReference);
  assert.deepEqual(events(directory), []);
  run(directory, ['apply', '-auto-approve', '-var=value=yes'], useReference);
  assert.deepEqual(events(directory), ['invoked']);
}

test('action conditions are evaluated again during apply', { skip: !provider }, (t) => conditionalAction(t, false));
test('Terraform action condition behavior', { skip: !provider || !reference }, (t) => conditionalAction(t, true));

function actionUi(t, useReference) {
  const directory = fixture(t, `
action "test_record" "run" {
  config {
    path = "__EVENTS__"
    message = "ui"
  }
}
resource "terraform_data" "item" {
  input = "value"
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.test_record.run]
    }
  }
}
`);
  const messages = (result) => result.stdout.trim().split('\n').map((line) => JSON.parse(line));
  const planned = messages(run(directory, ['plan', '-json', '-out=plan'], useReference));
  const invocation = planned.find((item) => item.type === 'planned_action_invocation').invocation;
  assert.equal(invocation.action_addr.addr, 'action.test_record.run');
  assert.equal(invocation.lifecycle_trigger.triggering_event, 'AfterCreate');
  const applied = messages(run(directory, ['apply', '-json', 'plan'], useReference));
  for (const type of ['action_start', 'action_progress', 'action_complete']) {
    const hook = applied.find((item) => item.type === type)?.hook;
    assert.equal(hook?.action.addr, 'action.test_record.run');
    assert.equal(hook?.lifecycle.trigger_event, 'AfterCreate');
  }
  assert.equal(applied.find((item) => item.type === 'action_progress').hook.message, 'recording ui');
}

test('action events are emitted as JSON UI messages', { skip: !provider }, (t) => actionUi(t, false));
test('Terraform action JSON UI behavior', { skip: !provider || !reference }, (t) => actionUi(t, true));

function invalidActionConfiguration(t, useReference, missingReference) {
  const directory = fixture(t, missingReference ? `
resource "terraform_data" "item" {
  input = "value"
  lifecycle {
    action_trigger {
      events = [after_update]
      actions = [action.test_record.missing]
    }
  }
}
` : `
action "test_record" "unused" {
  config { path = "__EVENTS__" }
}
`);
  run(directory, ['validate'], useReference, 1);
  run(directory, ['plan'], useReference, 1);
}

for (const missing of [false, true]) {
  test('invalid unused actions are rejected, missing=' + missing, { skip: !provider },
    (t) => invalidActionConfiguration(t, false, missing));
  test('Terraform invalid action behavior, missing=' + missing, { skip: !provider || !reference },
    (t) => invalidActionConfiguration(t, true, missing));
}

function jsonAction(t, useReference) {
  const directory = fixture(t, '');
  writeFileSync(join(directory, 'actions.tf.json'), JSON.stringify({
    action: { test_record: { run: { config: { path: join(directory, 'events'), message: 'json-${caller.input}' } } } },
    resource: { terraform_data: { example: {
      input: 'value',
      lifecycle: { action_trigger: [{ events: ['after_create'], actions: ['action.test_record.run'] }] },
    } } },
  }));
  run(directory, ['validate'], useReference);
  run(directory, ['apply', '-auto-approve'], useReference);
  assert.deepEqual(events(directory), ['json-value']);
}

test('JSON configuration invokes lifecycle actions', { skip: !provider }, (t) => jsonAction(t, false));
test('Terraform JSON action behavior', { skip: !provider || !reference }, (t) => jsonAction(t, true));

function deferredActionFailure(t, useReference, mode, conditionFailure) {
  const directory = fixture(t, `
action "test_record" "run" {
  config {
    path = "__EVENTS__"
    message = ${conditionFailure ? '"called"' : 'tostring(tonumber(caller.output))'}
  }
}
resource "terraform_data" "source" { input = "invalid" }
resource "terraform_data" "item" {
  input = "invalid"
  depends_on = [terraform_data.source]
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.test_record.run]
      on_failure = ${mode}
      ${conditionFailure ? 'condition = tonumber(terraform_data.source.output) > 1' : ''}
    }
  }
}
`);
  run(directory, ['plan', '-out=plan'], useReference);
  run(directory, ['apply', '-auto-approve', 'plan'], useReference, mode === 'continue' && !conditionFailure ? 0 : 1);
  assert.deepEqual(events(directory), []);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  const item = state.resources.find((resource) => resource.name === 'item');
  assert.equal(item.instances[0].status === 'tainted', mode === 'taint');
}

for (const [mode, conditionFailure] of [['continue', false], ['taint', false], ['taint', true]]) {
  test(`deferred action failure, ${mode}, condition=${conditionFailure}`, { skip: !provider },
    (t) => deferredActionFailure(t, false, mode, conditionFailure));
  test(`Terraform deferred action failure, ${mode}, condition=${conditionFailure}`, { skip: !provider || !reference },
    (t) => deferredActionFailure(t, true, mode, conditionFailure));
}

function directActionDependencies(t, useReference) {
  const directory = fixture(t, `
locals { message = data.terraform_remote_state.used.outputs.value }
data "terraform_remote_state" "used" {
  backend = "local"
  config = { path = "./source.tfstate" }
}
data "terraform_remote_state" "unrelated" {
  backend = "local"
  config = { path = "./missing.tfstate" }
}
action "test_record" "run" {
  config {
    path = "__EVENTS__"
    message = local.message
  }
}
`);
  writeFileSync(join(directory, 'source.tfstate'), JSON.stringify({
    version: 4, terraform_version: '1.17.3', serial: 1, lineage: 'source',
    outputs: { value: { value: 'from-data', type: 'string' } }, resources: [],
  }));
  run(directory, ['plan', '-invoke=action.test_record.run', '-out=direct'], useReference);
  run(directory, ['apply', 'direct'], useReference);
  assert.deepEqual(events(directory), ['from-data']);
}

test('direct actions read only their dependencies', { skip: !provider }, (t) => directActionDependencies(t, false));
test('Terraform direct action dependency behavior', { skip: !provider || !reference }, (t) => directActionDependencies(t, true));

function partiallyAppliedAction(t, useReference) {
  const directory = fixture(t, `
resource "terraform_data" "item" { input = "ready" }
action "test_record" "run" {
  config {
    path = "__EVENTS__"
    message = terraform_data.item.output
  }
}
`);
  run(directory, ['plan', '-invoke=action.test_record.run'], useReference, 1);
  run(directory, ['apply', '-auto-approve'], useReference);
  run(directory, ['apply', '-auto-approve', '-invoke=action.test_record.run'], useReference);
  assert.deepEqual(events(directory), ['ready']);
}

test('direct actions require known configuration at plan time', { skip: !provider }, (t) => partiallyAppliedAction(t, false));
test('Terraform partially applied action behavior', { skip: !provider || !reference }, (t) => partiallyAppliedAction(t, true));
