import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function fixture(t, files) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-conditions-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const filename = join(directory, name);
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, content);
  }
  return directory;
}

function run(directory, args, executable = [process.execPath, cli]) {
  const result = spawnSync(executable[0], [...executable.slice(1), ...args], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
  });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}

function expectStatus(result, status) {
  assert.equal(result.status, status, result.output);
  return result.output;
}

function resources(directory) {
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  return state.resources.filter((resource) => resource.instances.length > 0)
    .map((resource) => resource.name).sort();
}

function installTestProviders(directory) {
  const initialized = process.env.TERRAFORM_TEST_PROVIDER_DIR;
  symlinkSync(join(initialized, '.terraform'), join(directory, '.terraform'), 'dir');
  copyFileSync(join(initialized, '.terraform.lock.hcl'), join(directory, '.terraform.lock.hcl'));
}

const postcondition = `resource "terraform_data" "first" {
  input = "bad"
  lifecycle {
    postcondition {
      condition = self.output == "good"
      error_message = "Output must be good."
    }
  }
}
resource "terraform_data" "next" {
  input = terraform_data.first.output
}
`;

test('output preconditions validate during planning', (t) => {
  const directory = fixture(t, { 'main.tf': `variable "allowed" { default = false }
output "result" {
  value = "hello"
  precondition {
    condition = var.allowed
    error_message = "Access is restricted."
  }
}
` });
  assert.match(expectStatus(run(directory, ['plan']), 1), /Module output value precondition failed: Access is restricted/);
  expectStatus(run(directory, ['plan', '-var=allowed=true']), 0);
});

test('conditions require a configuration reference', (t) => {
  const directory = fixture(t, { 'main.tf': `resource "terraform_data" "example" {
  lifecycle {
    precondition {
      condition = true
      error_message = "Always true."
    }
  }
}
` });
  assert.match(expectStatus(run(directory, ['validate', '-json']), 1), /must refer to an object/);
  assert.match(expectStatus(run(directory, ['plan']), 1), /must refer to an object/);
});

test('postconditions can refer to the whole self object', (t) => {
  const directory = fixture(t, { 'main.tf': `resource "terraform_data" "example" {
  input = "value"
  lifecycle {
    postcondition {
      condition = self != null
      error_message = "The resource must exist."
    }
  }
}
` });
  expectStatus(run(directory, ['validate']), 0);
  expectStatus(run(directory, ['apply', '-auto-approve']), 0);
});

test('JSON configuration supports lifecycle and output conditions', (t) => {
  const directory = fixture(t, { 'main.tf.json': JSON.stringify({
    variable: { allowed: { default: false } },
    resource: { terraform_data: { example: {
      input: 'value',
      lifecycle: { precondition: [{ condition: '${var.allowed}', error_message: 'Resource denied.' }] },
    } } },
    output: { result: {
      value: 'value',
      precondition: [{ condition: '${var.allowed}', error_message: 'Output denied.' }],
    } },
  }) });
  assert.match(expectStatus(run(directory, ['plan']), 1), /Resource precondition failed/);
  expectStatus(run(directory, ['apply', '-auto-approve', '-var=allowed=true']), 0);
});

test('a deferred precondition stops its resource after the dependency is saved', (t) => {
  const directory = fixture(t, { 'main.tf': `resource "terraform_data" "gate" { input = "bad" }
resource "terraform_data" "guarded" {
  input = "value"
  lifecycle {
    precondition {
      condition = terraform_data.gate.output == "good"
      error_message = "Gate is closed."
    }
  }
}
` });
  expectStatus(run(directory, ['plan']), 0);
  assert.match(expectStatus(run(directory, ['apply', '-auto-approve']), 1), /Resource precondition failed: Gate is closed/);
  assert.deepEqual(resources(directory), ['gate']);
});

test('a failed postcondition preserves state and stops downstream changes', (t) => {
  const directory = fixture(t, { 'main.tf': postcondition });
  expectStatus(run(directory, ['plan']), 0);
  assert.match(expectStatus(run(directory, ['apply', '-auto-approve']), 1), /Resource postcondition failed: Output must be good/);
  assert.deepEqual(resources(directory), ['first']);
});

