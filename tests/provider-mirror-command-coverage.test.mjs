import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function runMirrorCommand(args, cwd) {
  const moduleUrl = new URL('../dist/providers/mirror.js', import.meta.url).href;
  const command = `import { providersMirrorCommand } from ${JSON.stringify(moduleUrl)}; process.exitCode = await providersMirrorCommand(process.argv.slice(1));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', command, '--', ...args], {
    cwd,
    encoding: 'utf8',
  });
  return {
    result: child.status ?? 1,
    output: `${child.stdout ?? ''}${child.stderr ?? ''}`,
  };
}

test('parses provider mirror options and displays help without a target', async () => {
  const help = runMirrorCommand([
    '--help',
    '-platform', 'linux_amd64',
    '-platform=darwin_arm64',
    '-platform=linux_amd64',
    '-lock-file', 'true',
    '-lock-file=false',
    '-var', 'name=value',
    '-var=region=west',
    '-var-file', 'one.tfvars',
    '-var-file=two.tfvars',
    '-no-color',
    '--',
    '-literal-target',
  ]);
  assert.equal(help.result, 0);
  assert.match(help.output, /Usage: terraform-ts providers mirror/);
  assert.equal(runMirrorCommand(['--help']).result, 0);
});

test('reports missing targets and invalid provider mirror options', async () => {
  const cases = [
    [[], /Usage: terraform-ts providers mirror/],
    [['one', 'two'], /Usage: terraform-ts providers mirror/],
    [['-platform'], /requires an OS_ARCH value/],
    [['-platform=linux-amd64'], /OS_ARCH format/],
    [['-lock-file'], /accepts true or false/],
    [['-lock-file=maybe'], /accepts true or false/],
    [['-var'], /requires a name=value assignment/],
    [['-var=missing-value'], /expected name=value/],
    [['-var-file'], /requires a path/],
    [['-var-file='], /requires a path/],
    [['-unknown', 'target'], /not supported by providers mirror/],
  ];
  for (const [args, expected] of cases) {
    const result = runMirrorCommand(args);
    assert.equal(result.result, 1, args.join(' '));
    assert.match(result.output, expected, args.join(' '));
  }
});

test('creates an empty mirror when the configuration declares no providers', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-empty-provider-mirror-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'terraform {}\n');
  const result = runMirrorCommand(['mirror'], directory);
  assert.equal(result.result, 0);
  assert.match(result.output, /Mirrored 0 provider packages for 0 providers/);
});

test('loads mirror variables and reports configuration diagnostics', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-mirror-variables-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'variable "name" { type = string }\n');
  writeFileSync(join(directory, 'vars.tfvars'), 'name = "from-file"\n');
  const mirrored = runMirrorCommand(['-var=name=from-cli', '-var-file=vars.tfvars', 'mirror'], directory);
  assert.equal(mirrored.result, 0, mirrored.output);
  assert.match(mirrored.output, /Mirrored 0 provider packages/);

  writeFileSync(join(directory, 'bad.tf'), 'resource "broken" {\n');
  const invalid = runMirrorCommand(['mirror'], directory);
  assert.equal(invalid.result, 1);
  assert.match(invalid.output, /Expected closing brace/);
});
