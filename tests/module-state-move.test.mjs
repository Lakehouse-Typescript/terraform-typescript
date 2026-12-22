import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function run(directory, args, reference, status = 0, environment = {}) {
  const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath,
    reference ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 120_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1', ...environment },
    });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

function fixture(t, reference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-module-state-move-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'outer', 'inner'), { recursive: true });
  writeFileSync(join(directory, 'main.tf'),
    'module "old" {\n  source = "./outer"\n  for_each = toset(["a.b", "x"])\n}\n');
  writeFileSync(join(directory, 'outer', 'main.tf'),
    'resource "terraform_data" "outer" { input = "outer" }\n'
    + 'module "inner_old" {\n  source = "./inner"\n  count = 2\n}\n');
  writeFileSync(join(directory, 'outer', 'inner', 'main.tf'),
    'resource "terraform_data" "inner" { input = "inner" }\n');
  run(directory, ['init'], reference);
  run(directory, ['apply', '-auto-approve'], reference);
  return directory;
}

function ids(directory) {
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  return Object.fromEntries(state.resources.flatMap((resource) => resource.instances
    .filter((instance) => !instance.deposed)
    .map((instance) => {
      const key = instance.index_key === undefined ? '' : '[' + JSON.stringify(instance.index_key) + ']';
      return [(resource.module ? resource.module + '.' : '') + resource.type + '.' + resource.name + key,
        instance.attributes.id];
    })));
}

function moveInstance(t, reference) {
  const directory = fixture(t, reference);
  const before = ids(directory);
  const path = join(directory, 'terraform.tfstate');
  const original = readFileSync(path, 'utf8');
  run(directory, ['state', 'mv', '-dry-run', 'module.old["a.b"]', 'module.new["new.key"]'], reference);
  assert.equal(readFileSync(path, 'utf8'), original);
  run(directory, ['state', 'mv', 'module.old["a.b"]', 'module.new["new.key"]'], reference);
  const expected = Object.fromEntries(Object.entries(before).map(([address, id]) =>
    [address.replace('module.old["a.b"]', 'module.new["new.key"]'), id]));
  assert.deepEqual(ids(directory), expected);
  const moved = readFileSync(path, 'utf8');
  run(directory, ['state', 'mv', 'module.old["x"]', 'module.new["new.key"]'], reference, 1);
  assert.equal(readFileSync(path, 'utf8'), moved);
  run(directory, ['state', 'mv', 'module.old', 'module.other'], reference, 1);
}

function moveCalls(t, reference) {
  const directory = fixture(t, reference);
  const before = ids(directory);
  writeFileSync(join(directory, 'main.tf'),
    'module "new" {\n  source = "./outer"\n  for_each = toset(["a.b", "x"])\n}\n'
    + 'moved {\n  from = module.old\n  to = module.new\n}\n');
  writeFileSync(join(directory, 'outer', 'main.tf'),
    'resource "terraform_data" "outer" { input = "outer" }\n'
    + 'module "inner_new" {\n  source = "./inner"\n  count = 2\n}\n'
    + 'moved {\n  from = module.inner_old\n  to = module.inner_new\n}\n');
  run(directory, ['init'], reference);
  run(directory, ['plan', '-out=plan'], reference);
  const changes = JSON.parse(run(directory, ['show', '-json', 'plan'], reference).stdout).resource_changes;
  assert.equal(changes.length, Object.keys(before).length);
  for (const change of changes) {
    const previous = change.address.replace('module.new', 'module.old').replace('module.inner_new', 'module.inner_old');
    assert.equal(change.previous_address, previous, change.address);
    assert.deepEqual(change.change.actions, ['no-op'], change.address);
  }
  run(directory, ['apply', 'plan'], reference);
  const expected = Object.fromEntries(Object.entries(before).map(([address, id]) =>
    [address.replace('module.old', 'module.new').replace('module.inner_old', 'module.inner_new'), id]));
  assert.deepEqual(ids(directory), expected);
  run(directory, ['plan', '-detailed-exitcode'], reference);
}

