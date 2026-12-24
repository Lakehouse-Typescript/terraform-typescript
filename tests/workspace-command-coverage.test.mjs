import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { workspaceCommand } from '../dist/commands/workspace.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-workspaces-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'cli.tfrc'), '');
  writeFileSync(join(directory, 'main.tf'), 'resource "terraform_data" "item" { input = "ready" }\n');
  run(directory, ['init']);
  run(directory, ['apply', '-auto-approve']);
  return directory;
}

function run(directory, args, status = 0) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      CHECKPOINT_DISABLE: '1',
      TF_CLI_CONFIG_FILE: join(directory, 'cli.tfrc'),
      TF_DATA_DIR: join(directory, '.terraform'),
      TF_IN_AUTOMATION: '1',
      NO_COLOR: '1',
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

test('creates, selects, lists, copies, and deletes local workspaces', (t) => {
  const directory = fixture(t);
  assert.equal(run(directory, ['workspace', 'list']).stdout.trim(), '* default');

  assert.match(run(directory, ['workspace', 'new', '-no-select', 'analytics']).stdout,
    /Created workspace "analytics"/);
  assert.equal(run(directory, ['workspace', 'list']).stdout.trim(), '* default\n  analytics');
  assert.match(run(directory, ['workspace', 'select', 'analytics']).stdout,
    /Switched to workspace "analytics"/);
  assert.equal(run(directory, ['workspace', 'show']).stdout.trim(), 'analytics');
  assert.equal(run(directory, ['workspace', 'select', 'analytics']).stdout, '');

  assert.match(run(directory, ['workspace', 'new', '-no-select', '-state', 'terraform.tfstate',
    '-lock-timeout', '10ms', '-lock', 'copy']).stdout,
    /Created workspace "copy"/);
  const copied = JSON.parse(readFileSync(join(directory, 'terraform.tfstate.d', 'copy', 'terraform.tfstate'), 'utf8'));
  assert.equal(copied.resources[0].type, 'terraform_data');
  assert.match(run(directory, ['workspace', 'select', 'default']).stdout,
    /Switched to workspace "default"/);

  assert.match(run(directory, ['workspace', 'select', '-or-create', 'created']).stdout,
    /Created and switched to workspace "created"/);
  assert.equal(run(directory, ['workspace', 'list']).stdout.trim(), 'default\n  analytics\n  copy\n* created');
  assert.match(run(directory, ['workspace', 'select', 'missing'], 1).stderr,
    /Workspace "missing" does not exist/);
  assert.match(run(directory, ['workspace', 'select', '-or-create=false', 'missing'], 1).stderr,
    /Workspace "missing" does not exist/);
  assert.match(run(directory, ['workspace', 'new', 'created'], 1).stderr,
    /Workspace "created" already exists/);
  assert.match(run(directory, ['workspace', 'delete', 'created'], 1).stderr,
    /currently selected/);
  assert.match(run(directory, ['workspace', 'delete', 'default'], 1).stderr,
    /default workspace cannot be deleted/);
  assert.match(run(directory, ['workspace', 'delete', 'copy'], 1).stderr,
    /contains state/);
  assert.match(run(directory, ['workspace', 'delete', '-force', 'copy']).stdout,
    /Deleted workspace "copy"/);
  assert.match(run(directory, ['workspace', 'new', '-no-select', 'damaged']).stdout,
    /Created workspace "damaged"/);
  writeFileSync(join(directory, 'terraform.tfstate.d', 'damaged', 'terraform.tfstate'), '{ invalid');
  assert.match(run(directory, ['workspace', 'delete', 'damaged'], 1).stderr,
    /JSON|object|state|quoted property/i);
  assert.match(run(directory, ['workspace', 'delete', 'analytics']).stdout,
    /Deleted workspace "analytics"/);
  assert.match(run(directory, ['workspace', 'delete', 'unknown'], 1).stderr,
    /Workspace "unknown" does not exist/);
  assert.match(run(directory, ['workspace', 'new', '-no-select', '-no-color', '-lock=false',
    '-lock-timeout=1h', 'unselected']).stdout, /Created workspace "unselected"/);
  assert.match(run(directory, ['workspace', 'new', '-no-select', '-lock-timeout=1s', 'seconds']).stdout,
    /Created workspace "seconds"/);
  assert.match(run(directory, ['workspace', 'new', '-no-select', '-lock-timeout=1m', 'minutes']).stdout,
    /Created workspace "minutes"/);
  writeFileSync(join(directory, 'broken.tfstate'), '{ invalid');
  assert.match(run(directory, ['workspace', 'new', '-no-select', '-state=broken.tfstate', 'broken-copy'], 1).stderr,
    /JSON|object|state|quoted property/i);
});

