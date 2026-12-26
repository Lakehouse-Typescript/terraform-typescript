import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { acquireStateWriteLocks } from '../dist/state/backend.js';
import { acquireLocalStateLock } from '../dist/state/local-backend.js';
import { isTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;
const environment = { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' };

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'terraform-legacy-paths-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function run(path, args, executable = process.execPath, status = 0) {
  const result = spawnSync(executable, executable === process.execPath ? [cli, ...args] : args, {
    cwd: path, encoding: 'utf8', timeout: 90_000, env: environment,
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

function fixture(path) {
  writeFileSync(join(path, 'main.tf'), [
    'variable "value" { default = "one" }',
    'resource "terraform_data" "item" { input = var.value }',
    'output "value" { value = terraform_data.item.output }',
  ].join('\n'));
  run(path, ['init', '-input=false']);
}

function state(path, name) {
  return JSON.parse(readFileSync(join(path, name), 'utf8'));
}

test('local state input, output, and backup paths are independent', (t) => {
  const path = directory(t);
  fixture(path);
  run(path, ['apply', '-auto-approve', '-state=source']);
  const original = readFileSync(join(path, 'source'), 'utf8');
  run(path, ['apply', '-auto-approve', '-state', 'source', '-state-out', 'destination', '-backup', 'backup', '-var=value=two']);
  assert.equal(readFileSync(join(path, 'source'), 'utf8'), original);
  assert.equal(state(path, 'destination').outputs.value.value, 'two');
  assert.equal(existsSync(join(path, 'backup')), false);
  assert.equal(existsSync(join(path, 'terraform.tfstate')), false);

  run(path, ['apply', '-auto-approve', '-state=source', '-state-out=destination', '-backup=backup', '-var=value=three']);
  assert.equal(state(path, 'backup').outputs.value.value, 'two');
  assert.equal(state(path, 'destination').outputs.value.value, 'three');
  run(path, ['apply', '-auto-approve', '-state=source', '-state-out=destination', '-backup=-', '-var=value=four']);
  assert.equal(state(path, 'backup').outputs.value.value, 'two');
  assert.equal(state(path, 'destination').outputs.value.value, 'four');

  run(path, ['apply', '-auto-approve', '-state=source', '-state-out=destination', '-backup=backup']);
  assert.equal(state(path, 'backup').outputs.value.value, 'four');
  assert.equal(state(path, 'destination').outputs.value.value, 'one');
  run(path, ['apply', '-auto-approve', '-state=source', '-state-out=destination', '-backup=backup']);
  assert.equal(state(path, 'backup').outputs.value.value, 'four');
  run(path, ['taint', '-state=source', '-state-out=tainted', '-backup=-', 'terraform_data.item']);
  assert.equal(state(path, 'tainted').resources[0].instances[0].status, 'tainted');
  run(path, ['untaint', '-state=tainted', '-state-out=untainted', '-backup=-', 'terraform_data.item']);
  assert.equal(state(path, 'untainted').resources[0].instances[0].status, undefined);
  run(path, ['refresh', '-state=source', '-state-out=refreshed', '-backup=-']);
  assert.equal(state(path, 'refreshed').outputs.value.value, 'one');
  run(path, ['destroy', '-auto-approve', '-state=source', '-state-out=destroyed', '-backup=-']);
  assert.equal(state(path, 'destroyed').resources.length, 0);
  assert.equal(readFileSync(join(path, 'source'), 'utf8'), original);
});

test('saved plans use the state selected at apply time', { skip: !reference }, (t) => {
  const path = directory(t);
  fixture(path);
  run(path, ['apply', '-auto-approve', '-state=source']);
  run(path, ['plan', '-state=source', '-out=plan', '-var=value=two']);
  assert.equal(isTerraformPlanArchive(readFileSync(join(path, 'plan'))), true);
  run(path, ['show', '-json', 'plan'], reference);
  assert.match(run(path, ['apply', 'plan'], process.execPath, 1).stderr, /stale/);
  copyFileSync(join(path, 'source'), join(path, 'copy'));
  run(path, ['apply', '-state=copy', '-state-out=result', '-backup=-', 'plan'], reference);
  assert.equal(state(path, 'result').outputs.value.value, 'two');
  run(path, ['apply', '-state=copy', '-state-out=result-ts', '-backup=-', 'plan']);
  assert.equal(state(path, 'result-ts').outputs.value.value, 'two');
  assert.equal(state(path, 'source').outputs.value.value, 'one');
});

test('remote backends ignore legacy local paths', async (t) => {
  const path = directory(t);
  let stored;
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') {
      response.writeHead(stored ? 200 : 404).end(stored);
    } else if (request.method === 'POST') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      stored = Buffer.concat(chunks);
      response.writeHead(200).end();
    } else response.writeHead(405).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  writeFileSync(join(path, 'main.tf'), [
    'terraform {', '  backend "http" {', `    address = "http://127.0.0.1:${server.address().port}/state"`, '  }', '}',
    'resource "terraform_data" "item" { input = "one" }',
  ].join('\n'));
  const execute = promisify(execFile);
  const invoke = (args) => execute(process.execPath, [cli, ...args], { cwd: path, env: environment, timeout: 90_000 });
  await invoke(['init', '-input=false']);
  await invoke(['plan', '-state=source', '-out=plan']);
  await invoke(['apply', '-state=source', '-state-out=destination', '-backup=backup', 'plan']);
  await invoke(['taint', '-state=source', '-state-out=destination', '-backup=backup', 'terraform_data.item']);
  assert.equal(JSON.parse(stored.toString()).resources[0].instances[0].status, 'tainted');
  for (const name of ['source', 'destination', 'backup', 'terraform.tfstate.backup']) assert.equal(existsSync(join(path, name)), false);
});

test('import uses local state paths and backs up the output file', {
  skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR || process.platform === 'win32',
}, (t) => {
  const path = directory(t);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  mkdirSync(join(path, '.terraform'));
  symlinkSync(join(installed, '.terraform', 'providers'), join(path, '.terraform', 'providers'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(path, '.terraform.lock.hcl'));
  writeFileSync(join(path, 'main.tf'), [
    'terraform {', '  required_providers { random = { source = "hashicorp/random", version = "~> 3.7" } }', '}',
    'resource "random_id" "item" { byte_length = 4 }',
  ].join('\n'));
  run(path, ['init', '-input=false']);
  run(path, ['import', '-state=source', '-state-out=destination', '-backup=backup', 'random_id.item', 'YWJjZA']);
  assert.equal(state(path, 'destination').resources[0].instances[0].attributes.id, 'YWJjZA');
  assert.equal(existsSync(join(path, 'source')), false);
  assert.equal(existsSync(join(path, 'backup')), false);
});

test('imports provider resources from keyed and counted child module instances', {
  skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR || process.platform === 'win32',
}, (t) => {
  const path = directory(t);
  const installed = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  mkdirSync(join(path, '.terraform'));
  symlinkSync(join(installed, '.terraform', 'providers'), join(path, '.terraform', 'providers'), 'dir');
  copyFileSync(join(installed, '.terraform.lock.hcl'), join(path, '.terraform.lock.hcl'));
  mkdirSync(join(path, 'child'));
  writeFileSync(join(path, 'main.tf'), `terraform {
  required_providers { random = { source = "hashicorp/random", version = "~> 3.7" } }
}
module "child" { source = "./child" }
`);
  writeFileSync(join(path, 'child/main.tf'), `resource "random_id" "keyed" {
  for_each = { one = "one" }
  byte_length = 4
}
resource "random_id" "counted" {
  count = 1
  byte_length = 4
}
`);
  run(path, ['init', '-input=false']);
  run(path, ['import', '-lock=false', '-state-out=destination', '-backup=-', 'module.child.random_id.keyed["one"]', 'YWJjZA']);
  run(path, ['import', '-lock=false', '-state=destination', '-state-out=destination', '-backup=-', 'module.child.random_id.counted[0]', 'YWJjZA']);
  const imported = state(path, 'destination').resources;
  assert.equal(imported.length, 2);
  assert.ok(imported.every((resource) => resource.module === 'module.child'));
  assert.deepEqual(imported.map((resource) => resource.name).sort(), ['counted', 'keyed']);
  const keyed = imported.find((resource) => resource.name === 'keyed');
  const counted = imported.find((resource) => resource.name === 'counted');
  assert.equal(keyed.instances[0].index_key, 'one');
  assert.equal(counted.instances[0].index_key, 0);
});

test('all local state writers respect a busy output and clean up partial lock acquisition', async (t) => {
  const path = directory(t);
  fixture(path);
  run(path, ['apply', '-auto-approve', '-state=a']);
  run(path, ['plan', '-state=a', '-out=plan', '-var=value=two']);
  const source = readFileSync(join(path, 'a'), 'utf8');
  const output = join(path, 'z');
  writeFileSync(output, 'previous output');
  const release = await acquireLocalStateLock(output, { operation: 'apply' });
  const owner = readFileSync(output + '.lock', 'utf8');
  try {
    for (const [command, ...args] of [
      ['apply', '-auto-approve'], ['apply', '-auto-approve', '-var=value=two'], ['apply', 'plan'],
      ['refresh'], ['destroy', '-auto-approve'], ['taint', 'terraform_data.item'], ['untaint', 'terraform_data.item'],
      ['import', 'terraform_data.another', 'id'],
    ]) {
      const result = run(path, [command, '-state=a', '-state-out=z', ...args], process.execPath, 1);
      assert.match(result.stderr, /locked by another operation.*z\.lock/, command);
      assert.equal(readFileSync(output + '.lock', 'utf8'), owner);
      assert.equal(readFileSync(output, 'utf8'), 'previous output');
      assert.equal(readFileSync(join(path, 'a'), 'utf8'), source);
      assert.equal(existsSync(output + '.backup'), false);
      assert.equal(existsSync(join(path, 'a.lock')), false);
    }
    run(path, ['apply', '-auto-approve', '-lock=false', '-state=a', '-state-out=z']);
    assert.equal(readFileSync(output + '.lock', 'utf8'), owner);
    assert.equal(readFileSync(output, 'utf8'), source);
  } finally {
    await release();
  }
  run(path, ['apply', '-state=a', '-state-out=z', 'plan']);
  assert.equal(state(path, 'z').outputs.value.value, 'two');
  assert.equal(readFileSync(join(path, 'a'), 'utf8'), source);
  assert.equal(existsSync(join(path, 'a.lock')), false);
  assert.equal(existsSync(output + '.lock'), false);
});

test('conflicting backup, state, and lock paths never overwrite the input or output', (t) => {
  const path = directory(t);
  fixture(path);
  run(path, ['apply', '-auto-approve', '-state=next.backup']);
  const source = readFileSync(join(path, 'next.backup'), 'utf8');
  writeFileSync(join(path, 'next'), 'previous output');
  for (const args of [
    ['-state-out=next'], ['-state-out=next', '-backup=./next.backup', '-lock=false'],
    ['-state-out=next', '-backup=next'], ['-state-out=next', '-backup=next.lock'],
    ['-state-out=next', '-backup=next.backup.lock'], ['-state-out=next.backup.lock', '-backup=-'],
  ]) {
    const result = run(path, ['taint', '-state=next.backup', ...args, 'terraform_data.item'], process.execPath, 1);
    assert.match(result.stderr, /path must be different/);
    assert.equal(readFileSync(join(path, 'next.backup'), 'utf8'), source);
    assert.equal(readFileSync(join(path, 'next'), 'utf8'), 'previous output');
    assert.equal(existsSync(join(path, 'next.lock')), false);
    assert.equal(existsSync(join(path, 'next.backup.lock')), false);
  }
  run(path, ['taint', '-state=next.backup', '-state-out=next', '-backup=-', 'terraform_data.item']);
  assert.equal(state(path, 'next').resources[0].instances[0].status, 'tainted');
  run(path, ['untaint', '-state=next', '-state-out=./next', '-backup=-', 'terraform_data.item']);
  assert.equal(state(path, 'next').resources[0].instances[0].status, undefined);
  assert.equal(readFileSync(join(path, 'next.backup'), 'utf8'), source);
});

test('backup aliases cannot overwrite the input and equivalent output paths lock once', {
  skip: process.platform === 'win32',
}, (t) => {
  const path = directory(t);
  fixture(path);
  run(path, ['apply', '-auto-approve', '-state=source']);
  const source = readFileSync(join(path, 'source'), 'utf8');
  writeFileSync(join(path, 'next'), 'previous output');
  linkSync(join(path, 'source'), join(path, 'same-inode'));
  symlinkSync('source', join(path, 'same-file'));
  symlinkSync('.', join(path, 'alias'), 'dir');
  for (const backup of ['same-inode', 'same-file', 'alias/source', 'alias/source.lock', 'alias/next.lock']) {
    const result = run(path, ['taint', '-state=source', '-state-out=next', '-backup=' + backup,
      'terraform_data.item'], process.execPath, 1);
    assert.match(result.stderr, /backup path must be different/);
    assert.equal(readFileSync(join(path, 'source'), 'utf8'), source);
    assert.equal(readFileSync(join(path, 'next'), 'utf8'), 'previous output');
  }
  run(path, ['taint', '-state=source', '-state-out=alias/source', '-backup=-', 'terraform_data.item']);
  assert.equal(state(path, 'source').resources[0].instances[0].status, 'tainted');
});

test('opposite state transfers take both locks in the same order and release both on error', async (t) => {
  const path = directory(t);
  const a = { workspace: 'default', filename: join(path, 'a') };
  const z = { workspace: 'default', filename: join(path, 'z') };
  const held = await acquireStateWriteLocks(z, a, 0, 'reverse');
  try {
    for (const item of [a, z]) {
      assert.equal(state(path, item === a ? 'a.lock' : 'z.lock').Operation, 'reverse');
      await assert.rejects(acquireLocalStateLock(item.filename), /locked by another operation/);
    }
    await assert.rejects(acquireStateWriteLocks(a, z, 0, 'forward'), /a\.lock/);
    await assert.rejects(acquireStateWriteLocks(z, a, 0, 'reverse'), /a\.lock/);
    writeFileSync(z.filename + '.lock', '{');
  } finally {
    await assert.rejects(held(), SyntaxError);
  }
  assert.equal(existsSync(a.filename + '.lock'), false);
  assert.equal(readFileSync(z.filename + '.lock', 'utf8'), '{');
});