function moveToSingleton(t, reference) {
  const directory = fixture(t, reference);
  const before = ids(directory);
  writeFileSync(join(directory, 'main.tf'),
    'module "new" { source = "./outer" }\n'
    + 'moved {\n  from = module.old["a.b"]\n  to = module.new\n}\n');
  run(directory, ['init'], reference);
  run(directory, ['plan', '-out=plan'], reference);
  const changes = JSON.parse(run(directory, ['show', '-json', 'plan'], reference).stdout).resource_changes;
  for (const change of changes.filter((entry) => entry.address.startsWith('module.new.'))) {
    assert.equal(change.previous_address, change.address.replace('module.new', 'module.old["a.b"]'));
    assert.deepEqual(change.change.actions, ['no-op']);
  }
  run(directory, ['apply', 'plan'], reference);
  const expected = Object.fromEntries(Object.entries(before)
    .filter(([address]) => address.startsWith('module.old["a.b"].'))
    .map(([address, id]) => [address.replace('module.old["a.b"]', 'module.new'), id]));
  assert.deepEqual(ids(directory), expected);
}

function mixedMoves(t, reference, cyclic) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-mixed-move-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'main.tf'), 'module "old" { source = "./child" }\n');
  writeFileSync(join(directory, 'child', 'main.tf'), 'resource "terraform_data" "old" { input = "keep" }\n');
  run(directory, ['init'], reference);
  run(directory, ['apply', '-auto-approve'], reference);
  const before = ids(directory);
  writeFileSync(join(directory, 'main.tf'), 'module "new" { source = "./child" }\n'
    + 'moved {\n  from = module.old\n  to = module.new\n}\n'
    + 'moved {\n  from = module.old.terraform_data.old\n  to = module.'
    + (cyclic ? 'new' : 'old') + '.terraform_data.new\n}\n');
  writeFileSync(join(directory, 'child', 'main.tf'), 'resource "terraform_data" "new" { input = "keep" }\n');
  run(directory, ['init'], reference);
  if (cyclic) {
    assert.match(run(directory, ['plan'], reference, 1).stderr, /cycl/i);
    assert.deepEqual(ids(directory), before);
    return;
  }
  run(directory, ['plan', '-out=plan'], reference);
  const changes = JSON.parse(run(directory, ['show', '-json', 'plan'], reference).stdout).resource_changes;
  assert.equal(changes.length, 1);
  assert.equal(changes[0].address, 'module.new.terraform_data.new');
  assert.equal(changes[0].previous_address, 'module.old.terraform_data.old');
  assert.deepEqual(changes[0].change.actions, ['no-op']);
  run(directory, ['apply', 'plan'], reference);
  assert.deepEqual(ids(directory), {
    'module.new.terraform_data.new': before['module.old.terraform_data.old'],
  });
}

function nestedResourceMove(t, reference, direction, explicitResource = false) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-nested-resource-move-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'outer', 'inner'), { recursive: true });
  mkdirSync(join(directory, 'outer', 'other'));
  const outer = join(directory, 'outer', 'main.tf');
  const inner = join(directory, 'outer', 'inner', 'main.tf');
  const other = join(directory, 'outer', 'other', 'main.tf');
  const calls = 'module "inner" { source = "./inner" }\nmodule "other" { source = "./other" }\n';
  const resource = (name) => 'resource "terraform_data" "' + name + '" {\n  count = 2\n  input = count.index\n}\n';
  writeFileSync(join(directory, 'main.tf'), 'module "outer" {\n  source = "./outer"\n  for_each = toset(["a.b", "x"])\n}\n');
  writeFileSync(outer, calls + (direction === 'down' ? resource('old') : ''));
  writeFileSync(inner, direction === 'down' ? '' : resource('old'));
  writeFileSync(other, '');
  run(directory, ['init'], reference);
  run(directory, ['apply', '-auto-approve'], reference);
  const before = ids(directory);
  const from = (direction === 'down' ? '' : 'module.inner.') + 'terraform_data.old';
  const to = (direction === 'down' ? 'module.inner.' : direction === 'sibling' ? 'module.other.' : '') + 'terraform_data.new';
  const address = (value) => explicitResource ? value.replace('terraform_data.', 'resource.terraform_data.') : value;
  writeFileSync(outer, calls + (direction === 'up' ? resource('new') : '')
    + 'moved {\n  from = ' + address(from) + '\n  to = ' + address(to) + '\n}\n');
  writeFileSync(inner, direction === 'down' ? resource('new') : '');
  writeFileSync(other, direction === 'sibling' ? resource('new') : '');
  run(directory, ['plan', '-out=plan'], reference);
  const changes = JSON.parse(run(directory, ['show', '-json', 'plan'], reference).stdout).resource_changes;
  assert.equal(changes.length, 4);
  for (const change of changes) {
    assert.equal(change.previous_address, change.address.replace(to, from), change.address);
    assert.deepEqual(change.change.actions, ['no-op'], change.address);
  }
  run(directory, ['apply', 'plan'], reference);
  assert.deepEqual(ids(directory), Object.fromEntries(Object.entries(before).map(([address, id]) => [address.replace(from, to), id])));
  run(directory, ['plan', '-detailed-exitcode'], reference);
}

