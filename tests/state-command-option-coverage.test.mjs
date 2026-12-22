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
  assert.match(run(directory, ['state', 'mv', '-lock-timeout=bad']).stderr, /must use ms, s, m, or h/);
  assert.match(run(directory, ['state', 'replace-provider', '-state=']).stderr, /Option -state requires a path/);
});
