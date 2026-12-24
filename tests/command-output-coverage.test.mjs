import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function project(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-command-output-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), `
output "text" { value = "hello" }
output "number" { value = 42 }
output "boolean" { value = true }
output "sequence" { value = ["first", "second"] }
output "sensitive" {
  value = "private"
  sensitive = true
}
`);
  const run = (args, expected = 0) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return result;
  };
  run(['init', '-input=false']);
  run(['apply', '-auto-approve']);
  return { directory, run };
}

test('output renders named, raw, JSON, and sensitive state values', (t) => {
  const { run } = project(t);

  assert.equal(run(['output', 'text']).stdout, '"hello"\n');
  assert.equal(run(['output', '-raw', 'text']).stdout, 'hello');
  assert.equal(run(['output', '-raw', 'number']).stdout, '42');
  assert.equal(run(['output', '-raw', 'boolean']).stdout, 'true');
  assert.equal(run(['output', 'sequence']).stdout, '[\n"first",\n"second"\n]\n');

  const rawSequence = run(['output', '-raw', 'sequence'], 1);
  assert.match(rawSequence.stderr, /only supports string, number, and boolean/);
  const missing = run(['output', 'missing'], 1);
  assert.match(missing.stderr, /Output "missing" is not present in state/);

  const json = JSON.parse(run(['output', '-json']).stdout);
  assert.equal(json.text.value, 'hello');
  assert.deepEqual(json.sequence.value, ['first', 'second']);
  assert.equal(json.sensitive.sensitive, true);

  const human = run(['output']).stdout;
  assert.match(human, /text = "hello"/);
  assert.match(human, /sensitive = \(sensitive value\)/);
  assert.doesNotMatch(human, /private/);
});

test('output rejects incompatible flags and invalid positional arguments', (t) => {
  const { run } = project(t);

  assert.match(run(['output', '-raw', '-json'], 1).stderr, /-raw and -json cannot be used together/);
  assert.match(run(['output', '-raw'], 1).stderr, /requires exactly one output name/);
  assert.match(run(['output', 'text', 'number'], 1).stderr, /at most one output name/);
});

test('output handles malformed and value-less state output entries', (t) => {
  const { directory, run } = project(t);
  const path = join(directory, 'terraform.tfstate');
  const state = JSON.parse(readFileSync(path, 'utf8'));
  state.outputs.without_value = { type: 'string', sensitive: false };
  state.outputs.malformed = 'invalid';
  writeFileSync(path, JSON.stringify(state));

  const missingValue = run(['output', 'without_value'], 1);
  assert.equal(missingValue.stdout, '');
  const human = run(['output']).stdout;
  assert.doesNotMatch(human, /malformed/u);
});

test('show renders the active state and a state snapshot', (t) => {
  const { run } = project(t);

  const current = JSON.parse(run(['show', '-json']).stdout);
  assert.equal(current.values.outputs.text.value, 'hello');
  const snapshot = JSON.parse(run(['show', '-json', 'terraform.tfstate']).stdout);
  assert.equal(snapshot.values.outputs.sensitive.sensitive, true);
  assert.match(run(['show']).stdout, /Outputs:/);

  const missing = run(['show', 'missing.tfstate'], 1);
  assert.match(missing.stderr, /Error showing state or plan/);
});

test('show and apply validate saved plan mode and refresh metadata', (t) => {
  const { directory, run } = project(t);

  run(['plan', '-refresh=false', '-out=no-refresh']);
  assert.match(run(['show', '-json', 'no-refresh'], 1).stderr,
    /JSON output requires a plan created with resource refresh enabled/);

  writeFileSync(join(directory, 'raw-no-refresh-plan'), JSON.stringify({
    format_version: 1,
    terraform_version: '1.17.3',
    directory,
    workspace: 'default',
    state_file: join(directory, 'terraform.tfstate'),
    prior_serial: '0',
    prior_lineage: '',
    changes: [],
    refresh: false,
    outputs_changed: false,
    changed: false,
    resulting_state: '{}',
  }));
  assert.match(run(['show', '-json', 'raw-no-refresh-plan'], 1).stderr,
    /JSON output requires a plan created with resource refresh enabled/);

  run(['plan', '-out=normal']);
  assert.match(run(['apply', '-refresh-only', 'normal'], 1).stderr,
    /saved plan was created in a different planning mode than -refresh-only/);
  assert.match(run(['apply', '-destroy', 'normal'], 1).stderr,
    /saved plan was created in a different planning mode than -destroy/);
});

test('show inspects native plan archives as JSON and human output', (t) => {
  const { run } = project(t);
  const plan = fileURLToPath(new URL('../tests/fixtures/native-plans/create.plan', import.meta.url));

  const human = run(['show', plan]).stdout;
  assert.match(human, /Plan:/u);
  assert.match(human, /terraform_data\.main/u);

  const json = JSON.parse(run(['show', '-json', plan]).stdout);
  assert.equal(json.format_version, '1.2');
  assert.ok(json.resource_changes.some((change) => change.address === 'terraform_data.main'));
});