function dataMove(t, reference, nested) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-data-move-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  if (nested) mkdirSync(join(directory, 'child'));
  const path = join(directory, nested ? 'child' : '', 'main.tf');
  writeFileSync(join(directory, 'remote.tfstate'), JSON.stringify({
    version: 4, terraform_version: '1.17.3', serial: 1, lineage: '12345678-1234-1234-1234-123456789abc',
    outputs: { value: { value: 'hello', type: 'string' } }, resources: [],
  }));
  if (nested) writeFileSync(join(directory, 'main.tf'), 'module "child" { source = "./child" }\n');
  const data = (name) => 'data "terraform_remote_state" "' + name
    + '" {\n  backend = "local"\n  config = { path = "remote.tfstate" }\n}\n';
  writeFileSync(path, data('old'));
  run(directory, ['init'], reference);
  run(directory, ['apply', '-auto-approve'], reference);
  writeFileSync(path, data('new') + 'moved {\n  from = data.terraform_remote_state.old\n  to = data.terraform_remote_state.new\n}\n');
  run(directory, ['plan', '-detailed-exitcode', '-out=plan'], reference);
  const plan = JSON.parse(run(directory, ['show', '-json', 'plan'], reference).stdout);
  assert.deepEqual(plan.resource_changes ?? [], []);
  run(directory, ['apply', 'plan'], reference);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(state.resources.map((resource) => [resource.mode, resource.name]), [['data', 'new']]);
  run(directory, ['plan', '-detailed-exitcode'], reference);
}

function validateMoves(t, reference) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-move-validation-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'main.tf'), 'module "child" { source = "./child" }\n');
  const path = join(directory, 'child', 'main.tf');
  writeFileSync(path, '');
  run(directory, ['init'], reference);
  const move = (from, to) => 'moved {\n  from = ' + from + '\n  to = ' + to + '\n}\n';
  const invalid = [
    move('terraform_data.a', 'terraform_data.b') + move('terraform_data.b', 'terraform_data.a'),
    move('terraform_data.a', 'terraform_data.b') + move('terraform_data.a', 'terraform_data.c'),
    move('module.old', 'terraform_data.new'),
    move('var.x', 'terraform_data.new'),
    'resource "terraform_data" "a" { input = "x" }\n' + move('terraform_data.a', 'terraform_data.b'),
  ];
  for (const configuration of invalid) {
    writeFileSync(path, configuration);
    run(directory, ['plan'], reference, 1);
  }
  writeFileSync(path, move('terraform_data.a', 'terraform_data.b').repeat(2));
  run(directory, ['plan', '-detailed-exitcode'], reference);
}

