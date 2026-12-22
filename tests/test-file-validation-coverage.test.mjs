import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validateTestFiles } from '../dist/commands/test-file-validation.js';

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'terraform-test-validation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeTest(root, name, source) {
  const filename = join(root, name);
  mkdirSync(join(filename, '..'), { recursive: true });
  writeFileSync(filename, source);
  return filename;
}

async function validate(root, name, source) {
  writeTest(root, name, source);
  return validateTestFiles(root, 'tests');
}

test('discovers HCL and JSON tests, ignores other entries, and tolerates a missing test directory', async (t) => {
  const root = directory(t);
  mkdirSync(join(root, 'tests'));
  writeTest(root, 'root.tftest.hcl', 'run "root" {}');
  writeTest(root, 'tests/nested.tftest.json', '{"run":{"nested":{}}}');
  writeTest(root, 'ignored.tf', 'invalid = [');
  mkdirSync(join(root, 'tests', 'nested.tftest.hcl'));

  const result = await validateTestFiles(root, 'tests');
  assert.equal(result.sources.size, 2);
  assert.equal(result.diagnostics.length, 0);

  const withoutTests = directory(t);
  writeTest(withoutTests, 'main.tf', 'terraform {}');
  const empty = await validateTestFiles(withoutTests, 'tests');
  assert.equal(empty.diagnostics.length, 0);
  assert.equal(empty.sources.size, 0);
});

test('reports unreadable roots, malformed syntax, non-object JSON, and duplicate JSON properties', async (t) => {
  const missing = join(directory(t), 'missing');
  const missingResult = await validateTestFiles(missing, 'tests');
  assert.equal(missingResult.diagnostics[0].summary, 'Could not read Terraform test directory');

  const root = directory(t);
  mkdirSync(join(root, 'tests'));
  writeTest(root, 'tests/broken.tftest.hcl', 'run "broken" {');
  writeTest(root, 'tests/array.tftest.json', '[]');
  writeTest(root, 'tests/duplicates.tftest.json', '{"run":{"first":{}},"run":{"second":{}}}');
  writeTest(root, 'tests/bad-json.tftest.json', '{');
  const result = await validateTestFiles(root, 'tests');
  const summaries = result.diagnostics.map((diagnostic) => diagnostic.summary);
  assert(summaries.some((summary) => summary === 'Terraform test JSON must have an object at the root.'));
  assert(summaries.some((summary) => summary.includes('JSON property "run" is defined more than once.')));
  assert(summaries.includes("Expected '}' to close JSON object."));
  assert(summaries.includes('Expected closing brace to end the block.'));
});

