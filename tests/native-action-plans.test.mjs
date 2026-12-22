import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { planBytes, readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';

const reference = process.env.TERRAFORM_REFERENCE;
const provider = process.env.TERRAFORM_TEST_ACTION_PROVIDER;
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const skip = !reference || !provider || process.platform === 'win32';

function fixture(t, configuration, setup) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-native-actions-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const mirror = join(directory, 'mirror');
  const platform = `${process.platform}_${process.arch === 'x64' ? 'amd64' : process.arch}`;
  const bin = join(mirror, 'registry.terraform.io/example/test/0.1.0', platform);
  mkdirSync(bin, { recursive: true });
  const executable = join(bin, 'terraform-provider-test_v0.1.0');
  const providerPath = resolve(provider).replaceAll("'", "'\\''");
  const nodePath = process.execPath.replaceAll("'", "'\\''");
  writeFileSync(executable, `#!/bin/sh\nexec '${nodePath}' '${providerPath}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(directory, 'main.tf'), `
terraform {
  required_providers { test = { source = "example/test", version = "0.1.0" } }
}
${configuration.replaceAll('__EVENTS__', join(directory, 'events'))}`);
  setup?.(directory);
  const run = (args, native = false) => {
    const result = spawnSync(native ? reference : process.execPath, native ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const events = () => {
    try { return readFileSync(join(directory, 'events'), 'utf8').trim().split('\n'); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  run(['init', '-plugin-dir=' + mirror], true);
  return { directory, run, events };
}

const lifecycle = `
variable "value" { default = "one" }
variable "generation" { default = 1 }
action "test_record" "before" {
  config {
    path = "__EVENTS__"
    message = "before-\${caller.input}"
  }
}
action "test_record" "after" {
  config {
    path = "__EVENTS__"
    message = "after-\${caller.input}"
  }
}
resource "terraform_data" "item" {
  input = var.value
  triggers_replace = var.generation
  lifecycle {
    action_trigger {
      events = [before_create, before_destroy]
      actions = [action.test_record.before]
    }
    action_trigger {
      events = [after_create, after_destroy]
      actions = [action.test_record.after]
    }
  }
}
`;

for (const nativeWriter of [false, true]) {
  const writer = nativeWriter ? 'Terraform' : 'TypeScript';
  test(`replays ${writer} lifecycle action archives in the other CLI`, { skip }, async (t) => {
    const { directory, run, events } = fixture(t, lifecycle);
    run(['plan', '-out=create'], nativeWriter);
    const archive = await readTerraformPlanArchive(readFileSync(join(directory, 'create')));
    assert.equal(archive.message.get(30).length, 2);
    assert.deepEqual(planBytes(archive.message, 32), []);
    run(['apply', 'create'], !nativeWriter);
    assert.deepEqual(events(), ['before-one', 'after-one']);
    run(['plan', '-var=value=two', '-var=generation=2', '-out=replace'], nativeWriter);
    run(['apply', 'replace'], !nativeWriter);
    assert.deepEqual(events().slice(2), ['before-one', 'after-one', 'before-two', 'after-two']);
  });

  test(`replays ${writer} direct action archives in the other CLI`, { skip }, async (t) => {
    const { directory, run, events } = fixture(t, `
resource "terraform_data" "seed" { input = "seed" }
action "test_record" "run" {
  count = 2
  config {
    path = "__EVENTS__"
    message = "\${terraform_data.seed.output}-\${count.index}"
  }
}
`);
    run(['apply', '-auto-approve'], true);
    const statePath = join(directory, 'terraform.tfstate');
    const before = readFileSync(statePath, 'utf8');
    run(['plan', '-invoke=action.test_record.run[1]', '-out=direct'], nativeWriter);
    const archive = await readTerraformPlanArchive(readFileSync(join(directory, 'direct')));
    assert.deepEqual(planBytes(archive.message, 32).map((value) => value.toString()), ['action.test_record.run[1]']);
    run(['apply', 'direct'], !nativeWriter);
    assert.deepEqual(events(), ['seed-1']);
    assert.equal(readFileSync(statePath, 'utf8'), before);
  });

  test(`replays ${writer} direct actions with resource callers`, { skip }, (t) => {
    const { directory, run, events } = fixture(t, `
action "test_record" "run" {
  config {
    path = "__EVENTS__"
    message = caller.input
  }
}
resource "terraform_data" "item" {
  count = 2
  input = "item-\${count.index}"
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.test_record.run]
    }
  }
}
`);
    run(['apply', '-auto-approve'], true);
    writeFileSync(join(directory, 'events'), '');
    run(['plan', '-invoke=action.test_record.run', '-out=direct'], nativeWriter);
    run(['apply', 'direct'], !nativeWriter);
    assert.deepEqual(events().sort(), ['item-0', 'item-1']);
  });

  test(`replays ${writer} actions in indexed modules`, { skip }, (t) => {
    const { directory, run, events } = fixture(t, `
