import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { moveStateAddressWithTransform } from '../dist/state/move.js';
import { parseStateFile } from '../dist/state/statefile.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function run(directory, args, reference = false) {
  const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath,
    reference ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

function fixture(t, reference, keyed = true) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-state-move-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), keyed
    ? 'resource "terraform_data" "old" {\n  count = 2\n  input = count.index\n}\n'
    : 'resource "terraform_data" "old" { input = "one" }\n');
  run(directory, ['init'], reference);
  run(directory, ['apply', '-auto-approve'], reference);
  const path = join(directory, 'terraform.tfstate');
  const state = JSON.parse(readFileSync(path, 'utf8'));
  const original = state.resources[0].instances[0];
  for (const key of ['deadbeef', 'cafebabe']) {
    const deposed = structuredClone(original);
    deposed.deposed = key;
    deposed.attributes.id = 'old-' + key;
    deposed.private = Buffer.from('private-' + key).toString('base64');
    state.resources[0].instances.push(deposed);
  }
  writeFileSync(path, JSON.stringify(state));
  return { directory, path, state };
}

function objects(resource) {
  return resource.instances.map((instance) => ({
    index: instance.index_key,
    deposed: instance.deposed,
    id: instance.attributes.id,
    private: instance.private,
  })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

function moveInstance(t, reference) {
  const { directory, path, state } = fixture(t, reference);
  const expected = objects(state.resources[0]).filter((instance) => instance.index === 0);
  const before = readFileSync(path, 'utf8');
  run(directory, ['state', 'mv', '-dry-run', 'terraform_data.old[0]', 'terraform_data.new[0]'], reference);
  assert.equal(readFileSync(path, 'utf8'), before);
  const output = run(directory, ['state', 'mv', 'terraform_data.old[0]', 'terraform_data.new[0]'], reference);
  const resources = JSON.parse(readFileSync(path, 'utf8')).resources;
  assert.deepEqual(objects(resources.find((resource) => resource.name === 'new')), expected);
  assert.deepEqual(objects(resources.find((resource) => resource.name === 'old')),
    objects(state.resources[0]).filter((instance) => instance.index === 1));
  assert.equal((output.match(/terraform_data\.new\[0\]/g) ?? []).length, 1);
}

function moveResource(t, reference, deposedOnly) {
  const { directory, path, state } = fixture(t, reference, !deposedOnly);
  if (deposedOnly) {
    state.resources[0].instances = state.resources[0].instances.filter((instance) => instance.deposed);
    writeFileSync(path, JSON.stringify(state));
  }
  const expected = objects(state.resources[0]);
  run(directory, ['state', 'mv', 'terraform_data.old', 'terraform_data.new'], reference);
  const resources = JSON.parse(readFileSync(path, 'utf8')).resources;
  assert.equal(resources.length, 1);
  assert.equal(resources[0].name, 'new');
  assert.deepEqual(objects(resources[0]), expected);
}

function movedBlock(t, reference) {
  const { directory, path, state } = fixture(t, reference, false);
  const currentId = state.resources[0].instances[0].attributes.id;
  writeFileSync(join(directory, 'main.tf'), `resource "terraform_data" "new" { input = "one" }
moved {
  from = terraform_data.old
  to = terraform_data.new
}
`);
  run(directory, ['plan', '-out=plan'], reference);
  const changes = JSON.parse(run(directory, ['show', '-json', 'plan'], reference)).resource_changes;
  assert.equal(changes.filter((change) => change.address === 'terraform_data.new').length, 3);
  for (const change of changes) {
    assert.equal(change.previous_address, 'terraform_data.old');
    assert.deepEqual(change.change.actions, change.deposed ? ['delete'] : ['no-op']);
  }
  run(directory, ['apply', 'plan'], reference);
  const resources = JSON.parse(readFileSync(path, 'utf8')).resources;
  assert.equal(resources[0].name, 'new');
  assert.equal(resources[0].instances.length, 1);
  assert.equal(resources[0].instances[0].attributes.id, currentId);
}

for (const reference of [false, true]) {
  const options = { skip: reference && !process.env.TERRAFORM_REFERENCE };
  const suffix = reference ? ' against Terraform' : '';
  test('moves an instance with its deposed objects' + suffix, options, (t) => moveInstance(t, reference));
  test('moves a whole resource with its deposed objects' + suffix, options, (t) => moveResource(t, reference, false));
  test('moves a resource with only deposed objects' + suffix, options, (t) => moveResource(t, reference, true));
  test('plans and cleans up deposed objects after a moved block' + suffix, options, (t) => movedBlock(t, reference));
}

test('transforms current state once per instance during a provider type move', (t) => {
  const { path } = fixture(t, false);
  const parsed = parseStateFile(readFileSync(path, 'utf8'));
  assert.ok(parsed.state);
  let calls = 0;
  const moved = moveStateAddressWithTransform(parsed.state, 'terraform_data.old', 'example_new.new',
    'provider["registry.terraform.io/acme/example"]', (instance) => {
      calls++;
      assert.equal(instance.deposed, undefined);
      const raw = instance.raw;
      return { ...raw, properties: [...raw.properties, {
        key: 'status', value: { kind: 'string', value: 'tainted', range: raw.range }, range: raw.range,
      }] };
    });
  assert.equal(calls, 2);
  assert.equal(moved.moves.length, 2);
  const result = parseStateFile(moved.source);
  assert.ok(result.state);
  assert.equal(result.state.resources[0].type, 'example_new');
  const instances = result.state.resources[0].instances;
  assert.equal(instances.filter((instance) => instance.status === 'tainted').length, 2);
  assert.equal(instances.filter((instance) => instance.deposed && !instance.status).length, 2);
});

test('moves provider state using the source address and preserves deposed objects', { skip: process.platform === 'win32' }, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-provider-move-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'ia32' ? '386' : process.arch;
  const provider = join(directory, '.terraform', 'providers', 'registry.terraform.io', 'acme', 'example',
    '1.0.0', process.platform + '_' + arch);
  mkdirSync(provider, { recursive: true });
  const providerFixture = fileURLToPath(new URL('./fixtures/concurrent-provider.mjs', import.meta.url));
  writeFileSync(join(provider, 'terraform-provider-example'),
    `#!/bin/sh\nexec "${process.execPath}" "${providerFixture}"\n`, { mode: 0o755 });
  lockProviderFixture(directory, 'registry.terraform.io/acme/example', '1.0.0');
  const configuration = (type, moved = '') => `terraform {
  required_providers { example = { source = "acme/example" } }
}
provider "example" {
  alias = "west"
  region = "west"
}
resource "${type}" "item" {
  provider = example.west
  name = "first"
}
${moved}`;
  writeFileSync(join(directory, 'main.tf'), configuration('example_item'));
  run(directory, ['apply', '-auto-approve']);
  const path = join(directory, 'terraform.tfstate');
  const state = JSON.parse(readFileSync(path, 'utf8'));
  const current = state.resources[0].instances[0];
  const id = current.attributes.id;
  current.private = Buffer.from('current-private').toString('base64');
  const deposed = structuredClone(current);
  deposed.deposed = 'deadbeef';
  deposed.attributes.id = 'old-id';
  state.resources[0].instances.push(deposed);
  writeFileSync(path, JSON.stringify(state));
  writeFileSync(join(directory, 'main.tf'), configuration('example_renamed', `moved {
  from = example_item.item
  to = example_renamed.item
}
`));
  run(directory, ['plan', '-out=plan']);
  const changes = JSON.parse(run(directory, ['show', '-json', 'plan'])).resource_changes;
  assert.equal(changes.length, 2);
  assert.equal(changes.find((change) => !change.deposed)?.previous_address, 'example_item.item');
  assert.deepEqual(changes.find((change) => change.deposed)?.change.actions, ['delete']);
  run(directory, ['apply', 'plan']);
  const resources = JSON.parse(readFileSync(path, 'utf8')).resources;
  assert.equal(resources[0].type, 'example_renamed');
  assert.equal(resources[0].instances.length, 1);
  assert.equal(resources[0].instances[0].attributes.id, id);
});
