import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';
import { readEmbeddedTerraformPlan } from '../dist/operations/terraform-plan-write.js';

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
    [['plan', '-replace='], /Option -replace requires a resource instance address/],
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

  const shownHuman = run(['show', 'saved']);
  assert.equal(shownHuman.status, 0, shownHuman.output);
  assert.match(shownHuman.output, /No changes/u);
  const shownJson = run(['show', '-json', 'saved']);
  assert.equal(shownJson.status, 0, shownJson.output);
  assert.match(shownJson.output, /"format_version"/u);

  const human = run(['apply', '-auto-approve', 'saved']);
  assert.equal(human.status, 0, human.output);
  assert.match(human.output, /Apply complete! No changes were made/u);

  const json = run(['apply', '-auto-approve', '-json', 'saved']);
  assert.equal(json.status, 0, json.output);
  assert.match(json.output, /Apply complete/u);
});

test('applies legacy saved plans without a planning mode and reports configuration errors', async (t) => {
  const legacyProject = configuredCommand(t, 'terraform {}\n');
  const planned = legacyProject.run(['plan', '-out=saved']);
  assert.equal(planned.status, 0, planned.output);

  const archive = await readTerraformPlanArchive(readFileSync(join(legacyProject.directory, 'saved')));
  const embedded = readEmbeddedTerraformPlan(archive);
  assert.ok(embedded);
  const legacyPlan = { ...embedded };
  delete legacyPlan.planning_mode;
  writeFileSync(join(legacyProject.directory, 'legacy'), JSON.stringify(legacyPlan));

  const applied = legacyProject.run(['apply', '-auto-approve', 'legacy']);
  assert.equal(applied.status, 0, applied.output);
  assert.match(applied.output, /No changes were made/u);

  const invalidProject = configuredCommand(t, 'terraform {}\n');
  const invalidPlan = invalidProject.run(['plan', '-out=saved']);
  assert.equal(invalidPlan.status, 0, invalidPlan.output);
  writeFileSync(join(invalidProject.directory, 'main.tf'), 'variable "broken" {\n');

  const rejected = invalidProject.run(['apply', '-auto-approve', 'saved']);
  assert.equal(rejected.status, 1, rejected.output);
  assert.match(rejected.output, /Expected closing brace to end the block/u);
});

test('returns failures when configuration or state loading prevents plan creation', (t) => {
  const invalidConfiguration = configuredCommand(t, 'variable "broken" {\n');
  for (const commandName of ['plan', 'apply', 'destroy', 'refresh']) {
    const result = invalidConfiguration.run(commandName === 'apply' || commandName === 'destroy'
      ? [commandName, '-auto-approve'] : [commandName]);
    assert.equal(result.status, 1, `${commandName}: ${result.output}`);
    assert.match(result.output, /Expected closing brace to end the block/u, commandName);
  }

  const invalidState = configuredCommand(t, 'terraform {}\n');
  writeFileSync(join(invalidState.directory, 'terraform.tfstate'), 'invalid state');
  for (const commandName of ['plan', 'apply', 'destroy', 'refresh']) {
    const result = invalidState.run(commandName === 'apply' || commandName === 'destroy'
      ? [commandName, '-auto-approve'] : [commandName]);
    assert.equal(result.status, 1, `${commandName}: ${result.output}`);
    assert.match(result.output, /JSON|state|invalid/u, commandName);
  }
});

test('show and output report configuration and state loading failures', (t) => {
  const invalidConfiguration = configuredCommand(t, 'variable "broken" {\n');
  for (const commandName of ['show', 'output']) {
    const result = invalidConfiguration.run([commandName]);
    assert.equal(result.status, 1, `${commandName}: ${result.output}`);
    assert.match(result.output, /Expected closing brace to end the block/u, commandName);
  }

  const invalidState = configuredCommand(t, 'terraform {}\n');
  writeFileSync(join(invalidState.directory, 'terraform.tfstate'), 'invalid state');
  for (const commandName of ['show', 'output']) {
    const result = invalidState.run([commandName]);
    assert.equal(result.status, 1, `${commandName}: ${result.output}`);
    assert.match(result.output, /JSON|state|invalid/u, commandName);
  }
});

