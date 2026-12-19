import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function run(directory, args, reference, status = 0) {
  const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath,
    reference ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result.stdout;
}

function resource(name, repetition = '') {
  return 'resource "terraform_data" "' + name + '" {\n  input = "kept"\n  ' + repetition + '\n}\n';
}

function moved(from, to) {
  return 'moved {\n  from = ' + from + '\n  to = ' + to + '\n}\n';
}

function instances(directory) {
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  return Object.fromEntries(state.resources.flatMap((entry) => entry.instances
    .filter((instance) => !instance.deposed)
    .map((instance) => {
      const base = (entry.module ? entry.module + '.' : '') + entry.type + '.' + entry.name;
      const key = instance.index_key === undefined ? '' : '[' + JSON.stringify(instance.index_key) + ']';
      return [base + key, instance.attributes.id];
    })));
}

const cases = [
  {
    name: 'adds count without recreating the singleton',
    initial: resource('x'), next: resource('x', 'count = 1'),
    changes: [['terraform_data.x[0]', 'terraform_data.x', 'no-op']],
    preserved: [['terraform_data.x', 'terraform_data.x[0]']],
  },
  {
    name: 'removes count and deletes the remaining instances',
    initial: resource('x', 'count = 2'), next: resource('x'),
    changes: [['terraform_data.x', 'terraform_data.x[0]', 'no-op'], ['terraform_data.x[1]', undefined, 'delete']],
    preserved: [['terraform_data.x[0]', 'terraform_data.x']],
  },
  {
    name: 'moves the singleton before deleting a zero-count resource',
    initial: resource('x'), next: resource('x', 'count = 0'),
    changes: [['terraform_data.x[0]', 'terraform_data.x', 'delete']],
    preserved: [],
  },
  {
    name: 'keeps for_each changes explicit',
    initial: resource('x'), next: resource('x', 'for_each = toset(["a"])'),
    changes: [['terraform_data.x', undefined, 'delete'], ['terraform_data.x["a"]', undefined, 'create']],
    preserved: [],
  },
  {
    name: 'prefers an explicit move over the implied index',
    initial: resource('x'), next: resource('x', 'count = 2') + moved('terraform_data.x', 'terraform_data.x[1]'),
    changes: [['terraform_data.x[0]', undefined, 'create'], ['terraform_data.x[1]', 'terraform_data.x', 'no-op']],
    preserved: [['terraform_data.x', 'terraform_data.x[1]']],
  },
  {
    name: 'does not move indexed instances from an unkeyed explicit source',
    initial: resource('x', 'count = 2'), next: resource('x', 'count = 2') + moved('terraform_data.x', 'terraform_data.x[1]'),
    changes: [['terraform_data.x[0]', undefined, 'no-op'], ['terraform_data.x[1]', undefined, 'no-op']],
    preserved: [['terraform_data.x[0]', 'terraform_data.x[0]'], ['terraform_data.x[1]', 'terraform_data.x[1]']],
  },
  {
    name: 'moves index zero to the singleton explicitly',
    initial: resource('x', 'count = 2'), next: resource('x') + moved('terraform_data.x[0]', 'terraform_data.x'),
    changes: [['terraform_data.x', 'terraform_data.x[0]', 'no-op'], ['terraform_data.x[1]', undefined, 'delete']],
    preserved: [['terraform_data.x[0]', 'terraform_data.x']],
  },
];

