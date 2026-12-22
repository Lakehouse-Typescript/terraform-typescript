import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

test('refreshes dependencies of unchanged resources before a targeted destroy', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-state-dependencies-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, 'main.tf');
  const run = (args, native = false) => {
    const result = spawnSync(native ? process.env.TERRAFORM_REFERENCE : process.execPath, native ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, TF_DATA_DIR: '.terraform', TF_IN_AUTOMATION: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const config = (dependency) => `
resource "terraform_data" "upstream" { input = "x" }
resource "terraform_data" "downstream" {
  input = "y"
  ${dependency}
}
`;
  const dependencies = () => {
    const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
    return state.resources.find((resource) => resource.name === 'downstream').instances[0].dependencies ?? [];
  };
  writeFileSync(filename, config('depends_on = [terraform_data.upstream]'));
  run(['init']);
  run(['apply', '-auto-approve']);
  assert.deepEqual(dependencies(), ['terraform_data.upstream']);
  writeFileSync(filename, config(''));
  run(['plan', '-out=removed.plan']);
  assert.equal(readFileSync(join(directory, 'removed.plan')).subarray(0, 2).toString(), 'PK');
  run(['apply', 'removed.plan'], Boolean(process.env.TERRAFORM_REFERENCE));
  assert.deepEqual(dependencies(), []);
  const plan = run(['plan', '-destroy', '-target=terraform_data.upstream']);
  assert.match(plan, /1 to destroy/);
  assert.doesNotMatch(plan, /terraform_data\.downstream.*will be destroyed/);
  writeFileSync(filename, config('depends_on = [terraform_data.upstream]'));
  run(['apply', '-auto-approve']);
  assert.deepEqual(dependencies(), ['terraform_data.upstream']);
});
