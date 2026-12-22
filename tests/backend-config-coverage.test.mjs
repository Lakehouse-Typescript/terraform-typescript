import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  backendConfigurationFile,
  expressionValue,
  parseBackendConfigAssignment,
  readBackendConfigFile,
  readSavedBackendConfiguration,
  writeSavedBackendConfiguration,
} from '../dist/state/backend-config.js';
import { parseHclExpression } from '../dist/hcl/parser.js';

function temporaryDirectory(t, prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('resolves the initialized backend configuration path from its root or TF_DATA_DIR', (t) => {
  const root = temporaryDirectory(t, 'terraform-backend-config-path-');
  const previous = process.env.TF_DATA_DIR;
  delete process.env.TF_DATA_DIR;
  assert.equal(backendConfigurationFile(root), join(root, '.terraform', 'terraform.tfstate'));
  process.env.TF_DATA_DIR = join(root, 'external-data');
  assert.equal(backendConfigurationFile(root), join(root, 'external-data', 'terraform.tfstate'));
  if (previous === undefined) delete process.env.TF_DATA_DIR;
  else process.env.TF_DATA_DIR = previous;
});

test('reads initialized backends and distinguishes missing, malformed, and invalid state files', (t) => {
  const root = temporaryDirectory(t, 'terraform-backend-config-read-');
  const stateFile = backendConfigurationFile(root);
  assert.equal(readSavedBackendConfiguration(root), undefined);

  mkdirSync(join(root, '.terraform'), { recursive: true });
  writeFileSync(stateFile, '{broken');
  assert.throws(() => readSavedBackendConfiguration(root), SyntaxError);
  writeFileSync(stateFile, JSON.stringify({ backend: [] }));
  assert.throws(() => readSavedBackendConfiguration(root), /initialized backend configuration file is malformed/);
  writeFileSync(stateFile, JSON.stringify({
    backend: { type: 'http', config: { address: 'https://state.example.test' } },
    declared_backend_config: { address: 'https://state.example.test', retry: 3 },
  }));
  assert.deepEqual(readSavedBackendConfiguration(root), {
    type: 'http', config: { address: 'https://state.example.test' },
    declared: { address: 'https://state.example.test', retry: 3 },
  });
  writeFileSync(stateFile, JSON.stringify({
    backend: { type: 'local', config: { path: 'terraform.tfstate' } }, declared_backend_config: ['invalid'],
  }));
  assert.deepEqual(readSavedBackendConfiguration(root), {
    type: 'local', config: { path: 'terraform.tfstate' },
  });

  const directoryRoot = temporaryDirectory(t, 'terraform-backend-config-directory-');
  mkdirSync(backendConfigurationFile(directoryRoot), { recursive: true });
  assert.throws(() => readSavedBackendConfiguration(directoryRoot), (error) => error.code === 'EISDIR');
});

test('writes stable backend state while preserving valid state metadata', async (t) => {
  const root = temporaryDirectory(t, 'terraform-backend-config-write-');
  await writeSavedBackendConfiguration(root, {
    type: 'http',
    config: { z: 1, nested: { z: 2, a: 3 }, list: [2, 1] },
    declared: { z: 'declared', a: 'first' },
  });
  const file = backendConfigurationFile(root);
  let state = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(state.serial, 1);
  assert.match(state.lineage, /^[\da-f-]{36}$/u);
  assert.deepEqual(state.modules, [{ path: ['root'], outputs: {}, resources: {}, depends_on: [] }]);
  assert.deepEqual(Object.keys(state.backend.config), ['list', 'nested', 'z']);
  assert.deepEqual(Object.keys(state.backend.config.nested), ['a', 'z']);
  assert.deepEqual(state.declared_backend_config, { a: 'first', z: 'declared' });
  assert.equal(typeof state.backend.hash, 'number');

  const retainedModules = [{ path: ['root'], outputs: { value: { value: 'saved' } }, resources: {}, depends_on: [] }];
  state.serial = 17;
  state.lineage = 'existing-lineage';
  state.modules = retainedModules;
  writeFileSync(file, JSON.stringify(state));
  await writeSavedBackendConfiguration(root, { type: 'local', config: { path: 'state.tfstate' } });
  state = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(state.serial, 17);
  assert.equal(state.lineage, 'existing-lineage');
  assert.deepEqual(state.modules, retainedModules);
  assert.equal(Object.hasOwn(state, 'declared_backend_config'), false);

  writeFileSync(file, JSON.stringify({ serial: 'wrong', lineage: 2, modules: {} }));
  await writeSavedBackendConfiguration(root, { type: 'local', config: {} });
  state = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(state.serial, 1);
  assert.match(state.lineage, /^[\da-f-]{36}$/u);
  assert.deepEqual(state.modules, [{ path: ['root'], outputs: {}, resources: {}, depends_on: [] }]);

  writeFileSync(file, '[]');
  await writeSavedBackendConfiguration(root, { type: 'local', config: {} });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).serial, 1);
  writeFileSync(file, '{broken');
  await writeSavedBackendConfiguration(root, { type: 'local', config: {} });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).serial, 1);
});

