import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function command(t, args) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-command-options-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1' },
  });
  assert.ifError(result.error);
  return { output: result.stdout + result.stderr, status: result.status };
}

function configuredCommand(t, configuration) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-command-planning-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), configuration);
  const run = (args) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1' },
    });
    assert.ifError(result.error);
    return { output: result.stdout + result.stderr, status: result.status };
  };
  return { directory, run };
}

test('rejects apply options that conflict with a saved plan before reading it', (t) => {
  for (const [args, diagnostic] of [
    [['apply', '-json'], /Plan file or auto-approve required/],
    [['apply', 'saved', '-target=terraform_data.item'], /Options -invoke and -target cannot be used with a saved plan file/],
    [['apply', 'saved', '-invoke=action.example.run'], /Options -invoke and -target cannot be used with a saved plan file/],
    [['apply', 'saved', '-refresh=false'], /Option -refresh=false cannot be used with a saved plan file/],
    [['apply', 'saved', '-replace=terraform_data.item'], /Option -replace cannot be used with a saved plan file/],
  ]) {
    const result = command(t, args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.output, diagnostic, args.join(' '));
  }
});

test('requires HCP workspace configuration to read or apply a saved remote plan', (t) => {
  const { directory, run } = configuredCommand(t, 'terraform {}\n');
  writeFileSync(join(directory, 'remote-plan'), JSON.stringify({
    remote_plan_format: 1,
    run_id: 'run-1',
    hostname: 'example.test',
  }));

  const applied = run(['apply', 'remote-plan']);
  assert.equal(applied.status, 1, applied.output);
  assert.match(applied.output, /requires its remote workspace configuration/);

  const shown = run(['show', 'remote-plan']);
  assert.equal(shown.status, 1, shown.output);
  assert.match(shown.output, /requires its remote workspace configuration/);
});

test('rejects refresh options that conflict with refresh-only behavior', (t) => {
  for (const [args, diagnostic] of [
    [['refresh', '-minimal-refresh'], /The -minimal-refresh option is not valid for "terraform refresh"/],
    [['refresh', 'saved'], /Terraform refresh does not accept a saved plan file/],
    [['refresh', '-destroy'], /Terraform refresh always uses refresh-only mode and does not accept -destroy/],
    [['refresh', '-replace=terraform_data.item'], /Terraform refresh cannot be combined with -replace/],
    [['refresh', '-refresh=false'], /Terraform refresh cannot be combined with -refresh=false/],
  ]) {
    const result = command(t, args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.output, diagnostic, args.join(' '));
  }
});

test('reports missing or invalid planning option values before loading configuration', (t) => {
  for (const [args, diagnostic] of [
    [['plan', '-lock-timeout'], /Option -lock-timeout requires a duration/],
    [['plan', '-state'], /Option -state requires a path/],
    [['plan', '-state-out'], /Option -state-out requires a path/],
    [['plan', '-backup'], /Option -backup requires a path/],
    [['plan', '-replace'], /Option -replace requires a resource instance address/],
    [['plan', '-replace=data.example_lookup.item'], /requires a managed resource address/],
    [['plan', '-generate-config-out'], /Option -generate-config-out requires a path/],
    [['plan', '-generate-config-out=-out'], /Option -generate-config-out requires a path/],
    [['plan', '-parallelism'], /Option -parallelism requires an integer/],
    [['plan', '-parallelism=1.5'], /Option -parallelism requires an integer/],
    [['plan', '-parallelism=-1'], /parallelism must be a positive value/],
    [['plan', '-target'], /Option -target requires a resource or module address/],
    [['plan', '-target=-out'], /Option -target requires a resource or module address/],
    [['plan', '-invoke'], /Option -invoke requires an action instance address/],
    [['plan', '-invoke=-out'], /Option -invoke requires an action instance address/],
    [['plan', '-invoke=action.example.run', '-invoke=action.example.other'], /Option -invoke may be specified only once/],
    [['plan', '-generate-config-out=generated.tf', '-destroy'], /Config can only be generated during a normal plan operation/],
    [['plan', '-invoke=action.example.run', '-destroy'], /The -invoke and -destroy planning modes cannot be used together/],
    [['plan', '-invoke=action.example.run', '-replace=example_item.item'], /The -invoke and -replace options cannot be used together/],
    [['plan', '-replace=example_item.item', '-destroy'], /The -replace option cannot be used with destroy planning/],
    [['plan', '-replace=example_item.item', '-refresh-only'], /The -replace and -refresh-only options cannot be used together/],
    [['plan', '-generate-config-out=generated.tf', '-refresh-only'], /Config can only be generated during a normal plan operation/],
    [['plan', '-out'], /Option -out requires a path/],
    [['plan', '-var'], /Option -var requires a name=value assignment/],
    [['plan', '-var=region'], /expected name=value/],
    [['plan', '-var-file'], /Option -var-file requires a path/],
    [['plan', '-destroy', '-refresh-only'], /-destroy and -refresh-only planning modes cannot be used together/],
    [['plan', '-refresh=false', '-refresh-only'], /-refresh=false and -refresh-only options cannot be used together/],
    [['plan', '-minimal-refresh', '-refresh=false'], /-minimal-refresh and -refresh=false options are mutually exclusive/],
    [['plan', '-minimal-refresh', '-refresh-only'], /-minimal-refresh option can only be used in normal or destroy planning modes/],
  ]) {
    const result = command(t, args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.output, diagnostic, args.join(' '));
  }
});

