import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readRemoteState, remoteStateValuesEqual, REMOTE_STATE_SCHEMA } from '../dist/operations/remote-state.js';
import {
  dynamicType,
  nullValue,
  objectValue,
  stringType,
  stringValue,
  tupleValue,
  unknownValue,
  withSensitive,
} from '../dist/runtime/value.js';

function fields(entries) {
  return objectValue(new Map(Object.entries(entries)));
}

function remoteConfig(overrides = {}) {
  return fields({ backend: stringValue('local'), config: fields({ path: stringValue('remote.tfstate') }), ...overrides });
}

function stateFile(t, outputs = {}, path = 'remote.tfstate') {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-remote-unit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, path), JSON.stringify({
    version: 4,
    terraform_version: '1.9.0',
    serial: 1,
    lineage: 'remote-unit',
    outputs,
    resources: [],
  }));
  return directory;
}

test('remote state validates configuration, backend options, and workspace values', async (t) => {
  const directory = stateFile(t);
  assert.equal(REMOTE_STATE_SCHEMA.attributes.get('backend').required, true);
  assert.equal(REMOTE_STATE_SCHEMA.attributes.get('outputs').computed, true);

  await assert.rejects(readRemoteState(unknownValue({ kind: 'object', attributes: new Map() }), directory), /Invalid remote state configuration/);
  await assert.rejects(readRemoteState(stringValue('wrong shape'), directory), /Invalid remote state configuration/);
  await assert.rejects(readRemoteState(fields({ config: nullValue() }), directory), /Invalid backend configuration/);
  await assert.rejects(readRemoteState(remoteConfig({ config: stringValue('wrong') }), directory), /Invalid backend configuration/);
  await assert.rejects(readRemoteState(fields({ backend: stringValue('local'), config: stringValue('wrong') }), directory), /Invalid backend configuration/);
  await assert.rejects(readRemoteState(fields({ backend: stringValue('local'), config: objectValue(new Map()), defaults: tupleValue([]) }), directory), /Invalid default values/);
  await assert.rejects(readRemoteState(fields({ backend: stringValue('local'), workspace: stringValue('') }), directory), /valid path segment/);
  await assert.rejects(readRemoteState(fields({ backend: stringValue('local'), workspace: unknownValue() }), directory), /Invalid workspace for remote state/);
});

test('remote state decodes typed outputs, clears default marks, and reports missing or invalid state', async (t) => {
  const directory = stateFile(t, {
    typed: { value: ['one', 'two'], type: ['tuple', ['string', 'string']] },
    value_only: { value: 'legacy', type: 'string' },
  });
  const config = fields({
    backend: stringValue('local'),
    config: fields({ path: stringValue('remote.tfstate') }),
    defaults: fields({
      nested: withSensitive(fields({ secret: stringValue('fallback', true) }), true),
      sequence: withSensitive(tupleValue([stringValue('fallback item', true)]), true),
      deferred: unknownValue(stringType),
    }),
  });
  const value = await readRemoteState(config, directory);
  const outputs = value.value.get('outputs');
  assert.deepEqual([...outputs.value.keys()].sort(), ['deferred', 'nested', 'sequence', 'typed', 'value_only']);
  assert.equal(outputs.value.get('typed').type.kind, 'tuple');
  assert.deepEqual(outputs.value.get('typed').value.map((item) => item.value), ['one', 'two']);
  assert.equal(outputs.value.get('nested').sensitive, false);
  assert.equal(outputs.value.get('nested').value.get('secret').sensitive, false);
  assert.equal(outputs.value.get('sequence').sensitive, false);
  assert.equal(outputs.value.get('sequence').value[0].sensitive, false);
  assert.equal(outputs.value.get('deferred').state, 'unknown');

  const missingDirectory = mkdtempSync(join(tmpdir(), 'terraform-remote-missing-'));
  t.after(() => rmSync(missingDirectory, { recursive: true, force: true }));
  await assert.rejects(readRemoteState(remoteConfig(), missingDirectory), /Unable to find remote state/);

  const malformedDirectory = stateFile(t, {}, 'malformed.tfstate');
  writeFileSync(join(malformedDirectory, 'remote.tfstate'), '{ invalid');
  await assert.rejects(readRemoteState(remoteConfig(), malformedDirectory), /Unable to read remote state/);

  const invalidOutputDirectory = stateFile(t, { invalid: { type: 'string' } });
  await assert.rejects(readRemoteState(remoteConfig(), invalidOutputDirectory), /Unable to read remote state|Invalid remote state output/);

  const primitiveOutputDirectory = stateFile(t, { invalid: 'not an object' });
  await assert.rejects(readRemoteState(remoteConfig(), primitiveOutputDirectory), /Invalid remote state output/);
});

test('remote state equality checks object shape, nulls, values, and sensitive marks', () => {
  const plain = fields({ value: stringValue('same'), optional: nullValue() });
  const same = fields({ value: stringValue('same'), optional: nullValue() });
  assert.equal(remoteStateValuesEqual(plain, same), true);
  assert.equal(remoteStateValuesEqual(plain, fields({ value: stringValue('same') })), false);
  assert.equal(remoteStateValuesEqual(plain, fields({ value: stringValue('different'), optional: nullValue() })), false);
  assert.equal(remoteStateValuesEqual(plain, withSensitive(same, true)), false);
  assert.equal(remoteStateValuesEqual(unknownValue({ kind: 'object', attributes: new Map() }), same), false);
  assert.equal(remoteStateValuesEqual(stringValue('not object'), same), false);
  assert.equal(remoteStateValuesEqual(plain, stringValue('not object')), false);
  assert.equal(remoteStateValuesEqual(fields({ value: unknownValue(dynamicType) }), fields({ value: stringValue('same') })), false);
});
