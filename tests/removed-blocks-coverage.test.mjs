import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { parseStateFile } from '../dist/state/statefile.js';
import {
  buildRemovedProvisionerPlans,
  combineRemovedBlocks,
  finishRemovedBlocks,
  prepareRemovedBlockDefinitions,
  prepareRemovedBlocks,
} from '../dist/operations/removed-blocks.js';
import { PlanningError } from '../dist/operations/planning-error.js';

const provider = 'provider["terraform.io/builtin/terraform"]';

function makeState(resources = []) {
  const parsed = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 4,
    lineage: 'removed-block-tests',
    outputs: {},
    resources: resources.map(({ mode = 'managed', type = 'terraform_data', name, module, instances = [{}] }) => ({
      ...(module ? { module } : {}),
      mode,
      type,
      name,
      provider,
      instances: instances.map((instance) => ({
        schema_version: 0,
        attributes: { id: `${name}-id` },
        dependencies: [],
        ...instance,
      })),
    })),
  }));
  assert.equal(parsed.diagnostics.length, 0, parsed.diagnostics.map((item) => item.summary).join('\n'));
  assert.ok(parsed.state);
  return parsed.state;
}

function parseBlock(source) {
  const parsed = parseHcl(source, 'removed.tf');
  assert.equal(parsed.diagnostics.length, 0, parsed.diagnostics.map((item) => item.summary).join('\n'));
  const block = parsed.body.items.find((item) => item.kind === 'block' && item.type === 'removed');
  assert.ok(block);
  return block;
}

function removed(from, body = '') {
  return parseBlock(`removed {\n  from = ${from}\n${body}\n}`);
}

function removedSource(from, body = '') {
  return `removed {\n  from = ${from}\n${body}\n}`;
}

function forgottenBlock(from) {
  return removed(from, '  lifecycle {\n    destroy = false\n  }');
}

function prepare(source, state = makeState([{ name: 'item' }]), options = {}) {
  return prepareRemovedBlockDefinitions([parseBlock(source)], state, options.moduleAddress, options.includeAddress);
}

function prepareFrom(from, body = '', state = makeState([{ name: 'item' }]), options = {}) {
  return prepare(removedSource(from, body), state, options);
}

function duplicateAttribute(block, name, nestedBlockType) {
  if (!nestedBlockType) {
    const attribute = block.body.items.find((item) => item.kind === 'attribute' && item.name === name);
    assert.ok(attribute);
    return { ...block, body: { ...block.body, items: [...block.body.items, { ...attribute }] } };
  }
  const nested = block.body.items.find((item) => item.kind === 'block' && item.type === nestedBlockType);
  assert.ok(nested);
  const attribute = nested.body.items.find((item) => item.kind === 'attribute' && item.name === name);
  assert.ok(attribute);
  const duplicate = {
    ...nested,
    body: { ...nested.body, items: [...nested.body.items, { ...attribute }] },
  };
  return { ...block, body: { ...block.body, items: block.body.items.map((item) => item === nested ? duplicate : item) } };
}

function replaceFromExpression(block, expression) {
  const attribute = block.body.items.find((item) => item.kind === 'attribute' && item.name === 'from');
  assert.ok(attribute);
  const replacement = { ...attribute, value: expression };
  return { ...block, body: { ...block.body, items: block.body.items.map((item) => item === attribute ? replacement : item) } };
}

function expectPlanningError(action, message) {
  assert.throws(action, (error) => error instanceof PlanningError && error.message.includes(message));
}

function plan(overrides = {}) {
  return {
    format_version: 1,
    terraform_version: '1.17.3',
    directory: '/tmp',
    workspace: 'default',
    state_file: '/tmp/terraform.tfstate',
    prior_serial: '4',
    prior_lineage: 'removed-block-tests',
    changes: [],
    outputs_changed: false,
    changed: false,
    resulting_state: '{}',
    ...overrides,
  };
}