test('consumes space-separated planning option values before reporting a later option error', (t) => {
  for (const args of [
    ['plan', '-lock-timeout', '0'],
    ['plan', '-state', 'state.tfstate'],
    ['plan', '-state-out', 'state-out.tfstate'],
    ['plan', '-backup', 'backup.tfstate'],
    ['plan', '-replace', 'example_item.item'],
    ['plan', '-generate-config-out', 'generated.tf'],
    ['plan', '-parallelism', '0'],
    ['plan', '-target', 'example_item.item'],
    ['plan', '-invoke', 'action.example.run'],
    ['plan', '-out', 'saved.tfplan'],
    ['plan', '-var', 'name=value'],
    ['plan', '-var-file', 'variables.tfvars'],
  ]) {
    const result = command(t, [...args, '-unsupported-option']);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.output, /unsupported-option.*not supported yet/s);
  }
});

test('accepts planning boolean spellings and equals-form options before a later option error', (t) => {
  for (const args of [
    ['plan', '-lock-timeout=0'],
    ['plan', '-state=state.tfstate', '-state-out=state-out.tfstate', '-backup=backup.tfstate'],
    ['plan', '-input=false', '-destroy=false', '-refresh-only=false', '-refresh=false', '-minimal-refresh=false', '-lock=false', '-json', '-detailed-exitcode', '-compact-warnings'],
    ['plan', '-input=t', '-destroy=FALSE', '-refresh-only=0', '-refresh=1', '-minimal-refresh=TRUE', '-lock=True'],
    ['apply', '-auto-approve=TRUE', '-input=0'],
    ['plan', '-replace=example_item.item', '-target=example_item.item', '-var=name=value'],
    ['plan', '-out=saved.tfplan'],
    ['plan', '-var-file=variables.tfvars'],
    ['plan', '-chdir=.'],
    ['plan', '-no-color'],
    ['output', '-raw'],
  ]) {
    const result = command(t, [...args, '-unsupported-option']);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.output, /unsupported-option.*not supported yet/s);
  }
});

test('returns parsed planning options before later planning errors', (t) => {
  const defaultProject = configuredCommand(t, 'terraform {}\n');
  const defaultOptions = defaultProject.run(['plan']);
  assert.equal(defaultOptions.status, 0);
  assert.match(defaultOptions.output, /No changes/);

  const populatedOptions = command(t, [
    'plan', '-input=false', '-destroy=false', '-refresh-only=false', '-refresh=true', '-minimal-refresh=false',
    '-lock=true', '-lock-timeout=0', '-state=state.tfstate', '-state-out=state-out.tfstate', '-backup=backup.tfstate',
    '-out=plan.tfplan', '-generate-config-out=generated.tf', '-parallelism=0', '-target=example_item.item',
    '-replace=example_item.item',
  ]);
  assert.equal(populatedOptions.status, 1);
  assert.match(populatedOptions.output, /No configured managed resource instance matches replacement request/);

  const invokeOptions = command(t, ['plan', '-invoke=action.example.run']);
  assert.equal(invokeOptions.status, 1);
  assert.match(invokeOptions.output, /Invoke target action\.example\.run was not found/);
});

