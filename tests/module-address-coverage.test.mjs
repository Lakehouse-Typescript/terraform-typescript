import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatTerraformModuleAddress,
  isTerraformModuleAddress,
  moduleInstanceAddress,
  parentTerraformModuleAddress,
  parseTerraformModuleAddress,
  parseTerraformProviderAddress,
  terraformModuleAddress,
  terraformModuleDepth,
  terraformModuleName,
} from '../dist/modules/address.js';

test('parses, formats, and inspects module instance addresses', () => {
  const parsed = parseTerraformModuleAddress('module.root[0].module.child["west.zone"]');
  assert.deepEqual(parsed, [
    { name: 'root', key: { kind: 'number', value: 0 } },
    { name: 'child', key: { kind: 'string', value: 'west.zone' } },
  ]);
  assert.equal(formatTerraformModuleAddress(parsed), 'module.root[0].module.child["west.zone"]');
  assert.equal(moduleInstanceAddress('', 'root'), 'root');
  assert.equal(moduleInstanceAddress('module.root', 'child', { kind: 'string', value: 'west' }), 'module.root.child["west"]');
  assert.equal(terraformModuleAddress('root.child'), 'module.root.module.child');
  assert.equal(parentTerraformModuleAddress('module.root.module.child[0]'), 'module.root');
  assert.equal(parentTerraformModuleAddress('module.root'), undefined);
  assert.equal(terraformModuleName('module.child["west"]'), 'child');
  assert.equal(terraformModuleDepth('module.root.module.child[0]'), 2);
  assert.equal(isTerraformModuleAddress('module.root[0]'), true);
  assert.equal(isTerraformModuleAddress('resource.item'), false);

  assert.equal(parseTerraformModuleAddress('module.root[9007199254740992]'), undefined);
  assert.equal(parseTerraformModuleAddress(String.raw`module.root["bad\q"]`), undefined);
  assert.equal(parseTerraformModuleAddress('module.root.module'), undefined);
  assert.throws(() => terraformModuleName('module.'), /Module address .* is invalid/);
});

test('parses provider configuration addresses and rejects invalid forms', () => {
  assert.deepEqual(parseTerraformProviderAddress('module.child.provider["registry.terraform.io/example/demo"].west'), {
    source: 'registry.terraform.io/example/demo', moduleAddress: 'module.child', alias: 'west',
  });
  assert.deepEqual(parseTerraformProviderAddress('provider["registry.terraform.io/hashicorp/local"]'), {
    source: 'registry.terraform.io/hashicorp/local',
  });
  assert.equal(parseTerraformProviderAddress('resource.item'), undefined);
  assert.equal(parseTerraformProviderAddress('provider[not-json]'), undefined);
  assert.equal(parseTerraformProviderAddress('provider[123]'), undefined);
  assert.equal(parseTerraformProviderAddress('provider["registry.terraform.io/example/demo"].bad-alias!'), undefined);
  assert.equal(parseTerraformProviderAddress('provider["registry.terraform.io/example/demo"].west.extra'), undefined);
});
