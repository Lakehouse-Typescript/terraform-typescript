import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function run(directory, args) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: directory, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

test('state commands validate show, list, identities, and mutation option forms', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-state-options-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'terraform {}\n');

  assert.match(run(directory, ['state', 'show', '-json=maybe']).stderr, /accepts true or false/);
  assert.match(run(directory, ['state', 'show', '-state']).stderr, /Option -state requires a path/);
  assert.match(run(directory, ['state', 'show', '-state=']).stderr, /Option -state requires a path/);
  assert.match(run(directory, ['state', 'show', '-unknown']).stderr, /Unknown state show option/);
  assert.match(JSON.parse(run(directory, ['state', 'show', '-json']).stdout).diagnostics[0].detail,
    /Usage: terraform-ts state show/);
  assert.match(run(directory, ['state', 'show', '--', 'terraform_data.a', 'terraform_data.b']).stderr,
    /exactly one resource instance address/);

  assert.match(run(directory, ['state', 'identities']).stderr, /requires the -json flag/);
  assert.match(run(directory, ['state', 'identities', '-json=false']).stderr, /Unknown state list option/);
  assert.match(run(directory, ['state', 'identities', '-json']).stderr, /No state file/);

  writeFileSync(join(directory, 'terraform.tfstate'), JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: '12345678-1234-1234-1234-123456789abc',
    outputs: {},
    resources: [],
  }));

  assert.match(run(directory, ['state', 'list', '-id']).stderr, /Option -id requires a value/);
  assert.match(run(directory, ['state', 'list', '-state=']).stderr, /Option -state requires a path/);
  assert.match(run(directory, ['state', 'list', '-unknown']).stderr, /Unknown state list option/);
  assert.match(run(directory, ['state', 'list', '--', '-literal-address']).stderr, /must identify a resource/);

  assert.match(run(directory, ['state', 'rm', '-lock-timeout']).stderr, /requires a duration/);
  assert.match(run(directory, ['state', 'push', '-backup=']).stderr, /Option -backup requires a path/);
  assert.match(run(directory, ['state', 'push', '-backup']).stderr, /Option -backup requires a path/);
  assert.match(run(directory, ['state', 'push', '-lock-timeout']).stderr, /Option -lock-timeout requires a duration/);
  assert.match(run(directory, ['state', 'push', '-', '-'], undefined).stderr, /Usage: terraform-ts state push/);
  assert.match(run(directory, ['state', 'rm', '-backup']).stderr, /Option -backup requires a path/);
  assert.match(run(directory, ['state', 'rm', '-backup=']).stderr, /Option -backup requires a path/);
  assert.match(run(directory, ['state', 'mv', '-backup']).stderr, /Option -backup requires a path/);
  assert.match(run(directory, ['state', 'mv', '-backup=']).stderr, /Option -backup requires a path/);
  assert.match(run(directory, ['state', 'mv', '-lock-timeout']).stderr, /Option -lock-timeout requires a duration/);
  assert.match(run(directory, ['state', 'mv', 'terraform_data.only-one']).stderr, /SOURCE DESTINATION/);
  assert.match(run(directory, ['state', 'mv', '-lock-timeout=bad']).stderr, /must use ms, s, m, or h/);
  assert.match(run(directory, ['state', 'replace-provider', '-state=']).stderr, /Option -state requires a path/);
});

test('state identities preserve object and null identities and ignore missing identities', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-state-identities-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'terraform {}\n');
  const state = {
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: '12345678-1234-1234-1234-123456789abc',
    outputs: {},
    resources: [
      {
        mode: 'managed', type: 'terraform_data', name: 'object',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{ schema_version: 0, attributes: { id: 'object-id' }, identity: { region: 'eu' }, dependencies: [] }],
      },
      {
        mode: 'managed', type: 'terraform_data', name: 'null',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{ schema_version: 0, attributes: { id: 'null-id' }, identity: null, dependencies: [] }],
      },
      {
        mode: 'managed', type: 'terraform_data', name: 'missing',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{ schema_version: 0, attributes: { id: 'missing-id' }, dependencies: [] }],
      },
    ],
  };
  writeFileSync(join(directory, 'identities.tfstate'), JSON.stringify(state));

  const identities = JSON.parse(run(directory, ['state', 'identities', '-json', '-state', 'identities.tfstate']).stdout);
  assert.deepEqual(identities, {
    'terraform_data.object': { region: 'eu' },
    'terraform_data.null': null,
  });

  for (const [name, identity] of [['number', 42], ['scalar-string', '42']]) {
    const invalid = structuredClone(state);
    invalid.resources[0].instances[0].identity = identity;
    writeFileSync(join(directory, `${name}.tfstate`), JSON.stringify(invalid));
    assert.match(run(directory, ['state', 'identities', '-json', `-state=${name}.tfstate`], 1).stderr,
      /Resource identity JSON must be an object/);
  }
});

