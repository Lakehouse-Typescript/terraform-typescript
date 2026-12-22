import assert from 'node:assert/strict';
import test from 'node:test';
import {
  removeProviderDataState,
  throwProviderDiagnostics,
  updateProviderDataState,
  updateProviderResourceState,
} from '../dist/operations/provider-apply.js';
import { parseStateFile } from '../dist/state/statefile.js';
import {
  objectValue,
  stringType,
  stringValue,
  unknownValue,
} from '../dist/runtime/value.js';

const source = 'registry.terraform.io/example/test';

function state(resources = [], { serial = 4, lineage = 'lineage' } = {}) {
  const parsed = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.9.0',
    serial,
    lineage,
    outputs: {},
    resources,
  }));
  assert.ok(parsed.state, parsed.diagnostics.map((item) => item.summary).join('\n'));
  return parsed.state;
}

function alteredState(initial, updateDocument) {
  const document = structuredClone(initial.document);
  updateDocument(document);
  return { ...initial, document };
}

function stringNode(value, range) {
  return { kind: 'string', value, range };
}

function resourceSchema(attributes = []) {
  const schemaAttributes = new Map(attributes.map((item) => [item.name, item]));
  return {
    version: 6,
    attributes: schemaAttributes,
    nestedBlocks: new Map(),
    valueType: { kind: 'object', attributes: new Map(attributes.map((item) => [item.name, item.type])) },
  };
}

function attribute(name, type, overrides = {}) {
  return {
    name,
    type,
    required: false,
    optional: true,
    computed: false,
    sensitive: false,
    writeOnly: false,
    ...overrides,
  };
}

function object(entries) {
  return objectValue(new Map(Object.entries(entries)));
}

function resourceOperation(overrides = {}) {
  return {
    source,
    provider_local_name: 'test',
    type_name: 'test_item',
    resource_name: 'example',
    schema_version: 6,
    dependencies: [],
    ...overrides,
  };
}

function dataOperation(overrides = {}) {
  return {
    source,
    provider_local_name: 'test',
    type_name: 'test_lookup',
    data_name: 'example',
    dependencies: [],
    ...overrides,
  };
}

test('updates an indexed resource while preserving deposed and sibling instances', () => {
  const initial = state([
    {
      module: 'module.child',
      mode: 'managed',
      type: 'test_item',
      name: 'example',
      provider: 'provider["registry.terraform.io/example/test"]',
      each: 'list',
      instances: [
        { index_key: 0, schema_version: 1, attributes: { id: 'zero' } },
        { index_key: 1, schema_version: 1, attributes: { id: 'old' } },
        { index_key: 1, deposed: 'old-deposed', schema_version: 1, attributes: { id: 'deposed' } },
      ],
    },
    {
      mode: 'managed', type: 'other_item', name: 'sibling',
      provider: 'provider["registry.terraform.io/example/test"]', instances: [],
    },
  ]);
  const schema = resourceSchema([
    attribute('id', stringType),
    attribute('secret', stringType, { sensitive: true }),
  ]);
  const result = JSON.parse(updateProviderResourceState(
    initial,
    resourceOperation({
      module_address: 'module.child',
      provider_module_address: 'module.providers',
      provider_alias: 'west',
      instance_key: { kind: 'number', value: 1 },
      each_mode: 'list',
      create_before_destroy: true,
      dependencies: ['terraform_data.base[0]', 'module.child.terraform_data.other', 'invalid-address'],
    }),
    object({ id: stringValue('new'), secret: stringValue('token') }),
    Buffer.from('private state'),
    schema,
    {
      schema: { version: 2 },
      value: object({ id: stringValue('identity') }),
    },
  ));

  assert.equal(result.serial, 5);
  assert.equal(result.lineage, 'lineage');
  assert.equal(result.resources.length, 2);
  const updated = result.resources.find((item) => item.module === 'module.child');
  assert.equal(updated.provider, 'module.providers.provider["registry.terraform.io/example/test"].west');
  assert.equal(updated.each, 'list');
  assert.deepEqual(updated.instances.map((item) => item.index_key), [0, 1, 1]);
  assert.equal(updated.instances[1].deposed, 'old-deposed');
  const created = updated.instances.at(-1);
  assert.equal(created.attributes.id, 'new');
  assert.ok(created.sensitive_attributes.length > 0);
  assert.equal(created.private, Buffer.from('private state').toString('base64'));
  assert.deepEqual(created.dependencies, ['module.child.terraform_data.other', 'terraform_data.base']);
  assert.equal(created.create_before_destroy, true);
  assert.equal(created.identity_schema_version, 2);
  assert.deepEqual(created.identity, { id: 'identity' });
});

