import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixture = fileURLToPath(new URL('.', import.meta.url));
const executable = process.env.TERRAFORM_REFERENCE ?? 'terraform';
const directory = mkdtempSync(join(tmpdir(), 'terraform-native-fixtures-'));

function run(args) {
  const result = spawnSync(executable, args, {
    cwd: directory, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stdout + result.stderr);
}

try {
  mkdirSync(join(directory, 'child'));
  for (const name of ['main.tf', 'child/main.tf']) copyFileSync(join(fixture, name), join(directory, name));
  run(['init', '-input=false']);
  run(['plan', '-input=false', '-var=value=one', '-out=create.plan']);
  run(['apply', '-input=false', 'create.plan']);
  run(['plan', '-input=false', '-var=value=two', '-out=replace.plan']);
  run(['apply', '-input=false', 'replace.plan']);
  run(['plan', '-input=false', '-var=value=two', '-target=terraform_data.main', '-out=target.plan']);
  run(['plan', '-input=false', '-var=value=two', '-destroy', '-out=destroy.plan']);
  for (const name of ['create.plan', 'replace.plan', 'target.plan', 'destroy.plan']) {
    copyFileSync(join(directory, name), join(fixture, name));
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
