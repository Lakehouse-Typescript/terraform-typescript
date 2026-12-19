import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

function fixture(t, files) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-test-modules-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const path = join(directory, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return directory;
}

function run(directory, args, useReference, status = 0, env = {}) {
  const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1', ...env },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

function alternateModules(t, useReference) {
  const directory = fixture(t, {
    'main.tf': 'output "root" { value = "root" }\n',
    'setup/main.tf': `
variable "label" { default = "default" }
resource "terraform_data" "example" { input = var.label }
module "nested" {
  source = "./nested"
  label = var.label
}
output "id" { value = terraform_data.example.id }
output "label" { value = module.nested.label }
output "path" { value = path.root }
`,
    'setup/nested/main.tf': `
variable "label" {}
output "label" { value = upper(var.label) }
`,
    'specs/example.tftest.hcl': `
test { parallel = true }
run "first" {
  module { source = "./setup" }
  variables { label = "first" }
  assert {
    condition = output.label == "FIRST" && output.path == "setup"
    error_message = "label is \${output.label}, path is \${output.path}"
  }
}
run "second" {
  module { source = "./setup" }
  variables { label = "second" }
  assert {
    condition = output.id == run.first.id && output.label == "SECOND"
    error_message = "the same source should share state"
  }
}
run "isolated" {
  state_key = "isolated"
  module { source = "./setup" }
  variables { label = "isolated" }
  assert {
    condition = output.id != run.first.id && output.label == "ISOLATED"
    error_message = "the explicit state key should isolate state"
  }
}
run "root" {
  command = plan
  assert {
    condition = output.root == "root"
    error_message = "the root configuration should remain available"
  }
}
`,
    'root.tftest.json': JSON.stringify({
      run: { json: { command: 'plan', module: { source: './setup' }, variables: { label: 'json' },
        assert: [{ condition: '${output.label == "JSON"}', error_message: 'wrong label' }] } },
    }),
  });
  run(directory, ['init', '-no-color', '-test-directory=specs'], useReference);
  const manifest = JSON.parse(readFileSync(join(directory, '.terraform/modules/modules.json'), 'utf8'));
  assert.ok(manifest.Modules.some((entry) => entry.Key === 'test.specs.example.first.nested'));
  assert.ok(manifest.Modules.some((entry) => entry.Key === 'test.root.tftest.json.json'));
  const result = run(directory, ['test', '-no-color', '-test-directory=specs', '-run-parallelism=2'], useReference);
  assert.match(result.stdout, /5 passed, 0 failed/u);
}

function changedSource(t, useReference) {
  const directory = fixture(t, {
    'main.tf': '',
    'first/main.tf': 'output "value" { value = "first" }\n',
    'second/main.tf': 'output "value" { value = "second" }\n',
    'example.tftest.hcl': 'run "alternate" {\n module { source = "./first" }\n}\n',
  });
  run(directory, ['init', '-no-color'], useReference);
  writeFileSync(join(directory, 'example.tftest.hcl'), 'run "alternate" {\n module { source = "./second" }\n}\n');
  run(directory, ['test', '-no-color'], useReference, 1);
  run(directory, ['init', '-no-color'], useReference);
  assert.match(run(directory, ['test', '-no-color'], useReference).stdout, /1 passed, 0 failed/u);
}

for (const useReference of [false, true]) {
  const suffix = useReference ? ' with Terraform' : '';
  const options = { skip: useReference && !reference };
  test('installs and runs alternate modules with shared and isolated state' + suffix, options, (t) => alternateModules(t, useReference));
  test('requires initialization after a test module source changes' + suffix, options, (t) => changedSource(t, useReference));
}