test('creates module resource instances and supports serial-free state writes', () => {
  const initial = state([], { serial: 8, lineage: '' });
  const schema = resourceSchema([attribute('id', stringType)]);
  const written = JSON.parse(updateProviderResourceState(
    initial,
    resourceOperation({
      module_address: 'module.child',
      instance_key: { kind: 'string', value: 'blue' },
      each_mode: 'map',
    }),
    object({ id: stringValue('blue') }),
    Buffer.alloc(0),
    schema,
    undefined,
    false,
  ));

  assert.equal(written.serial, 8);
  assert.equal(written.lineage, '');
  assert.equal(written.resources[0].module, 'module.child');
  assert.equal(written.resources[0].each, 'map');
  assert.equal(written.resources[0].instances[0].index_key, 'blue');
  assert.equal(written.resources[0].instances[0].private, undefined);

  assert.throws(() => updateProviderResourceState(
    initial,
    resourceOperation(),
    unknownValue(stringType),
    Buffer.alloc(0),
    schema,
  ), /unknown state/);
});

test('deletes only the selected resource instance and adds missing lineage when needed', () => {
  const initial = state([
    {
      mode: 'managed', type: 'test_item', name: 'example',
      provider: 'provider["registry.terraform.io/example/test"]', each: 'map',
      instances: [
        { index_key: 'one', schema_version: 1, attributes: { id: 'one' } },
        { index_key: 'two', schema_version: 1, attributes: { id: 'two' } },
      ],
    },
  ], { lineage: '' });
  const schema = resourceSchema();
  const partial = JSON.parse(updateProviderResourceState(
    initial,
    resourceOperation({ instance_key: { kind: 'string', value: 'one' } }),
    null,
    Buffer.alloc(0),
    schema,
    undefined,
    false,
  ));
  assert.equal(partial.resources[0].instances.length, 1);
  assert.equal(partial.resources[0].instances[0].index_key, 'two');
  assert.equal(partial.serial, 4);
  assert.equal(partial.lineage, '');

  const removed = JSON.parse(updateProviderResourceState(
    state(partial.resources, { serial: partial.serial, lineage: partial.lineage ?? '' }),
    resourceOperation({ instance_key: { kind: 'string', value: 'two' } }),
    null,
    Buffer.alloc(0),
    schema,
  ));
  assert.deepEqual(removed.resources, []);
  assert.equal(removed.serial, 5);
  assert.match(removed.lineage, /^[0-9a-f-]{36}$/);
});

test('keeps module matches isolated and omits unsupported each modes when rewriting state', () => {
  const initial = state([
    {
      mode: 'managed', type: 'test_item', name: 'example',
      provider: 'provider["registry.terraform.io/example/test"]', each: 'custom',
      instances: [{ schema_version: 1, attributes: { id: 'before' } }],
    },
    {
      module: 'module.other',
      mode: 'managed', type: 'test_item', name: 'example',
      provider: 'provider["registry.terraform.io/example/test"]',
      instances: [{ schema_version: 1, attributes: { id: 'other' } }],
    },
  ]);
  const schema = resourceSchema([attribute('id', stringType)]);
  const result = JSON.parse(updateProviderResourceState(
    initial,
    resourceOperation(),
    object({ id: stringValue('after') }),
    Buffer.alloc(0),
    schema,
    undefined,
    false,
  ));

  assert.equal(result.resources.length, 2);
  assert.equal(result.resources.find((item) => item.module === undefined).each, undefined);
  assert.equal(result.resources.find((item) => item.module === 'module.other').instances[0].attributes.id, 'other');

  const isolated = JSON.parse(updateProviderResourceState(
    initial,
    resourceOperation({ module_address: 'module.child' }),
    object({ id: stringValue('child') }),
    Buffer.alloc(0),
    schema,
    undefined,
    false,
  ));
  assert.equal(isolated.resources.length, 3);
  assert.equal(isolated.resources.find((item) => item.module === 'module.child').instances[0].attributes.id, 'child');
});

