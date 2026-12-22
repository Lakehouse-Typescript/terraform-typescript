import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeProviderLockConstraints, renderProviderLockFile } from '../dist/providers/lock-format.js';

test('orders prerelease identifiers and renders sorted, deduplicated lock data', () => {
  assert.equal(normalizeProviderLockConstraints(
    '1.0.0-alpha.2, 1.0.0-alpha.10, 1.0.0-alpha.beta, 1.0.0-alpha, 1.0.0, 1.0.0-alpha.1.1, 1.0.0-alpha.1',
  ), '1.0.0-alpha, 1.0.0-alpha.1, 1.0.0-alpha.1.1, 1.0.0-alpha.2, 1.0.0-alpha.10, 1.0.0-alpha.beta, 1.0.0');
  assert.equal(normalizeProviderLockConstraints('>= 1.0.0-alpha, <= 1.0.0-alpha'), '>= 1.0.0-alpha, <= 1.0.0-alpha');
  assert.equal(normalizeProviderLockConstraints('  '), '');

  const result = renderProviderLockFile(new Map([
    ['registry.terraform.io/z/z', { version: '2.0.0', constraints: '', hashes: [] }],
    ['registry.terraform.io/a/a', {
      version: '1.0.0', constraints: '~> 1.0, >= 1.0.0', hashes: ['h2', 'h1', 'h1'],
    }],
  ]));
  assert.ok(result.indexOf('registry.terraform.io/a/a') < result.indexOf('registry.terraform.io/z/z'));
  assert.match(result, /constraints = ">= 1\.0\.0, ~> 1\.0"/);
  assert.match(result, /"h1",\n    "h2"/);
  assert.doesNotMatch(result, /provider "registry\.terraform\.io\/z\/z" \{[\s\S]*?constraints =/);
  assert.throws(() => normalizeProviderLockConstraints('>= 1.0.0, ~> not-a-version'), /Invalid provider version constraint/);
});
