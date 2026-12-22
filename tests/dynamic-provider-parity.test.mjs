import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/nested-schema-provider.mjs', import.meta.url));

test('dynamic provider plans and state interoperate with Terraform', { skip: process.platform === 'win32' }, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-dynamic-provider-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const platform = `${process.platform}_${process.arch === 'x64' ? 'amd64' : process.arch}`;
  const bin = join(directory, '.terraform/providers/registry.terraform.io/example/example/0.1.0', platform);
  mkdirSync(bin, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  writeFileSync(join(bin, 'terraform-provider-example_v0.1.0'),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(fixture)}' "$@"\n`, { mode: 0o755 });
  lockProviderFixture(directory);
  const config = join(directory, 'cli.tfrc');
  writeFileSync(config, `provider_installation {\n dev_overrides { "registry.terraform.io/example/example" = ${JSON.stringify(bin)} }\n direct {}\n}\n`);
  const run = (args, reference = false) => {
    const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath,
      reference ? args : [cli, ...args], {
        cwd: directory, encoding: 'utf8', timeout: 90_000,
        env: { ...process.env, TF_CLI_CONFIG_FILE: config, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
      });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  writeFileSync(join(directory, 'main.tf'), `
terraform {
  required_providers { example = { source = "example/example" } }
}
variable "secrets" {
  default = ["one", "two"]
  sensitive = true
}
provider "example" {
  dynamic "settings" {
    for_each = { primary = "provider-secret" }
    content {
      value = settings.value
      plain = "provider-plain"
    }
  }
}
resource "terraform_data" "source" { input = ["first", "second"] }
resource "example_item" "test" {
  name = "test"
  dynamic "replica" {
    for_each = var.secrets
    iterator = item
    content {
      value = item.value
      plain = "public"
    }
  }
  dynamic "rule" {
    for_each = { a = "one", b = "two" }
    labels = [rule.key]
    content { value = rule.value }
  }
  dynamic "tags" {
    for_each = terraform_data.source.output
    content {
      value = tags.value
      plain = "hidden-in-set"
    }
  }
}
resource "example_item" "hidden" {
  name = "hidden"
  tags {
    value = "set-secret"
    plain = "hidden-in-set"
  }
}
`);
  const plan = (reference = false) => {
    const filename = reference ? 'reference-plan' : 'native-plan';
    run(reference ? ['plan', '-out=' + filename] : ['plan', '-json', '-out=' + filename], reference);
    const value = JSON.parse(run(['show', '-json', filename], reference));
    delete value.timestamp;
    return value;
  };
  const initial = plan();
  const change = initial.resource_changes.find((entry) => entry.address === 'example_item.test').change;
  assert.equal(change.after_unknown.tags, true);
  assert.equal(change.after_sensitive.replica[0].plain, true);
  assert.deepEqual(Object.keys(change.after.rule), ['a', 'b']);
  if (process.env.TERRAFORM_REFERENCE) {
    assert.deepEqual(initial, plan(true));
    const block = (text, address) => {
      const start = text.indexOf(`  # ${address} will be created`);
      assert.ok(start >= 0);
      const end = text.indexOf('\n    }', start);
      assert.ok(end >= 0);
      return text.slice(start, end + 6);
    };
    const native = run(['show', '-no-color', 'native-plan']);
    const reference = run(['show', '-no-color', 'reference-plan'], true);
    for (const address of ['example_item.hidden', 'example_item.test']) {
      assert.equal(block(native, address), block(reference, address), address);
    }
  }
  assert.doesNotMatch(run(['show', 'native-plan']), /provider-secret|"one"|"two"|set-secret|hidden-in-set/);
  run(['apply', '-auto-approve', 'native-plan']);

  for (const args of [['show'], ['state', 'show', 'example_item.test']]) {
    const shown = run(args);
    assert.match(shown, /replica \{\n        plain = \(sensitive value\)/);
    assert.match(shown, /rule "a" \{/);
    assert.match(shown, /tags \{\n      # At least one attribute/);
    assert.doesNotMatch(shown, /set-secret|hidden-in-set/);
    if (process.env.TERRAFORM_REFERENCE) assert.equal(shown, run(args, true));
  }
  if (process.env.TERRAFORM_REFERENCE) {
    assert.deepEqual(JSON.parse(run(['show', '-json'])).values, JSON.parse(run(['show', '-json'], true)).values);
  }

  const statePath = join(directory, 'terraform.tfstate');
  const original = readFileSync(statePath, 'utf8');
  const state = JSON.parse(original);
  const instance = state.resources.find((resource) => resource.type === 'example_item' && resource.name === 'test').instances[0];
  assert.ok(instance.sensitive_attributes.some((path) => path.some((step) => step.type === 'index' && step.value.type === 'number')));
  assert.ok(instance.sensitive_attributes.some((path) => path.length === 1 && path[0].value === 'tags'));
  for (const path of instance.sensitive_attributes) {
    for (const step of path) if (step.type === 'index') step.value = step.value.value;
  }
  writeFileSync(statePath, JSON.stringify(state));
  try {
    const legacy = plan();
    assert.ok(legacy.resource_changes.every((entry) => entry.change.actions.includes('no-op')));
  } finally {
    writeFileSync(statePath, original);
  }
  const updated = plan();
  assert.ok(updated.resource_changes.every((entry) => entry.change.actions.includes('no-op')));
  if (process.env.TERRAFORM_REFERENCE) assert.deepEqual(updated, plan(true));

  writeFileSync(join(directory, 'main.tf'), '');
  writeFileSync(join(directory, 'main.tf.json'), JSON.stringify({
    terraform: { required_providers: { example: { source: 'example/example' } } },
    variable: { secrets: { default: ['one', 'two'], sensitive: true } },
    provider: { example: { dynamic: { settings: {
      for_each: { primary: 'provider-secret' }, content: { value: '${settings.value}', plain: 'provider-plain' },
    } } } },
    resource: {
      terraform_data: { source: { input: ['first', 'second'] } },
      example_item: { test: { name: 'test', dynamic: {
        replica: { for_each: '${var.secrets}', iterator: 'item', content: { value: '${item.value}', plain: 'public' } },
        rule: { for_each: { a: 'one', b: 'two' }, labels: ['${rule.key}'], content: { value: '${rule.value}' } },
        tags: { for_each: '${terraform_data.source.output}', content: { value: '${tags.value}', plain: 'hidden-in-set' } },
      } }, hidden: { name: 'hidden', tags: [{ value: 'set-secret', plain: 'hidden-in-set' }] } },
    },
  }));
  const jsonPlan = plan();
  assert.ok(jsonPlan.resource_changes.every((entry) => entry.change.actions.includes('no-op')));
  if (process.env.TERRAFORM_REFERENCE) assert.deepEqual(jsonPlan, plan(true));
});
