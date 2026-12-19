import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function run(args, reference = false) {
  const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath,
    reference ? args : [cli, ...args], { encoding: 'utf8', timeout: 30_000 });
  assert.ifError(result.error);
  return result;
}

function signatureTypes(metadata) {
  const parameter = ({ name, type, is_nullable }) => ({ name, type, ...(is_nullable ? { is_nullable } : {}) });
  return Object.fromEntries(Object.entries(metadata.function_signatures).map(([name, signature]) => [name, {
    return_type: signature.return_type,
    ...(signature.parameters ? { parameters: signature.parameters.map(parameter) } : {}),
    ...(signature.variadic_parameter ? { variadic_parameter: parameter(signature.variadic_parameter) } : {}),
  }]));
}

test('exports function signatures and descriptions as versioned JSON', () => {
  const result = run(['metadata', 'functions', '-json']);
  assert.equal(result.status, 0, result.stderr);
  const metadata = JSON.parse(result.stdout);
  assert.equal(metadata.format_version, '1.0');
  assert.equal(Object.keys(metadata.function_signatures).length, 238);
  for (const [name, signature] of Object.entries(metadata.function_signatures)) {
    assert.ok(signature.description, name);
    if (!name.startsWith('core::')) assert.deepEqual(signature, metadata.function_signatures[`core::${name}`]);
  }
  assert.equal(run(['metadata', 'functions']).status, 1);
  assert.equal(run(['metadata', 'functions', '-json=false']).status, 1);
  assert.equal(run(['metadata', 'functions', '-help']).status, 0);
  assert.equal(run(['metadata', 'unknown']).status, 1);
  if (process.env.TERRAFORM_REFERENCE) {
    const reference = run(['metadata', 'functions', '-json'], true);
    assert.equal(reference.status, 0, reference.stderr);
    assert.deepEqual(signatureTypes(metadata), signatureTypes(JSON.parse(reference.stdout)));
  }
});