test('handles malformed internal state document shapes defensively', () => {
  const initial = state();
  const invalidResources = alteredState(initial, (document) => {
    document.properties.find((property) => property.key === 'resources').value = stringNode('invalid', document.range);
  });
  assert.throws(() => updateProviderResourceState(
    invalidResources, resourceOperation(), object({ id: stringValue('one') }), Buffer.alloc(0), resourceSchema(),
  ), /State resources must be an array/u);
  assert.throws(() => updateProviderDataState(
    invalidResources, dataOperation(), object({ id: stringValue('one') }), resourceSchema(),
  ), /State resources must be an array/u);
  assert.throws(() => removeProviderDataState(
    invalidResources, { type_name: 'test_lookup', data_name: 'example' },
  ), /State resources must be an array/u);

  const scalarEntryState = alteredState(initial, (document) => {
    document.properties.find((property) => property.key === 'resources').value.items.push(stringNode('unexpected', document.range));
  });
  const withNewResource = JSON.parse(updateProviderResourceState(
    scalarEntryState, resourceOperation(), object({ id: stringValue('new') }), Buffer.alloc(0), resourceSchema(), undefined, false,
  ));
  assert.equal(withNewResource.resources[0], 'unexpected');
  assert.equal(withNewResource.resources[1].name, 'example');
  const withNewData = JSON.parse(updateProviderDataState(
    scalarEntryState, dataOperation(), object({ id: stringValue('new') }), resourceSchema(), false,
  ));
  assert.equal(withNewData.resources[0], 'unexpected');
  assert.equal(withNewData.resources[1].mode, 'data');
  assert.equal(JSON.parse(removeProviderDataState(scalarEntryState, {
    type_name: 'test_lookup', data_name: 'example',
  })).resources[0], 'unexpected');

  const invalidInstancesState = alteredState(state([{
    mode: 'managed', type: 'test_item', name: 'example',
    provider: 'provider["registry.terraform.io/example/test"]', instances: [],
  }]), (document) => {
    const resources = document.properties.find((property) => property.key === 'resources').value;
    resources.items[0].properties.find((property) => property.key === 'instances').value = stringNode('invalid', document.range);
  });
  const rewrittenInstances = JSON.parse(updateProviderResourceState(
    invalidInstancesState,
    resourceOperation(),
    object({ id: stringValue('new') }),
    Buffer.alloc(0),
    resourceSchema(),
    undefined,
    false,
  ));
  assert.equal(rewrittenInstances.resources[0].instances[0].attributes.id, 'new');

  const missingProviderState = alteredState(state([{
    mode: 'data', type: 'test_lookup', name: 'example',
    provider: 'provider["registry.terraform.io/example/test"]', each: 'list',
    instances: [
      { index_key: 0, schema_version: 1, attributes: { id: 'zero' } },
      { index_key: 1, schema_version: 1, attributes: { id: 'one' } },
    ],
  }]), (document) => {
    const resources = document.properties.find((property) => property.key === 'resources').value;
    resources.items[0].properties = resources.items[0].properties.filter((property) => property.key !== 'provider');
  });
  const partiallyRemoved = JSON.parse(removeProviderDataState(
    missingProviderState,
    { type_name: 'test_lookup', data_name: 'example', instance_key: { kind: 'number', value: 0 } },
    false,
  ));
  assert.equal(partiallyRemoved.resources[0].provider, '');
  assert.equal(partiallyRemoved.resources[0].instances[0].index_key, 1);

  const existingDataState = state([{
    mode: 'data', type: 'test_lookup', name: 'example',
    provider: 'provider["registry.terraform.io/example/test"]',
    instances: [{ schema_version: 1, attributes: { id: 'before' } }],
  }]);
  const updatedData = JSON.parse(updateProviderDataState(
    existingDataState,
    dataOperation(),
    object({ id: stringValue('after') }),
    resourceSchema([attribute('id', stringType)]),
    false,
  ));
  assert.equal(updatedData.serial, 4);
  assert.equal(updatedData.resources[0].instances[0].attributes.id, 'after');
  const createdModuleData = JSON.parse(updateProviderDataState(
    state(),
    dataOperation({ module_address: 'module.child', each_mode: 'list' }),
    object({ id: stringValue('child') }),
    resourceSchema([attribute('id', stringType)]),
    false,
  ));
  assert.equal(createdModuleData.resources[0].module, 'module.child');
  assert.equal(createdModuleData.resources[0].each, 'list');
  assert.throws(() => updateProviderDataState(
    state(),
    dataOperation({ schema_version: Number.NaN }),
    object({ id: stringValue('invalid version') }),
    resourceSchema([attribute('id', stringType)]),
  ), /Unable to encode provider state/u);
  assert.equal(JSON.parse(removeProviderDataState(existingDataState, {
    type_name: 'test_lookup', data_name: 'example', module_address: 'module.child',
  })).serial, 4);

  const moduleDataState = state([{
    module: 'module.child',
    mode: 'data', type: 'test_lookup', name: 'example',
    provider: 'provider["registry.terraform.io/example/test"]',
    instances: [{ schema_version: 1, attributes: { id: 'before' } }],
  }]);
  const fullyRemoved = JSON.parse(removeProviderDataState(moduleDataState, {
    type_name: 'test_lookup', data_name: 'example', module_address: 'module.child',
  }));
  assert.deepEqual(fullyRemoved.resources, []);
  assert.equal(fullyRemoved.serial, 5);

  const invalidInstanceState = alteredState(existingDataState, (document) => {
    const resources = document.properties.find((property) => property.key === 'resources').value;
    const instances = resources.items[0].properties.find((property) => property.key === 'instances').value;
    instances.items = [stringNode('invalid instance', document.range)];
  });
  const removedInvalidInstance = JSON.parse(removeProviderDataState(invalidInstanceState, {
    type_name: 'test_lookup', data_name: 'example',
  }, false));
  assert.deepEqual(removedInvalidInstance.resources[0].instances, ['invalid instance']);
});