test('prepares an empty removed-block set without rewriting state', () => {
  const state = makeState([{ name: 'item' }]);
  const prepared = prepareRemovedBlockDefinitions([], state);
  assert.equal(prepared.state, state);
  assert.deepEqual(prepared.forgottenAddresses, []);
  assert.deepEqual(prepared.destroyAddresses, []);
  assert.equal(prepared.targetsByAddress.size, 0);

  const fromConfiguration = prepareRemovedBlocks({ files: [] }, state, true);
  assert.equal(fromConfiguration.state, state);
  assert.deepEqual(fromConfiguration.targets, []);
});

test('loads removed blocks from configuration and applies address filters', () => {
  const state = makeState([
    { name: 'item', instances: [{}, { index_key: 0 }, { index_key: 'blue' }] },
    { name: 'other' },
  ]);
  const config = { files: [{ parseResult: parseHcl(removedSource('terraform_data.item', '  lifecycle {\n    destroy = false\n  }')) }] };
  const all = prepareRemovedBlocks(config, state, false);
  assert.deepEqual(all.forgottenAddresses, [
    'terraform_data.item',
    'terraform_data.item["blue"]',
    'terraform_data.item[0]',
  ]);

  const selected = prepareRemovedBlocks(config, state, false, undefined, (address) => address.endsWith('[0]'));
  assert.deepEqual(selected.forgottenAddresses, ['terraform_data.item[0]']);
  assert.deepEqual(prepareRemovedBlocks(config, state, true).targets, []);
});

test('supports module prefixes, module subtree matches, and literal keyed addresses', () => {
  const state = makeState([
    { name: 'first', module: 'module.child["blue"]' },
    { name: 'second', module: 'module.child["blue"].module.nested' },
    { name: 'indexed', module: 'module.child[0]' },
    { name: 'third', module: 'module.child["red"]' },
    { name: 'root', module: 'module.child["red"]' },
    { name: 'root' },
  ]);
  const module = prepareRemovedBlockDefinitions([forgottenBlock('module.child["blue"]')], state);
  assert.deepEqual(module.forgottenAddresses, [
    'module.child["blue"].module.nested.terraform_data.second',
    'module.child["blue"].terraform_data.first',
  ]);
  const indexedModule = prepareRemovedBlockDefinitions([forgottenBlock('module.child[0]')], state);
  assert.deepEqual(indexedModule.forgottenAddresses, ['module.child[0].terraform_data.indexed']);

  const prefixed = prepareRemovedBlockDefinitions([forgottenBlock('terraform_data.root')], state, 'module.child["red"]');
  assert.deepEqual(prefixed.forgottenAddresses, ['module.child["red"].terraform_data.root']);
  expectPlanningError(() => prepareRemovedBlockDefinitions([removed('terraform_data.root')], state, 'module[0'), 'Invalid removed block module address');
});

test('rejects unsupported arguments, duplicate source attributes, and missing source', () => {
  expectPlanningError(() => prepare(removedSource('terraform_data.item', '  other = true')), 'Unsupported removed block argument');
  expectPlanningError(() => prepareRemovedBlockDefinitions([
    duplicateAttribute(removed('terraform_data.item'), 'from'),
  ], makeState([{ name: 'item' }])), 'specified more than once');
  expectPlanningError(() => prepare('removed {}'), 'requires the "from" argument');

  const state = makeState([{ name: 'item' }]);
  expectPlanningError(() => prepareRemovedBlockDefinitions([
    removed('terraform_data.item'),
    removed('terraform_data.item'),
  ], state), 'selected by more than one removed block');
});