test('checks saved plan modes, refresh settings, and current state before apply', async (t) => {
  const { directory, run } = configuredCommand(t, 'resource "terraform_data" "item" { input = "ready" }\n');
  const planned = run(['plan', '-out=saved']);
  assert.equal(planned.status, 0, planned.output);

  const archive = await readTerraformPlanArchive(readFileSync(join(directory, 'saved')));
  const savedPlan = readEmbeddedTerraformPlan(archive);
  assert.ok(savedPlan);
  writeFileSync(join(directory, 'mismatch'), JSON.stringify({ ...savedPlan, state_file: 'alternate.tfstate' }));
  const mismatchedState = run(['apply', '-auto-approve', 'mismatch']);
  assert.equal(mismatchedState.status, 1, mismatchedState.output);
  assert.match(mismatchedState.output, /different state backend/u);

  const refreshOnly = run(['apply', '-refresh-only', 'saved']);
  assert.equal(refreshOnly.status, 1);
  assert.match(refreshOnly.output, /different planning mode than -refresh-only/u);
  const destroy = run(['apply', '-destroy', 'saved']);
  assert.equal(destroy.status, 1);
  assert.match(destroy.output, /different planning mode than -destroy/u);

  writeFileSync(join(directory, 'terraform.tfstate'), 'invalid state');
  const invalidState = run(['apply', '-auto-approve', 'saved']);
  assert.equal(invalidState.status, 1);
  assert.match(invalidState.output, /state|JSON|invalid/u);
});

test('applies targeted saved plans and shows plans created without refresh', (t) => {
  const { directory, run } = configuredCommand(t, [
    'resource "terraform_data" "selected" { input = "selected" }',
    'resource "terraform_data" "unselected" { input = "unselected" }',
  ].join('\n'));
  const targeted = run(['plan', '-target=terraform_data.selected', '-out=targeted']);
  assert.equal(targeted.status, 0, targeted.output);
  const applied = run(['apply', '-auto-approve', 'targeted']);
  assert.equal(applied.status, 0, applied.output);
  const directTargeted = run(['apply', '-auto-approve', '-json', '-target=terraform_data.selected']);
  assert.equal(directTargeted.status, 0, directTargeted.output);
  assert.match(directTargeted.output, /target/u);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(state.resources.map((resource) => resource.name), ['selected']);

  const noRefresh = run(['plan', '-refresh=false', '-out=no-refresh']);
  assert.equal(noRefresh.status, 0, noRefresh.output);
  const shown = run(['show', '-json', 'no-refresh']);
  assert.equal(shown.status, 1);
  assert.match(shown.output, /resource refresh enabled/u);
});

test('reads state outputs in human, JSON, and raw forms', (t) => {
  const { directory, run } = configuredCommand(t, 'terraform {}\n');
  writeFileSync(join(directory, 'terraform.tfstate'), JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: '12345678-1234-1234-1234-123456789abc',
    outputs: {
      text: { value: 'hello', type: 'string', sensitive: false },
      count: { value: 42, type: 'number', sensitive: false },
      flag: { value: true, type: 'bool', sensitive: false },
      secret: { value: 'hidden', type: 'string', sensitive: true },
      object: { value: { nested: 'value' }, type: ['object', { nested: 'string' }], sensitive: false },
      incomplete: { type: 'string', sensitive: false },
    },
    resources: [],
  }));

  assert.equal(run(['output', 'text']).output.trim(), '"hello"');
  assert.equal(run(['output', '-raw', 'text']).output, 'hello');
  assert.equal(run(['output', '-raw', 'count']).output, '42');
  assert.equal(run(['output', '-raw', 'flag']).output, 'true');
  assert.equal(run(['output', '-raw', 'object']).status, 1);
  assert.match(run(['output', 'missing']).output, /not present in state/u);
  assert.equal(run(['output', 'incomplete']).status, 1);
  assert.deepEqual(JSON.parse(run(['output', '-json']).output).text, {
    value: 'hello', type: 'string', sensitive: false,
  });
  assert.match(run(['output']).output, /secret = \(sensitive value\)/u);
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

