import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclJson } from '../dist/hcl/json.js';
import {
  decodeJsonConfiguration,
  decodeJsonMockFile,
  decodeJsonQueryFile,
  decodeJsonStackConfiguration,
  decodeJsonTestFile,
  decodeProviderJsonBlocks,
} from '../dist/config/json-model.js';

function jsonValue(source) {
  const parsed = parseHclJson(source, 'configuration.tf.json');
  assert.deepEqual(parsed.diagnostics, []);
  return parsed.value;
}

test('reports malformed roots, labels, duplicate keys, and provider JSON block forms', () => {
  assert.match(decodeJsonConfiguration(undefined, 'empty.tf.json').diagnostics[0].summary, /object at the root/);
  assert.match(decodeJsonConfiguration(jsonValue('[]'), 'array.tf.json').diagnostics[0].summary, /object at the root/);

  const malformed = decodeJsonConfiguration(jsonValue(`{
    "locals": [],
    "moved": [1],
    "unsupported": {},
    "resource": [],
    "resource": {"example_item": {"item": 1}},
    "resource": {"example_item": {"same": {"name": "one", "name": "two"}, "same": {}}}
  }`), 'malformed.tf.json');
  assert.ok(malformed.diagnostics.some((diagnostic) => /locals value/.test(diagnostic.summary)));
  assert.ok(malformed.diagnostics.some((diagnostic) => /block value must be a JSON object/.test(diagnostic.summary)));
  assert.ok(malformed.diagnostics.some((diagnostic) => /Unknown top-level block/.test(diagnostic.summary)));
  assert.ok(malformed.diagnostics.some((diagnostic) => /label .* declared more than once/.test(diagnostic.summary)));
  assert.ok(malformed.diagnostics.some((diagnostic) => /argument .* defined more than once/.test(diagnostic.summary)));

  const providerMap = decodeJsonConfiguration(jsonValue('{"provider":{"example":1}}'), 'provider-map.tf.json');
  assert.match(providerMap.diagnostics[0].summary, /block values must be JSON objects/);
  const providerArray = decodeJsonConfiguration(jsonValue('{"provider":[1,{}, {"example":1}]}'), 'provider-array.tf.json');
  assert.ok(providerArray.diagnostics.some((diagnostic) => /entries must be JSON objects/.test(diagnostic.summary)));
  assert.ok(providerArray.diagnostics.some((diagnostic) => /require a provider type label/.test(diagnostic.summary)));
  assert.ok(providerArray.diagnostics.some((diagnostic) => /requires an object body/.test(diagnostic.summary)));
  assert.equal(decodeJsonConfiguration(jsonValue('{"provider":{"example":{"alias":"west"}}}'), 'provider.tf.json').diagnostics.length, 0);
  assert.equal(decodeJsonConfiguration(jsonValue('{"provider":[{"example":{"alias":"west"}}]}'), 'provider-array.tf.json').diagnostics.length, 0);
});

test('reports invalid nested blocks, keywords, provider references, and resource references', () => {
  const nested = decodeJsonConfiguration(jsonValue(`{
    "resource": {"example_item": {"item": {"lifecycle": [1], "provisioner": "local"}}}
  }`), 'nested.tf.json');
  assert.ok(nested.diagnostics.some((diagnostic) => /body of nested/.test(diagnostic.summary)));
  assert.ok(nested.diagnostics.some((diagnostic) => /label map for nested/.test(diagnostic.summary)));

  const run = decodeJsonTestFile(jsonValue(`{
    "run": {"basic": {"command": 1, "expect_failures": "bad"}}
  }`), 'invalid-test.tf.json');
  assert.ok(run.diagnostics.some((diagnostic) => /must be a keyword string/.test(diagnostic.summary)));
  assert.ok(run.diagnostics.some((diagnostic) => /must be an array of references/.test(diagnostic.summary)));

  const invalidKeyword = decodeJsonTestFile(jsonValue('{"run":{"basic":{"command":"not a keyword"}}}'), 'keyword.tf.json');
  assert.ok(invalidKeyword.diagnostics.some((diagnostic) => /Invalid keyword/.test(diagnostic.summary)));
  assert.equal(decodeJsonTestFile(jsonValue('{"run":{"basic":{"command":"apply"}}}'), 'valid-keyword.tf.json').diagnostics.length, 0);

  const references = decodeJsonConfiguration(jsonValue(`{
    "resource": {"terraform_data": {"item": {"depends_on": [4, "not a valid traversal"], "provider": 3}}}
  }`), 'references.tf.json');
  assert.ok(references.diagnostics.some((diagnostic) => /References in this JSON array must be strings/.test(diagnostic.summary)));
  assert.ok(references.diagnostics.some((diagnostic) => /Invalid reference/.test(diagnostic.summary)));
  assert.ok(references.diagnostics.some((diagnostic) => /provider reference must be a string/.test(diagnostic.summary)));
  const validReferences = decodeJsonConfiguration(jsonValue(`{
    "locals": {"items": [1, "two"]},
    "resource": {"terraform_data": {"item": {"depends_on": ["terraform_data.other"], "provider": "terraform"}}}
  }`), 'valid-references.tf.json');
  assert.equal(validReferences.diagnostics.length, 0);
});