for (const reference of [false, true]) {
  const options = { skip: reference && !process.env.TERRAFORM_REFERENCE };
  for (const scenario of cases) {
    test(scenario.name + (reference ? ' against Terraform' : ''), options, (t) => {
      const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-count-move-'));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const config = join(directory, 'main.tf');
      writeFileSync(config, scenario.initial);
      run(directory, ['init'], reference);
      run(directory, ['apply', '-auto-approve'], reference);
      const before = instances(directory);
      writeFileSync(config, scenario.next);
      run(directory, ['plan', '-out=plan'], reference);
      const plan = JSON.parse(run(directory, ['show', '-json', 'plan'], reference));
      assert.deepEqual(plan.resource_changes.map((change) =>
        [change.address, change.previous_address, change.change.actions[0]]), scenario.changes);
      run(directory, ['apply', 'plan'], reference);
      const after = instances(directory);
      for (const [from, to] of scenario.preserved) assert.equal(after[to], before[from]);
      run(directory, ['plan', '-detailed-exitcode'], reference);
    });
  }

  test('preserves each singleton in repeated modules' + (reference ? ' against Terraform' : ''), options, (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-module-count-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    mkdirSync(join(directory, 'child'));
    writeFileSync(join(directory, 'main.tf'),
      'module "child" {\n  source = "./child"\n  for_each = toset(["a.b", "c"])\n}\n');
    const config = join(directory, 'child', 'main.tf');
    writeFileSync(config, resource('x'));
    run(directory, ['init'], reference);
    run(directory, ['apply', '-auto-approve'], reference);
    const before = instances(directory);
    writeFileSync(config, resource('x', 'count = 1'));
    run(directory, ['plan', '-out=plan'], reference);
    const changes = JSON.parse(run(directory, ['show', '-json', 'plan'], reference)).resource_changes;
    assert.equal(changes.length, 2);
    for (const change of changes) {
      assert.equal(change.previous_address, change.address.slice(0, -3));
      assert.deepEqual(change.change.actions, ['no-op']);
    }
    run(directory, ['apply', 'plan'], reference);
    assert.deepEqual(instances(directory), Object.fromEntries(Object.entries(before).map(([address, id]) => [address + '[0]', id])));
    run(directory, ['plan', '-detailed-exitcode'], reference);
  });
}

for (const reference of [false, true]) {
  const options = { skip: reference && !process.env.TERRAFORM_REFERENCE };
  for (const explicit of [false, true]) {
    for (const mode of ['refresh-only', 'destroy']) {
      test(mode + ' reports ' + (explicit ? 'explicit' : 'implied') + ' moves' + (reference ? ' against Terraform' : ''), options, (t) => {
        const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-mode-move-'));
        t.after(() => rmSync(directory, { recursive: true, force: true }));
        const config = join(directory, 'main.tf');
        writeFileSync(config, resource('x'));
        run(directory, ['init'], reference);
        run(directory, ['apply', '-auto-approve'], reference);
        const before = instances(directory)['terraform_data.x'];
        const destination = explicit ? 'terraform_data.y' : 'terraform_data.x[0]';
        writeFileSync(config, explicit ? resource('y') + moved('terraform_data.x', 'terraform_data.y') : resource('x', 'count = 2'));
        const flag = '-' + mode;
        run(directory, ['plan', flag, '-out=plan', '-detailed-exitcode'], reference, mode === 'destroy' ? 2 : 0);
        const plan = JSON.parse(run(directory, ['show', '-json', 'plan'], reference));
        assert.equal(plan.applyable, mode === 'destroy');
        assert.equal(plan.prior_state.values.root_module.resources[0].address, destination);
        const events = run(directory, ['plan', flag, '-json'], reference).trim().split('\n').map((line) => JSON.parse(line));
        if (mode === 'refresh-only') {
          assert.deepEqual(plan.resource_changes ?? [], []);
          assert.equal(plan.resource_drift.length, 1);
          assert.equal(plan.resource_drift[0].address, destination);
          assert.equal(plan.resource_drift[0].previous_address, 'terraform_data.x');
          assert.deepEqual(plan.resource_drift[0].change.actions, ['no-op']);
          assert.equal(events.find((event) => event.type === 'resource_drift')?.change.action, 'move');
          run(directory, ['apply', 'plan'], reference);
          assert.equal(instances(directory)[destination], before);
        } else {
          assert.equal(plan.resource_changes.length, 1);
          assert.equal(plan.resource_changes[0].address, destination);
          assert.equal(plan.resource_changes[0].previous_address, undefined);
          assert.deepEqual(plan.resource_changes[0].change.actions, ['delete']);
          assert.equal(events.find((event) => event.type === 'planned_change')?.change.previous_resource, undefined);
          run(directory, ['apply', 'plan'], reference);
          assert.deepEqual(stateResources(directory), []);
        }
      });
    }
  }
}

function stateResources(directory) {
  return JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8')).resources;
}
