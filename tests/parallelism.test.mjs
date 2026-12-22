import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/concurrent-provider.mjs', import.meta.url));
function directoryFor(t, config) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-parallel-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'ia32' ? '386' : process.arch;
  const providerDir = join(directory, '.terraform', 'providers', 'registry.terraform.io', 'acme', 'example', '1.0.0', `${process.platform}_${arch}`);
  mkdirSync(providerDir, { recursive: true });
  writeFileSync(join(providerDir, 'terraform-provider-example'), `#!/bin/sh\nexec "${process.execPath}" "${fixture}"\n`, { mode: 0o755 });
  lockProviderFixture(directory, 'registry.terraform.io/acme/example', '1.0.0');
  writeFileSync(join(directory, 'main.tf'), `terraform {
  required_providers {
    example = { source = "acme/example" }
  }
}
${config}`);
  return directory;
}
function run(directory, args, status = 0, extra = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, NO_COLOR: '1', TERRAFORM_CONCURRENCY_LOG: join(directory, 'events'), ...extra },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}
function events(directory, method) {
  return readFileSync(join(directory, 'events'), 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => JSON.parse(line)).filter((event) => event.method === method);
}
function peak(events) {
  let active = 0;
  let maximum = 0;
  for (const event of events) {
    active += event.phase === 'start' ? 1 : -1;
    assert.ok(active >= 0);
    maximum = Math.max(maximum, active);
  }
  assert.equal(active, 0);
  return maximum;
}
function before(events, first, second) {
  const end = events.findIndex((event) => event.name === first && event.phase === 'end');
  const start = events.findIndex((event) => event.name === second && event.phase === 'start');
  assert.ok(end >= 0 && start > end, JSON.stringify(events));
}

const config = `
resource "example_item" "first" { name = "first" }
resource "example_item" "child" {
  name = "child"
  parent = example_item.first.id
}
resource "example_item" "items" {
  for_each = toset(["a", "b", "c"])
  name = each.key
}
`;

for (const parallelism of [1, 2]) {
  test(`plan and apply respect parallelism ${parallelism} and preserve state`, { skip: process.platform === 'win32' }, (t) => {
    const directory = directoryFor(t, config);
    run(directory, ['plan', `-parallelism=${parallelism}`, '-out=plan']);
    const planned = events(directory, 'plan');
    assert.equal(peak(planned), parallelism);
    writeFileSync(join(directory, 'events'), '');
    run(directory, ['apply', `-parallelism=${parallelism}`, 'plan']);
    const applied = events(directory, 'apply');
    assert.equal(peak(applied), parallelism);
    before(applied, 'first', 'child');
    const listed = run(directory, ['state', 'list']).stdout.trim().split('\n');
    assert.equal(listed.length, 5);
    writeFileSync(join(directory, 'events'), '');
    run(directory, ['destroy', '-auto-approve', `-parallelism=${parallelism}`]);
    const destroyed = events(directory, 'apply');
    assert.equal(peak(destroyed), parallelism);
    before(destroyed, 'child', 'first');
    assert.equal(run(directory, ['state', 'list']).stdout.trim(), '');
  });
}

test('apply drains in-flight work and saves state when a provider fails', { skip: process.platform === 'win32' }, (t) => {
  const directory = directoryFor(t, `
resource "example_item" "fail" { name = "fail" }
resource "example_item" "other" { name = "other" }
resource "example_item" "blocked" {
  name = "blocked"
  parent = example_item.fail.id
}
`);
  run(directory, ['plan', '-out=plan']);
  writeFileSync(join(directory, 'events'), '');
  const result = run(directory, ['apply', '-parallelism=2', 'plan'], 1, { TERRAFORM_CONCURRENCY_FAIL: 'fail' });
  assert.match(result.stderr + result.stdout, /Deliberate failure/);
  const applied = events(directory, 'apply');
  assert.equal(peak(applied), 2);
  assert.ok(applied.some((event) => event.name === 'other' && event.phase === 'end'));
  assert.ok(!applied.some((event) => event.name === 'blocked'));
  assert.equal(run(directory, ['state', 'list']).stdout.trim(), 'example_item.other');
});