test('decodes JSON configuration variants and handles invalid test roots', () => {
  assert.equal(decodeJsonConfiguration(jsonValue('{"locals":{"name":"value"}}'), 'config.tf.json').diagnostics.length, 0);
  assert.equal(decodeJsonTestFile(jsonValue('{"test":{},"run":{"basic":{}}}'), 'test.tftest.json').diagnostics.length, 0);
  assert.equal(decodeJsonMockFile(jsonValue('{"mock_resource":{"example_item":{"defaults":{"name":"value"}}}}'), 'mock.tfmock.hcl').diagnostics.length, 0);
  assert.equal(decodeJsonQueryFile(jsonValue('{"list":{"items":{"example":{}}}}'), 'query.tfquery.hcl').diagnostics.length, 0);
  assert.equal(decodeJsonStackConfiguration(jsonValue('{"stack":{"main":{}}}'), 'stack.tf.json').diagnostics.length, 0);
  assert.ok(decodeJsonTestFile(jsonValue('null'), 'null.tftest.json').diagnostics.length > 0);
});

test('decodes schema-defined JSON blocks and dynamic nested content', () => {
  const nestedSchema = {
    version: 0,
    attributes: new Map(),
    nestedBlocks: new Map(),
    valueType: { kind: 'object', attributes: new Map() },
  };
  const schema = {
    ...nestedSchema,
    nestedBlocks: new Map([['settings', {
      name: 'settings', mode: 'list', schema: nestedSchema, minItems: 0, maxItems: 0,
    }]]),
  };
  const json = decodeJsonConfiguration(jsonValue(`{
    "resource": {"example_item": {"item": {"settings": [{"name": "west"}]}}}
  }`), 'nested-schema.tf.json');
  const block = decodeProviderJsonBlocks(json.body.items[0], schema);
  assert.equal(block.body.items[0].type, 'settings');

  const dynamic = decodeJsonConfiguration(jsonValue(`{
    "resource": {"example_item": {"item": {"dynamic": {"settings": {
      "for_each": "\${var.regions}", "content": {"name": "west"}
    }}}}}
  }`), 'dynamic-schema.tf.json');
  const dynamicBlock = decodeProviderJsonBlocks(dynamic.body.items[0], schema);
  assert.equal(dynamicBlock.body.items[0].type, 'dynamic');

  const missingDynamic = decodeJsonConfiguration(jsonValue(`{
    "resource": {"example_item": {"item": {"dynamic": {"unknown": {
      "for_each": "[]", "content": {"name": "west"}
    }}}}}
  }`), 'missing-dynamic-schema.tf.json').body.items[0];
  const dynamicItem = missingDynamic.body.items.find((item) => item.kind === 'block' && item.type === 'dynamic');
  assert.ok(dynamicItem);
  dynamicItem.labels = [];
  const unrecognizedBlock = {
    ...dynamicItem,
    type: 'unrecognized',
    body: { ...dynamicItem.body, items: [] },
  };
  assert.doesNotThrow(() => decodeProviderJsonBlocks({
    ...missingDynamic,
    body: { ...missingDynamic.body, items: [dynamicItem, unrecognizedBlock] },
  }, schema));

  const invalid = decodeJsonConfiguration(jsonValue(`{
    "resource": {"example_item": {"item": {"settings": "west"}}}
  }`), 'invalid-schema.tf.json');
  const mapSchema = {
    ...schema,
    nestedBlocks: new Map([['settings', { ...schema.nestedBlocks.get('settings'), mode: 'map' }]]),
  };
  assert.throws(() => decodeProviderJsonBlocks(invalid.body.items[0], mapSchema), /label map for nested/);
});

