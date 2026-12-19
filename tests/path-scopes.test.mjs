import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function project(t) {
  const launch = mkdtempSync(join(tmpdir(), 'terraform-ts-paths-'));
  t.after(() => rmSync(launch, { recursive: true, force: true }));
  const root = join(launch, 'project');
  mkdirSync(join(root, 'child'), { recursive: true });
  writeFileSync(join(root, 'root.txt'), 'root');
  writeFileSync(join(root, 'child/child.txt'), 'child');
  writeFileSync(join(root, 'main.tf'), `module "child" { source = "./child" }
output "paths" {
  value = { root = path.root, module = path.module, cwd = path.cwd, child = module.child.paths }
}
`);
  writeFileSync(join(root, 'child/main.tf'), `output "paths" {
  value = {
    root = path.root
    module = path.module
    cwd = path.cwd
    root_file = file("root.txt")
    child_file = file("\${path.module}/child.txt")
    absolute = abspath(path.module)
  }
}
`);
  const env = { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1' };
  for (const key of Object.keys(env)) {
    if (key.startsWith('TF_VAR_') || ['TF_WORKSPACE', 'TF_DATA_DIR', 'TF_CLI_CONFIG_FILE'].includes(key)) delete env[key];
  }
  function run(args, input = '', reference = false) {
    const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath,
      [...(reference ? [] : [cli]), '-chdir=project', ...args], {
        cwd: launch, input, encoding: 'utf8', timeout: 60_000, env,
      });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  }
  return { launch, root, run };
}

test('paths and relative files follow the launch and module directories', (t) => {
  const { launch, root, run } = project(t);
  run(['init', '-no-color']);
  const expected = {
    root: '.', module: '.', cwd: launch,
    child: { root: '.', module: 'child', cwd: launch, root_file: 'root', child_file: 'child', absolute: join(root, 'child') },
  };
  assert.deepEqual(JSON.parse(JSON.parse(run(['console'], 'jsonencode({ root = path.root, module = path.module, cwd = path.cwd, child = module.child.paths })\n').trim())), expected);
  const child = JSON.parse(JSON.parse(run(['console', '-scope=module.child'], 'jsonencode({ root = path.root, module = path.module, cwd = path.cwd, root_file = file("root.txt"), child_file = file("\${path.module}/child.txt"), absolute = abspath(path.module) })\n').trim()));
  assert.deepEqual(child, expected.child);
  run(['apply', '-auto-approve', '-no-color']);
  assert.deepEqual(JSON.parse(run(['output', '-json'])).paths.value, expected);
});

test('path values match Terraform with chdir',
  { skip: !process.env.TERRAFORM_REFERENCE }, (t) => {
    const { run } = project(t);
    run(['init', '-no-color'], '', true);
    for (const [expression, options] of [
      ['path.cwd', []], ['path.root', []], ['path.module', []],
      ['path.module', ['-scope=module.child']],
      ['file("\${path.module}/child.txt")', ['-scope=module.child']],
      ['module.child.paths', ['-plan']],
    ]) {
      const args = ['console', '-no-color', ...options];
      assert.equal(run(args, expression + '\n'), run(args, expression + '\n', true), expression);
    }
  });
