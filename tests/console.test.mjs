import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const providerFixture = fileURLToPath(new URL('./fixtures/query-provider.mjs', import.meta.url));

function project(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-console-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'main.tf'), `variable "input" { type = string }
locals {
  label = "root-\${var.input}"
  child_result = module.child[0].result
}
resource "terraform_data" "sample" { input = var.input }
module "child" {
  source = "./child"
  count = 2
  input = "\${var.input}-\${count.index}"
}
output "result" { value = module.child[0].result }
`);
  writeFileSync(join(directory, 'child/main.tf'), `variable "input" { type = string }
locals { label = "\${var.input}-local" }
resource "terraform_data" "sample" { input = local.label }
output "result" { value = terraform_data.sample.output }
`);
  const env = { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1' };
  for (const key of Object.keys(env)) {
    if (key.startsWith('TF_VAR_') || ['TF_WORKSPACE', 'TF_DATA_DIR', 'TF_CLI_CONFIG_FILE', 'TF_PLUGIN_CACHE_DIR'].includes(key)) delete env[key];
  }
  function run(args, input = '', reference = false, extra = {}) {
    const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath,
      reference ? args : [cli, ...args], { cwd: directory, input, encoding: 'utf8', timeout: 60_000, env: { ...env, ...extra } });
    assert.ifError(result.error);
    return result;
  }
  function output(expression, args = [], reference = false) {
    const result = run(['console', '-no-color', '-var=input=after', ...args], expression + '\n', reference);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  return { directory, run, output };
}

