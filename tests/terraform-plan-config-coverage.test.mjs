import assert from 'node:assert/strict';
import test from 'node:test';
import { planProviderVersions, readPlanConfiguration } from '../dist/operations/terraform-plan-config.js';

function files(entries = {}) {
  return new Map(Object.entries(entries).map(([name, contents]) => [name, Buffer.from(contents)]));
}

function manifest(entries) {
  return files({ 'tfconfig/modules.json': JSON.stringify(entries) });
}

test('validates Terraform plan module manifests and module entries', () => {
  assert.throws(() => readPlanConfiguration(files()), /invalid module manifest/);
  assert.throws(() => readPlanConfiguration(manifest([])), /no root module/);
  assert.throws(() => readPlanConfiguration(manifest([null])), /invalid module manifest entry/);
  assert.throws(() => readPlanConfiguration(manifest([{}])), /invalid module manifest entry/);
  assert.throws(() => readPlanConfiguration(manifest([{ Key: 'module..child' }])), /invalid module manifest entry/);
  assert.throws(() => readPlanConfiguration(manifest([{ Key: 'module/child' }])), /invalid module manifest entry/);
  assert.throws(() => readPlanConfiguration(manifest([{ Key: '' }, { Key: '' }])), /invalid module manifest entry/);
  assert.throws(() => readPlanConfiguration(manifest([{ Key: '', Source: 1 }])), /invalid module manifest entry/);
  assert.throws(() => readPlanConfiguration(manifest([{ Key: '', Version: 1 }])), /invalid module manifest entry/);
  assert.throws(() => readPlanConfiguration(manifest([{ Key: '', Dir: 1 }])), /invalid module manifest entry/);
});

test('loads nested HCL and JSON configuration files from a valid plan', () => {
  const plan = readPlanConfiguration(files({
    'tfconfig/modules.json': JSON.stringify([
      { Key: '' },
      { Key: 'child', Source: './child', Version: '1.0.0', Dir: '/modules/child' },
      { Key: 'sibling' },
    ]),
    'tfconfig/m-/main.tf': 'resource "terraform_data" "root" { input = "root" }\n',
    'tfconfig/m-/deep/ignored.tf': 'not a configuration file',
    'tfconfig/m-/notes.txt': 'not a configuration file',
    'tfconfig/m-child/main.tf.json': JSON.stringify({
      resource: { terraform_data: { child: { input: 'child' } } },
    }),
  }));
  assert.equal(plan.name, '');
  assert.equal(plan.blocks.length, 1);
  assert.equal(plan.children.length, 2);
  assert.equal(plan.children[0].address, 'module.child');
  assert.equal(plan.children[0].source, './child');
  assert.equal(plan.children[0].version, '1.0.0');
  assert.equal(plan.children[0].directory, '/modules/child');
  assert.equal(plan.children[0].blocks.length, 1);
  assert.equal(plan.children[1].source, '');
});

test('rejects invalid configuration in HCL, JSON, and override files', () => {
  assert.throws(() => readPlanConfiguration(files({
    'tfconfig/modules.json': JSON.stringify([{ Key: '' }]),
    'tfconfig/m-/main.tf': 'resource "terraform_data" "item" { input = "one"\n',
  })), /contains invalid configuration/);
  assert.throws(() => readPlanConfiguration(files({
    'tfconfig/modules.json': JSON.stringify([{ Key: '' }]),
    'tfconfig/m-/main.tf.json': '{"resource":',
  })), /contains invalid configuration/);
  assert.throws(() => readPlanConfiguration(files({
    'tfconfig/modules.json': JSON.stringify([{ Key: '' }]),
    'tfconfig/m-/main.tf': 'resource "terraform_data" "item" { input = "one" }\n',
    'tfconfig/m-/override.tf': 'resource "terraform_data" "missing" { input = "two" }\n',
  })), /invalid configuration overrides/);
});

test('reads provider versions from valid Terraform plan lock files', () => {
  assert.deepEqual([...planProviderVersions(files())], []);
  assert.throws(() => planProviderVersions(files({ '.terraform.lock.hcl': 'provider {' })), /invalid provider lock file/);
  const versions = planProviderVersions(files({
    '.terraform.lock.hcl': `terraform {}
provider { version = "0.1.0" }
provider "registry.terraform.io/hashicorp/aws" { version = "5.1.0" }
provider "registry.terraform.io/example/dynamic" { version = local.version }
`,
  }));
  assert.deepEqual([...versions], [['registry.terraform.io/hashicorp/aws', '5.1.0']]);
});