test('applies unchanged saved plans with human and JSON output', (t) => {
  const { run } = configuredCommand(t, 'terraform {}\n');
  const planned = run(['plan', '-out=saved']);
  assert.equal(planned.status, 0, planned.output);

  const human = run(['apply', '-auto-approve', 'saved']);
  assert.equal(human.status, 0, human.output);
  assert.match(human.output, /Apply complete! No changes were made/u);

  const json = run(['apply', '-auto-approve', '-json', 'saved']);
  assert.equal(json.status, 0, json.output);
  assert.match(json.output, /Apply complete/u);
});

test('applies unchanged configuration directly with human and JSON output', (t) => {
  const { run } = configuredCommand(t, 'terraform {}\n');

  const human = run(['apply', '-auto-approve']);
  assert.equal(human.status, 0, human.output);
  assert.match(human.output, /Apply complete! No changes were made\./u);

  const json = run(['apply', '-auto-approve', '-json']);
  assert.equal(json.status, 0, json.output);
  assert.match(json.output, /"operation":"apply"/u);
});

test('cancels a changed apply when interactive approval is unavailable', (t) => {
  const { run } = configuredCommand(t, 'resource "terraform_data" "item" { input = "ready" }\n');
  const result = run(['apply']);

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Apply cancelled\./u);
});

test('applies changed built-in resource plans with human and JSON output', (t) => {
  const humanProject = configuredCommand(t, 'resource "terraform_data" "item" { input = "ready" }\n');
  const human = humanProject.run(['apply', '-auto-approve']);
  assert.equal(human.status, 0, human.output);
  assert.match(human.output, /Apply complete! Resources: 1 added, 0 changed, 0 destroyed/u);

  const jsonProject = configuredCommand(t, 'resource "terraform_data" "item" { input = "ready" }\n');
  const json = jsonProject.run(['apply', '-auto-approve', '-json']);
  assert.equal(json.status, 0, json.output);
  assert.match(json.output, /"operation":"apply"/u);
});

test('validates explicit planning variables against declarations and types', (t) => {
  const { run } = configuredCommand(t, 'variable "amount" { type = number }\n');

  const undeclared = run(['plan', '-var=unknown=value']);
  assert.equal(undeclared.status, 1, undeclared.output);
  assert.match(undeclared.output, /Value assigned to undeclared variable "unknown"/u);

  const invalid = run(['plan', '-var=amount=not-a-number']);
  assert.equal(invalid.status, 1, invalid.output);
  assert.match(invalid.output, /Invalid value for variable "amount"/u);
});

test('reports plan path conflicts, positional arguments, and detailed exit codes', (t) => {
  const { directory, run } = configuredCommand(t,
    'resource "terraform_data" "item" { input = "ready" }\n');
  const positional = run(['plan', 'unexpected']);
  assert.equal(positional.status, 1);
  assert.match(positional.output, /does not accept a directory argument/);

  const conflictingPaths = run(['plan', '-out=same.tfplan', '-generate-config-out=same.tfplan']);
  assert.equal(conflictingPaths.status, 1);
  assert.match(conflictingPaths.output, /paths must differ/);

  writeFileSync(join(directory, 'generated.tf'), 'locals { existing = true }\n');
  const existingGeneratedFile = run(['plan', '-generate-config-out=generated.tf']);
  assert.equal(existingGeneratedFile.status, 1);
  assert.match(existingGeneratedFile.output, /Target generated file already exists/);

  const detailedExitCode = run(['plan', '-detailed-exitcode']);
  assert.equal(detailedExitCode.status, 2, detailedExitCode.output);
  assert.match(detailedExitCode.output, /Plan: 1 to add/);
});
