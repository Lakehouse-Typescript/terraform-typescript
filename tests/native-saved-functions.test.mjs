import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const reference = process.env.TERRAFORM_REFERENCE;
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const nestedProvider = fileURLToPath(new URL('./fixtures/nested-schema-provider.mjs', import.meta.url));

test('replays deterministic functions from native saved plans', { skip: !reference }, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-native-functions-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const run = (args, native = false) => {
    const result = spawnSync(native ? reference : process.execPath, native ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  writeFileSync(join(directory, 'main.tf'), `
locals {
  values = {
    numbers = [abs(-3), ceil(1.2), floor(2.8), max(1, 3), sum([1, 2])]
    range = range(3)
    strings = [core::upper("hello"), trim("  hi  ", " "), substr("hello", 1, 3), replace("hello", "l", "x")]
    checks = [startswith("hello", "he"), strcontains("hello", "ell"), can(regex("a", "abc"))]
    regex = regex("([a-z]+)([0-9]+)", "abc123")
    subnet = cidrsubnet("10.0.0.0/16", 8, 2)
    hash = sha256("hello")
    encoded = base64encode("hello")
    date = formatdate("YYYY-MM-DD", "2026-12-19T01:00:00Z")
    uuid = uuidv5("dns", "example.com")
    collection = sort(distinct(["b", "a", "b"]))
    json = jsonencode({ name = "hello" })
    yaml = yamlencode({ name = "hello" })
  }
}
resource "terraform_data" "item" { input = local.values }
output "values" { value = local.values }
output "stored" { value = terraform_data.item.output }
`);
  run(['init'], true);
  run(['plan', '-out=saved'], true);
  const planned = JSON.parse(run(['show', '-json', 'saved'], true)).planned_values.outputs.values.value;
  run(['apply', 'saved']);
  const outputs = JSON.parse(run(['output', '-json'], true));
  assert.deepEqual(outputs.values.value, planned);
  assert.deepEqual(outputs.stored.value, planned);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.resources.length, 1);
});

test('replays dynamic provider blocks from native saved plans', {
  skip: !reference || process.platform === 'win32',
}, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-native-dynamic-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const platform = process.platform + '_' + (process.arch === 'x64' ? 'amd64' : process.arch);
  const mirror = join(directory, 'mirror');
  const provider = join(mirror, 'registry.terraform.io/example/example/0.1.0', platform);
  mkdirSync(provider, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  writeFileSync(join(provider, 'terraform-provider-example_v0.1.0'),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(nestedProvider)}' "$@"\n`, { mode: 0o755 });
  const run = (args, native = false) => {
    const result = spawnSync(native ? reference : process.execPath, native ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  writeFileSync(join(directory, 'main.tf'), `
terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
provider "example" {
  dynamic "settings" {
    for_each = { primary = "configured" }
    content { value = settings.value }
  }
}
resource "terraform_data" "source" { input = ["first", "second"] }
resource "example_item" "item" {
  name = "item"
  dynamic "replica" {
    for_each = ["one", "two"]
    content { value = replica.value }
  }
  dynamic "rule" {
    for_each = { a = "alpha", b = "beta" }
    labels = [rule.key]
    content { value = rule.value }
  }
  dynamic "tags" {
    for_each = terraform_data.source.output
    content { value = tags.value }
  }
}
`);
  run(['init', '-plugin-dir=' + mirror], true);
  run(['plan', '-out=saved'], true);
  run(['apply', 'saved']);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  const item = state.resources.find((resource) => resource.type === 'example_item').instances[0].attributes;
  assert.deepEqual(item.replica.map((entry) => entry.value), ['one', 'two']);
  assert.deepEqual(Object.keys(item.rule).sort(), ['a', 'b']);
  assert.deepEqual(item.tags.map((entry) => entry.value).sort(), ['first', 'second']);
});