test('saved plans retain deferred conditions', (t) => {
  const directory = fixture(t, { 'main.tf': postcondition });
  expectStatus(run(directory, ['plan', '-out=plan.json']), 0);
  assert.match(expectStatus(run(directory, ['apply', 'plan.json']), 1), /Resource postcondition failed/);
  assert.deepEqual(resources(directory), ['first']);
});

test('a no-op resource still gates downstream operations', (t) => {
  const directory = fixture(t, { 'main.tf': `resource "terraform_data" "guarded" { input = "stable" }
` });
  expectStatus(run(directory, ['apply', '-auto-approve']), 0);
  writeFileSync(join(directory, 'main.tf'), `resource "terraform_data" "gate" { input = "bad" }
resource "terraform_data" "guarded" {
  input = "stable"
  lifecycle {
    precondition {
      condition = terraform_data.gate.output == "good"
      error_message = "Gate is closed."
    }
  }
}
resource "terraform_data" "next" { input = terraform_data.guarded.id }
`);
  expectStatus(run(directory, ['plan']), 0);
  assert.match(expectStatus(run(directory, ['apply', '-auto-approve']), 1), /Resource precondition failed/);
  assert.deepEqual(resources(directory), ['gate', 'guarded']);
});

test('prevent_destroy covers replacement, scale-down, and destroy while configured', (t) => {
  const directory = fixture(t, { 'main.tf': `variable "instances" { default = 2 }
resource "terraform_data" "protected" {
  count = var.instances
  input = count.index
  lifecycle { prevent_destroy = true }
}
` });
  expectStatus(run(directory, ['apply', '-auto-approve']), 0);
  assert.match(expectStatus(run(directory, ['plan', '-replace=terraform_data.protected[0]']), 1), /prevent_destroy/);
  assert.match(expectStatus(run(directory, ['plan', '-var=instances=1']), 1), /prevent_destroy/);
  assert.match(expectStatus(run(directory, ['plan', '-destroy']), 1), /prevent_destroy/);
  writeFileSync(join(directory, 'main.tf'), '');
  expectStatus(run(directory, ['plan']), 0);
});

test('condition messages keep sensitive values out of diagnostics', (t) => {
  const directory = fixture(t, { 'main.tf': `variable "secret" {
  default = "private-message"
  sensitive = true
}
variable "allowed" { default = false }
output "result" {
  value = "hello"
  precondition {
    condition = var.allowed
    error_message = var.secret
  }
}
` });
  const output = expectStatus(run(directory, ['plan', '-json']), 1);
  assert.match(output, /precondition failed/);
  assert.doesNotMatch(output, /private-message/);
  const success = expectStatus(run(directory, ['plan', '-json', '-var=allowed=true']), 0);
  assert.match(success, /Error message refers to sensitive values/);
  assert.doesNotMatch(success, /private-message/);
});

test('saved plans omit ephemeral values used by conditions', (t) => {
  const directory = fixture(t, { 'main.tf': `variable "secret" {
  type = string
  sensitive = true
  ephemeral = true
}
output "result" {
  value = "ready"
  precondition {
    condition = length(var.secret) > 0
    error_message = "A value is required."
  }
}
` });
  expectStatus(run(directory, ['plan', '-var=secret=temporary-value', '-out=plan.json']), 0);
  assert.doesNotMatch(readFileSync(join(directory, 'plan.json'), 'utf8'), /temporary-value/);
  expectStatus(run(directory, ['apply', 'plan.json', '-var=secret=temporary-value']), 0);
});

test('invalid condition messages are rejected even when the condition passes', (t) => {
  const directory = fixture(t, { 'main.tf': `variable "allowed" { default = true }
output "result" {
  value = "value"
  precondition {
    condition = var.allowed
    error_message = []
  }
}
` });
  assert.match(expectStatus(run(directory, ['validate']), 1), /error_message must be a non-null string/);
  assert.match(expectStatus(run(directory, ['plan']), 1), /error_message must be a non-null string/);
});