test('piped console returns the last result and stops on errors or exit', (t) => {
  const { run } = project(t);
  assert.equal(run(['init', '-no-color']).status, 0);
  const console = (input) => run(['console', '-var=input=after'], input);
  assert.equal(console('1\n2\n').stdout, '2\n');
  assert.equal(console('1\n\n').stdout, '\n');
  assert.equal(console('').stdout, '\n');
  assert.equal(console('1\nexit\n2\n').stdout, '');
  const helpText = console('help\n');
  assert.equal(helpText.status, 0);
  assert.match(helpText.stdout, /Enter a Terraform expression/);
  const invalidType = console('type(1, 2)\n');
  assert.equal(invalidType.status, 1);
  assert.match(invalidType.stderr, /exactly one argument/);
  const invalid = console('1\nlocal.missing\n2\n');
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /missing/);
  const help = run(['console', '-help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /-plan/);
});

test('console reports expression diagnostics and parses separate option values', (t) => {
  const { directory, run } = project(t);
  writeFileSync(join(directory, 'main.tf'), 'variable "input" { default = "ready" }\nvariable "untyped" {}\n');
  const invalidExpression = run(['console'], '{\n');
  assert.equal(invalidExpression.status, 1);
  assert.match(invalidExpression.stderr, /Invalid expression|Expected/);

  const valueFile = join(directory, 'console.tfvars');
  writeFileSync(valueFile, 'input = "from-file"\n');
  const fromFile = run(['console', '-var-file', 'console.tfvars'], 'var.input\n');
  assert.equal(fromFile.status, 0, fromFile.stderr);
  assert.equal(fromFile.stdout, '"from-file"\n');

  const explicitEmptyScope = run(['console', '-scope='], 'var.input\n');
  assert.equal(explicitEmptyScope.status, 0, explicitEmptyScope.stderr);
  assert.equal(explicitEmptyScope.stdout, '"ready"\n');
  const dynamicVariableType = run(['console'], 'type(var.untyped)\n');
  assert.equal(dynamicVariableType.status, 0, dynamicVariableType.stderr);
  assert.equal(dynamicVariableType.stdout, 'dynamic\n');
  const emptyState = run(['console', '-state='], 'var.input\n');
  assert.equal(emptyState.status, 0, emptyState.stderr);
  assert.equal(emptyState.stdout, '"ready"\n');
  const ignoredTarget = run(['console', '-target=terraform_data.sample'], 'var.input\n');
  assert.equal(ignoredTarget.status, 0, ignoredTarget.stderr);
  assert.equal(ignoredTarget.stdout, '"ready"\n');

  const ignoredHelpValue = run(['console', '-var', '-help']);
  assert.equal(ignoredHelpValue.status, 1);
  assert.doesNotMatch(ignoredHelpValue.stdout, /Usage: terraform-ts console/);
  const missingValue = run(['console', '-var']);
  assert.equal(missingValue.status, 1);
  assert.match(missingValue.stderr, /requires a value/);
  const positional = run(['console', 'unexpected']);
  assert.equal(positional.status, 1);
  assert.match(positional.stderr, /does not accept positional arguments/);
});

test('interactive console completes and cancels multiline entries', { skip: process.platform === 'win32' }, (t) => {
  const { directory } = project(t);
  writeFileSync(join(directory, 'main.tf'), 'variable "input" { default = "ready" }\n');
  const runInteractive = (scenario) => {
    const python = String.raw`
import json, os, pty, select, sys, time
directory, node, cli, scenario = sys.argv[1:]
pid, fd = pty.fork()
if pid == 0:
    os.chdir(directory)
    os.execvpe(node, [node, cli, 'console'], os.environ)
output = bytearray()
def read_until(marker):
    deadline = time.time() + 5
    while marker not in output:
        remaining = deadline - time.time()
        if remaining <= 0:
            raise RuntimeError('timed out waiting for ' + repr(marker) + ': ' + repr(bytes(output)))
        ready, _, _ = select.select([fd], [], [], remaining)
        if ready:
            output.extend(os.read(fd, 4096))
read_until(b'> ')
if scenario == 'empty-interrupt':
    os.write(fd, b'\x03')
elif scenario == 'multiline-interrupt':
    os.write(fd, b'(\n')
    read_until(b': ')
    os.write(fd, b'\x03')
    read_until(b'(multi-line entry canceled)')
    os.write(fd, b'1\nexit\n')
else:
    offset = len(output)
    os.write(fd, b'1 + * 2\n')
    deadline = time.time() + 5
    while b'> ' not in output[offset:]:
        remaining = deadline - time.time()
        if remaining <= 0:
            raise RuntimeError('timed out waiting for recovery prompt: ' + repr(bytes(output)))
        ready, _, _ = select.select([fd], [], [], remaining)
        if ready:
            output.extend(os.read(fd, 4096))
    os.write(fd, b'1\nexit\n')
deadline = time.time() + 5
while time.time() < deadline:
    ended, status = os.waitpid(pid, os.WNOHANG)
    if ended:
        break
    ready, _, _ = select.select([fd], [], [], 0.05)
    if ready:
        try:
            output.extend(os.read(fd, 4096))
        except OSError:
            pass
else:
    os.kill(pid, 9)
    _, status = os.waitpid(pid, 0)
    raise RuntimeError('interactive console did not exit')
while True:
    ready, _, _ = select.select([fd], [], [], 0.05)
    if not ready:
        break
    try:
        output.extend(os.read(fd, 4096))
    except OSError:
        break
print(json.dumps({'status': os.waitstatus_to_exitcode(status), 'output': output.decode(errors='replace')}))
`;
    const env = { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1' };
    for (const key of Object.keys(env)) {
      if (key.startsWith('TF_VAR_') || ['TF_WORKSPACE', 'TF_DATA_DIR', 'TF_CLI_CONFIG_FILE', 'TF_PLUGIN_CACHE_DIR'].includes(key)) delete env[key];
    }
    const result = spawnSync('python3', ['-c', python, directory, process.execPath, cli, scenario], {
      encoding: 'utf8', timeout: 12_000, env,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };

  const emptyInterrupt = runInteractive('empty-interrupt');
  assert.equal(emptyInterrupt.status, 0, emptyInterrupt.output);
  const multilineInterrupt = runInteractive('multiline-interrupt');
  assert.equal(multilineInterrupt.status, 0, multilineInterrupt.output);
  assert.match(multilineInterrupt.output, /multi-line entry canceled/);
  assert.match(multilineInterrupt.output, /1\r?\n/);
  const recoveredError = runInteractive('recover-error');
  assert.equal(recoveredError.status, 0, recoveredError.output);
  assert.match(recoveredError.output, /Expected|expression/i);
  assert.match(recoveredError.output, /1\r?\n/);
});

test('console reports invalid configuration, state, backend overrides, and options', (t) => {
  const { directory, run } = project(t);

  writeFileSync(join(directory, 'main.tf'), 'resource {');
  const invalidConfiguration = run(['console']);
  assert.equal(invalidConfiguration.status, 1);
  assert.match(invalidConfiguration.stderr, /error/);

  writeFileSync(join(directory, 'main.tf'), 'terraform {\n  backend "inmem" {}\n}\n');
  const remoteStateOverride = run(['console', '-state=alternate.tfstate']);
  assert.equal(remoteStateOverride.status, 1);
  assert.match(remoteStateOverride.stderr, /available only with the local backend/);

  writeFileSync(join(directory, 'main.tf'), 'variable "input" { default = "ready" }\n');
  writeFileSync(join(directory, 'terraform.tfstate'), 'not JSON');
  const invalidState = run(['console']);
  assert.equal(invalidState.status, 1);
  assert.match(invalidState.stderr, /Unable to read state/);

  const invalidBoolean = run(['console', '-plan=maybe']);
  assert.equal(invalidBoolean.status, 1);
  assert.match(invalidBoolean.stderr, /requires a boolean value/);
  for (const options of [['-plan=true', '-no-color=false'], ['-plan=FALSE', '-input=True']]) {
    const explicitBooleans = run(['console', ...options]);
    assert.equal(explicitBooleans.status, 1);
    assert.match(explicitBooleans.stderr, /Unable to read state/);
  }
  const unsupported = run(['console', '-unsupported']);
  assert.equal(unsupported.status, 1);
  assert.match(unsupported.stderr, /is not supported/);
});

test('console scopes include variables, paths, locals and uncreated resource types', (t) => {
  const { output, run } = project(t);
  assert.equal(run(['init', '-no-color']).status, 0);
  assert.equal(output('path.module'), '"."\n');
  assert.equal(output('path.root'), '"."\n');
  assert.equal(output('terraform.workspace'), '"default"\n');
  assert.equal(output('local.label'), '"root-after"\n');
  assert.equal(output('terraform_data.sample.input'), '(known after apply)\n');
  assert.equal(output('type(terraform_data.sample.id)'), 'string\n');
  assert.equal(output('type(terraform_data.sample.input)'), 'dynamic\n');
  assert.equal(output('jsonencode({ value = terraform_data.sample.output })'), '(known after apply)\n');
  assert.equal(output('var.input', ['-scope=module.child[1]']), '"after-1"\n');
  assert.equal(output('local.label', ['-scope=module.child[0]']), '"after-0-local"\n');
  assert.equal(output('path.module', ['-scope=module.child[0]']), '"child"\n');
  const missing = run(['console', '-var=input=after', '-scope=module.child'], '1\n');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /scope/);
  const invalid = run(['console', '-scope=resource.foo.bar'], '1\n');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /address/);
});

test('planned and alternate state remain read-only across module scopes', (t) => {
  const { directory, run, output } = project(t);
  assert.equal(run(['init', '-no-color']).status, 0);
  const apply = run(['apply', '-no-color', '-auto-approve', '-var=input=before']);
  assert.equal(apply.status, 0, apply.stdout + apply.stderr);
  const state = join(directory, 'terraform.tfstate');
  const original = readFileSync(state, 'utf8');
  assert.equal(output('terraform_data.sample.input'), '"before"\n');
  assert.equal(output('terraform_data.sample.input', ['-plan']), '"after"\n');
  assert.equal(output('terraform_data.sample.output', ['-plan']), '(known after apply)\n');
  assert.equal(output('type(terraform_data.sample.output)', ['-plan']), 'string\n');
  assert.equal(output('terraform_data.sample.input', ['-scope=module.child[1]']), '"before-1-local"\n');
  assert.equal(output('terraform_data.sample.input', ['-plan', '-scope=module.child[1]']), '"after-1-local"\n');
  assert.equal(readFileSync(state, 'utf8'), original);
  const alternate = join(directory, 'alternate.tfstate');
  renameSync(state, alternate);
  assert.equal(output('terraform_data.sample.input'), '(known after apply)\n');
  assert.equal(output('terraform_data.sample.input', ['-state=alternate.tfstate']), '"before"\n');
  assert.equal(output('terraform_data.sample.input', ['-state=alternate.tfstate', '-plan']), '"after"\n');
  assert.equal(readFileSync(alternate, 'utf8'), original);
  assert.equal(existsSync(state), false);
  assert.equal(existsSync(state + '.lock'), false);
  assert.equal(existsSync(alternate + '.lock'), false);
});

test('console handles unset variables and formats structured values', (t) => {
  const { directory, run } = project(t);
  writeFileSync(join(directory, 'main.tf'), 'variable "missing" { type = string }\n');
  const console = (input) => run(['console'], input);
  assert.equal(console('var.missing\n').stdout, '(known after apply)\n');
  assert.equal(console('type(var.missing)\n').stdout, 'string\n');
  assert.equal(console('{ z = 1, a = sensitive("secret") }\n').stdout,
    '{\n  "a" = (sensitive value)\n  "z" = 1\n}\n');
  assert.equal(console('toset(["b", "a"])\n').stdout, 'toset([\n  "a",\n  "b",\n])\n');
  assert.equal(console('type({ b = [1], a = "x" })\n').stdout,
    'object({\n    a: string,\n    b: tuple([\n        number,\n    ]),\n})\n');
  assert.equal(console('tostring(null)\n').stdout, 'tostring(null)\n');
  assert.equal(console('"one\\ntwo"\n').stdout, '<<EOT\none\ntwo\nEOT\n');
});

test('console reads provider schema and state without refreshing resources',
  { skip: process.platform === 'win32' }, (t) => {
    const { directory, run } = project(t);
    const platform = `${process.platform}_${process.arch === 'x64' ? 'amd64' : process.arch}`;
    const bin = join(directory, '.terraform/providers/registry.terraform.io/example/example/0.1.0', platform);
    mkdirSync(bin, { recursive: true });
    const quote = (value) => value.replaceAll("'", "'\\''");
    writeFileSync(join(bin, 'terraform-provider-example_v0.1.0'),
      `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(providerFixture)}' "$@"\n`, { mode: 0o755 });
    writeFileSync(join(directory, '.terraform.lock.hcl'),
      'provider "registry.terraform.io/example/example" {\n  version = "0.1.0"\n}\n');
    lockProviderFixture(directory);
    writeFileSync(join(directory, 'main.tf'), `terraform {
  required_providers { example = { source = "example/example" } }
}
resource "example_item" "sample" { name = "configured" }
`);
    writeFileSync(join(directory, 'terraform.tfstate'), JSON.stringify({
      version: 4, terraform_version: '1.17.3', serial: 1, lineage: 'console-test', outputs: {},
      resources: [{ mode: 'managed', type: 'example_item', name: 'sample',
        provider: 'provider["registry.terraform.io/example/example"]',
        instances: [{ schema_version: 1, attributes: { id: 'id-1', name: 'stored', secret: 'private' }, sensitive_attributes: [] }] }],
    }));
    const trace = join(directory, 'trace.jsonl');
    const result = run(['console'], 'example_item.sample\n', false, { TF_QUERY_FIXTURE_TRACE: trace });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '{\n  "id" = "id-1"\n  "name" = "stored"\n  "secret" = (sensitive value)\n}\n');
    assert.equal(existsSync(trace), false);
    renameSync(join(directory, 'terraform.tfstate'), join(directory, 'saved.tfstate'));
    const uncreated = run(['console'], 'type(example_item.sample)\n');
    assert.equal(uncreated.status, 0, uncreated.stderr);
    assert.equal(uncreated.stdout, 'object({\n    id: string,\n    name: string,\n    secret: string,\n})\n');
  });

test('console matches Terraform for state, plans, scopes and formatting',
  { skip: !process.env.TERRAFORM_REFERENCE }, (t) => {
    const { directory, run, output } = project(t);
    const init = run(['init', '-no-color'], '', true);
    assert.equal(init.status, 0, init.stderr);
    for (const [expression, options] of [
      ['terraform_data.sample', []], ['type(terraform_data.sample)', []],
      ['module.child', []], ['type(module.child)', ['-plan']],
      ['terraform_data.sample', ['-plan']], ['local.label', ['-scope=module.child[1]']],
      ['terraform_data.sample.input', ['-plan', '-target=bad']],
      ['path.module', ['-scope=module.child[0]']], ['jsonencode({ value = local.child_result })', []],
    ]) assert.equal(output(expression, options), output(expression, options, true), expression);
    const apply = run(['apply', '-no-color', '-auto-approve', '-var=input=before'], '', true);
    assert.equal(apply.status, 0, apply.stderr);
    const state = readFileSync(join(directory, 'terraform.tfstate'), 'utf8');
    for (const [expression, options] of [
      ['terraform_data.sample.input', []], ['terraform_data.sample.output', ['-plan']],
      ['terraform_data.sample.input', ['-plan', '-scope=module.child[0]']],
      ['type(terraform_data.sample.output)', ['-plan']], ['module.child[1].result', []],
    ]) assert.equal(output(expression, options), output(expression, options, true), expression);
    assert.equal(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'), state);
  });