test('validates removed lifecycle blocks and literal destroy values', () => {
  expectPlanningError(() => prepare(removedSource('terraform_data.item', '  lifecycle {}\n  lifecycle {}')), 'only one lifecycle block');
  expectPlanningError(() => prepare(removedSource('terraform_data.item', '  lifecycle {\n    custom {}\n  }')), 'Unsupported block "custom"');
  expectPlanningError(() => prepare(removedSource('terraform_data.item', '  lifecycle {\n    create_before_destroy = true\n  }')), 'Unsupported removed lifecycle argument');
  expectPlanningError(() => prepareRemovedBlockDefinitions([
    duplicateAttribute(removed('terraform_data.item', '  lifecycle {\n    destroy = true\n  }'), 'destroy', 'lifecycle'),
  ], makeState([{ name: 'item' }])), 'specified more than once');
  expectPlanningError(() => prepare(removedSource('terraform_data.item', '  lifecycle {\n    destroy = !true\n  }')), 'must be a literal boolean');

  const forgotten = prepareFrom('terraform_data.item', '  lifecycle {\n    destroy = false\n  }');
  assert.deepEqual(forgotten.forgottenAddresses, ['terraform_data.item']);
  assert.equal(forgotten.forgottenChanges[0].reason, 'removed block sets destroy = false');
});

test('validates connection and provisioner placement and block types', () => {
  expectPlanningError(() => prepare(removedSource('terraform_data.item', '  connection {}\n  connection {}')), 'only one connection block');
  expectPlanningError(() => prepare(removedSource('terraform_data.item', '  provider {}')), 'Unsupported block "provider"');
  expectPlanningError(() => prepare(removedSource('data.example_source.item', '  connection {}')), 'require a removed block that targets a managed resource');
  expectPlanningError(() => prepare(removedSource('module.child', '  provisioner "local-exec" {\n    when = destroy\n    command = "echo"\n  }')), 'require a removed block that targets a managed resource');
});

test('validates static addresses, target kinds, and index syntax', () => {
  const invalid = [
    ['"terraform_data.item"', 'static resource or module addresses'],
    ['terraform_data.item[*]', 'Splat expressions'],
    ['terraform_data.item[true]', 'indexes must be literal strings or whole numbers'],
    ['terraform_data.item[1.5]', 'numeric indexes must be non-negative whole numbers'],
    ['terraform_data.item[999999999999999999999999999999]', 'numeric indexes must be non-negative whole numbers'],
    ['terraform_data.item["key"][0]', 'Invalid index in removed block address'],
    ['terraform_data[0].item', 'Invalid index in removed block address'],
    ['data.example_source', 'must include a type and name'],
    ['data.example_source[0].item', 'data source indexes must follow the data source name'],
    ['terraform_data.item.extra', 'must include a resource type and name'],
    ['var.item', 'must identify a resource, data source, or module'],
    ['module[0]', 'Invalid index in removed block address'],
    ['module.child.module', 'must include a module name'],
    ['module.child.terraform_data[0].item', 'indexes must follow the resource name'],
    ['terraform_data.item[var.index]', 'indexes must be literal strings or whole numbers'],
    ['terraform_data.item[null]', 'indexes must be literal strings or whole numbers'],
  ];
  for (const [expression, message] of invalid) {
    expectPlanningError(() => prepare(removedSource(expression)), message);
  }

  const keyed = prepare('removed { from = terraform_data.item["key.with.dot"] }', makeState([
    { name: 'item', instances: [{ index_key: 'key.with.dot' }] },
  ]));
  assert.deepEqual(keyed.destroyAddresses, ['terraform_data.item["key.with.dot"]']);

  const quotedKey = 'key.with"quote';
  const quotedKeyAddress = `terraform_data.item[${JSON.stringify(quotedKey)}]`;
  const escapedKey = prepare(`removed { from = ${quotedKeyAddress} }`, makeState([
    { name: 'item', instances: [{ index_key: quotedKey }] },
  ]));
  assert.deepEqual(escapedKey.destroyAddresses, [quotedKeyAddress]);

  const groupedAddress = prepare('removed { from = (terraform_data.item) }');
  assert.deepEqual(groupedAddress.destroyAddresses, ['terraform_data.item']);

  const accessSource = removed('terraform_data.item');
  const accessAttribute = accessSource.body.items.find((item) => item.kind === 'attribute' && item.name === 'from');
  const accessExpression = {
    kind: 'access',
    expression: accessAttribute.value,
    steps: [{ kind: 'attribute', name: 'extra' }],
    range: accessAttribute.value.range,
  };
  expectPlanningError(() => prepareRemovedBlockDefinitions([
    replaceFromExpression(accessSource, accessExpression),
  ], makeState([{ name: 'item' }])), 'must include a resource type and name');
});

