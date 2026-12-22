import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseHcl } from '../dist/hcl/parser.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

test('accepts a leading UTF-8 BOM in HCL and removes it when formatting', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-encoding-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, 'main.tf');
  writeFileSync(filename, '\uFEFFresource "terraform_data" "example" { input="ok" }\n');
  assert.deepEqual(parseHcl(readFileSync(filename, 'utf8')).diagnostics, []);
  const result = spawnSync(process.execPath, [cli, 'fmt', filename], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(filename, 'utf8').startsWith('\uFEFF'), false);
});

test('preserves files with invalid UTF-8 and reports the encoding error', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-encoding-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, 'main.tf');
  const source = Buffer.concat([Buffer.from('input="'), Buffer.from([0xe9]), Buffer.from('"\n')]);
  writeFileSync(filename, source);
  for (const args of [['fmt', filename], ['fmt', '-'], ['-chdir=' + directory, 'validate']]) {
    const result = spawnSync(process.execPath, [cli, ...args], { input: source, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /character encoding/i);
  }
  assert.deepEqual(readFileSync(filename), source);
});