test('updates indexed data state with schema defaults, dependencies, and provider aliases', () => {
  const initial = state([
    {
      module: 'module.child',
      mode: 'data', type: 'test_lookup', name: 'example',
      provider: 'provider["registry.terraform.io/example/test"]', each: 'map',
      instances: [
        { index_key: 'blue', schema_version: 1, attributes: { id: 'old' } },
        { index_key: 'red', schema_version: 1, attributes: { id: 'red' } },
      ],
    },
  ]);
  const schema = resourceSchema([
    attribute('id', stringType),
    attribute('token', stringType, { sensitive: true }),
  ]);
  const result = JSON.parse(updateProviderDataState(
    initial,
    dataOperation({
      module_address: 'module.child',
      provider_module_address: 'module.providers',
      provider_alias: 'west',
      instance_key: { kind: 'string', value: 'blue' },
      dependencies: ['data.test_source.base["west"]'],
    }),
    object({ id: stringValue('new'), token: stringValue('token') }),
    schema,
  ));

  assert.equal(result.serial, 5);
  assert.equal(result.resources.length, 1);
  const updated = result.resources[0];
  assert.equal(updated.provider, 'module.providers.provider["registry.terraform.io/example/test"].west');
  assert.equal(updated.each, 'map');
  assert.equal(updated.instances.length, 2);
  const blue = updated.instances.find((item) => item.index_key === 'blue');
  assert.equal(blue.schema_version, 6);
  assert.deepEqual(blue.dependencies, ['data.test_source.base']);
  assert.ok(blue.sensitive_attributes.length > 0);
  assert.equal(updated.instances.find((item) => item.index_key === 'red').attributes.id, 'red');
});