test('validates removed local-exec and remote-exec arguments', () => {
  const invalid = [
    ['provisioner "custom" {\n  when = destroy\n}', 'support the local-exec and remote-exec'],
    ['provisioner "local-exec" "extra" {\n  when = destroy\n  command = "echo"\n}', 'support the local-exec and remote-exec'],
    ['provisioner "local-exec" {\n  when = destroy\n  command = "echo"\n  unknown = true\n}', 'Unsupported local-exec argument'],
    ['provisioner "local-exec" {\n  command = "echo"\n}', 'must set when = destroy'],
    ['provisioner "local-exec" {\n  when = "destroy"\n  command = "echo"\n}', 'must set when = destroy'],
    ['provisioner "local-exec" {\n  when = destroy\n}', 'requires the command argument'],
    ['provisioner "local-exec" {\n  when = destroy\n  command = "echo"\n  on_failure = "retry"\n}', 'on_failure must be continue or fail'],
    ['provisioner "local-exec" {\n  when = destroy\n  command = "echo"\n  on_failure = 0\n}', 'on_failure must be continue or fail'],
    ['provisioner "local-exec" {\n  when = destroy\n  command = "echo"\n  connection {}\n  connection {}\n}', 'only one connection block'],
    ['provisioner "local-exec" {\n  when = destroy\n  command = "echo"\n  unknown {}\n}', 'Unsupported block "unknown"'],
    ['provisioner "remote-exec" {\n  when = destroy\n  inline = ["echo"]\n}', 'requires a connection block'],
    ['provisioner "remote-exec" {\n  when = destroy\n  connection {}\n}', 'exactly one of inline, script, or scripts'],
    ['provisioner "remote-exec" {\n  when = destroy\n  inline = ["echo"]\n  script = "run.sh"\n}', 'exactly one of inline, script, or scripts'],
  ];
  for (const [provisioner, message] of invalid) {
    expectPlanningError(() => prepare(removedSource('terraform_data.item', `  ${provisioner}`)), message);
  }
  const repeatedCommand = parseBlock(removedSource('terraform_data.item', '  provisioner "local-exec" {\n    when = destroy\n    command = "echo"\n  }'));
  expectPlanningError(() => prepareRemovedBlockDefinitions([
    duplicateAttribute(repeatedCommand, 'command', 'provisioner'),
  ], makeState([{ name: 'item' }])), 'specified more than once');

  const valid = prepare(`removed {
    from = terraform_data.item
    connection { host = "localhost" }
    provisioner "remote-exec" {
      when = destroy
      inline = ["echo done"]
    }
  }`);
  assert.deepEqual(valid.destroyAddresses, ['terraform_data.item']);
  assert.equal(valid.provisioners.length, 1);

  const variableFailure = prepare(removedSource('terraform_data.item', '  provisioner "local-exec" {\n    when = destroy\n    command = "echo done"\n    on_failure = continue\n  }'));
  assert.equal(variableFailure.provisioners.length, 1);
});

