import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { validateListArguments, validateListBlock } from '../dist/operations/query.js';
import { objectValue, stringType, unknownValue } from '../dist/runtime/value.js';

function listBlock(body = '', labels = '"example_item" "items"') {
  const parsed = parseHcl(`list ${labels} {\n${body}\n}`, 'list-validation.tfquery.hcl');
  assert.deepEqual(parsed.diagnostics, []);
  const block = parsed.body.items.find((item) => item.kind === 'block');
  assert.ok(block);
  return block;
}

test('validates list block names, allowed arguments, and block structure', () => {
  validateListBlock(listBlock('provider = example\nconfig { filter = "one" }'));
  assert.throws(() => validateListBlock(listBlock('provider = example', 'list')), /type and a valid name label/);
  assert.throws(() => validateListBlock(listBlock('provider = example', 'list "example_item" "bad-name"')),
    /type and a valid name label/);
  assert.throws(() => validateListBlock(listBlock('provider = example\nunsupported = true')),
    /Unsupported list argument/);
  assert.throws(() => validateListBlock(listBlock('provider = example\nconfig "extra" {}')),
    /at most one config block/);
  assert.throws(() => validateListBlock(listBlock('provider = example\nconfig {}\nconfig {}')),
    /at most one config block/);
  assert.throws(() => validateListBlock(listBlock('')), /requires a provider reference/);
  assert.throws(() => validateListBlock(listBlock('provider = example\ncount = 1\nfor_each = {}')),
    /cannot set both count and for_each/);

  const duplicate = listBlock('provider = example');
  const provider = duplicate.body.items.find((item) => item.kind === 'attribute' && item.name === 'provider');
  assert.ok(provider);
  assert.throws(() => validateListBlock({
    ...duplicate,
    body: { ...duplicate.body, items: [...duplicate.body.items, provider] },
  }), /declared more than once/);
});

test('validates list argument values and skips unknown values', () => {
  validateListArguments(listBlock('provider = example'), {});
  const unknownScope = { var: objectValue(new Map([['value', unknownValue(stringType)]])) };
  validateListArguments(listBlock('provider = example\nfor_each = var.value'), unknownScope);
  validateListArguments(listBlock('provider = example\nlimit = 2\ncount = 1\ninclude_resource = true\nfor_each = { blue = "west" }'), {});
  validateListArguments(listBlock('provider = example\nfor_each = toset(["blue"])'), {});

  for (const body of [
    'limit = null',
    'count = "many"',
    'limit = 1.5',
    'limit = -1',
    'count = 9223372036854775808',
    'include_resource = "maybe"',
    'for_each = ["blue"]',
  ]) assert.throws(() => validateListArguments(listBlock(`provider = example\n${body}`), {}), Error, body);

  assert.throws(() => validateListArguments(listBlock('provider = example\nlimit = null'), {}), /cannot be null/);
  assert.throws(() => validateListArguments(listBlock('provider = example\ncount = 1.5'), {}), /whole number/);
  assert.throws(() => validateListArguments(listBlock('provider = example\nlimit = -1'), {}), /non-negative/);
  assert.throws(() => validateListArguments(listBlock('provider = example\ninclude_resource = "maybe"'), {}), /cannot be converted/);
  assert.throws(() => validateListArguments(listBlock('provider = example\nfor_each = ["blue"]'), {}), /map or a set/);
});