test('reads JSON and HCL backend configuration files and reports invalid forms', async (t) => {
  const root = temporaryDirectory(t, 'terraform-backend-config-files-');
  const jsonFile = join(root, 'backend.json');
  writeFileSync(jsonFile, JSON.stringify({ bucket: 'statebucket', retry: 2, options: ['one', 'two'] }));
  assert.deepEqual(await readBackendConfigFile(jsonFile), { bucket: 'statebucket', retry: 2, options: ['one', 'two'] });
  writeFileSync(jsonFile, '[]');
  await assert.rejects(readBackendConfigFile(jsonFile), /must contain a JSON object/);
  await assert.rejects(readBackendConfigFile(join(root, 'missing.tfbackend')), /ENOENT/);

  const hclFile = join(root, 'backend.hcl');
  writeFileSync(hclFile, 'bucket = "statebucket"\nretry = 2\nnames = ["blue", "green"]\nrole = { arn = "role-arn" }\n');
  assert.deepEqual(await readBackendConfigFile(hclFile), {
    bucket: 'statebucket', retry: '2', names: ['blue', 'green'], role: { arn: 'role-arn' },
  });
  writeFileSync(hclFile, 'bucket = "statebucket"\n[broken\n');
  await assert.rejects(readBackendConfigFile(hclFile), /backend\.hcl/);
  writeFileSync(hclFile, 'credentials { profile = "test" }\n');
  await assert.rejects(readBackendConfigFile(hclFile), /can contain only top-level attributes/);
});

test('parses backend assignments and falls back to their source text when conversion fails', async () => {
  assert.deepEqual(await parseBackendConfigAssignment('bucket = "statebucket"'), ['bucket', 'statebucket']);
  assert.deepEqual(await parseBackendConfigAssignment('retry = 3'), ['retry', '3']);
  assert.deepEqual(await parseBackendConfigAssignment('region = cn-beijing'), ['region', 'cn-beijing']);
  assert.deepEqual(await parseBackendConfigAssignment('options = ["one", "two"]'), ['options', ['one', 'two']]);
  assert.deepEqual(await parseBackendConfigAssignment('role = { arn = "role-arn" }'), ['role', { arn: 'role-arn' }]);
  assert.deepEqual(await parseBackendConfigAssignment('role = var.role'), ['role', 'var.role']);
  assert.deepEqual(await parseBackendConfigAssignment('role = [var.role]'), ['role', '[var.role]']);
  assert.deepEqual(await parseBackendConfigAssignment('role = provider.call()'), ['role', 'provider.call()']);
  await assert.rejects(parseBackendConfigAssignment('= "value"'), /KEY=VALUE syntax/);
  await assert.rejects(parseBackendConfigAssignment(' = "value"'), /KEY=VALUE syntax/);
  await assert.rejects(parseBackendConfigAssignment('key = '), /KEY=VALUE syntax/);
  assert.deepEqual(await parseBackendConfigAssignment('key = [broken'), ['key', '[broken']);
});

test('converts supported HCL constants and rejects dynamic values or invalid object keys', () => {
  assert.equal(expressionValue(parseHclExpression('null').expression), null);
  assert.deepEqual(expressionValue(parseHclExpression('["first", 2, true]').expression), ['first', '2', true]);
  assert.deepEqual(expressionValue(parseHclExpression('{ 1 = "number", name = "text" }').expression), {
    '1': 'number', name: 'text',
  });
  assert.equal(expressionValue(parseHclExpression('terraform').expression, true), 'terraform');
  assert.throws(() => expressionValue(parseHclExpression('terraform').expression), /must be constant/);
  assert.throws(() => expressionValue(parseHclExpression('var.value').expression, true), /must be constant/);
  const invalidObject = parseHclExpression('{ key = "bad" }').expression;
  invalidObject.items[0].key.value = true;
  invalidObject.items[0].key.literalType = 'boolean';
  assert.throws(() => expressionValue(invalidObject), /keys must be strings or numbers/);
  assert.throws(() => expressionValue(parseHclExpression('{ key = var.value }').expression), /must be constant/);
});
