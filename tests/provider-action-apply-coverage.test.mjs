import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const provider = fileURLToPath(new URL('./fixtures/action-provider.mjs', import.meta.url));
const identityProvider = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));
const ephemeralProvider = fileURLToPath(new URL('./fixtures/ephemeral-provider.mjs', import.meta.url));
const skip = process.platform === 'win32';

function fixture(t, body, providerExecutable = provider) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-action-apply-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const os = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const mirror = join(directory, 'mirror');
  const providerDirectory = join(mirror, 'registry.terraform.io', 'example', 'example', '0.1.0', `${os}_${architecture}`);
  mkdirSync(providerDirectory, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  const executable = `terraform-provider-example_v0.1.0${os === 'windows' ? '.exe' : ''}`;
  writeFileSync(join(providerDirectory, executable),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(providerExecutable)}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(directory, 'cli.tfrc'), '');
  writeFileSync(join(directory, 'main.tf'), `terraform {\n  required_providers { example = { source = "example/example", version = "0.1.0" } }\n}\n${body}`);
  const events = join(directory, 'events.jsonl');
  const run = (args, status = 0, extraEnv = {}) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 90_000,
      env: {
        ...process.env,
        CHECKPOINT_DISABLE: '1',
        TF_CLI_CONFIG_FILE: join(directory, 'cli.tfrc'),
        TF_DATA_DIR: join(directory, '.terraform'),
        TF_IN_AUTOMATION: '1',
        NO_COLOR: '1',
        TERRAFORM_EPHEMERAL_EVENTS: events,
        ...extraEnv,
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result;
  };
  run(['init', '-input=false', `-plugin-dir=${mirror}`]);
  const readEvents = () => {
    try {
      return readFileSync(events, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };
  const clearEvents = () => writeFileSync(events, '');
  return { directory, clearEvents, readEvents, run };
}

test('runs lifecycle actions before and after create and destroy', { skip }, (t) => {
  const project = fixture(t, `
action "example_record" "run" {
  config { message = "called" }
}
resource "terraform_data" "item" {
  input = "ready"
  lifecycle {
    action_trigger {
      events = [before_create, after_create, before_destroy, after_destroy]
      actions = [action.example_record.run]
    }
  }
}
`);
  project.run(['apply', '-auto-approve']);
  assert.deepEqual(project.readEvents().map((event) => event.message), ['called', 'called']);

  project.clearEvents();
  project.run(['plan', '-destroy', '-out=destroy']);
  project.run(['apply', 'destroy']);
  assert.deepEqual(project.readEvents().map((event) => event.message), ['called', 'called']);
});

test('runs destroy and create lifecycle actions during replacement', { skip }, (t) => {
  const project = fixture(t, `
variable "value" { default = "one" }
action "example_record" "run" {
  config { message = "replaced" }
}
resource "terraform_data" "item" {
  input = var.value
  triggers_replace = var.value
  lifecycle {
    action_trigger {
      events = [before_destroy, after_destroy, before_create, after_create]
      actions = [action.example_record.run]
    }
  }
}
`);
  project.run(['apply', '-auto-approve']);
  project.clearEvents();

  project.run(['apply', '-auto-approve', '-var=value=two']);

  assert.deepEqual(project.readEvents().map((event) => event.message), ['replaced', 'replaced', 'replaced', 'replaced']);
  const state = JSON.parse(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.resources[0].instances[0].attributes.input.value, 'two');
});

test('reevaluates a false lifecycle action condition during apply', { skip }, (t) => {
  const project = fixture(t, `
variable "value" { default = "no" }
action "example_record" "run" {
  config { message = "invoked" }
}
resource "terraform_data" "source" { input = var.value }
resource "terraform_data" "item" {
  input = var.value
  lifecycle {
    action_trigger {
      events = [after_create, after_update]
      actions = [action.example_record.run]
      condition = terraform_data.source.output == "yes"
    }
  }
}
`);
  project.run(['apply', '-auto-approve']);
  assert.deepEqual(project.readEvents(), []);
  project.run(['apply', '-auto-approve', '-var=value=yes']);
  assert.deepEqual(project.readEvents().map((event) => event.message), ['invoked']);
});

test('continues after lifecycle action failures and reports a warning', { skip }, (t) => {
  const project = fixture(t, `
action "example_record" "run" {
  config { message = "invoked" }
}
resource "terraform_data" "item" {
  input = "ready"
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.example_record.run]
      on_failure = continue
    }
  }
}
`);
  const result = project.run(['apply', '-auto-approve'], 0, { TF_ACTION_FIXTURE_FAIL: '1' });
  assert.match(result.stdout + result.stderr, /Action .* failed/);
  assert.match(result.stdout + result.stderr, /Action invocation failed by fixture/);
  assert.equal(JSON.parse(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8')).resources.length, 1);
});

test('taints a resource after a failed after-create lifecycle action', { skip }, (t) => {
  const project = fixture(t, `
action "example_record" "run" {
  config { message = "invoked" }
}
resource "terraform_data" "item" {
  input = "ready"
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.example_record.run]
      on_failure = taint
    }
  }
}
`);
  const result = project.run(['apply', '-auto-approve'], 1, { TF_ACTION_FIXTURE_FAIL: '1' });
  assert.match(result.stderr, /Action invocation failed by fixture/);
  const state = JSON.parse(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.resources[0].instances[0].status, 'tainted');
});

test('ignores lifecycle action failures while applying a destroy plan', { skip }, (t) => {
  const project = fixture(t, `
action "example_record" "run" {
  config { message = "invoked" }
}
resource "terraform_data" "item" {
  input = "ready"
  lifecycle {
    action_trigger {
      events = [before_destroy, after_destroy]
      actions = [action.example_record.run]
    }
  }
}
`);
  project.run(['apply', '-auto-approve']);
  project.clearEvents();
  const result = project.run(['destroy', '-auto-approve'], 0, { TF_ACTION_FIXTURE_FAIL: '1' });
  assert.match(result.stdout + result.stderr, /Action .* failed/);
  assert.match(result.stdout + result.stderr, /Action invocation failed by fixture/);
  assert.deepEqual(JSON.parse(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8')).resources, []);
});

test('rejects action schema changes after a plan is saved', { skip }, (t) => {
  const project = fixture(t, `
action "example_record" "run" {
  config { message = "invoked" }
}
`);
  project.run(['plan', '-invoke=action.example_record.run', '-out=saved']);
  const result = project.run(['apply', 'saved'], 1, { TF_ACTION_FIXTURE_SCHEMA_VERSION: '1' });
  assert.match(result.stdout + result.stderr, /Provider schema for action example_record is unavailable or has changed/);
});

test('rejects removed action schemas after a plan is saved', { skip }, (t) => {
  const project = fixture(t, `
action "example_record" "run" {
  config { message = "invoked" }
}
`);
  project.run(['plan', '-invoke=action.example_record.run', '-out=saved']);
  const result = project.run(['apply', 'saved'], 1, { TF_ACTION_FIXTURE_OMIT_ACTION: '1' });
  assert.match(result.stdout + result.stderr, /Provider schema for action example_record is unavailable or has changed/);
});

test('rejects data source schema changes after a plan is saved', { skip }, (t) => {
  const project = fixture(t, `
resource "terraform_data" "source" { input = "ready" }
data "example_lookup" "item" { name = terraform_data.source.output }
`, identityProvider);
  project.run(['plan', '-out=saved']);
  const result = project.run(['apply', 'saved'], 1, { TF_IDENTITY_FIXTURE_DATA_VERSION: '1' });
  assert.match(result.stdout + result.stderr,
    /Provider data source schema for example_lookup is version 1, but the saved plan requires 0/);
});

test('rejects removed provider resource and data source schemas after a plan is saved', { skip }, (t) => {
  const resource = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  resource.run(['plan', '-out=saved']);
  const resourceResult = resource.run(['apply', 'saved'], 1, { TF_IDENTITY_FIXTURE_OMIT_ITEM: '1' });
  assert.match(resourceResult.stdout + resourceResult.stderr, /no longer defines resource "example_item"/);

  const data = fixture(t, `
resource "terraform_data" "source" { input = "ready" }
data "example_lookup" "item" { name = terraform_data.source.output }
`, identityProvider);
  data.run(['plan', '-out=saved']);
  const dataResult = data.run(['apply', 'saved'], 1, { TF_IDENTITY_FIXTURE_OMIT_DATA: '1' });
  assert.match(dataResult.stdout + dataResult.stderr, /no longer defines data source "example_lookup"/);
});

test('rejects ephemeral resource schema changes after a plan is saved', { skip }, (t) => {
  const project = fixture(t, `
ephemeral "example_token" "session" { seed = "ready" }
resource "example_item" "item" {
  name = "item"
  password_wo = ephemeral.example_token.session.result
}
`, ephemeralProvider);
  project.run(['plan', '-out=saved']);
  const result = project.run(['apply', 'saved'], 1, { TF_EPHEMERAL_FIXTURE_VERSION: '1' });
  assert.match(result.stdout + result.stderr,
    /Provider ephemeral resource schema for example_token is version 1, but the saved plan requires 0/);
});

test('rejects removed ephemeral resource schemas after a plan is saved', { skip }, (t) => {
  const project = fixture(t, `
ephemeral "example_token" "session" { seed = "ready" }
resource "example_item" "item" {
  name = "item"
  password_wo = ephemeral.example_token.session.result
}
`, ephemeralProvider);
  project.run(['plan', '-out=saved']);
  const result = project.run(['apply', 'saved'], 1, { TF_EPHEMERAL_FIXTURE_OMIT_SCHEMA: '1' });
  assert.match(result.stdout + result.stderr, /Provider .* no longer defines ephemeral resource "example_token"/);
});