test('refresh-only reports conditions as warnings', (t) => {
  const directory = fixture(t, { 'main.tf': `variable "allowed" { default = true }
resource "terraform_data" "example" {
  input = "value"
  lifecycle {
    precondition {
      condition = var.allowed
      error_message = "Pre failed."
    }
    postcondition {
      condition = self.output == "value" && var.allowed
      error_message = "Post failed."
    }
  }
}
output "result" {
  value = terraform_data.example.output
  precondition {
    condition = var.allowed
    error_message = "Output failed."
  }
}
` });
  expectStatus(run(directory, ['apply', '-auto-approve']), 0);
  const output = expectStatus(run(directory, ['plan', '-refresh-only', '-var=allowed=false', '-json']), 0);
  const warnings = output.trim().split('\n').map((line) => JSON.parse(line))
    .filter((entry) => entry.type === 'diagnostic').map((entry) => entry.diagnostic);
  assert.deepEqual(warnings.map((warning) => warning.severity), ['warning', 'warning', 'warning']);
  assert.match(expectStatus(run(directory, ['apply', '-refresh-only', '-auto-approve', '-var=allowed=false']), 1), /precondition failed/);
  expectStatus(run(directory, ['plan', '-destroy', '-var=allowed=false']), 0);
});

test('planned built-in values remain unknown until apply', (t) => {
  const directory = fixture(t, { 'main.tf': `resource "terraform_data" "example" { input = "value" }
output "result" { value = terraform_data.example.output }
` });
  expectStatus(run(directory, ['plan', '-out=plan.json']), 0);
  const plan = JSON.parse(expectStatus(run(directory, ['show', '-json', 'plan.json']), 0));
  const change = plan.resource_changes.find((entry) => entry.address === 'terraform_data.example').change;
  assert.equal(change.after_unknown.id, true);
  assert.equal(change.after_unknown.output, true);
  assert.equal(plan.output_changes.result.after_unknown, true);
  expectStatus(run(directory, ['apply', 'plan.json']), 0);
  const output = JSON.parse(expectStatus(run(directory, ['output', '-json']), 0));
  assert.equal(output.result.value, 'value');
});

test('child-module output preconditions are checked after inputs resolve', (t) => {
  const directory = fixture(t, {
    'main.tf': `resource "terraform_data" "source" { input = "bad" }
module "child" {
  source = "./child"
  value = terraform_data.source.output
}
output "result" { value = module.child.result }
`,
    'child/main.tf': `variable "value" { type = string }
output "result" {
  value = var.value
  precondition {
    condition = var.value == "good"
    error_message = "Child input must be good."
  }
}
`,
  });
  expectStatus(run(directory, ['init', '-input=false']), 0);
  expectStatus(run(directory, ['plan']), 0);
  assert.match(expectStatus(run(directory, ['apply', '-auto-approve']), 1), /Module output value precondition failed/);
  assert.deepEqual(resources(directory), ['source']);
});

test('no-op resource conditions gate child-module operations', (t) => {
  const directory = fixture(t, {
    'main.tf': `resource "terraform_data" "guarded" { input = "stable" }
`,
    'child/main.tf': `variable "value" { type = string }
resource "terraform_data" "next" { input = var.value }
`,
  });
  expectStatus(run(directory, ['apply', '-auto-approve']), 0);
  writeFileSync(join(directory, 'main.tf'), `resource "terraform_data" "gate" { input = "bad" }
resource "terraform_data" "guarded" {
  input = "stable"
  lifecycle {
    precondition {
      condition = terraform_data.gate.output == "good"
      error_message = "Gate is closed."
    }
  }
}
module "child" {
  source = "./child"
  value = terraform_data.guarded.id
}
`);
  expectStatus(run(directory, ['init', '-input=false']), 0);
  expectStatus(run(directory, ['plan']), 0);
  assert.match(expectStatus(run(directory, ['apply', '-auto-approve']), 1), /Resource precondition failed/);
  assert.deepEqual(resources(directory), ['gate', 'guarded']);
});

