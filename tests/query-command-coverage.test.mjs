import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function invoke(directory, args) {
  const result = spawnSync(process.execPath, [cli, 'query', ...args], {
    cwd: directory, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-query-command-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('handles query help, booleans, variables, and option errors', (t) => {
  const directory = temporaryDirectory(t);
  for (const option of ['-help', '--help', '-h']) {
    const result = invoke(directory, [option]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Query provider resources/);
  }

  const trueOptions = ['-json', '--json', '-json=1', '-json=t', '-json=T', '-json=TRUE', '-json=true', '-json=True'];
  for (const option of trueOptions) {
    const result = invoke(directory, [option]);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /"@level":"info"/);
    assert.match(result.stdout, /No configuration files/);
    assert.match(result.stdout, /Query requires a query configuration/);
  }
  for (const option of ['-json=0', '-json=f', '-json=F', '-json=FALSE', '-json=false', '-json=False']) {
    const result = invoke(directory, [option]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /No configuration files/);
  }

  const cases = [
    [['-no-color', '-var', 'name="one"', '-var=name="two"', '-var-file', 'first.tfvars', '-var-file=second.tfvars'], /Query requires a query configuration/],
    [['-generate-config-out', 'generated.tf'], /Query requires a query configuration/],
    [['-generate-config-out=generated.tf'], /Query requires a query configuration/],
    [['-policies', 'policy.json'], /policy evaluation is unavailable/],
    [['-json=invalid'], /Invalid value/],
    [['-var'], /requires a value/],
    [['-var-file='], /requires a value/],
    [['-generate-config-out='], /requires a value/],
    [['-policies='], /requires a value/],
    [['-unknown'], /Unknown option/],
    [['extra'], /Too many command line arguments/],
  ];
  for (const [args, message] of cases) {
    const result = invoke(directory, args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr || result.stdout, message, args.join(' '));
  }

  writeFileSync(join(directory, 'exists.tf'), '');
  const exists = invoke(directory, ['-generate-config-out=exists.tf']);
  assert.equal(exists.status, 1);
  assert.match(exists.stderr, /already exists/);

  writeFileSync(join(directory, 'main.tf'), 'variable "name" { default = "root" }\n');
  writeFileSync(join(directory, 'find.tfquery.hcl'), 'list "example_item" "items" { provider = example }\n');
  writeFileSync(join(directory, 'values.tfvars'), 'name = "file-value"\n');
  const withVariables = invoke(directory, ['-var-file', 'values.tfvars', '-var=name="cli-value"']);
  assert.equal(withVariables.status, 1);
  assert.match(withVariables.stderr, /provider|configuration|query/i);
});

test('renders query configuration diagnostics as text and UI events', (t) => {
  const directory = temporaryDirectory(t);
  writeFileSync(join(directory, 'find.tfquery.hcl'), 'list {');
  const human = invoke(directory, []);
  assert.equal(human.status, 1);
  assert.match(human.stderr, /find\.tfquery\.hcl/);
  const json = invoke(directory, ['-json']);
  assert.equal(json.status, 1);
  assert.match(json.stdout, /"diagnostic"/);
  assert.match(json.stdout, /Expected/);
});
