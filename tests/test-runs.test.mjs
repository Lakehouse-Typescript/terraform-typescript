import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;
const moveProvider = process.env.TERRAFORM_TEST_MOVE_PROVIDER;

function fixture(t, files) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-test-runs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(directory, name), content);
  return directory;
}

function run(directory, args, useReference = false, status = 0, extraEnv = {}) {
  const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1', ...extraEnv },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

function stateKeys(t, useReference) {
  const directory = fixture(t, {
    'main.tf': `
variable "label" { default = "A" }
resource "terraform_data" "example" {
  input = var.label
  provisioner "local-exec" {
    when = destroy
    command = "printf '%s' '\${self.input}' >> cleanup.log"
  }
}
output "id" { value = terraform_data.example.id }
`,
    'keys.tftest.hcl': `
run "first" { }
run "other" {
  state_key = "other"
  variables { label = "B" }
  assert {
    condition = output.id != run.first.id
    error_message = "states must differ"
  }
}
run "first_again" {
  state_key = ""
  assert {
    condition = output.id == run.first.id
    error_message = "default state must be shared"
  }
}
run "numeric" {
  state_key = 1
  variables { label = "C" }
  assert {
    condition = output.id != run.other.id
    error_message = "numeric state must differ"
  }
}
run "numeric_again" {
  state_key = "1"
  variables { label = "C" }
  assert {
    condition = output.id == run.numeric.id
    error_message = "numeric keys must match their string forms"
  }
}
`,
  });
  run(directory, ['init', '-no-color'], useReference);
  const result = run(directory, ['test', '-no-color'], useReference);
  assert.match(result.stdout, /Success! 5 passed, 0 failed/u);
  assert.equal(readFileSync(join(directory, 'cleanup.log'), 'utf8'), 'CAB');
}

function targeting(t, useReference) {
  const directory = fixture(t, {
    'main.tf': `
resource "terraform_data" "a" { input = "a" }
resource "terraform_data" "b" { input = terraform_data.a.output }
resource "terraform_data" "other" {
  input = "other"
  provisioner "local-exec" { command = "printf created > marker" }
}
`,
    'target.tftest.hcl': `
run "targeted" {
  plan_options { target = [terraform_data.b] }
  assert {
    condition = terraform_data.b.output == "a"
    error_message = "target dependencies must be applied"
  }
  assert {
    condition = terraform_data.b.output == "a" && !fileexists("marker")
    error_message = "untargeted resource was applied"
  }
}
run "all" {
  assert {
    condition = terraform_data.other.output == "other" && fileexists("marker")
    error_message = "remaining resource was not applied"
  }
}
`,
  });
  run(directory, ['init', '-no-color'], useReference);
  const result = run(directory, ['test', '-no-color'], useReference);
  assert.match(result.stdout, /Success! 2 passed, 0 failed/u);
  assert.match(result.stdout + result.stderr, /Resource targeting is in effect/u);
  assert.equal(existsSync(join(directory, 'marker')), true);
}

test('isolates state keys and cleans them up in reverse run order', (t) => stateKeys(t, false));
test('targets test plans and includes dependencies', (t) => targeting(t, false));
test('Terraform state key behavior', { skip: !reference }, (t) => stateKeys(t, true));
test('Terraform test targeting behavior', { skip: !reference }, (t) => targeting(t, true));

test('validates state keys and target lists', (t) => {
  const directory = fixture(t, {
    'main.tf': '',
    'invalid.tftest.hcl': 'run "invalid" {\n  state_key = var.key\n  plan_options { target = var.targets }\n}\n',
  });
  const result = run(directory, ['validate', '-no-color'], false, 1);
  assert.match(result.stdout + result.stderr, /Invalid state_key/u);
  assert.match(result.stdout + result.stderr, /target argument must be a list/u);
});

function parallelRuns(t, useReference) {
  const directory = fixture(t, {
    'main.tf': `
variable "label" { default = "" }
resource "terraform_data" "example" {
  triggers_replace = var.label
  provisioner "local-exec" {
    command = "sh rendezvous.sh \${var.label}"
  }
}
output "label" { value = var.label }
`,
    'rendezvous.sh': `#!/bin/sh
set -eu
case "$1" in
  alpha|beta)
    if [ "$1" = alpha ]; then other=beta; else other=alpha; fi
    touch "$1.started"
    i=0
    while [ ! -f "$other.started" ] && [ "$i" -lt 200 ]; do
      sleep 0.05
      i=$((i + 1))
    done
    test -f "$other.started"
    ;;
  alpha2) test -f alpha.done ;;
  barrier) test -f alpha2.done && test -f beta.done ;;
  gamma) test -f barrier.done ;;
esac
touch "$1.done"
`,
    'parallel.tftest.hcl': `
test { parallel = true }
run "alpha" {
  state_key = "alpha"
  variables { label = "alpha" }
}
run "beta" {
  state_key = "beta"
  variables { label = "beta" }
}
run "alpha_again" {
  state_key = "alpha"
  variables { label = "alpha2" }
}
run "barrier" {
  parallel = false
  state_key = "barrier"
  variables { label = "barrier" }
}
run "gamma" {
  state_key = "gamma"
  variables { label = "gamma" }
}
`,
  });
  run(directory, ['init', '-no-color'], useReference);
  const result = run(directory, ['test', '-no-color', '-run-parallelism=2'], useReference);
  assert.match(result.stdout, /5 passed, 0 failed/u);
  for (const label of ['alpha', 'beta', 'alpha2', 'barrier', 'gamma']) {
    assert.equal(existsSync(join(directory, label + '.done')), true, label);
  }
}

function forwardRuns(t, useReference) {
  const directory = fixture(t, {
    'main.tf': 'variable "value" { default = "initial" }\noutput "value" { value = var.value }\n',
    'forward.tftest.hcl': `
test { parallel = true }
variables { derived = run.producer.value }
run "consumer" {
  command = plan
  state_key = "consumer"
  variables { value = var.derived }
  assert {
    condition = output.value == "ready"
    error_message = "the producer output must be available"
  }
}
run "producer" {
  command = plan
  state_key = "producer"
  variables { value = "ready" }
}
`,
  });
  run(directory, ['init', '-no-color'], useReference);
  assert.match(run(directory, ['test', '-no-color'], useReference).stdout, /2 passed, 0 failed/u);
}

function failureDependencies(t, useReference) {
  const directory = fixture(t, {
    'main.tf': 'variable "value" { default = "initial" }\noutput "value" { value = var.value }\n',
    'failures.tftest.hcl': `
test { parallel = true }
run "broken" {
  command = plan
  state_key = "broken"
  variables { value = tonumber("invalid") }
}
run "dependent" {
  command = plan
  state_key = "dependent"
  variables { value = run.broken.value }
}
run "assertion_failure" {
  command = plan
  state_key = "assertion"
  variables { value = "available" }
  assert {
    condition = output.value == "other"
    error_message = "expected failure"
  }
}
run "after_assertion" {
  command = plan
  state_key = "after"
  variables { value = run.assertion_failure.value }
  assert {
    condition = output.value == "available"
    error_message = "failed assertions still publish outputs"
  }
}
`,
  });
  run(directory, ['init', '-no-color'], useReference);
  const result = run(directory, ['test', '-no-color'], useReference, 1);
  assert.match(result.stdout, /1 passed, 2 failed, 1 skipped/u);
}

function cycleRuns(t, useReference) {
  const directory = fixture(t, {
    'main.tf': 'variable "value" { default = "initial" }\noutput "value" { value = var.value }\n',
    'cycle.tftest.hcl': `
run "first" {
  command = plan
  variables { value = run.later.value }
}

run "later" { command = plan }
`,
  });
  run(directory, ['init', '-no-color'], useReference);
  const result = run(directory, ['test', '-no-color'], useReference, 1);
  assert.match(result.stdout + result.stderr, /cycle/iu);
}

function providerDependencies(t, useReference) {
  const directory = fixture(t, {
    'main.tf': `
terraform {
  required_providers { example = { source = "acme/example" } }
}
resource "example_item" "item" { name = "item" }
output "value" { value = "ready" }
`,
    'providers.tftest.hcl': `
test { parallel = true }
variables { region = run.seed.value }
provider "example" { region = upper(var.region) }
provider "example" {
  alias = "seed"
  region = "seed"
}
run "consumer" {
  command = plan
  state_key = "consumer"
  providers = { example = example }
  assert {
    condition = output.value == "ready"
    error_message = "the provider must be configured"
  }
}
run "seed" {
  command = plan
  state_key = "seed"
  providers = { example = example.seed }
}
`,
  });
  const mirror = join(directory, 'mirror');
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'ia32' ? '386' : process.arch;
  const platform = join(mirror, 'registry.terraform.io', 'acme', 'example', '1.0.0', `${process.platform}_${arch}`);
  mkdirSync(platform, { recursive: true });
  const provider = fileURLToPath(new URL('./fixtures/concurrent-provider.mjs', import.meta.url));
  const executable = moveProvider ? `"${moveProvider}" "$@"` : `"${process.execPath}" "${provider}"`;
  writeFileSync(join(platform, 'terraform-provider-example_v1.0.0'),
    `#!/bin/sh\nexec ${executable}\n`, { mode: 0o755 });
  const config = join(directory, 'cli.tfrc');
  writeFileSync(config, `provider_installation {\n  filesystem_mirror { path = ${JSON.stringify(mirror)} }\n}\n`);
  const env = { TF_CLI_CONFIG_FILE: config, TERRAFORM_CONCURRENCY_LOG: join(directory, 'events'), TERRAFORM_REQUIRE_KNOWN_REGION: '1' };
  run(directory, ['init', '-no-color'], useReference, 0, env);
  const result = run(directory, ['test', '-no-color'], useReference, 0, env);
  assert.match(result.stdout, /2 passed, 0 failed/u);
  if (!moveProvider) {
    const events = readFileSync(join(directory, 'events'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(events.some((event) => event.method === 'configure' && event.name === 'seed'));
    assert.ok(events.some((event) => event.method === 'configure' && event.name === 'READY'));
  }
}

for (const useReference of [false, true]) {
  const suffix = useReference ? ' with Terraform' : '';
  const options = { skip: useReference && !reference };
  test('schedules parallel runs, shared states, and barriers' + suffix,
    { ...options, skip: options.skip || process.platform === 'win32' }, (t) => parallelRuns(t, useReference));
  test('resolves forward run references through file variables' + suffix, options, (t) => forwardRuns(t, useReference));
  test('continues independent runs and skips failed dependencies' + suffix, options, (t) => failureDependencies(t, useReference));
  test('rejects run dependency cycles' + suffix, options, (t) => cycleRuns(t, useReference));
  test('orders provider configurations through file variables and run outputs' + suffix,
    { ...options, skip: options.skip || process.platform === 'win32' || useReference && !moveProvider },
    (t) => providerDependencies(t, useReference));
}