test('validates workspace names and command options', (t) => {
  const directory = fixture(t);
  assert.match(run(directory, ['workspace'], 1).stderr, /Usage: terraform-ts workspace/);
  assert.match(run(directory, ['workspace', 'select'], 1).stderr,
    /Usage: terraform-ts workspace select/);
  assert.match(run(directory, ['workspace', 'select', '-or-create=maybe', 'new'], 1).stderr,
    /-or-create accepts true or false/);
  assert.match(run(directory, ['workspace', 'select', '-unknown', 'new'], 1).stderr,
    /Unknown workspace select option/);
  assert.match(run(directory, ['workspace', 'new', 'bad name'], 1).stderr,
    /Usage: terraform-ts workspace new/);
  assert.match(run(directory, ['workspace', 'new', '-lock=maybe', 'new'], 1).stderr,
    /-lock accepts true or false/);
  assert.match(run(directory, ['workspace', 'new', '-lock-timeout=invalid', 'new'], 1).stderr,
    /must use ms, s, m, or h units/);
  assert.match(run(directory, ['workspace', 'new', '-state=', 'new'], 1).stderr,
    /Option -state requires a path/);
  assert.match(run(directory, ['workspace', 'new', '-state'], 1).stderr,
    /Option -state requires a path/);
  assert.match(run(directory, ['workspace', 'new', '-lock-timeout'], 1).stderr,
    /Option -lock-timeout requires a duration/);
  assert.match(run(directory, ['workspace', 'new', '-unknown', 'new'], 1).stderr,
    /Unknown workspace new option/);
  assert.match(run(directory, ['workspace', 'new', '-lock-timeout=10000000000000000h', 'too-long'], 1).stderr,
    /too large or precise/);
  assert.match(run(directory, ['workspace', 'delete'], 1).stderr,
    /Usage: terraform-ts workspace delete NAME/);
  assert.match(run(directory, ['workspace', 'delete', 'bad name'], 1).stderr,
    /Usage: terraform-ts workspace delete NAME/);
  assert.match(run(directory, ['workspace', 'invalid'], 1).stderr,
    /Usage: terraform-ts workspace/);
});

test('reports workspace configuration diagnostics', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-workspaces-invalid-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'cli.tfrc'), '');
  writeFileSync(join(directory, 'main.tf'), 'resource {\n');
  const result = run(directory, ['workspace', 'list'], 1);
  assert.match(result.stderr, /Error|Invalid|Argument|attribute|block/i);
});

test('reports workspace configuration loading errors', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-workspaces-unreadable-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'cli.tfrc'), '');
  const configurationPath = join(directory, 'main.tf');
  symlinkSync(configurationPath, configurationPath);
  const result = run(directory, ['workspace', 'list'], 1);
  assert.match(result.stderr, /Error loading configuration/);
});

test('creates, selects, and deletes workspaces with the in-memory backend', async (t) => {
  const originalDirectory = process.cwd();
  const originalDataDirectory = process.env.TF_DATA_DIR;
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;
  const directory = mkdtempSync(join(tmpdir(), 'terraform-inmem-workspaces-'));
  t.after(() => {
    process.chdir(originalDirectory);
    if (originalDataDirectory === undefined) delete process.env.TF_DATA_DIR;
    else process.env.TF_DATA_DIR = originalDataDirectory;
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    rmSync(directory, { recursive: true, force: true });
  });
  writeFileSync(join(directory, 'main.tf'), 'terraform {\n  backend "inmem" {}\n}\n');
  process.chdir(directory);
  process.env.TF_DATA_DIR = join(directory, '.terraform');
  let stdout = '';
  let stderr = '';
  process.stdout.write = (chunk) => { stdout += String(chunk); return true; };
  process.stderr.write = (chunk) => { stderr += String(chunk); return true; };

  assert.equal(await workspaceCommand(['new', '-no-select', 'scratch']), 0, stderr);
  stdout = '';
  assert.equal(await workspaceCommand(['list']), 0, stderr);
  assert.match(stdout, /scratch/u);
  assert.equal(await workspaceCommand(['select', 'scratch']), 0, stderr);
  assert.equal(await workspaceCommand(['select', 'default']), 0, stderr);
  assert.equal(await workspaceCommand(['delete', 'scratch']), 0, stderr);
  assert.match(stdout, /Switched to workspace/u);
});
