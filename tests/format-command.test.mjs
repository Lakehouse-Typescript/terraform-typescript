import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { unifiedDiff } from '../dist/commands/unified-diff.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

function run(args, input, cwd, useReference = false) {
  const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
    input, cwd, encoding: 'utf8', timeout: 30_000,
  });
  assert.ifError(result.error);
  return [result.status, result.stdout, result.stderr];
}

test('formats standard input and supports check and diff', () => {
  assert.deepEqual(run(['fmt', '-'], 'locals { x=1 }\n'), [0, 'locals { x = 1 }\n', '']);
  assert.deepEqual(run(['fmt', '-check', '-'], 'a=1\n'), [3, '', '']);
  assert.deepEqual(run(['fmt', '-check', '-'], 'a = 1\n'), [0, '', '']);
  assert.deepEqual(run(['fmt', '-diff', '-'], 'a=1\n'), [
    0, '--- old/<stdin>\n+++ new/<stdin>\n@@ -1 +1 @@\n-a=1\n+a = 1\n', '',
  ]);
  assert.deepEqual(run(['fmt', '-diff', '-'], 'a = 1\n'), [0, '', '']);
});

test('lists and diffs files without writing in check mode', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-fmt-command-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = 'locals {\n a=1\n b=2\n}\n';
  writeFileSync(join(directory, 'main.tf'), source);
  const [status, output, errors] = run(['fmt', '-check', '-diff', 'main.tf'], undefined, directory);
  assert.equal(status, 3);
  assert.equal(errors, '');
  assert.equal(output, 'main.tf\n' + unifiedDiff('main.tf', source, 'locals {\n  a = 1\n  b = 2\n}\n'));
  assert.equal(readFileSync(join(directory, 'main.tf'), 'utf8'), source);
  assert.deepEqual(run(['fmt', '-list=false', '-write=false', 'main.tf'], undefined, directory), [
    0, 'locals {\n  a = 1\n  b = 2\n}\n', '',
  ]);
  assert.equal(run(['fmt', 'main.tf'], undefined, directory)[0], 0);
  assert.equal(readFileSync(join(directory, 'main.tf'), 'utf8'), 'locals {\n  a = 1\n  b = 2\n}\n');
  assert.deepEqual(run(['fmt', '-list=false', '-write=false', 'main.tf'], undefined, directory), [
    0, 'locals {\n  a = 1\n  b = 2\n}\n', '',
  ]);
});

test('matches Terraform for standard input and unified diffs', { skip: !reference }, () => {
  const inputs = [
    'a=1',
    'locals {\n a=1\n b=2\n}\n',
    'a=1\nb = 2\nc = 3\nd = 4\ne = 5\nf = 6\ng = 7\nh=8\n',
  ];
  for (const input of inputs) {
    for (const options of [[], ['-check'], ['-diff'], ['-check', '-diff']]) {
      const args = ['fmt', ...options, '-'];
      assert.deepEqual(run(args, input), run(args, input, undefined, true), JSON.stringify([args, input]));
    }
  }
});
