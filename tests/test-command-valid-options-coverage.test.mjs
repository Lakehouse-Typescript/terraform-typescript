import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

test('test command accepts its valid option forms and passes variables into a run', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-test-options-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'tests'));
  writeFileSync(join(directory, 'main.tf'), 'variable "region" { type = string }\n');
  writeFileSync(join(directory, 'tests', 'override.tfvars'), 'region = "prod"\n');
  writeFileSync(join(directory, 'tests', 'options.tftest.hcl'), `run "uses_cli_variables" {
  assert {
    condition = var.region == "prod"
    error_message = "region was not passed to the test"
  }
}
`);

  const result = spawnSync(process.execPath, [
    cli,
    'test',
    '-test-directory', 'tests',
    '-test-directory=tests',
    '-filter', 'options.tftest.hcl',
    '-filter=options.tftest.hcl',
    '-parallelism', '1',
    '-parallelism=1',
    '-run-parallelism', '1',
    '-run-parallelism=1',
    '-var', 'region=prod',
    '-var=region=prod',
    '-var-file', 'tests/override.tfvars',
    '-var-file=tests/override.tfvars',
    '-verbose',
    '-json',
    '-no-color',
    `-chdir=${directory}`,
  ], { cwd: directory, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /"type":"test_summary"/);
  assert.match(result.stdout, /"passed":1/);
});
