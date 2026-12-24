import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import test from 'node:test';
import { terraformFileExists, terraformFileHash, terraformFileset, terraformReadFile } from '../dist/runtime/filesystem.js';
import { terraformAbsolutePath, terraformBasename, terraformDirname, terraformLaunchDirectory, terraformModulePath, terraformPathExpand } from '../dist/runtime/path-functions.js';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-filesystem-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'sub/deep'), { recursive: true });
  for (const name of ['a.tf', 'b.txt', '.hidden', 'a[1].txt', 'sub/c.tf', 'sub/d.txt', 'sub/deep/e.tf']) {
    writeFileSync(join(directory, name), '# fixture\n');
  }
  writeFileSync(join(directory, 'binary'), Buffer.from([0xff, 0x00, 0xfe]));
  return directory;
}

test('reads files, checks file types and hashes bytes', (t) => {
  const directory = fixture(t);
  assert.equal(terraformReadFile(directory, 'a.tf', 'a.tf'), '# fixture\n');
  assert.equal(terraformReadFile(directory, 'binary', 'binary', true), '/wD+');
  assert.throws(() => terraformReadFile(directory, 'binary', 'binary'), /valid UTF-8/);
  assert.throws(() => terraformReadFile(directory, 'missing', 'hidden'), /no file exists at hidden/);
  assert.throws(() => terraformReadFile(directory, 'sub', 'sub'), /failed to read file/);
  assert.equal(terraformFileExists(directory, 'a.tf', 'a.tf'), true);
  assert.equal(terraformFileExists(directory, 'missing', 'missing'), false);
  assert.throws(() => terraformFileExists(directory, 'sub', 'sub'), /directory/);
  assert.throws(() => terraformFileExists(directory, 'a.tf/child', 'child'), /failed to stat/);
  for (const algorithm of ['md5', 'sha1', 'sha256', 'sha512']) {
    for (const encoding of ['hex', 'base64']) {
      assert.equal(terraformFileHash(directory, 'binary', 'binary', algorithm, encoding),
        createHash(algorithm).update(Buffer.from([0xff, 0x00, 0xfe])).digest(encoding));
    }
  }
  assert.throws(() => terraformFileHash(directory, 'missing', 'hidden', 'sha256'), /failed to read file at hidden/);
});

test('matches file patterns, including nested paths and alternatives', (t) => {
  const directory = fixture(t);
  const matches = (pattern) => [...terraformFileset(directory, '.', pattern, pattern)].sort();
  assert.deepEqual(matches('*.tf'), ['a.tf']);
  assert.deepEqual(matches('**/*.tf'), ['a.tf', 'sub/c.tf', 'sub/deep/e.tf']);
  assert.deepEqual(matches('./sub/../*.tf'), ['a.tf']);
  assert.deepEqual(matches('sub/*.{tf,txt}'), ['sub/c.tf', 'sub/d.txt']);
  assert.deepEqual(matches('[ab].*'), ['a.tf', 'b.txt']);
  assert.deepEqual(matches('[!a]*'), ['a.tf', 'a[1].txt']);
  assert.deepEqual(matches('{a.tf}'), ['a.tf']);
  assert.deepEqual(matches('missing/**'), []);
  assert.deepEqual(matches('.'), []);
  if (sep === '/') assert.deepEqual(matches('a\\[1\\].txt'), ['a[1].txt']);
  for (const pattern of ['[', '[]', '{a,b']) assert.throws(() => matches(pattern), /failed to glob/);
});

test('matches question globs and parent-directory patterns', (t) => {
  const directory = fixture(t);
  const sibling = `${basename(directory)}-outside.tf`;
  writeFileSync(join(dirname(directory), sibling), '# outside fixture\n');
  t.after(() => rmSync(join(dirname(directory), sibling), { force: true }));

  assert.deepEqual([...terraformFileset(directory, '.', '?.tf', '?.tf')], ['a.tf']);
  assert.deepEqual([...terraformFileset(directory, '.', `../${sibling}`, `../${sibling}`)], [`../${sibling}`]);
});