test('state list selects indexed and data resources and prefers current instances', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-state-addresses-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'terraform {}\n');
  const provider = 'provider["terraform.io/builtin/terraform"]';
  const instance = (id, extra = {}) => ({ schema_version: 0, attributes: { id }, dependencies: [], ...extra });
  writeFileSync(join(directory, 'addresses.tfstate'), JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: '12345678-1234-1234-1234-123456789abc',
    outputs: {},
    resources: [
      {
        mode: 'managed', type: 'terraform_data', name: 'duplicate', provider,
        instances: [instance('old-id', { deposed: 'deposed-old', identity: { version: 'old' } }),
          instance('current-id', { identity: { version: 'current' } })],
      },
      {
        mode: 'managed', type: 'terraform_data', name: 'counted', each: 'list', provider,
        instances: [instance('zero-id', { index_key: 0 }), instance('one-id', { index_key: 1 })],
      },
      {
        mode: 'managed', type: 'terraform_data', name: 'keyed', each: 'map', provider,
        instances: [instance('blue-id', { index_key: 'blue' })],
      },
      {
        mode: 'managed', type: 'terraform_data', name: 'non-string-id', provider,
        instances: [instance(123)],
      },
      {
        mode: 'managed', type: 'terraform_data', name: 'deposed-only', provider,
        instances: [instance('deposed-id', { deposed: 'deposed-only' })],
      },
      {
        mode: 'managed', type: 'terraform_data', name: 'missing-attributes', provider,
        instances: [{ schema_version: 0, dependencies: [] }],
      },
      {
        module: 'module.child', mode: 'managed', type: 'terraform_data', name: 'nested', provider,
        instances: [instance('nested-id')],
      },
      {
        mode: 'data', type: 'terraform_remote_state', name: 'remote', provider,
        instances: [instance('remote-id')],
      },
    ],
  }));

  assert.equal(run(directory, ['state', 'list', '-state=addresses.tfstate']).stdout.trim().split('\n').length, 9);
  assert.equal(run(directory, ['state', 'list', '-state', 'addresses.tfstate', 'terraform_data.counted[0]']).stdout.trim(),
    'terraform_data.counted[0]');
  assert.equal(run(directory, ['state', 'list', '-state=addresses.tfstate', 'terraform_data.counted[1]']).stdout.trim(),
    'terraform_data.counted[1]');
  assert.equal(run(directory, ['state', 'list', '-state=addresses.tfstate', 'terraform_data.keyed["blue"]']).stdout.trim(),
    'terraform_data.keyed["blue"]');
  assert.equal(run(directory, ['state', 'list', '-state=addresses.tfstate', 'data.terraform_remote_state.remote']).stdout.trim(),
    'data.terraform_remote_state.remote');
  assert.equal(run(directory, ['state', 'list', '-state=addresses.tfstate', 'module.child.terraform_data.nested']).stdout.trim(),
    'module.child.terraform_data.nested');
  assert.equal(run(directory, ['state', 'list', '-state=addresses.tfstate', '-id=current-id']).stdout.trim(),
    'terraform_data.duplicate');
  assert.equal(run(directory, ['state', 'list', '-state=addresses.tfstate', '-id=not-present']).stdout, '');
  assert.equal(run(directory, ['state', 'list', '-state=addresses.tfstate', '-id=deposed-id']).stdout, '');

  const identities = JSON.parse(run(directory, ['state', 'identities', '-json', '-state=addresses.tfstate']).stdout);
  assert.deepEqual(identities['terraform_data.duplicate'], { version: 'current' });
  assert.deepEqual(JSON.parse(run(directory, ['state', 'identities', '-json', '-state=addresses.tfstate',
    'terraform_data.duplicate']).stdout), {
    'terraform_data.duplicate': { version: 'current' },
  });
  assert.deepEqual(JSON.parse(run(directory, ['state', 'identities', '-json', '-state=addresses.tfstate',
    '-id=current-id']).stdout), {
    'terraform_data.duplicate': { version: 'current' },
  });
  assert.deepEqual(JSON.parse(run(directory, ['state', 'identities', '-json', '-state=addresses.tfstate',
    '-id=missing']).stdout), {});
});

test('accepts each state-command lock timeout unit', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-state-timeouts-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'terraform {}\n');
  const state = {
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: '12345678-1234-1234-1234-123456789abc',
    outputs: {},
    resources: [{
      mode: 'managed',
      type: 'terraform_data',
      name: 'item',
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [{
        schema_version: 0,
        attributes: { id: 'one', input: 'ready', output: 'ready', triggers_replace: null },
        dependencies: [],
      }],
    }],
  };
  writeFileSync(join(directory, 'terraform.tfstate'), JSON.stringify(state));
  writeFileSync(join(directory, 'snapshot.tfstate'), JSON.stringify(state));

  assert.equal(run(directory, ['state', 'rm', '-dry-run', '-lock=false', '-lock-timeout=1ms', 'terraform_data.item']).status, 0);
  assert.equal(run(directory, ['state', 'rm', '-dry-run', '-lock=false', '-lock-timeout=1s', 'terraform_data.item']).status, 0);
  assert.equal(run(directory, ['state', 'mv', '-dry-run', '-lock=false', '-lock-timeout=1m',
    'terraform_data.item', 'terraform_data.other']).status, 0);
  assert.equal(run(directory, ['state', 'push', '-force', '-lock=false', '-lock-timeout=1h', 'snapshot.tfstate']).status, 0);
});