test('reference Terraform agrees on deferred postcondition failure and state', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => {
  const source = fixture(t, { 'main.tf': postcondition });
  const reference = fixture(t, { 'main.tf': postcondition });
  const executable = [process.env.TERRAFORM_REFERENCE];
  expectStatus(run(reference, ['init', '-input=false', '-no-color'], executable), 0);
  assert.equal(run(source, ['plan']).status, run(reference, ['plan', '-no-color'], executable).status);
  const actual = run(source, ['apply', '-auto-approve']);
  const expected = run(reference, ['apply', '-auto-approve', '-no-color'], executable);
  assert.equal(actual.status, expected.status);
  assert.match(actual.output, /postcondition failed/);
  assert.match(expected.output, /postcondition failed/);
  assert.deepEqual(resources(source), resources(reference));
});

test('provider-backed resources enforce postconditions after saving state', { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR }, (t) => {
  const directory = fixture(t, { 'main.tf': `terraform {
  required_providers {
    random = { source = "hashicorp/random", version = "~> 3.7" }
  }
}
resource "random_id" "first" {
  byte_length = 2
  lifecycle {
    postcondition {
      condition = length(self.hex) == 0
      error_message = "Hex must be empty."
    }
  }
}
resource "terraform_data" "next" { input = random_id.first.hex }
` });
  installTestProviders(directory);
  expectStatus(run(directory, ['validate']), 0);
  expectStatus(run(directory, ['plan', '-out=plan.json']), 0);
  assert.match(expectStatus(run(directory, ['apply', 'plan.json']), 1), /Resource postcondition failed: Hex must be empty/);
  assert.deepEqual(resources(directory), ['first']);
});

test('JSON ephemeral conditions run when the resource opens', { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR }, (t) => {
  const directory = fixture(t, {
    'main.tf': `terraform {
  required_providers {
    random = { source = "hashicorp/random", version = "~> 3.7" }
  }
}
`,
    'main.tf.json': JSON.stringify({
      ephemeral: { random_password: { example: {
        length: 8,
        lifecycle: { postcondition: [{ condition: '${length(self.result) == 0}', error_message: 'Expected empty.' }] },
      } } },
      output: { result: {
        value: 'ok',
        precondition: [{ condition: '${length(ephemeral.random_password.example.result) > 0}', error_message: 'No result.' }],
      } },
    }),
  });
  installTestProviders(directory);
  expectStatus(run(directory, ['validate']), 0);
  assert.match(expectStatus(run(directory, ['plan']), 1), /Resource postcondition failed: Expected empty/);
  const configuration = JSON.parse(readFileSync(join(directory, 'main.tf.json'), 'utf8'));
  configuration.ephemeral.random_password.example.lifecycle.postcondition[0].condition = '${length(self.result) > 0}';
  writeFileSync(join(directory, 'main.tf.json'), JSON.stringify(configuration));
  expectStatus(run(directory, ['apply', '-auto-approve']), 0);
});

test('data source postconditions run after deferred reads', { skip: !process.env.TERRAFORM_TEST_PROVIDER_DIR }, (t) => {
  const directory = fixture(t, {
    'main.tf': `terraform {
  required_providers {
    local = { source = "hashicorp/local", version = "~> 2.5" }
  }
}
resource "terraform_data" "gate" { input = "ready" }
data "local_file" "example" {
  filename = "payload.txt"
  depends_on = [terraform_data.gate]
  lifecycle {
    postcondition {
      condition = self.content == "good"
      error_message = "File must contain good."
    }
  }
}
resource "terraform_data" "next" { input = data.local_file.example.content }
`,
    'payload.txt': 'bad',
  });
  installTestProviders(directory);
  expectStatus(run(directory, ['validate']), 0);
  expectStatus(run(directory, ['plan']), 0);
  assert.match(expectStatus(run(directory, ['apply', '-auto-approve']), 1), /Resource postcondition failed: File must contain good/);
  assert.ok(resources(directory).includes('gate'));
  assert.ok(!resources(directory).includes('next'));
});