test('decodes JSON comments and owner-specific expression fields', () => {
  const configuration = decodeJsonConfiguration(jsonValue(`{
    "//": "root comment",
    "terraform": {"required_version": ">= 1.0"},
    "provider": {
      "//": "provider comment",
      "example": {"//": "provider body", "alias": "west", "version": "1.0"},
      "example_array": [{"alias": "east"}]
    },
    "variable": {"enabled": {"default": true, "type": "bool", "description": null}},
    "module": {"child": {"source": "./child", "version": "1.0", "depends_on": ["terraform_data.ready"]}},
    "resource": {
      "//": "resource labels",
      "terraform_data": {
        "//": "resource names",
        "item": {
          "//": "resource body",
          "provider": "terraform",
          "depends_on": ["terraform_data.ready"],
          "lifecycle": {
            "ignore_changes": "all",
            "replace_triggered_by": ["terraform_data.ready"],
            "action_trigger": {"events": ["create"], "actions": ["action.example.run"], "on_failure": "continue"}
          },
          "provisioner": {"//": "provisioner labels", "local-exec": {"command": "true"}}
        }
      }
    },
    "output": {"result": {"value": "value", "description": "result", "depends_on": ["terraform_data.item"]}}
  }`), 'comments.tf.json');
  assert.deepEqual(configuration.diagnostics, []);

  const testFile = decodeJsonTestFile(jsonValue(`{
    "run": {"basic": {
      "command": "plan",
      "override_during": "plan",
      "expect_failures": ["var.missing"],
      "plan_options": {"mode": "normal", "replace": ["terraform_data.item"], "target": ["terraform_data.item"]},
      "override_resource": {"target": "terraform_data.item"},
      "override_data": {"target": "data.example_lookup.item"},
      "override_module": {"target": "module.child"},
      "assert": {"condition": "var.enabled", "error_message": "disabled"}
    }},
    "mock_provider": {"example": {
      "alias": "west",
      "source": "example/example",
      "mock_resource": {"example_item": {"item": {"defaults": {"name": "value"}}}},
      "mock_data": {"example_lookup": {"item": {"defaults": {"name": "value"}}}}
    }}
  }`), 'expressions.tftest.json');
  assert.deepEqual(testFile.diagnostics, []);

  const mockFile = decodeJsonMockFile(jsonValue(`{
    "mock_resource": {"example_item": {"item": {"defaults": {"name": "value"}}}},
    "mock_data": {"example_lookup": {"item": {"defaults": {"name": "value"}}}},
    "override_resource": {"example_item": {"item": {"target": "example_item.item"}}}
  }`), 'mock.tfmock.json');
  assert.deepEqual(mockFile.diagnostics, []);

  const queryFile = decodeJsonQueryFile(jsonValue(`{
    "provider": {"example": {"source": "example/example"}},
    "list": {"items": {"example": {"provider": "example", "config": {}, "dynamic": {"settings": {
      "for_each": "var.settings", "iterator": "entry", "content": {"name": "value"}
    }}}}}
  }`), 'query.tfquery.json');
  assert.deepEqual(queryFile.diagnostics, []);

  const stackFile = decodeJsonStackConfiguration(jsonValue(`{
    "component": {"main": {"source": "./component", "version": "1.0"}},
    "stack": {"main": {"source": "./stack", "version": "1.0"}},
    "provider": {"example": {"west": {"config": {"region": "west"}}}}
  }`), 'stack.tf.json');
  assert.deepEqual(stackFile.diagnostics, []);

  const missingRanges = jsonValue(`{
    "resource": {"terraform_data": {"item": {
      "provisioner": {"local-exec": {"command": "true"}}
    }}}
  }`);
  const resourceMap = missingRanges.properties.find((property) => property.key === 'resource').value;
  resourceMap.properties[0].range = undefined;
  resourceMap.properties[0].value.properties[0].range = undefined;
  const resourceBody = resourceMap.properties[0].value.properties[0].value;
  resourceBody.properties[0].value.properties[0].range = undefined;
  assert.deepEqual(decodeJsonConfiguration(missingRanges, 'missing-ranges.tf.json').diagnostics, []);
});