test('combines removed blocks and detects duplicate state ownership', () => {
  const state = makeState([{ name: 'first' }, { name: 'second' }]);
  const first = prepareRemovedBlockDefinitions([forgottenBlock('terraform_data.first')], state);
  const second = prepareRemovedBlockDefinitions([forgottenBlock('terraform_data.second')], state);
  const combined = combineRemovedBlocks([first, second], state);
  assert.deepEqual(combined.forgottenAddresses, ['terraform_data.first', 'terraform_data.second']);
  assert.equal(combined.state.resources.length, 0);

  const duplicate = prepareRemovedBlockDefinitions([forgottenBlock('terraform_data.first')], state);
  expectPlanningError(() => combineRemovedBlocks([first, duplicate], state), 'selected by more than one removed block');
  assert.equal(combineRemovedBlocks([], state).state, state);
});

test('reports malformed state when preparing or combining forgotten addresses', () => {
  const state = makeState([{ name: 'item' }]);
  const malformedState = {
    ...state,
    document: {
      ...state.document,
      properties: state.document.properties.filter((property) => property.key !== 'outputs'),
    },
  };
  const block = forgottenBlock('terraform_data.item');
  expectPlanningError(() => prepareRemovedBlockDefinitions([block], malformedState), 'Forgotten state is invalid');

  const prepared = prepareRemovedBlockDefinitions([block], state);
  expectPlanningError(() => combineRemovedBlocks([prepared], malformedState), 'Forgotten state is invalid');
});

test('marks forgotten and destroy changes and rejects incompatible plan actions', () => {
  const state = makeState([{ name: 'item' }]);
  const forgotten = prepareFrom('terraform_data.item', '  lifecycle {\n    destroy = false\n  }', state);
  const conflictActions = ['create', 'update', 'replace'];
  for (const action of conflictActions) {
    expectPlanningError(() => finishRemovedBlocks(plan({ changes: [{ address: 'terraform_data.item', action }] }), forgotten, state), 'is still configured or imported');
  }
  expectPlanningError(() => finishRemovedBlocks(plan({ data_reads: ['terraform_data.item'] }), forgotten, state), 'is still configured or imported');
  expectPlanningError(() => finishRemovedBlocks(plan({ imported_addresses: ['terraform_data.item'] }), forgotten, state), 'is still configured or imported');
  expectPlanningError(() => finishRemovedBlocks(plan({ changes: [{ address: 'terraform_data.item', action: 'update' }] }), forgotten, state), 'is still configured');
  expectPlanningError(() => finishRemovedBlocks(plan({ changes: [{ address: 'terraform_data.item', action: 'no-op' }] }), forgotten, state), 'is still configured');
  expectPlanningError(() => finishRemovedBlocks(plan({ data_reads: ['terraform_data.item'] }), forgotten, state), 'is still configured');

  const finished = finishRemovedBlocks(plan({ changes: [{ address: 'terraform_data.item', action: 'forget' }] }), forgotten, state);
  assert.equal(finished.changed, true);
  assert.deepEqual(finished.forgotten_addresses, ['terraform_data.item']);
  assert.equal(finished.prior_serial, '4');
  assert.equal(finished.prior_lineage, 'removed-block-tests');
  assert.equal(finishRemovedBlocks(plan(), prepareRemovedBlockDefinitions([], state), state).changes.length, 0);

  const mixedState = makeState([{ name: 'delete_me' }, { name: 'forget_me' }]);
  const destroy = prepareRemovedBlockDefinitions([removed('terraform_data.delete_me')], mixedState);
  const forget = prepareRemovedBlockDefinitions([forgottenBlock('terraform_data.forget_me')], mixedState);
  const combined = combineRemovedBlocks([destroy, forget], mixedState);
  const withBothKinds = finishRemovedBlocks(plan({
    changes: [{ address: 'terraform_data.delete_me', action: 'delete' }],
  }), combined, mixedState);
  assert.equal(withBothKinds.changes.find((change) => change.address === 'terraform_data.delete_me').reason, 'removed block');
});

