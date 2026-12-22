import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

const originalState = {
  version: 4,
  terraform_version: '1.9.0',
  serial: 1,
  lineage: 'lineage',
  outputs: {},
  resources: [{
    mode: 'managed',
    type: 'terraform_data',
    name: 'item',
    provider: 'provider["terraform.io/builtin/terraform"]',
    instances: [{
      schema_version: 0,
      attributes: { id: 'id', input: 'value', output: 'value' },
      sensitive_attributes: [],
    }],
  }],
};

function project(t, state = originalState) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-taint-coverage-'));
  writeFileSync(join(directory, 'main.tf'), 'resource "terraform_data" "item" { input = "value" }\n');
  writeFileSync(join(directory, 'terraform.tfstate'), JSON.stringify(state));
  writeFileSync(join(directory, 'variables.tfvars'), 'value = "from-file"\n');
  t.after(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

function capture(directory, operation, args) {
  const result = spawnSync(process.execPath, [cli, operation, ...args], {
    cwd: directory,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', TF_IN_AUTOMATION: '1' },
  });
  assert.ifError(result.error);
  return { code: result.status, output: result.stdout, errors: result.stderr };
}

test('prints help and validates taint and untaint arguments', (t) => {
  const directory = project(t);
  const help = capture(directory, 'taint', ['--help']);
  assert.equal(help.code, 0);
  assert.match(help.output, /Usage: terraform-ts taint/);
  assert.match(help.output, /Mark a resource instance/);
  const untaintHelp = capture(directory, 'untaint', ['-help']);
  assert.equal(untaintHelp.code, 0);
  assert.match(untaintHelp.output, /Remove the tainted status/);
  for (const args of [['-lock', '--help'], ['-lock-timeout=1m', '--help'], ['-lock-timeout=1h', '--help']]) {
    assert.equal(capture(directory, 'taint', args).code, 0);
  }

  for (const [operation, args, expected] of [
    ['taint', [], /Usage: terraform-ts taint/],
    ['untaint', ['-allow-missing=maybe', 'terraform_data.item'], /accepts true or false/],
    ['taint', ['-lock=maybe', 'terraform_data.item'], /Option -lock accepts/],
    ['taint', ['-lock-timeout'], /requires a duration/],
    ['taint', ['-lock-timeout=1d', 'terraform_data.item'], /must use ms, s, m, or h/],
    ['taint', ['-lock-timeout=0.0001ms', 'terraform_data.item'], /too large or precise/],
    ['taint', ['-state'], /requires a path/],
    ['taint', ['-state=', 'terraform_data.item'], /requires a path/],
    ['taint', ['-state-out'], /requires a path/],
    ['taint', ['-state-out=', 'terraform_data.item'], /requires a path/],
    ['taint', ['-backup=', 'terraform_data.item'], /requires a path/],
    ['taint', ['-var'], /requires a name=value assignment/],
    ['taint', ['-var-file'], /requires a path/],
    ['taint', ['-var-file='], /requires a path/],
    ['taint', ['-unknown', 'terraform_data.item'], /Unknown taint option/],
  ]) {
    const result = capture(directory, operation, args);
    assert.equal(result.code, 1, args.join(' '));
    assert.match(result.errors, expected, args.join(' '));
  }
});

test('taints and untaints state with legacy paths, variable inputs, and backups', (t) => {
  const directory = project(t);
  writeFileSync(join(directory, 'source.tfstate'), JSON.stringify(originalState));

  const tainted = capture(directory, 'taint', [
    '-allow-missing=false',
    '-lock-timeout', '0ms',
    '-state', 'source.tfstate',
    '-state-out', 'destination.tfstate',
    '-backup', '-',
    '-var', 'value="from-argument"',
    '-var-file', 'variables.tfvars',
    '-ignore-remote-version',
    '-no-color',
    'terraform_data.item',
  ]);
  assert.equal(tainted.code, 0, tainted.errors);
  assert.match(tainted.output, /marked as tainted/);
  const afterTaint = JSON.parse(readFileSync(join(directory, 'destination.tfstate'), 'utf8'));
  assert.equal(afterTaint.resources[0].instances[0].status, 'tainted');
  assert.equal(afterTaint.serial, 2);

  writeFileSync(join(directory, 'restored.tfstate'), JSON.stringify(afterTaint));
  const untainted = capture(directory, 'untaint', [
    '-allow-missing=true',
    '-lock=false',
    '-lock-timeout=1s',
    '-state=destination.tfstate',
    '-state-out=restored.tfstate',
    '-backup', 'backup.tfstate',
    '-var=value="from-argument"',
    '-var-file=variables.tfvars',
    'terraform_data.item',
  ]);
  assert.equal(untainted.code, 0, untainted.errors);
  assert.match(untainted.output, /successfully untainted/);
  const restored = JSON.parse(readFileSync(join(directory, 'restored.tfstate'), 'utf8'));
  assert.equal(restored.resources[0].instances[0].status, undefined);
  assert.equal(restored.serial, 3);
  assert.equal(JSON.parse(readFileSync(join(directory, 'backup.tfstate'), 'utf8')).resources[0].instances[0].status, 'tainted');
});

test('handles data addresses, configuration and state diagnostics, and missing resources', (t) => {
  const directory = project(t);
  const data = capture(directory, 'taint', ['data.example_lookup.item']);
  assert.equal(data.code, 1);
  assert.match(data.errors, /cannot be tainted/);
  const untaintData = capture(directory, 'untaint', ['data.example_lookup.item']);
  assert.equal(untaintData.code, 1);
  assert.match(untaintData.errors, /cannot be untainted/);

  const missingAllowed = capture(directory, 'taint', ['-lock=false', '-allow-missing', 'terraform_data.missing']);
  assert.equal(missingAllowed.code, 0);
  assert.match(missingAllowed.errors, /was not found/);

  writeFileSync(join(directory, 'terraform.tfstate'), JSON.stringify({ ...originalState, resources: [] }));
  const empty = capture(directory, 'taint', ['-lock=false', 'terraform_data.missing']);
  assert.equal(empty.code, 1);
  assert.match(empty.errors, /contains no resource instances/);

  writeFileSync(join(directory, 'terraform.tfstate'), JSON.stringify({
    ...originalState,
    resources: [{ ...originalState.resources[0], name: 'other' }],
  }));
  const otherResource = capture(directory, 'taint', ['-lock=false', 'terraform_data.missing']);
  assert.equal(otherResource.code, 1);
  assert.match(otherResource.errors, /There is no resource instance/);

  writeFileSync(join(directory, 'terraform.tfstate'), JSON.stringify({
    ...originalState,
    resources: [{ ...originalState.resources[0], instances: [{ ...originalState.resources[0].instances[0], deposed: 'old' }] }],
  }));
  const replacing = capture(directory, 'taint', ['-lock=false', 'terraform_data.item']);
  assert.equal(replacing.code, 1);
  assert.match(replacing.errors, /part-way through a create_before_destroy replacement/);

  writeFileSync(join(directory, 'terraform.tfstate'), '{invalid');
  const unreadable = capture(directory, 'taint', ['terraform_data.item']);
  assert.equal(unreadable.code, 1);
  assert.match(unreadable.errors, /Expected a quoted property name/);
});

test('reports invalid configuration, variable inputs, and untaint preconditions', (t) => {
  const directory = project(t);
  const notTainted = capture(directory, 'untaint', ['-lock=false', 'terraform_data.item']);
  assert.equal(notTainted.code, 1);
  assert.match(notTainted.errors, /not currently tainted/);

  const invalidVariable = capture(directory, 'taint', ['-lock=false', '-var=not-an-assignment', 'terraform_data.item']);
  assert.equal(invalidVariable.code, 1);
  assert.match(invalidVariable.errors, /name=value/);

  const missingVariables = capture(directory, 'taint', ['-lock=false', '-var-file=missing.tfvars', 'terraform_data.item']);
  assert.equal(missingVariables.code, 1);
  assert.match(missingVariables.errors, /ENOENT/);

  writeFileSync(join(directory, 'main.tf'), 'resource {');
  const invalidConfiguration = capture(directory, 'taint', ['-lock=false', 'terraform_data.item']);
  assert.equal(invalidConfiguration.code, 1);
  assert.match(invalidConfiguration.errors, /Expected closing brace/);
});

test('taints an indexed resource in a module', (t) => {
  const indexedState = {
    ...originalState,
    resources: [{
      ...originalState.resources[0],
      module: 'module.child',
      each: 'map',
      instances: [{
        index_key: 'blue',
        ...originalState.resources[0].instances[0],
      }],
    }],
  };
  const directory = project(t, indexedState);
  const result = capture(directory, 'taint', ['-lock=false', 'module.child.terraform_data.item["blue"]']);
  assert.equal(result.code, 0, result.errors);
  assert.match(result.output, /module\.child\.terraform_data\.item\["blue"\].*marked as tainted/);
  const written = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(written.resources[0].instances[0].status, 'tainted');
});
