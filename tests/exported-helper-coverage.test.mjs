import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclJson } from '../dist/hcl/json.js';
import { formatPlannedAttributes } from '../dist/operations/planning.js';
import { providerTypeFromAttribute } from '../dist/providers/schema-model.js';
import { numberValue, stringValue } from '../dist/runtime/value.js';
import { renderSensitiveValuesJson } from '../dist/state/json-output.js';

test('formats planned attributes for empty and populated values', () => {
  assert.equal(formatPlannedAttributes(new Map()), '');
  assert.equal(formatPlannedAttributes(new Map([
    ['name', stringValue('one')],
    ['count', numberValue(2n)],
  ])), '    name = "one"\n    count = 2');
});

test('renders sensitive path masks from JSON attributes', () => {
  const attributes = parseHclJson('{"token":"secret","public":"visible"}').value;
  const paths = parseHclJson('[[{"type":"get_attr","value":"token"}]]').value;
  assert.ok(attributes);
  assert.ok(paths);
  assert.equal(renderSensitiveValuesJson(attributes, paths), '{"token":true}');
  assert.equal(renderSensitiveValuesJson(attributes, undefined), undefined);
});

test('converts provider attribute constraints to Terraform types', () => {
  assert.deepEqual(providerTypeFromAttribute({ name: 'value', type: Buffer.from('"string"') }), { kind: 'string' });
});