test('requires matching destroy operations and recognizes supported delete plans', () => {
  const state = makeState([{ name: 'item' }]);
  const prepared = prepare('removed { from = terraform_data.item }', state);
  expectPlanningError(() => finishRemovedBlocks(plan(), prepared, state), 'cannot be planned for destruction');

  const byChange = finishRemovedBlocks(plan({ changes: [{ address: 'terraform_data.item', action: 'delete' }] }), prepared, state);
  assert.equal(byChange.changes[0].reason, 'removed block');

  const providerOperation = {
    type_name: 'terraform_data',
    resource_name: 'item',
    action: 'update',
    refresh_only: true,
  };
  const byProviderRefresh = finishRemovedBlocks(plan({ provider_operations: [providerOperation] }), prepared, state);
  assert.equal(byProviderRefresh.changes.length, 0);

  const nativeDelete = {
    type_name: 'terraform_data',
    resource_name: 'item',
    action: 'delete',
  };
  const byNativeDelete = finishRemovedBlocks(plan({ terraform_data_operations: [nativeDelete] }), prepared, state);
  assert.equal(byNativeDelete.changes.length, 0);
});

test('matches provider and built-in deletion operations for keyed module resources', () => {
  const state = makeState([{ name: 'item', module: 'module.child[0]', instances: [{ index_key: 'blue' }, { index_key: 0 }] }]);
  const stringKeyBlock = removed('terraform_data.item["blue"]');
  const stringKeyPrepared = prepareRemovedBlockDefinitions([stringKeyBlock], state, 'module.child[0]');
  const providerDelete = {
    module_address: 'module.child[0]',
    type_name: 'terraform_data',
    resource_name: 'item',
    instance_key: { kind: 'string', value: 'blue' },
    action: 'delete',
  };
  assert.equal(finishRemovedBlocks(plan({ provider_operations: [providerDelete] }), stringKeyPrepared, state).changes.length, 0);
  const providerNumberDelete = { ...providerDelete, instance_key: { kind: 'number', value: 0 } };

  const numberKeyBlock = removed('terraform_data.item[0]');
  const numberKeyPrepared = prepareRemovedBlockDefinitions([numberKeyBlock], state, 'module.child[0]');
  assert.equal(finishRemovedBlocks(plan({ provider_operations: [providerNumberDelete] }), numberKeyPrepared, state).changes.length, 0);
  const nativeDelete = {
    module_address: 'module.child[0]',
    resource_name: 'item',
    instance_key: { kind: 'number', value: 0 },
    action: 'delete',
  };
  assert.equal(finishRemovedBlocks(plan({ terraform_data_operations: [nativeDelete] }), numberKeyPrepared, state).changes.length, 0);
  const nativeStringDelete = { ...nativeDelete, instance_key: { kind: 'string', value: 'blue' } };
  assert.equal(finishRemovedBlocks(plan({ terraform_data_operations: [nativeStringDelete] }), stringKeyPrepared, state).changes.length, 0);
});

test('creates removed provisioner operations with root scopes and skips child scopes', () => {
  const state = makeState([{ name: 'item' }]);
  const block = parseBlock(removedSource('terraform_data.item', '  provisioner "local-exec" {\n    when = destroy\n    command = "echo done"\n  }'));
  const prepared = prepareRemovedBlockDefinitions([block], state);
  assert.deepEqual(buildRemovedProvisionerPlans(plan(), prepareRemovedBlockDefinitions([], state)), []);
  expectPlanningError(() => buildRemovedProvisionerPlans(plan(), prepared), 'require a saved expression scope');

  const built = buildRemovedProvisionerPlans(plan({ execution_scope: 'scope-1' }), prepared);
  assert.equal(built.length, 1);
  assert.equal(built[0].scope, 'scope-1');
  const rootPlan = plan({
    execution_scope: 'scope-2',
    changes: [{ address: 'terraform_data.item', action: 'delete' }],
  });
  assert.equal(finishRemovedBlocks(rootPlan, prepared, state).removed_provisioners[0].scope, 'scope-2');

  const childState = makeState([{ name: 'item', module: 'module.child' }]);
  const child = prepareRemovedBlockDefinitions([block], childState, 'module.child');
  assert.equal(child.provisioners.length, 1);
  assert.deepEqual(buildRemovedProvisionerPlans(plan({ execution_scope: 'scope-3' }), child), []);
  const childPlan = plan({
    execution_scope: 'scope-4',
    changes: [{ address: 'module.child.terraform_data.item', action: 'delete' }],
  });
  assert.equal(finishRemovedBlocks(childPlan, child, childState).removed_provisioners, undefined);
});

