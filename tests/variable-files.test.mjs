import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadAutomaticVariableValues, loadVariableFile } from '../dist/config/variables.js';

function fixture(t, files) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-variables-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [filename, content] of Object.entries(files)) {
    writeFileSync(join(directory, filename), content);
  }
  return directory;
}

test('the JSON default file takes precedence over the native default file', async (t) => {
  const directory = fixture(t, {
    'terraform.tfvars': 'example = "native"\n',
    'terraform.tfvars.json': '{"example":"json"}',
  });
  const variables = await loadAutomaticVariableValues(directory);
  assert.equal(variables.get('example')?.value, 'json');
});

test('automatic files override defaults in filename byte order across both formats', async (t) => {
  const directory = fixture(t, {
    'terraform.tfvars.json': '{"example":"default"}',
    'a.auto.tfvars.json': '{"example":"lowercase"}',
    'Z.auto.tfvars': 'example = "uppercase"\n',
    'unused.tfvars': 'example = "unused"\n',
  });
  const variables = await loadAutomaticVariableValues(directory);
  assert.equal(variables.get('example')?.value, 'lowercase');
});

test('rejects duplicate properties nested inside JSON variable arrays', async (t) => {
  const directory = fixture(t, {
    'nested.tfvars.json': '{"values":[{"name":"first","name":"second"}]}',
  });
  await assert.rejects(loadVariableFile(join(directory, 'nested.tfvars.json')), /JSON property "name" is defined more than once/);
});

test('accepts arrays while checking nested JSON variable properties', async (t) => {
  const directory = fixture(t, { 'nested.tfvars.json': '{"values":[{"name":"first"}, 2]}' });
  const variables = await loadVariableFile(join(directory, 'nested.tfvars.json'));
  assert.equal(variables.get('values')?.type.kind, 'tuple');
});

test('apply uses the same default-file precedence', (t) => {
  const directory = fixture(t, {
    'main.tf': 'variable "example" { type = string }\noutput "result" { value = var.example }\n',
    'terraform.tfvars': 'example = "native"\n',
    'terraform.tfvars.json': '{"example":"json"}',
  });
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'apply', '-auto-approve'], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.outputs.result.value, 'json');
});
