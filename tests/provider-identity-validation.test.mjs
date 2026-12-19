import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { parseProviderProtocolSchema } from '../dist/providers/schema-model.js';
import { evaluateImportId, evaluateImportIdentity } from '../dist/operations/import-blocks.js';
import { convertValueToType } from '../dist/runtime/type-constraints.js';
import { objectValue, stringValue, toJsonText, withEphemeral } from '../dist/runtime/value.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';

function attribute(expression) {
  const parsed = parseHcl(`import {\n  value = ${expression}\n}\n`);
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.body.items[0].body.items[0];
}

test('converts import identities using required and optional schema attributes', () => {
  const schema = parseProviderProtocolSchema({ provider: { block: {} } }, { identity_schemas: {
    example_item: { version: '1', identity_attributes: [
      { name: 'id', type: Buffer.from('"string"'), required_for_import: true },
      { name: 'region', type: Buffer.from('"string"'), optional_for_import: true },
    ] },
  } }).resourceIdentities.get('example_item');
  const value = (expression) => evaluateExpression(attribute(expression).value);
  assert.equal(toJsonText(convertValueToType(value('{ id = 42, extra = "ignored" }'), schema.importType)),
    '{"id":"42","region":null}');
  assert.throws(() => convertValueToType(value('{ region = "eu" }'), schema.importType), /missing required attribute "id"/);
});

test('rejects sensitive and ephemeral import identifiers', () => {
  assert.throws(() => evaluateImportId(attribute('sensitive("secret")'), {}), /sensitive or ephemeral/);
  assert.throws(() => evaluateImportIdentity(attribute('{ id = sensitive("secret") }'), {}), /sensitive or ephemeral/);
  const scope = { secret: withEphemeral(stringValue('secret'), true),
    identity: objectValue(new Map([['id', withEphemeral(stringValue('secret'), true)]])) };
  assert.throws(() => evaluateImportId(attribute('secret'), scope), /sensitive or ephemeral/);
  assert.throws(() => evaluateImportIdentity(attribute('identity'), scope), /sensitive or ephemeral/);
});
