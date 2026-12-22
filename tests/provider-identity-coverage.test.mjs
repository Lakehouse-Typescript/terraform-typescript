import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeDynamicValue,
  encodeDynamicValue,
} from '../dist/providers/dynamic-value.js';
import {
  identityBytes,
  identityEnvelope,
  readIdentityEnvelope,
  stateIdentityJson,
  stateIdentityValue,
} from '../dist/operations/provider-identity.js';
import { parseStateFile, stateInstances } from '../dist/state/statefile.js';
import { nullValue, objectValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';

const identityType = { kind: 'object', attributes: new Map([['id', stringType]]) };
const schema = { version: 2, valueType: identityType, importType: identityType };
const identity = (id) => objectValue(new Map([['id', stringValue(id)]]));

function instance(instanceProperties = {}) {
  const parsed = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.9.0',
    serial: 0,
    lineage: 'lineage',
    outputs: {},
    resources: [{
      mode: 'managed',
      type: 'example_item',
      name: 'item',
      provider: 'provider["registry.terraform.io/example/example"]',
      instances: [{ schema_version: 0, attributes: { id: 'id-one' }, ...instanceProperties }],
    }],
  }));
  assert.ok(parsed.state, parsed.diagnostics.map((item) => item.summary).join('\n'));
  return stateInstances(parsed.state)[0].instance;
}

test('reads and validates stored identity state shapes and versions', () => {
  const snapshot = (value) => {
    const result = stateIdentityJson(value);
    return result && { json: JSON.parse(result.json), version: result.version };
  };
  assert.equal(stateIdentityJson(instance()), undefined);
  assert.equal(stateIdentityJson(instance({ identity: null })), undefined);
  assert.deepEqual(snapshot(instance({ identity: { id: 'object-value' } })), {
    json: { id: 'object-value' }, version: 0n,
  });
  assert.deepEqual(snapshot(instance({ identity: '{"id":"string-value"}', identity_schema_version: 3 })), {
    json: { id: 'string-value' }, version: 3n,
  });
  assert.deepEqual(snapshot(instance({ identity: { id: 'version-string' }, identity_schema_version: '4' })), {
    json: { id: 'version-string' }, version: 4n,
  });

  assert.throws(() => stateIdentityJson(instance({ identity: '{invalid' })), /stored resource identity is invalid/u);
  assert.throws(() => stateIdentityJson(instance({ identity: '[]' })), /must be an object/u);
  assert.throws(() => stateIdentityJson(instance({ identity: 1 })), /must be an object/u);
  assert.throws(() => stateIdentityJson(instance({ identity: { id: 'one' }, identity_schema_version: 'v2' })),
    /identity version is invalid/u);
  assert.equal(stateIdentityValue('{"id":"id-one"}', schema).state, 'known');
  assert.throws(() => stateIdentityValue('{invalid', schema), /stored resource identity is invalid/u);
  assert.throws(() => stateIdentityValue('[]', schema), /stored resource identity is invalid/u);
});

test('encodes identity envelopes and reads JSON, null, and unknown protocol identities', () => {
  const known = identity('id-one');
  const encoded = identityEnvelope(known, schema);
  assert.deepEqual(readIdentityEnvelope(encoded, schema, 'example_item.item'), known);
  assert.equal(identityBytes(known, schema), Buffer.from(encoded.identity_data.msgpack).toString('base64'));
  assert.deepEqual(decodeDynamicValue({ msgpack: Buffer.from(identityBytes(known, schema), 'base64') }, schema.valueType), known);

  const jsonEnvelope = { identity_data: { json: Buffer.from('{"id":"from-json"}') } };
  assert.equal(readIdentityEnvelope(jsonEnvelope, schema, 'example_item.item').value.get('id').value, 'from-json');
  assert.equal(readIdentityEnvelope({ identity_data: encodeDynamicValue(nullValue(identityType), identityType) }, schema,
    'example_item.item'), undefined);
  assert.equal(readIdentityEnvelope(undefined, schema, 'example_item.item'), undefined);
  assert.equal(readIdentityEnvelope(null, schema, 'example_item.item'), undefined);
  assert.equal(readIdentityEnvelope('invalid envelope', schema, 'example_item.item'), undefined);
  assert.equal(readIdentityEnvelope({ identity_data: { msgpack: Buffer.alloc(0), json: Buffer.alloc(0) } }, schema,
    'example_item.item'), undefined);
  assert.equal(readIdentityEnvelope({}, undefined, 'example_item.item'), undefined);
  assert.throws(() => readIdentityEnvelope({ identity_data: encoded.identity_data }, undefined, 'example_item.item'),
    /without a schema/u);

  const unknownNested = objectValue(new Map([['id', unknownValue(stringType)]]));
  const nestedEnvelope = identityEnvelope(unknownNested, schema);
  assert.throws(() => readIdentityEnvelope(nestedEnvelope, schema, 'example_item.item'), /unknown identity/u);
  assert.equal(readIdentityEnvelope(nestedEnvelope, schema, 'example_item.item', true).state, 'known');
  const unknownWhole = { identity_data: encodeDynamicValue(unknownValue(identityType), identityType) };
  assert.throws(() => readIdentityEnvelope(unknownWhole, schema, 'example_item.item'), /unknown identity/u);
  assert.equal(readIdentityEnvelope(unknownWhole, schema, 'example_item.item', true).state, 'unknown');
});