module "child" {
  source = "./child"
  for_each = toset(["a", "b"])
  value = each.key
}
`, (root) => {
      mkdirSync(join(root, 'child'));
      writeFileSync(join(root, 'child/main.tf'), `
terraform {
  required_providers { test = { source = "example/test" } }
}
variable "value" { type = string }
action "test_record" "run" {
  config {
    path = ${JSON.stringify(join(root, 'events'))}
    message = caller.input
  }
}
resource "terraform_data" "item" {
  input = var.value
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.test_record.run]
    }
  }
}
`);
    });
    run(['plan', '-out=module'], nativeWriter);
    run(['apply', 'module'], !nativeWriter);
    assert.deepEqual(events().sort(), ['a', 'b']);
  });

  test(`preserves ${writer} action sensitivity in saved plans`, { skip }, (t) => {
    const { run, events } = fixture(t, `
action "test_record" "run" {
  config {
    path = "__EVENTS__"
    message = sensitive("private")
  }
}
`);
    run(['plan', '-invoke=action.test_record.run', '-out=sensitive'], nativeWriter);
    const shown = JSON.parse(run(['show', '-json', 'sensitive'], !nativeWriter));
    assert.deepEqual(shown.action_invocations[0].config_sensitive, { message: true });
    run(['apply', 'sensitive'], !nativeWriter);
    assert.deepEqual(events(), ['private']);
  });

  test(`resolves ${writer} action values after resource creation`, { skip }, (t) => {
    const { directory, run, events } = fixture(t, `
action "test_record" "run" {
  config {
    path = "__EVENTS__"
    message = caller.id
  }
}
resource "terraform_data" "item" {
  input = "item"
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.test_record.run]
    }
  }
}
`);
    run(['plan', '-out=unknown'], nativeWriter);
    const shown = JSON.parse(run(['show', '-json', 'unknown'], !nativeWriter));
    assert.equal(shown.action_invocations[0].config_unknown.message, true);
    run(['apply', 'unknown'], !nativeWriter);
    const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
    assert.deepEqual(events(), [state.resources[0].instances[0].attributes.id]);
  });

  test(`invokes ${writer} actions in indexed modules`, { skip }, (t) => {
    const { run, events } = fixture(t, `
module "child" {
  source = "./child"
  for_each = toset(["a", "b"])
  value = each.key
}
`, (root) => {
      mkdirSync(join(root, 'child'));
      writeFileSync(join(root, 'child/main.tf'), `
terraform {
  required_providers { test = { source = "example/test" } }
}
variable "value" { type = string }
action "test_record" "run" {
  config {
    path = ${JSON.stringify(join(root, 'events'))}
    message = var.value
  }
}
`);
    });
    run(['plan', '-invoke=module.child["a"].action.test_record.run', '-out=direct'], nativeWriter);
    run(['apply', 'direct'], !nativeWriter);
    assert.deepEqual(events(), ['a']);
  });

  test(`preserves ${writer} create-before-destroy action order`, { skip }, (t) => {
    const { run, events } = fixture(t, lifecycle.replace('  lifecycle {', '  lifecycle {\n    create_before_destroy = true'));
    run(['apply', '-auto-approve'], true);
    run(['plan', '-var=value=two', '-var=generation=2', '-out=replace'], nativeWriter);
    run(['apply', 'replace'], !nativeWriter);
    assert.deepEqual(events().slice(2), ['before-two', 'after-two', 'before-one', 'after-one']);
  });

  test(`evaluates ${writer} action conditions after dependencies resolve`, { skip }, (t) => {
    const { run, events } = fixture(t, `
action "test_record" "run" {
  config {
    path = "__EVENTS__"
    message = "called"
  }
}
resource "terraform_data" "source" { input = "yes" }
resource "terraform_data" "item" {
  input = "item"
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.test_record.run]
      condition = terraform_data.source.output == "yes"
    }
  }
}
`);
    run(['plan', '-out=conditional'], nativeWriter);
    run(['apply', 'conditional'], !nativeWriter);
    assert.deepEqual(events(), ['called']);
  });

  test(`preserves ${writer} action failure handling`, { skip }, (t) => {
    const { run, events } = fixture(t, `
action "test_record" "bad" {
  config {
    path = "__EVENTS__"
    message = "bad"
    fail = true
  }
}
action "test_record" "next" {
  config {
    path = "__EVENTS__"
    message = "next"
  }
}
resource "terraform_data" "item" {
  input = "item"
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.test_record.bad, action.test_record.next]
      on_failure = continue
    }
  }
}
`);
    run(['plan', '-out=failure'], nativeWriter);
    run(['apply', 'failure'], !nativeWriter);
    assert.deepEqual(events(), ['next']);
  });
}