test('writes builtin remote state attributes and rejects incomplete data values', () => {
  const initial = state([], { lineage: '' });
  const schema = resourceSchema([]);
  const value = object({
    config: object({ bucket: stringValue('state-bucket') }),
    defaults: object({ region: stringValue('west') }),
    outputs: object({ url: stringValue('https://example.test') }),
  });
  const result = JSON.parse(updateProviderDataState(
    initial,
    dataOperation({ builtin: 'terraform_remote_state', source: 'terraform.io/builtin/terraform', schema_version: undefined }),
    value,
    schema,
  ));

  assert.equal(result.serial, 5);
  assert.match(result.lineage, /^[0-9a-f-]{36}$/);
  assert.equal(result.resources[0].instances[0].schema_version, 6);
  assert.equal(result.resources[0].instances[0].identity_schema_version, 0);
  assert.ok(result.resources[0].instances[0].attributes.outputs);
  assert.throws(() => updateProviderDataState(initial, dataOperation(), unknownValue(stringType), schema), /incomplete value/);
});

test('removes indexed data instances, preserves unmatched state, and avoids needless serial changes', () => {
  const initial = state([
    {
      mode: 'data', type: 'test_lookup', name: 'example',
      provider: 'provider["registry.terraform.io/example/test"]', each: 'list',
      instances: [
        { index_key: 0, schema_version: 1, attributes: { id: 'zero' } },
        { index_key: 1, schema_version: 1, attributes: { id: 'one' } },
      ],
    },
  ], { lineage: '' });
  const absent = JSON.parse(removeProviderDataState(initial, {
    type_name: 'other_lookup', data_name: 'example',
  }));
  assert.equal(absent.serial, 4);
  assert.equal(absent.resources.length, 1);
  assert.equal(absent.lineage, '');

  const partial = JSON.parse(removeProviderDataState(initial, {
    type_name: 'test_lookup',
    data_name: 'example',
    instance_key: { kind: 'number', value: 0 },
  }, false));
  assert.equal(partial.serial, 4);
  assert.deepEqual(partial.resources[0].instances.map((item) => item.index_key), [1]);

  const removed = JSON.parse(removeProviderDataState(
    state(partial.resources, { serial: partial.serial, lineage: partial.lineage ?? '' }),
    { type_name: 'test_lookup', data_name: 'example', instance_key: { kind: 'number', value: 1 } },
  ));
  assert.deepEqual(removed.resources, []);
  assert.equal(removed.serial, 5);
  assert.match(removed.lineage, /^[0-9a-f-]{36}$/);
});

test('reports provider diagnostics with defaults, addresses, and warning severity', () => {
  assert.doesNotThrow(() => throwProviderDiagnostics(undefined, source));
  assert.doesNotThrow(() => throwProviderDiagnostics([], source));
  assert.throws(() => throwProviderDiagnostics([null], source), /invalid diagnostic/);
  assert.throws(() => throwProviderDiagnostics([
    { severity: 'error', summary: 'failed', detail: 'specific reason' },
    { summary: 'also failed' },
  ], source, 'test_item.example'), (error) => {
    assert.match(error.message, /Provider registry\.terraform\.io\/example\/test for test_item\.example: failed: specific reason/);
    assert.match(error.message, /also failed/);
    return true;
  });

  const writes = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = function captureWarning(chunk, ...args) {
    writes.push(String(chunk));
    return true;
  };
  try {
    assert.doesNotThrow(() => throwProviderDiagnostics([
      { severity: 'WARNING', summary: 'slow response', detail: 'retry succeeded' },
    ], source, 'test_item.example'));
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.deepEqual(writes, [
    'Warning from provider registry.terraform.io/example/test for test_item.example: slow response: retry succeeded\n',
  ]);
  assert.throws(() => throwProviderDiagnostics([
    { severity: 'ERROR' },
  ], source), /Provider registry\.terraform\.io\/example\/test: Provider error/);
  const warningWrites = [];
  process.stderr.write = function captureAddresslessWarning(chunk) {
    warningWrites.push(String(chunk));
    return true;
  };
  try {
    throwProviderDiagnostics([{ severity: 'warning', summary: 'notice' }], source);
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.deepEqual(warningWrites, [
    'Warning from provider registry.terraform.io/example/test: notice\n',
  ]);
});
