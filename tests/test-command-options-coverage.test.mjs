import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { testCommand } from '../dist/commands/test.js';

async function withCapturedErrors(t, callback) {
  const errors = [];
  t.mock.method(process.stderr, 'write', (value) => {
    errors.push(String(value));
    return true;
  });
  await callback(errors);
}

test('rejects incomplete test command options with focused diagnostics', async (t) => {
  await withCapturedErrors(t, async (errors) => {
    const cases = [
      [['-test-directory'], /requires a directory path/],
      [['-test-directory', '-json'], /requires a directory path/],
      [['-test-directory='], /requires a directory path/],
      [['-filter'], /requires a test file path/],
      [['-filter', '-json'], /requires a test file path/],
      [['-filter='], /requires a test file path/],
      [['-parallelism'], /requires an integer/],
      [['-parallelism=large'], /requires an integer/],
      [['-run-parallelism', '-verbose'], /requires an integer/],
      [['-run-parallelism=2.5'], /requires an integer/],
      [['-var'], /requires a name=value assignment/],
      [['-var', '-json'], /requires a name=value assignment/],
      [['-var=region'], /expected name=value/],
      [['-var-file'], /requires a path/],
      [['-var-file', '-json'], /requires a path/],
      [['-var-file='], /requires a path/],
      [['-chdir'], /requires a directory/],
      [['-unknown-option'], /is not supported yet/],
      [['unexpected'], /Unexpected positional argument/],
      [['-test-directory=../outside'], /must select a directory beneath/],
    ];

    for (const [args, expected] of cases) {
      const before = errors.length;
      assert.equal(await testCommand(args), 1, args.join(' '));
      assert.match(errors.slice(before).join(''), expected, args.join(' '));
    }
  });
});

test('accepts zero parallelism values by restoring the default before a later option error', async (t) => {
  await withCapturedErrors(t, async () => {
    assert.equal(await testCommand(['-parallelism=0', '-run-parallelism', '-2', '-unknown-option']), 1);
  });
});

test('loads variable files after changing the test command directory', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'terraform-test-option-values-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'project');
  mkdirSync(join(directory, 'tests'), { recursive: true });
  writeFileSync(join(directory, 'main.tf'), `variable "name" { type = string }
output "name" { value = var.name }
`);
  writeFileSync(join(directory, 'vars.tfvars'), 'name = "from-file"\n');
  writeFileSync(join(directory, 'tests', 'check.tftest.hcl'), `run "check" {
  command = plan
  assert {
    condition = output.name == "from-file"
    error_message = "The variable file was not loaded."
  }
}
`);

  await withCapturedErrors(t, async () => {
    assert.equal(await testCommand(['-chdir', directory, '-var-file', 'vars.tfvars', '-json']), 0);
    assert.equal(await testCommand([`-chdir=${directory}`, '-var-file=vars.tfvars', '-json']), 0);
  });
});
