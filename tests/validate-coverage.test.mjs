import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseValidateArguments, renderSnippet, validateCommand } from '../dist/commands/validate.js';
import { stringValue } from '../dist/runtime/value.js';

async function capture(stream, operation) {
  const originalWrite = stream.write;
  let output = '';
  stream.write = (chunk) => {
    output += String(chunk);
    return true;
  };
  try {
    return { result: await operation(), output };
  } finally {
    stream.write = originalWrite;
  }
}

test('parses validate options, variables, files, and the configuration directory', () => {
  const parsed = parseValidateArguments([
    '-json',
    '-no-color',
    '-query=true',
    '-query=false',
    '-no-tests',
    '-no-tests=true',
    '-no-tests=false',
    '-test-directory', 'first-tests',
    '-test-directory=custom-tests',
    '-var', 'name=value',
    '-var=other=2',
    '-var-file', 'first.tfvars',
    '-var-file=second.tfvars',
    'project',
  ]);

  assert.equal(parsed.directory, 'project');
  assert.equal(parsed.options.json, true);
  assert.equal(parsed.options.query, false);
  assert.equal(parsed.options.noTests, false);
  assert.equal(parsed.options.testDirectory, 'custom-tests');
  assert.deepEqual(parsed.options.variableArguments.map((argument) => argument.kind), [
    'assignment', 'assignment', 'file', 'file',
  ]);
  assert.deepEqual(parsed.options.variableArguments.slice(2), [
    { kind: 'file', filename: 'first.tfvars' },
    { kind: 'file', filename: 'second.tfvars' },
  ]);
});

test('rejects incomplete or unsupported validate options and extra directories', () => {
  for (const args of [
    ['-test-directory'],
    ['-test-directory', '-json'],
    ['-test-directory='],
    ['-var'],
    ['-var', '-json'],
    ['-var-file'],
    ['-var-file', '-json'],
    ['-var-file='],
    ['-unknown'],
    ['first', 'second'],
  ]) {
    assert.throws(() => parseValidateArguments(args));
  }
});

test('loads assignment and file variables while reporting configuration and variable errors', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-validate-coverage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'variable "name" { type = string }\n');
  writeFileSync(join(directory, 'values.tfvars'), 'name = "from-file"\n');
  writeFileSync(join(directory, 'override.tfvars'), 'name = "from-override"\n');

  const failedLoad = await capture(process.stderr, () => validateCommand(join(directory, 'missing-directory')));
  assert.equal(failedLoad.result, 1);
  assert.match(failedLoad.output, /Error loading configuration/);

  const valid = await capture(process.stdout, () => validateCommand(directory, {
    variableArguments: [{ kind: 'assignment', name: 'name', value: stringValue('from-cli') },
      { kind: 'file', filename: 'values.tfvars' }, { kind: 'file', filename: 'override.tfvars' }],
  }));
  assert.equal(valid.result, 0);
  assert.match(valid.output, /Success!/);

  const invalidVariables = await capture(process.stderr, () => validateCommand(directory, {
    noTests: true,
    variableArguments: [
      { kind: 'assignment', name: 'name', value: stringValue('from-cli') },
      { kind: 'file', filename: 'values.tfvars' },
      { kind: 'file', filename: 'override.tfvars' },
      { kind: 'file', filename: 'missing.tfvars' },
    ],
  }));
  assert.equal(invalidVariables.result, 1);
  assert.match(invalidVariables.output, /Could not load variable values/);

  writeFileSync(join(directory, 'main.tf'), 'resource "broken" {\n');
  const invalidJson = await capture(process.stdout, () => validateCommand(directory, { json: true, noTests: true }));
  assert.equal(invalidJson.result, 1);
  const report = JSON.parse(invalidJson.output);
  assert.equal(report.valid, false);
  assert.match(report.diagnostics[0].range.filename, /main\.tf$/);
  assert.equal(typeof report.diagnostics[0].snippet.code, 'string');
});

test('renders a snippet around a multi-line Unicode diagnostic range', () => {
  assert.deepEqual(renderSnippet('before\n雪 = "ok"\nafter', {
    filename: 'main.tf',
    start: { line: 2, column: 1, offset: 7 },
    end: { line: 2, column: 4, offset: 10 },
  }), {
    context: null,
    code: 'before\n雪 = "ok"\nafter',
    start_line: 1,
    highlight_start_offset: 7,
    highlight_end_offset: 10,
    values: [],
  });
});