test('validates test, run, provider, variables, and plan option blocks', async (t) => {
  const root = directory(t);
  const result = await validate(root, 'tests/blocks.tftest.hcl', `
unexpected = true
unsupported {}
test "label" {
  parallel = "not-bool"
  extra = true
}
test {
  parallel = true
}
run {
  command = "plan"
  skip_cleanup = true
  expect_failures = "not-a-list"
  state_key = {}
  providers = "not-an-object"
  extra = true
  backend {}
  unsupported {}
  assert {
    condition = true
    error_message = "message"
    nested {}
  }
  assert {}
  variables {
    nested {}
  }
  variables {}
  plan_options {
    mode = "normal"
    replace = "address"
    target = "address"
    extra = true
  }
  plan_options {}
  module {
    source = ""
    nested {}
  }
}
run "duplicate" {
  command = "quoted-plan"
}
run "duplicate" {
  command = plan
}
provider {} 
provider "example" {
  alias = var.alias
}
provider "example" {
  alias = var.alias
}
mock_provider {
  override_during = "plan"
  unsupported = true
  unknown_block {}
  mock_resource {
    defaults = {}
    override_during = "quoted"
    nested {}
  }
  mock_resource "example_item" {
    defaults = {}
    override_during = apply
  }
  mock_resource "example_item" {
    defaults = {}
  }
  override_resource {
    target = terraform_data.item
    values = {}
    nested {}
  }
}
mock_provider "example" {
  alias = "test"
  override_during = plan
}
variables "label" {
  nested {}
}
variables {}
`);
  const summaries = result.diagnostics.map((diagnostic) => diagnostic.summary);
  for (const expected of [
    'Attribute "unexpected" is not expected at the top level of a Terraform test file.',
    'Block type "unsupported" is not supported in a Terraform test file.',
    'The test block does not accept labels.',
    'Duplicate "test" block.',
    'Invalid parallel value',
    'Each run block requires a name label.',
    'Duplicate "run \\\"duplicate\\\"" block.',
    'Invalid run command',
    'Invalid expect_failures value',
    'Invalid state_key',
    'The providers argument must be an object of provider references.',
    'Invalid attribute',
    'Invalid block',
    'Invalid assert expression',
    'A variables block contains variable assignments only.',
    'Duplicate "variables" block.',
    'The replace argument must be a list of resource addresses.',
    'The target argument must be a list of resource or module addresses.',
    'Invalid plan mode',
    'A test provider alias must be a string literal.',
    'Duplicate "provider \\\"example.\\\"" block.',
    'A mock_provider block requires exactly one provider name label.',
    'Invalid override_during value',
    'Block type "unknown_block" is not expected in a mock_provider block.',
    'A mock_resource block requires exactly one type label.',
    'Duplicate "mock_resource \\\"example_item\\\"" block.',
    'A mock_resource block cannot contain nested blocks.',
    'Invalid test module source',
  ]) assert(summaries.includes(expected), `Missing diagnostic: ${expected}\n${summaries.join('\n')}`);
});

test('validates provider mappings, overrides, module sources, and valid keyword forms', async (t) => {
  const root = directory(t);
  const result = await validate(root, 'tests/mappings.tftest.hcl', `
run "invalid" {
  providers = {
    1 = 2
    "bad$$" = "not.a.provider.reference"
    "example" = example
    example = example
  }
  module {
    version = "1.0.0"
  }
  override_resource {
    values = {}
    override_during = "plan"
  }
  override_resource {
    target = data.example_lookup.item
    override_during = invalid
  }
  override_data {
    target = terraform_data.item
  }
  override_module {
    target = terraform_data.item
  }
}
override_resource {
  target = terraform_data.item
  values = {}
  override_during = plan
}
override_resource {
  target = terraform_data.item
  values = {}
}
override_data {
  target = terraform_data.item
  values = {}
}
override_module {
  target = terraform_data.item
  outputs = {}
  extra = true
}
override_module "extra" {}
run "valid" {
  command = apply
  parallel = true
  state_key = ""
  expect_failures = [var.expected, output.expected, check.expected, terraform_data.item, data.example_lookup.item]
  providers = {
    example = example.alias
    "example.other" = "example"
  }
  plan_options {
    mode = refresh-only
    refresh = false
    replace = []
    target = []
  }
  module {
    source = "./modules/fixture"
  }
  assert {
    condition = terraform_data.item.id != ""
    error_message = "missing"
  }
}
`);
  const summaries = result.diagnostics.map((diagnostic) => diagnostic.summary);
  for (const expected of [
    'A run provider mapping key must be a provider configuration reference.',
    'A run provider mapping value must be a provider configuration reference.',
    'Provider configuration "example" is mapped more than once.',
    'Invalid test module source',
    'Invalid override target',
    'Invalid override_during',
    'override_resource requires a target.',
    'Duplicate "override_resource terraform_data.item" block.',
    'override_module does not accept labels.',
  ]) assert(summaries.some((summary) => summary.includes(expected)), `Missing diagnostic: ${expected}\n${summaries.join('\n')}`);
  assert.equal(summaries.filter((summary) => summary.startsWith('Invalid')).length >= 3, true);
});
