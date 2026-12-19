import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import {
  runResourceProvisioners,
  validateResourceProvisionerConfig,
} from '../dist/operations/provisioners.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { dynamicType, objectValue, stringValue } from '../dist/runtime/value.js';

function resource(body) {
  const parsed = parseHcl(`resource "terraform_data" "example" {\n${body}\n}\n`);
  const block = parsed.body.items[0];
  assert.equal(block?.kind, 'block');
  return block;
}

function provisioner(type, body) {
  return `provisioner "${type}" {\n${body}\n}`;
}

const emptyScope = encodeDynamicValue(objectValue(new Map()), dynamicType).msgpack.toString('base64');
const self = objectValue(new Map([['input', stringValue('ready')]]));

test('validates provisioner arguments and connection placement', () => {
  const connection = 'connection {\n host = "example.test"\n}';
  const valid = [
    provisioner('local-exec', 'command = "echo ready"\nwhen = destroy\non_failure = continue'),
    `${connection}\n${provisioner('remote-exec', 'inline = ["echo ready"]')}`,
    provisioner('remote-exec', `script = "script.sh"\n${connection}`),
    `${connection}\n${provisioner('file', 'content = "ready"\ndestination = "file.txt"')}`,
    provisioner('file', `source = "file.txt"\ndestination = "file.txt"\n${connection}`),
  ];
  for (const body of valid) assert.doesNotThrow(() => validateResourceProvisionerConfig(resource(body)), body);

  const invalid = [
    [`${connection}\n${connection}`, /only one connection block/],
    ['provisioner "other" {}', /support the file, local-exec, and remote-exec/],
    [provisioner('local-exec', 'working_dir = "."'), /requires the command/],
    [provisioner('local-exec', `command = "echo"\n${connection}`), /cannot contain a connection/],
    [provisioner('local-exec', 'command = "echo"\nunknown = true'), /Unsupported local-exec provisioner argument/],
    [provisioner('local-exec', 'command = "echo"\nwhen = later'), /when must be one of/],
    [provisioner('local-exec', 'command = "echo"\non_failure = "ignore"'), /on_failure must be one of/],
    [provisioner('remote-exec', 'inline = ["echo"]'), /requires a connection block/],
    [`${connection}\n${provisioner('remote-exec', 'inline = ["echo"]\nscript = "script.sh"')}`, /requires exactly one/],
    [`${connection}\n${provisioner('file', 'content = "ready"')}`, /requires exactly one of source or content and a destination/],
    [provisioner('file', `source = "a"\ncontent = "b"\ndestination = "c"\n${connection}`), /requires exactly one/],
    [provisioner('remote-exec', `inline = ["echo"]\n${connection}\n${connection}`), /only one connection block/],
    [provisioner('local-exec', 'command = "echo"\nother {}'), /Unsupported block/],
    [provisioner('local-exec', 'command = "echo"\ncommand = "again"'), /specified more than once/],
  ];
  for (const [body, expected] of invalid) {
    assert.throws(() => validateResourceProvisionerConfig(resource(body)), expected, body);
  }
});

test('runs create and destroy commands with the saved scope, working directory and environment', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-provisioner-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'work'));
  const command = "require('node:fs').appendFileSync('marker.txt', process.env.VALUE + '|')";
  const interpreter = JSON.stringify([process.execPath, '-e']);
  const block = resource([
    provisioner('local-exec', `command = ${JSON.stringify(command)}\ninterpreter = ${interpreter}\nworking_dir = "work"\nenvironment = { VALUE = self.input }\nquiet = true`),
    provisioner('local-exec', `when = destroy\ncommand = ${JSON.stringify(command)}\ninterpreter = ${interpreter}\nworking_dir = "work"\nenvironment = { VALUE = "destroy" }`),
  ].join('\n'));
  validateResourceProvisionerConfig(block);
  const plan = { directory };
  await runResourceProvisioners(plan, block, emptyScope, 'terraform_data.example', self, 'create');
  assert.equal(readFileSync(join(directory, 'work/marker.txt'), 'utf8'), 'ready|');
  await runResourceProvisioners(plan, block, emptyScope, 'terraform_data.example', self, 'destroy');
  assert.equal(readFileSync(join(directory, 'work/marker.txt'), 'utf8'), 'ready|destroy|');
});

test('reports command errors and continues when requested', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-provisioner-failure-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const command = 'process.exit(7)';
  const interpreter = JSON.stringify([process.execPath, '-e']);
  const body = `command = ${JSON.stringify(command)}\ninterpreter = ${interpreter}`;
  const execute = (block) => runResourceProvisioners({ directory }, block, emptyScope, 'terraform_data.example', self, 'create');
  await assert.rejects(execute(resource(provisioner('local-exec', body))), /failed: The local command exited with status 7/);
  const output = [];
  const stderr = t.mock.method(process.stderr, 'write', (chunk) => { output.push(String(chunk)); return true; });
  await execute(resource(provisioner('local-exec', `${body}\non_failure = continue`)));
  stderr.mock.restore();
  assert.match(output.join(''), /failed and will continue.*status 7/);
});

test('reports missing saved scopes and invalid local-exec values', async () => {
  const plan = { directory: process.cwd() };
  const run = (block, scope = emptyScope) => runResourceProvisioners(plan, block, scope, 'terraform_data.example', self, 'create');
  await run(undefined);
  await run(resource('input = "ready"'));
  const block = resource(provisioner('local-exec', 'command = ""'));
  await assert.rejects(runResourceProvisioners(plan, block, undefined, 'terraform_data.example', self, 'create'), /scope.*unavailable/);
  const invalidScope = encodeDynamicValue(stringValue('invalid'), dynamicType).msgpack.toString('base64');
  await assert.rejects(run(block, invalidScope), /scope.*invalid/);
  for (const [body, expected] of [
    ['command = ""', /non-empty string/],
    ['command = 1', /must be a string/],
    ['command = "echo"\nquiet = "yes"', /must be a boolean/],
    ['command = "echo"\ninterpreter = "sh"', /must be a list of strings/],
    ['command = "echo"\ninterpreter = [1]', /only known strings/],
    ['command = "echo"\nenvironment = "value"', /must be an object or map/],
    ['command = "echo"\nenvironment = { VALUE = 1 }', /must be a known string/],
  ]) {
    await assert.rejects(run(resource(provisioner('local-exec', body))), expected, body);
  }
});