test('handles absolute fileset roots, directory matches, and glob edge cases', (t) => {
  const directory = fixture(t);
  assert.deepEqual([...terraformFileset(directory, directory, '*.tf', '*.tf')], ['a.tf']);
  assert.deepEqual([...terraformFileset(directory, 'a.tf', '', 'empty pattern')], ['.']);
  assert.deepEqual([...terraformFileset(directory, 'missing', '*.tf', 'missing root')], []);
  assert.deepEqual([...terraformFileset(directory, '.', 'sub', 'sub')], []);
  assert.deepEqual([...terraformFileset(directory, '.', 'a.tf/*.tf', 'a.tf/*.tf')], []);
  assert.deepEqual([...terraformFileset(directory, '.', 'a**.tf', 'a**.tf')], ['a.tf']);
  assert.deepEqual([...terraformFileset(directory, '.', '**.tf', '**.tf')], ['a.tf']);
  assert.deepEqual([...terraformFileset(directory, '.', '{a.tf,{b.txt,.hidden}}', 'nested alternatives')].sort(),
    ['.hidden', 'a.tf', 'b.txt']);
  assert.throws(() => terraformFileset(directory, '.', 'trailing\\', 'trailing escape'), /trailing escape/u);
});

test('rejects non-regular paths', { skip: process.platform === 'win32' }, () => {
  assert.throws(() => terraformFileExists(tmpdir(), '/dev/null', '/dev/null'), /not a regular file/u);
});

test('follows file and directory links while avoiding cycles', { skip: process.platform === 'win32' }, (t) => {
  const directory = fixture(t);
  symlinkSync(join(directory, 'sub'), join(directory, 'link'), 'dir');
  symlinkSync(join(directory, 'a.tf'), join(directory, 'linked.tf'));
  symlinkSync(directory, join(directory, 'sub/back'), 'dir');
  assert.deepEqual([...terraformFileset(directory, '.', '**/*.tf', '**/*.tf')].sort(),
    ['a.tf', 'link/c.tf', 'link/deep/e.tf', 'linked.tf', 'sub/c.tf', 'sub/deep/e.tf']);
  symlinkSync(join(directory, 'missing'), join(directory, 'broken'));
  assert.throws(() => terraformFileset(directory, '.', 'broken', 'broken'), /failed to stat/);
  assert.ok(terraformFileset(directory, '.', '**', '**').includes('linked.tf'));
});

test('normalizes Terraform paths and expands the current home directory', () => {
  assert.equal(terraformLaunchDirectory(), process.cwd());
  assert.equal(terraformModulePath('/root', '/root'), '.');
  assert.equal(terraformModulePath(join('root', 'child'), 'root'), '..');
  assert.equal(terraformAbsolutePath('a/../b'), resolve('b').split(sep).join('/'));
  assert.equal(terraformBasename(''), '.');
  assert.equal(terraformBasename(sep), sep);
  assert.equal(terraformBasename('a/b/'), 'b');
  assert.equal(terraformDirname('a/b/'), join('a', 'b'));
  assert.equal(terraformDirname('a/../b'), '.');
  assert.equal(terraformDirname(''), '.');
  assert.equal(terraformPathExpand('~'), homedir());
  assert.equal(terraformPathExpand('~/a/../b'), join(homedir(), 'b'));
  assert.equal(terraformPathExpand('~\\foo'), join(homedir(), '\\foo'));
  assert.equal(terraformPathExpand('a/~'), 'a/~');
  for (const value of ['~user', '~user/path', '~~']) assert.throws(() => terraformPathExpand(value), /user-specific/);
});

test('filesystem patterns match Terraform', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => {
  const directory = fixture(t);
  const patterns = ['*.tf', '**/*.tf', './sub/../*.tf', 'sub/*.{tf,txt}', '[ab].*', '[!a]*', '[^a]*', '{a.tf}', 'missing/**'];
  const input = 'jsonencode([' + patterns.map((pattern) =>
    'try(sort(tolist(fileset(".", ' + JSON.stringify(pattern) + '))), "error")').join(',') + '])\n';
  const result = spawnSync(process.env.TERRAFORM_REFERENCE, ['console', '-no-color'], {
    cwd: directory, input, encoding: 'utf8', timeout: 30_000, env: { ...process.env, CHECKPOINT_DISABLE: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const expected = JSON.parse(JSON.parse(result.stdout.trim()));
  for (let index = 0; index < patterns.length; index += 1) {
    assert.deepEqual([...terraformFileset(directory, '.', patterns[index], patterns[index])].sort(), expected[index], patterns[index]);
  }
});
