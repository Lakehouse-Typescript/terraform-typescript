import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const preload = fileURLToPath(new URL('./coverage-preload.cjs', import.meta.url));
const require = createRequire(import.meta.url);
const c8 = require.resolve('c8/bin/c8.js');
const args = process.argv.slice(2);
const check = args.includes('--check');
const requestedTests = args.filter((argument) => argument !== '--check');
const tests = requestedTests.length ? requestedTests : readdirSync(join(root, 'tests'))
  .filter((name) => name.endsWith('.test.mjs')).sort().map((name) => join(root, 'tests', name));
const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-coverage-'));

function run(arguments_, env) {
  const result = spawnSync(process.execPath, arguments_, { cwd: root, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

try {
  const environment = {
    ...process.env,
    TF_TS_COVERAGE_ROOT: root,
    TF_TS_COVERAGE_DIR: directory,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require ${JSON.stringify(preload)}`.trim(),
  };
  delete environment.NODE_V8_COVERAGE;
  const testStatus = run(['--test', '--test-concurrency=4', ...tests], environment);
  const reportStatus = run([
    c8, 'report', '--all', '--src=src', '--extension=.ts', '--extension=.js',
    '--include=src/**/*.ts', '--include=dist/**/*.js', '--exclude-after-remap', '--merge-async',
    `--temp-directory=${directory}`, '--reports-dir=coverage', '--reporter=text', '--reporter=json-summary', '--reporter=html',
    '--reporter=json',
    ...(check ? ['--check-coverage', '--lines=99', '--functions=99', '--branches=99', '--statements=99'] : []),
  ], process.env);
  process.exitCode = testStatus || reportStatus;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