test('preserves outer connection blocks in remote provisioner plans', () => {
  const state = makeState([{ name: 'item' }]);
  const block = parseBlock(removedSource('terraform_data.item', `  connection {
    host = "localhost"
  }
  provisioner "remote-exec" {
    when = destroy
    inline = ["echo done"]
  }`));
  const prepared = prepareRemovedBlockDefinitions([block], state);
  const operations = buildRemovedProvisionerPlans(plan({ execution_scope: 'scope' }), prepared);
  assert.equal(operations.length, 1);
  assert.equal(operations[0].connection.type, 'connection');

  const innerConnection = parseBlock(removedSource('terraform_data.item', `  provisioner "remote-exec" {
    when = destroy
    inline = ["echo done"]
    connection {
      host = "localhost"
    }
  }`));
  assert.equal(prepareRemovedBlockDefinitions([innerConnection], state).provisioners.length, 1);
});

test('combines forgotten state with imported state and rejects malformed migrated state', () => {
  const state = makeState([{ name: 'item' }]);
  const prepared = prepareFrom('terraform_data.item', '  lifecycle {\n    destroy = false\n  }', state);
  const validImportedState = JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 6,
    lineage: 'imported',
    outputs: {},
    resources: [{
      mode: 'managed', type: 'terraform_data', name: 'item', provider,
      instances: [{ schema_version: 0, attributes: { id: 'new-id' }, dependencies: [] }],
    }],
  });
  const migrated = finishRemovedBlocks(plan({ imported_state: validImportedState }), prepared, state);
  assert.deepEqual(migrated.forgotten_addresses, ['terraform_data.item']);
  assert.equal(parseStateFile(migrated.forgotten_state).state.resources.length, 0);

  expectPlanningError(() => finishRemovedBlocks(plan({ imported_state: '{bad json' }), prepared, state), 'Imported state cannot be combined');
  const inconsistentPrepared = {
    ...prepareRemovedBlockDefinitions([], state),
    source: '{}',
    forgottenAddresses: ['terraform_data.item'],
  };
  expectPlanningError(() => finishRemovedBlocks(
    plan({ imported_addresses: ['terraform_data.item'] }), inconsistentPrepared, state,
  ), 'cannot be imported and removed');
});

test('does not claim malformed state addresses and validates destroy-address matches', () => {
  const malformedAddressState = makeState([
    { type: 'terraform_data[bad', name: 'item' },
    { type: 'terraform_data]', name: 'item' },
    { type: '', name: 'item' },
    { type: 'terraform_data', name: 'item["unterminated]' },
    { type: 'terraform_data', name: 'item["bad\\q"]' },
    { type: 'terraform_data', name: 'item[]' },
    { type: 'terraform_data', name: 'item[not-a-number]' },
    { type: 'terraform_data', name: 'item', instances: [{ index_key: 9007199254740992 }] },
  ]);
  const prepared = prepareRemovedBlockDefinitions([removed('terraform_data.item')], malformedAddressState);
  assert.deepEqual(prepared.forgottenAddresses, []);

  const keyedState = makeState([{ name: 'item', instances: [{ index_key: 0 }, { index_key: 'blue' }] }]);
  const selected = prepare('removed { from = terraform_data.item["blue"] }', keyedState);
  assert.deepEqual(selected.destroyAddresses, ['terraform_data.item["blue"]']);
});
