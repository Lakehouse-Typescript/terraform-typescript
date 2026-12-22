import assert from 'node:assert/strict';
import test from 'node:test';
import { parseStateShowJson, renderStateHuman, renderStateShowHuman } from '../dist/state/human-output.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';

test('renders human-readable state values, nested blocks, and sensitive fields', () => {
  const childSchema = {
    attributes: new Map([
      ['name', { type: { kind: 'string' }, sensitive: false, writeOnly: false }],
      ['password', { type: { kind: 'string' }, sensitive: false, writeOnly: false }],
    ]),
    nestedBlocks: new Map(),
  };
  const schema = {
    attributes: new Map([
      ['name', { type: { kind: 'string' }, sensitive: false, writeOnly: false }],
      ['secret', { type: { kind: 'string' }, sensitive: true, writeOnly: false }],
      ['set_values', { type: { kind: 'set' }, sensitive: false, writeOnly: false }],
      ['write_only', { type: { kind: 'string' }, sensitive: true, writeOnly: true }],
      ['optional_write_only', { type: { kind: 'string' }, sensitive: false, writeOnly: true }],
    ]),
    nestedBlocks: new Map([
      ['single', { mode: 'single', schema: childSchema }],
      ['group', { mode: 'group', schema: childSchema }],
      ['servers', { mode: 'list', schema: childSchema }],
      ['labels', { mode: 'map', schema: childSchema }],
      ['entries', { mode: 'set', schema: childSchema }],
      ['empty', { mode: 'list', schema: childSchema }],
    ]),
  };
  const valuesSource = JSON.stringify({
    name: 'service',
    secret: 'hidden',
    set_values: ['private', 'public'],
    write_only: null,
    optional_write_only: null,
    'bad key': 9007199254740993,
    empty_array: [],
    empty_object: {},
    omitted: null,
    single: { name: 'one', password: 'secret' },
    group: { name: 'grouped' },
    servers: [{ name: 'east' }, { name: 'west' }],
    labels: { stable: { name: 'green' }, primitive: 'ignored' },
    entries: [{ name: 'masked' }],
    empty: [],
  }).replace('9007199254740992', '9007199254740993');
  const values = parseStateShowJson(valuesSource);
  const output = renderStateShowHuman('example_service.web', {
    mode: 'managed', type: 'example_service', name: 'web', values,
    sensitive_values: {
      secret: true,
      set_values: [true, false],
      single: true,
      servers: [{ password: true }, {}],
      labels: { stable: { password: true } },
      entries: [{ password: true }],
    },
  }, schema);

  assert.match(output, /# example_service\.web:/u);
  assert.match(output, /"bad key"\s+= 9007199254740993/u);
  assert.match(output, /secret\s+= \(sensitive value\)/u);
  assert.match(output, /write_only\s+= \(sensitive, write-only attribute\)/u);
  assert.match(output, /optional_write_only\s+= \(write-only attribute\)/u);
  assert.match(output, /single \{/u);
  assert.match(output, /At least one attribute in this block is \(or was\) sensitive/u);
  assert.match(output, /servers \{/u);
  assert.ok(output.includes('labels "stable" {'));
  assert.ok(output.includes('labels "primitive" {}'));
  assert.match(output, /entries \{/u);
  assert.match(output, /empty_array\s+= \[\]/u);
  assert.match(output, /empty_object\s+= \{\}/u);
  assert.doesNotMatch(output, /omitted\s+=/u);
  assert.throws(() => renderStateShowHuman('missing', { type: 'example_service' }), /missing its type or name/u);
  assert.throws(() => parseStateShowJson('{'), /state display values are invalid/u);
  assert.match(renderStateShowHuman('data.example.item', {
    mode: 'data', type: 'terraform_data', name: 'item', values: { empty_array: [], empty_object: {} },
  }), /data "terraform_data" "item"/u);
});

test('renders recursive state resources and outputs, or an empty state', () => {
  const empty = parseStateFile(emptyStateSource());
  assert.ok(empty.state);
  assert.equal(renderStateHuman(empty.state, new Map(), new Map()), 'No state.\n');

  const parsed = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: 'state-human-output',
    outputs: { answer: { value: 42, type: 'number', sensitive: false } },
    resources: [
      {
        module: 'module.child',
        mode: 'managed', type: 'terraform_data', name: 'item',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{ schema_version: 0, attributes: { id: 'saved', input: 'hello', output: 'hello' }, dependencies: [] }],
      },
      {
        mode: 'data', type: 'terraform_remote_state', name: 'remote',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{ schema_version: 0, attributes: { backend: 'local', config: {}, defaults: null, outputs: {}, workspace: 'default' }, dependencies: [] }],
      },
      {
        mode: 'managed', type: 'terraform_data', name: 'empty',
        provider: 'provider["terraform.io/builtin/terraform"]',
        instances: [{ schema_version: 0, attributes: null, dependencies: [] }],
      },
    ],
  }));
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.state);
  const output = renderStateHuman(parsed.state, new Map(), new Map());
  assert.match(output, /module\.child\.terraform_data\.item/u);
  assert.match(output, /data "terraform_remote_state" "remote"/u);
  assert.match(output, /Outputs:\n\nanswer = 42/u);
  const simpleSchema = { attributes: new Map(), nestedBlocks: new Map() };
  const schemas = new Map([['terraform.io/builtin/terraform', {
    resources: new Map([['terraform_data', simpleSchema]]),
    dataSources: new Map([['terraform_remote_state', simpleSchema]]),
  }]]);
  assert.match(renderStateHuman(parsed.state, new Map(), schemas), /resource "terraform_data" "empty" \{/u);
});
