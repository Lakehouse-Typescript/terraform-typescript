import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { modulesCommand } from '../dist/modules/report.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function run(directory, args, expected = 0) {
  const result = spawnSync(process.execPath, [cli, 'modules', ...args], {
    cwd: directory, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stdout + result.stderr);
  return result;
}

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-modules-command-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('renders module command help and validates option forms', (t) => {
  const directory = temporaryDirectory(t);
  assert.match(run(directory, ['-help']).stdout, /Show declared modules/);
  assert.match(run(directory, ['--help']).stdout, /-var-file=PATH/);
  const cases = [
    [['-var'], /requires a name=value assignment/],
    [['-var-file'], /requires a path/],
    [['-var-file='], /requires a path/],
    [['-var=bad'], /name=value/],
    [['-unknown'], /Unknown modules option/],
    [['unexpected'], /Usage: terraform-ts modules/],
    [['--', '-help'], /Usage: terraform-ts modules/],
  ];
  for (const [args, message] of cases) assert.match(run(directory, args, 1).stderr, message, args.join(' '));
});

test('reports missing and invalid root configurations and formats an empty module tree', async (t) => {
  const directory = temporaryDirectory(t);
  assert.match(run(directory, [], 1).stderr, /Root module not found/);
  writeFileSync(join(directory, 'main.tf'), 'resource {');
  assert.match(run(directory, [], 1).stderr, /Expected closing brace/);
  writeFileSync(join(directory, 'main.tf'), 'terraform {}\n');
  assert.match(run(directory, []).stdout, /Modules declared by configuration:\n\n\./);
  const json = JSON.parse(run(directory, ['-json', '-no-color', '-input=false']).stdout);
  assert.deepEqual(json, { format_version: '1.0', modules: [] });

  const originalCwd = process.cwd;
  const originalWrite = process.stderr.write;
  let errorOutput = '';
  process.cwd = () => { throw 'current directory unavailable'; };
  process.stderr.write = (chunk) => { errorOutput += String(chunk); return true; };
  try {
    assert.equal(await modulesCommand(), 1);
    assert.match(errorOutput, /current directory unavailable/);
  } finally {
    process.cwd = originalCwd;
    process.stderr.write = originalWrite;
  }
});

test('renders installed nested modules and loads both variable argument forms', (t) => {
  const directory = temporaryDirectory(t);
  mkdirSync(join(directory, 'first'));
  mkdirSync(join(directory, 'second'));
  mkdirSync(join(directory, 'nested'));
  writeFileSync(join(directory, 'main.tf'), `
variable "name" {
  type = string
  default = "default"
}
module "first" {
  source = "./first"
  input = var.name
}
module "second" {
  source = "./second"
  input = var.name
}
`);
  writeFileSync(join(directory, 'first', 'main.tf'), `
variable "input" { type = string }
module "nested" {
  source = "../nested"
  input = var.input
}
`);
  writeFileSync(join(directory, 'second', 'main.tf'), 'variable "input" { type = string }\n');
  writeFileSync(join(directory, 'nested', 'main.tf'), 'variable "input" { type = string }\n');
  writeFileSync(join(directory, 'values.tfvars'), 'name = "from-file"\n');
  const initialized = spawnSync(process.execPath, [cli, 'init', '-backend=false'], {
    cwd: directory, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  assert.ifError(initialized.error);
  assert.equal(initialized.status, 0, initialized.stdout + initialized.stderr);

  const manifestFile = join(directory, '.terraform/modules/modules.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  manifest.Modules.find((item) => item.Key === 'first').Version = '1.2.3';
  writeFileSync(manifestFile, `${JSON.stringify(manifest)}\n`);
  const rootSource = readFileSync(join(directory, 'main.tf'), 'utf8')
    .replace('source = "./first"', 'source = "./first"\n  version = "~> 1.0"');
  writeFileSync(join(directory, 'main.tf'), rootSource);
  const human = run(directory, ['-var-file', 'values.tfvars', '-var=name="from-cli"']);
  assert.match(human.stdout, /├── "first"\[\.\/first\] 1\.2\.3 \(~> 1\.0\)/);
  assert.match(human.stdout, /├── "first"\[\.\/first\]/);
  assert.match(human.stdout, /│   └── "nested"\[\.\.\/nested\]/);
  assert.match(human.stdout, /└── "second"\[\.\/second\]/);
  const json = JSON.parse(run(directory, ['-json', '-var-file=values.tfvars', '-var', 'name="from-cli"']).stdout);
  assert.deepEqual(json.modules.map(({ key, source, version }) => ({ key, source, version })), [
    { key: 'first', source: './first', version: '1.2.3' },
    { key: 'first.nested', source: '../nested', version: '' },
    { key: 'second', source: './second', version: '' },
  ]);
});