test('reads state outputs as JSON, raw scalars, and formatted values', (t) => {
  const { run } = configuredCommand(t, `
output "text" { value = "ready" }
output "number" { value = 42 }
output "flag" { value = true }
output "object" { value = { answer = 42 } }
output "secret" {
  value = "hidden"
  sensitive = true
}
`);
  const applied = run(['apply', '-auto-approve']);
  assert.equal(applied.status, 0, applied.output);

  const allJson = run(['output', '-json']);
  assert.equal(allJson.status, 0, allJson.output);
  const outputValues = JSON.parse(allJson.output);
  assert.equal(outputValues.text.value, 'ready');
  assert.equal(outputValues.number.value, 42);
  assert.equal(outputValues.flag.value, true);

  const human = run(['output']);
  assert.equal(human.status, 0, human.output);
  assert.match(human.output, /secret = \(sensitive value\)/u);

  for (const [name, expected] of [['text', 'ready'], ['number', '42'], ['flag', 'true']]) {
    const raw = run(['output', '-raw', name]);
    assert.equal(raw.status, 0, raw.output);
    assert.equal(raw.output, expected);
  }

  const selected = run(['output', 'text']);
  assert.equal(selected.status, 0, selected.output);
  assert.equal(selected.output, '"ready"\n');
  const selectedJson = run(['output', '-json', 'text']);
  assert.equal(selectedJson.status, 0, selectedJson.output);
  assert.equal(selectedJson.output, '"ready"\n');

  const missing = run(['output', 'missing']);
  assert.equal(missing.status, 1);
  assert.match(missing.output, /not present in state/u);
  const unsupportedRaw = run(['output', '-raw', 'object']);
  assert.equal(unsupportedRaw.status, 1);
  assert.match(unsupportedRaw.output, /only supports string, number, and boolean/u);
  const conflictingModes = run(['output', '-raw', '-json']);
  assert.equal(conflictingModes.status, 1);
  assert.match(conflictingModes.output, /cannot be used together/u);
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

test('applies with locking disabled and copies unchanged state to an output path', (t) => {
  const changed = configuredCommand(t, 'resource "terraform_data" "item" { input = "ready" }\n');
  const applied = changed.run(['apply', '-auto-approve', '-lock=false']);
  assert.equal(applied.status, 0, applied.output);
  assert.match(applied.output, /1 added/u);

  const copied = configuredCommand(t, 'terraform {}\n');
  const result = copied.run(['apply', '-auto-approve', '-json', '-state-out=copy.tfstate']);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /"operation":"apply"/u);
  assert.equal(JSON.parse(readFileSync(join(copied.directory, 'copy.tfstate'), 'utf8')).version, 4);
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

test('reports JSON diagnostics for saved plans with invalid configuration and malformed plan files', (t) => {
  const project = configuredCommand(t, 'terraform {}\n');
  const saved = project.run(['plan', '-out=saved']);
  assert.equal(saved.status, 0, saved.output);

  writeFileSync(join(project.directory, 'main.tf'), 'variable "broken" {\n');
  const apply = project.run(['apply', '-auto-approve', '-json', 'saved']);
  assert.equal(apply.status, 1, apply.output);
  assert.match(apply.output, /Expected closing brace to end the block/u);

  writeFileSync(join(project.directory, 'main.tf'), 'terraform {}\n');
  writeFileSync(join(project.directory, 'malformed'), '{');
  const shown = project.run(['show', '-json', 'malformed']);
  assert.equal(shown.status, 1, shown.output);
  assert.match(shown.output, /Expected '\}' to close JSON object/u);
});