function nestedProviderMove(t, reference, direction, changeType) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-nested-provider-move-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'outer', 'inner'), { recursive: true });
  mkdirSync(join(directory, 'outer', 'other'));
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'ia32' ? '386' : process.arch;
  const mirror = join(directory, 'mirror');
  const provider = join(mirror, 'registry.terraform.io', 'acme', 'example', '1.0.0', process.platform + '_' + arch);
  mkdirSync(provider, { recursive: true });
  const executable = join(provider, 'terraform-provider-example_v1.0.0');
  if (reference || process.env.TERRAFORM_TEST_MOVE_PROVIDER) {
    copyFileSync(process.env.TERRAFORM_TEST_MOVE_PROVIDER, executable);
    chmodSync(executable, 0o755);
  } else {
    const fixture = fileURLToPath(new URL('./fixtures/concurrent-provider.mjs', import.meta.url));
    writeFileSync(executable, '#!/bin/sh\nexec "' + process.execPath + '" "' + fixture + '"\n', { mode: 0o755 });
  }
  writeFileSync(join(directory, 'cli.tfrc'), 'provider_installation {\n  filesystem_mirror { path = ' + JSON.stringify(mirror) + ' }\n}\n');
  const execute = (args) => run(directory, args, reference, 0, { TF_CLI_CONFIG_FILE: join(directory, 'cli.tfrc') });
  const requirement = 'terraform {\n  required_providers { example = { source = "acme/example" } }\n}\n';
  const head = (region) => requirement + 'provider "example" { region = "' + region + '" }\n';
  const calls = 'module "inner" { source = "./inner" }\nmodule "other" { source = "./other" }\n';
  const resource = (type) => 'resource "' + type + '" "item" { name = "same" }\n';
  const outer = join(directory, 'outer', 'main.tf');
  const inner = join(directory, 'outer', 'inner', 'main.tf');
  const other = join(directory, 'outer', 'other', 'main.tf');
  writeFileSync(join(directory, 'main.tf'), requirement + 'module "outer" { source = "./outer" }\n');
  writeFileSync(outer, head('outer') + calls + (direction === 'down' ? resource('example_item') : ''));
  writeFileSync(inner, head('inner') + (direction === 'down' ? '' : resource('example_item')));
  writeFileSync(other, head('other'));
  execute(['init']);
  execute(['apply', '-auto-approve']);
  const before = ids(directory);
  const type = changeType ? 'example_renamed' : 'example_item';
  const from = (direction === 'down' ? '' : 'module.inner.') + 'example_item.item';
  const to = (direction === 'down' ? 'module.inner.' : direction === 'sibling' ? 'module.other.' : '') + type + '.item';
  writeFileSync(outer, head('outer') + calls + (direction === 'up' ? resource(type) : '')
    + 'moved {\n  from = ' + from + '\n  to = ' + to + '\n}\n');
  writeFileSync(inner, head('inner') + (direction === 'down' ? resource(type) : ''));
  writeFileSync(other, head('other') + (direction === 'sibling' ? resource(type) : ''));
  execute(['plan', '-out=plan']);
  const changes = JSON.parse(execute(['show', '-json', 'plan']).stdout).resource_changes;
  assert.equal(changes.length, 1);
  assert.equal(changes[0].previous_address, 'module.outer.' + from);
  assert.equal(changes[0].address, 'module.outer.' + to);
  assert.deepEqual(changes[0].change.actions, ['no-op']);
  execute(['apply', 'plan']);
  assert.deepEqual(ids(directory), { ['module.outer.' + to]: before['module.outer.' + from] });
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  const targetModule = direction === 'down' ? 'module.outer.module.inner'
    : direction === 'sibling' ? 'module.outer.module.other' : 'module.outer';
  assert.equal(state.resources[0].provider, targetModule + '.provider["registry.terraform.io/acme/example"]');
  execute(['plan', '-detailed-exitcode']);
}

