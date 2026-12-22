import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const stateCommandModule = new URL('../dist/commands/state.js', import.meta.url).href;

function fixture(t, configuration = 'terraform {}\n') {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-state-errors-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), configuration);
  return directory;
}

function run(directory, args, extraEnvironment = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      CHECKPOINT_DISABLE: '1',
      TF_IN_AUTOMATION: '1',
      ...extraEnvironment,
    },
  });
  assert.ifError(result.error);
  return result;
}

function runStateHandler(directory, args) {
  const source = `const { stateCommand } = await import(${JSON.stringify(stateCommandModule)}); process.exitCode = await stateCommand(${JSON.stringify(args)});`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1' },
  });
  assert.ifError(result.error);
  return result;
}

test('state commands report configuration diagnostics before reading state', (t) => {
  const directory = fixture(t, 'resource "terraform_data" "item" {\n');
  const result = run(directory, ['state', 'pull']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Error|diagnostic|unexpected|missing/i);
});

test('state pull reports workspace selection and malformed-state failures', (t) => {
  const directory = fixture(t);
  const dataDirectory = join(directory, 'broken-data');
  mkdirSync(join(dataDirectory, 'environment'), { recursive: true });
  const selection = run(directory, ['state', 'pull'], { TF_DATA_DIR: dataDirectory });
  assert.equal(selection.status, 1);
  assert.match(selection.stderr, /Error selecting state/);
  const workspace = run(directory, ['workspace', 'show'], { TF_DATA_DIR: dataDirectory });
  assert.equal(workspace.status, 1);
  assert.match(workspace.stderr, /Error selecting workspace/);

  writeFileSync(join(directory, 'terraform.tfstate'), '{ invalid');
  const read = run(directory, ['state', 'pull']);
  assert.equal(read.status, 1);
  assert.match(read.stderr, /Error|JSON|object|quoted property/i);
  for (const args of [
    ['state', 'list'],
    ['state', 'identities', '-json'],
    ['state', 'rm', '-lock=false', 'terraform_data.item'],
    ['state', 'mv', '-lock=false', 'terraform_data.item', 'terraform_data.other'],
    ['state', 'replace-provider', '-lock=false', 'example/example', 'example/replacement'],
  ]) {
    const invalid = run(directory, args);
    assert.equal(invalid.status, 1, args.join(' '));
    assert.match(invalid.stderr, /Error|JSON|object|quoted property/i, args.join(' '));
  }
  writeFileSync(join(directory, 'invalid-input.tfstate'), '{ invalid');
  const input = run(directory, ['state', 'push', '-lock=false', 'invalid-input.tfstate']);
  assert.equal(input.status, 1);
  assert.match(input.stderr, /Error|JSON|object|quoted property/i);
  writeFileSync(join(directory, 'valid-input.tfstate'), JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 0,
    lineage: '12345678-1234-1234-1234-123456789abc',
    outputs: {},
    resources: [],
  }));
  const currentState = run(directory, ['state', 'push', '-lock=false', 'valid-input.tfstate']);
  assert.equal(currentState.status, 1);
  assert.match(currentState.stderr, /Error|JSON|object|quoted property/i);
});

test('state identities accepts help and reports invalid identity JSON', (t) => {
  const directory = fixture(t);
  const help = run(directory, ['state', 'identities', '--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: terraform-ts state identities/);
  const shortHelp = run(directory, ['state', 'identities', '-help']);
  assert.equal(shortHelp.status, 0);
  assert.match(shortHelp.stdout, /Usage: terraform-ts state identities/);
  const directHandlerHelp = runStateHandler(directory, ['identities', '--help']);
  assert.equal(directHandlerHelp.status, 0);
  assert.match(directHandlerHelp.stdout, /Usage: terraform-ts state identities/);

  writeFileSync(join(directory, 'terraform.tfstate'), JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: '12345678-1234-1234-1234-123456789abc',
    outputs: {},
    resources: [{
      mode: 'managed',
      type: 'example_item',
      name: 'item',
      provider: 'provider["registry.terraform.io/example/example"]',
      instances: [{ schema_version: 0, attributes: { id: 'one' }, identity: '{', dependencies: [] }],
    }],
  }));
  const invalid = run(directory, ['state', 'identities', '-json']);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Failed to unmarshal identity JSON/);
});

test('replace-provider rejects a state override for a remote backend', { skip: process.platform === 'win32' }, (t) => {
  const directory = fixture(t, `terraform {
  backend "http" {
    address = "http://127.0.0.1:1/state"
  }
}
`);
  const result = run(directory, ['state', 'replace-provider', '-state=alternate.tfstate', '-auto-approve',
    'example/example', 'example/replacement']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /-state option is supported only with local state/);
});
