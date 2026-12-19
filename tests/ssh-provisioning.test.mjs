import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import ssh2 from 'ssh2';
import { parseHcl } from '../dist/hcl/parser.js';
import { runResourceProvisioners, validateResourceProvisionerConfig } from '../dist/operations/provisioners.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { dynamicType, objectValue } from '../dist/runtime/value.js';

function fixture(t, exitCode = 0) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-ssh-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const files = new Map();
  const directories = new Set(['/', '/dest']);
  const uploads = [];
  const commands = [];
  const sftp = {
    stat(path, callback) {
      if (directories.has(path)) callback(null, { mode: 0o040755 });
      else if (files.has(path)) callback(null, { mode: 0o100644 });
      else callback(new Error('File not found'));
    },
    mkdir(path, callback) { directories.add(path); callback(null); },
    writeFile(path, contents, callback) {
      const bytes = Buffer.from(contents);
      files.set(path, bytes);
      uploads.push([path, bytes.toString()]);
      callback(null);
    },
    fastPut(local, path, callback) { files.set(path, readFileSync(local)); callback(null); },
    unlink(path, callback) { files.delete(path); callback(null); },
    end() {},
  };
  t.mock.method(ssh2.Client.prototype, 'connect', function () {
    queueMicrotask(() => this.emit('ready'));
    return this;
  });
  t.mock.method(ssh2.Client.prototype, 'end', function () { return this; });
  t.mock.method(ssh2.Client.prototype, 'sftp', function (callback) { callback(null, sftp); });
  t.mock.method(ssh2.Client.prototype, 'exec', function (command, callback) {
    commands.push(command);
    const channel = new PassThrough();
    channel.stderr = new PassThrough();
    callback(null, channel);
    queueMicrotask(() => { channel.emit('exit', exitCode); channel.emit('close'); });
  });
  const scope = encodeDynamicValue(objectValue(new Map()), dynamicType).msgpack.toString('base64');
  const run = async (provisioner, connection = '') => {
    const source = `resource "terraform_data" "example" {\n connection {\n host = "example.test"\n agent = false\n ${connection}\n }\n ${provisioner}\n}`;
    const parsed = parseHcl(source);
    assert.deepEqual(parsed.diagnostics, []);
    const block = parsed.body.items[0];
    validateResourceProvisionerConfig(block);
    await runResourceProvisioners({ directory }, block, scope, 'terraform_data.example', objectValue(new Map()), 'create');
  };
  return { directory, files, directories, uploads, commands, run };
}

test('runs inline and file-backed scripts and removes temporary uploads', async (t) => {
  const { directory, files, uploads, commands, run } = fixture(t);
  writeFileSync(join(directory, 'script.sh'), 'echo from-file\n');
  await run('provisioner "remote-exec" {\n inline = ["echo one", "echo two"]\n}');
  await run('provisioner "remote-exec" {\n scripts = ["script.sh"]\n}');
  assert.deepEqual(uploads.map(([, contents]) => contents), ['#!/bin/sh\necho one\necho two', '#!/bin/sh\necho from-file\n']);
  assert.equal(files.size, 0);
  assert.equal(commands.length, 2);
  assert.ok(commands.every((command) => command.startsWith('/bin/sh ')));
});

test('uploads content, files and directory contents through SFTP', async (t) => {
  const { directory, files, directories, run } = fixture(t);
  mkdirSync(join(directory, 'source/nested'), { recursive: true });
  writeFileSync(join(directory, 'source/nested/item.txt'), 'nested');
  writeFileSync(join(directory, 'item.txt'), 'file');
  await run('provisioner "file" {\n content = "hello"\n destination = "/dest/text.txt"\n}');
  await run('provisioner "file" {\n source = "item.txt"\n destination = "/dest"\n}');
  await run('provisioner "file" {\n source = "source"\n destination = "/dest"\n}');
  await run('provisioner "file" {\n source = "source/"\n destination = "/other"\n}');
  assert.equal(files.get('/dest/text.txt').toString(), 'hello');
  assert.equal(files.get('/dest/item.txt').toString(), 'file');
  assert.equal(files.get('/dest/source/nested/item.txt').toString(), 'nested');
  assert.equal(files.get('/other/nested/item.txt').toString(), 'nested');
  assert.ok(directories.has('/dest/source/nested'));
});

test('cleans up a failed remote command', async (t) => {
  const { files, run } = fixture(t, 7);
  await assert.rejects(run('provisioner "remote-exec" {\n inline = ["exit 7"]\n}'), /remote command exited with status 7/);
  assert.equal(files.size, 0);
});