function providerBinding(t, reference, mode) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-module-provider-move-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, '.terraform'));
  symlinkSync(join(process.env.TERRAFORM_TEST_PROVIDER_DIR, '.terraform', 'providers'),
    join(directory, '.terraform', 'providers'), 'dir');
  copyFileSync(join(process.env.TERRAFORM_TEST_PROVIDER_DIR, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
  mkdirSync(join(directory, 'child'));
  const requirement = 'terraform {\n  required_providers { random = { source = "hashicorp/random" } }\n}\n';
  const path = join(directory, 'main.tf');
  const child = join(directory, 'child', 'main.tf');
  if (mode === 'alias') {
    writeFileSync(path, requirement + 'provider "random" { alias = "a" }\nprovider "random" { alias = "b" }\n'
      + 'resource "random_id" "item" {\n  provider = random.a\n  byte_length = 4\n}\n');
    run(directory, ['apply', '-auto-approve'], reference);
    writeFileSync(path, readFileSync(path, 'utf8').replace('provider = random.a', 'provider = random.b'));
    run(directory, ['plan', '-detailed-exitcode', '-out=plan'], reference);
    const plan = JSON.parse(run(directory, ['show', '-json', 'plan'], reference).stdout);
    assert.equal((plan.resource_drift ?? []).length, 0);
    run(directory, ['apply', 'plan'], reference);
  } else {
    writeFileSync(path, requirement + 'module "old" { source = "./child" }\n');
    writeFileSync(child, requirement + 'provider "random" {}\nresource "random_id" "item" { byte_length = 4 }\n');
    run(directory, ['get'], reference);
    run(directory, ['apply', '-auto-approve'], reference);
    writeFileSync(path, requirement + 'module "new" { source = "./child" }\n'
      + (mode === 'block' ? 'moved {\n  from = module.old\n  to = module.new\n}\n' : ''));
    run(directory, ['get'], reference);
    if (mode === 'state') run(directory, ['state', 'mv', 'module.old', 'module.new'], reference);
    run(directory, ['plan', '-out=plan'], reference);
    run(directory, ['apply', 'plan'], reference);
  }
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  const expected = mode === 'alias' ? 'provider["registry.terraform.io/hashicorp/random"].b'
    : 'module.new.provider["registry.terraform.io/hashicorp/random"]';
  assert.equal(state.resources[0].provider, expected);
  run(directory, ['plan', '-detailed-exitcode'], reference);
}

function clearMovedDependencies(t, reference, moduleMove) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-move-dependencies-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child', 'main.tf'),
    'resource "terraform_data" "item" { input = "value" }\n'
    + 'output "id" { value = terraform_data.item.id }\n');
  const source = moduleMove ? 'module.old.id' : 'terraform_data.item.id';
  writeFileSync(join(directory, 'main.tf'), (moduleMove ? 'module "old" { source = "./child" }\n'
    : 'resource "terraform_data" "item" { input = "value" }\n')
    + 'resource "terraform_data" "consumer" { input = ' + source + ' }\n'
    + 'resource "terraform_data" "other" { input = terraform_data.consumer.id }\n'
    + 'resource "terraform_data" "independent" { input = "fixed" }\n'
    + 'resource "terraform_data" "unrelated" { input = terraform_data.independent.id }\n');
  run(directory, ['init'], reference);
  run(directory, ['apply', '-auto-approve'], reference);
  run(directory, ['state', 'mv', moduleMove ? 'module.old' : 'terraform_data.item',
    moduleMove ? 'module.new' : 'terraform_data.renamed'], reference);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  const instances = Object.fromEntries(state.resources.map((resource) => [resource.name, resource.instances[0]]));
  assert.equal(instances.consumer.dependencies, undefined);
  assert.equal(instances.other.dependencies, undefined);
  assert.deepEqual(instances.unrelated.dependencies, ['terraform_data.independent']);
}

for (const reference of [false, true]) {
  const options = { skip: reference && !process.env.TERRAFORM_REFERENCE };
  const suffix = reference ? ' against Terraform' : '';
  test('moves a module instance and nested state' + suffix, options, (t) => moveInstance(t, reference));
  test('plans nested module call moves across keyed parents' + suffix, options, (t) => moveCalls(t, reference));
  test('moves a keyed module to a singleton' + suffix, options, (t) => moveToSingleton(t, reference));
  test('combines module and resource moves' + suffix, options, (t) => mixedMoves(t, reference, false));
  test('rejects cyclic module and resource moves' + suffix, options, (t) => mixedMoves(t, reference, true));
  test('validates child moved blocks without prior state' + suffix, options, (t) => validateMoves(t, reference));
  test('accepts explicit resource addresses in nested moves' + suffix, options, (t) => nestedResourceMove(t, reference, 'up', true));
  for (const nested of [false, true]) {
    test('moves data sources without reporting managed changes' + (nested ? ' in a child module' : '') + suffix,
      options, (t) => dataMove(t, reference, nested));
  }
  for (const direction of ['down', 'up', 'sibling']) {
    test('moves keyed resources ' + direction + ' across nested modules' + suffix, options,
      (t) => nestedResourceMove(t, reference, direction));
    for (const changeType of [false, true]) {
      test('moves ' + (changeType ? 'provider types' : 'provider resources') + ' ' + direction + ' across modules' + suffix, {
        skip: process.platform === 'win32' || reference && (!process.env.TERRAFORM_REFERENCE || !process.env.TERRAFORM_TEST_MOVE_PROVIDER),
      }, (t) => nestedProviderMove(t, reference, direction, changeType));
    }
  }
  test('clears dependencies affected by a module state move' + suffix, options, (t) => clearMovedDependencies(t, reference, true));
  test('clears dependencies affected by a resource state move' + suffix, options, (t) => clearMovedDependencies(t, reference, false));
  for (const mode of ['alias', 'state', 'block']) {
    test('updates provider bindings after ' + mode + ' moves' + suffix, {
      skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR || process.platform === 'win32' || options.skip,
    }, (t) => providerBinding(t, reference, mode));
  }
}