test('data sources run concurrently after their dependencies and provider configuration', { skip: process.platform === 'win32' }, (t) => {
  const directory = directoryFor(t, `
provider "example" {
  alias = "west"
  region = data.example_lookup.config.id
}
data "example_lookup" "config" { name = "config" }
data "example_lookup" "west" {
  provider = example.west
  name = "west"
}
data "example_lookup" "items" {
  for_each = toset(["a", "b", "c"])
  name = each.key
}
data "example_lookup" "child" {
  name = "child"
  parent = data.example_lookup.west.id
}
resource "example_item" "result" {
  name = "result"
  parent = data.example_lookup.child.id
}
`);
  run(directory, ['plan', '-parallelism=2', '-out=plan']);
  const reads = events(directory, 'read');
  assert.equal(peak(reads), 2);
  before(reads, 'config', 'west');
  before(reads, 'west', 'child');
  run(directory, ['apply', '-parallelism=2', 'plan']);
  assert.match(run(directory, ['state', 'list']).stdout, /example_item.result/);
});

test('apply orders deferred data reads between their managed dependencies', { skip: process.platform === 'win32' }, (t) => {
  const directory = directoryFor(t, `
resource "example_item" "first" { name = "first" }
data "example_lookup" "after" {
  name = "lookup"
  parent = example_item.first.id
}
resource "example_item" "last" {
  name = "last"
  parent = data.example_lookup.after.id
}
`);
  run(directory, ['plan', '-parallelism=2', '-out=plan']);
  assert.deepEqual(events(directory, 'read'), []);
  writeFileSync(join(directory, 'events'), '');
  run(directory, ['apply', '-parallelism=2', 'plan']);
  const all = readFileSync(join(directory, 'events'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  before(all.filter((event) => event.method !== 'plan'), 'first', 'lookup');
  before(all.filter((event) => event.method !== 'plan'), 'lookup', 'last');
  assert.deepEqual(run(directory, ['state', 'list']).stdout.trim().split('\n').sort(),
    ['data.example_lookup.after', 'example_item.first', 'example_item.last']);
});

test('provider configuration uses planned unknowns and applied dependencies', { skip: process.platform === 'win32' }, (t) => {
  const directory = directoryFor(t, `
provider "example" {
  alias = "west"
  region = example_item.first.id
}
resource "example_item" "first" { name = "first" }
resource "example_item" "second" {
  provider = example.west
  name = "second"
}
`);
  run(directory, ['plan', '-parallelism=2', '-out=plan']);
  assert.ok(events(directory, 'configure').some((event) => event.name === 'unknown'));
  writeFileSync(join(directory, 'events'), '');
  run(directory, ['apply', '-parallelism=2', 'plan']);
  const all = readFileSync(join(directory, 'events'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const first = all.findIndex((event) => event.method === 'apply' && event.name === 'first' && event.phase === 'end');
  const configured = all.findIndex((event) => event.method === 'configure' && event.name === 'id-first');
  assert.ok(first >= 0 && configured > first, JSON.stringify(all));
  before(all.filter((event) => event.method === 'apply'), 'first', 'second');
  writeFileSync(join(directory, 'events'), '');
  run(directory, ['plan', '-detailed-exitcode']);
  assert.ok(events(directory, 'configure').some((event) => event.name === 'id-first'));
});

test('child resources wait for inherited provider configuration dependencies', { skip: process.platform === 'win32' }, (t) => {
  const directory = directoryFor(t, `
provider "example" {
  alias = "west"
  region = example_item.first.id
}
resource "example_item" "first" { name = "first" }
module "child" {
  source = "./child"
  providers = { example = example.west }
}
`);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child', 'main.tf'), `
terraform {
  required_providers {
    example = { source = "acme/example" }
  }
}
resource "example_item" "second" { name = "second" }
`);
  run(directory, ['get']);
  run(directory, ['plan', '-parallelism=2', '-out=plan']);
  writeFileSync(join(directory, 'events'), '');
  run(directory, ['apply', '-parallelism=2', 'plan']);
  const all = readFileSync(join(directory, 'events'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const first = all.findIndex((event) => event.method === 'apply' && event.name === 'first' && event.phase === 'end');
  const configured = all.findIndex((event) => event.method === 'configure' && event.name === 'id-first');
  assert.ok(first >= 0 && configured > first, JSON.stringify(all));
  before(all.filter((event) => event.method === 'apply'), 'first', 'second');
  writeFileSync(join(directory, 'events'), '');
  run(directory, ['plan', '-detailed-exitcode']);
  const repeatedConfigurations = events(directory, 'configure').map((event) => event.name);
  assert.ok(repeatedConfigurations.includes('id-first'), JSON.stringify(repeatedConfigurations));
  assert.ok(!repeatedConfigurations.includes('unknown'), JSON.stringify(repeatedConfigurations));
  writeFileSync(join(directory, 'events'), '');
  run(directory, ['plan', '-replace=example_item.first']);
  assert.ok(events(directory, 'configure').some((event) => event.name === 'unknown'));
});

test('child inputs use planned parent resources, data and built-in resources', { skip: process.platform === 'win32' }, (t) => {
  const directory = directoryFor(t, `
resource "example_item" "first" { name = "first" }
data "example_lookup" "lookup" {
  name = "lookup"
  parent = example_item.first.id
}
resource "terraform_data" "bridge" { input = data.example_lookup.lookup.id }
module "child" {
  source = "./child"
  parent = terraform_data.bridge.output
}
`);
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'child', 'main.tf'), `
terraform {
  required_providers {
    example = { source = "acme/example" }
  }
}
variable "parent" { type = string }
resource "example_item" "second" {
  name = "second"
  parent = var.parent
}
`);
  run(directory, ['get']);
  run(directory, ['plan', '-out=plan']);
  run(directory, ['apply', 'plan']);
  assert.match(run(directory, ['state', 'show', 'module.child.example_item.second']).stdout, /id-lookup/);
  writeFileSync(join(directory, 'events'), '');
  run(directory, ['plan', '-detailed-exitcode']);
  assert.equal(events(directory, 'read').filter((event) => event.name === 'lookup' && event.phase === 'start').length, 1);
});

test('data reads update state without reporting infrastructure changes', { skip: process.platform === 'win32' }, (t) => {
  const directory = directoryFor(t, 'data "example_lookup" "lookup" { name = "lookup" }\n');
  run(directory, ['plan', '-detailed-exitcode', '-out=plan']);
  run(directory, ['apply', 'plan']);
  assert.equal(run(directory, ['state', 'list']).stdout.trim(), 'data.example_lookup.lookup');
  const state = () => JSON.parse(run(directory, ['state', 'pull']).stdout);
  const serial = state().serial;
  run(directory, ['apply', '-auto-approve']);
  assert.equal(state().serial, serial);
  writeFileSync(join(directory, 'main.tf'), '');
  run(directory, ['plan', '-detailed-exitcode']);
  run(directory, ['apply', '-auto-approve']);
  assert.equal(run(directory, ['state', 'list']).stdout.trim(), '');
});

test('child module ordering follows resource and provider dependencies on sibling outputs', { skip: process.platform === 'win32' }, (t) => {
  const directory = directoryFor(t, `
provider "example" {
  alias = "west"
  region = module.z.region
}
resource "example_item" "first" {
  provider = example.west
  name = "first"
}
resource "terraform_data" "bridge" { input = example_item.first.id }
module "a" {
  source = "./a"
  parent = terraform_data.bridge.output
  providers = { example = example.west }
}
module "z" { source = "./z" }
`);
  mkdirSync(join(directory, 'a'));
  mkdirSync(join(directory, 'z'));
  writeFileSync(join(directory, 'a', 'main.tf'), `
terraform {
  required_providers {
    example = { source = "acme/example" }
  }
}
variable "parent" { type = string }
resource "example_item" "second" {
  name = "second"
  parent = var.parent
}
`);
  writeFileSync(join(directory, 'z', 'main.tf'), `
resource "terraform_data" "region" { input = "west-region" }
output "region" { value = terraform_data.region.output }
`);
  run(directory, ['get']);
  run(directory, ['plan', '-out=plan']);
  assert.ok(events(directory, 'configure').some((event) => event.name === 'unknown'));
  writeFileSync(join(directory, 'events'), '');
  run(directory, ['apply', 'plan'], 0, { TERRAFORM_REQUIRE_KNOWN_REGION: '1' });
  assert.ok(events(directory, 'configure').some((event) => event.name === 'west-region'));
  assert.match(run(directory, ['state', 'show', 'module.a.example_item.second']).stdout, /id-first/);
  run(directory, ['plan', '-detailed-exitcode']);
  run(directory, ['destroy', '-auto-approve'], 0, { TERRAFORM_REQUIRE_KNOWN_REGION: '1' });
  assert.equal(run(directory, ['state', 'list']).stdout.trim(), '');
});

test('a provider can use a constant output from the module that receives it', { skip: process.platform === 'win32' }, (t) => {
  const directory = directoryFor(t, `
variable "region" { default = "west-region" }
provider "example" {
  alias = "west"
  region = module.network.region
}
module "network" {
  source = "./network"
  region = var.region
  providers = { example = example.west }
}
`);
  mkdirSync(join(directory, 'network'));
  const network = `
terraform {
  required_providers {
    example = { source = "acme/example" }
  }
}
variable "region" { type = string }
locals { region = "west-region" }
resource "example_item" "first" { name = "first" }
output "region" { value = local.region }
`;
  writeFileSync(join(directory, 'network', 'main.tf'), network);
  run(directory, ['get']);
  run(directory, ['plan', '-out=plan']);
  assert.ok(events(directory, 'configure').some((event) => event.name === 'west-region'));
  run(directory, ['apply', 'plan'], 0, { TERRAFORM_REQUIRE_KNOWN_REGION: '1' });
  run(directory, ['plan', '-detailed-exitcode']);
  run(directory, ['destroy', '-auto-approve'], 0, { TERRAFORM_REQUIRE_KNOWN_REGION: '1' });
  writeFileSync(join(directory, 'network', 'main.tf'), network.replace('region = "west-region"', 'region = var.region'));
  run(directory, ['plan', '-out=plan']);
  run(directory, ['apply', 'plan'], 0, { TERRAFORM_REQUIRE_KNOWN_REGION: '1' });
  run(directory, ['destroy', '-auto-approve'], 0, { TERRAFORM_REQUIRE_KNOWN_REGION: '1' });
  writeFileSync(join(directory, 'network', 'main.tf'), network.replace('value = local.region', 'value = example_item.first.id'));
  assert.match(run(directory, ['plan'], 1).stderr, /cycle/i);
});

test('parallelism options validate values and accept Terraform zero default', (t) => {
  const directory = directoryFor(t, 'resource "terraform_data" "example" {}\n');
  for (const value of ['-1', 'nope', '1.5']) {
    const result = run(directory, ['plan', `-parallelism=${value}`], 1);
    assert.match(result.stderr, /parallelism/i);
  }
  run(directory, ['plan', '-parallelism=0']);
});

test('test runs apply and cleanup with the requested operation limit', { skip: process.platform === 'win32' }, (t) => {
  const directory = directoryFor(t, `
resource "example_item" "items" {
  for_each = toset(["a", "b", "c"])
  name = each.key
}
`);
  writeFileSync(join(directory, 'main.tftest.hcl'), 'run "apply" { command = apply }\n');
  run(directory, ['test', '-parallelism=1']);
  assert.equal(peak(events(directory, 'plan')), 1);
  assert.equal(peak(events(directory, 'apply')), 1);
  const invalid = run(directory, ['test', '-parallelism=nope'], 1);
  assert.match(invalid.stderr, /parallelism/i);
});
