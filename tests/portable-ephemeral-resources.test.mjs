import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { isTerraformPlanArchive, readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const provider = fileURLToPath(new URL('./fixtures/ephemeral-provider.mjs', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;
const options = { skip: !reference || process.platform === 'win32' };

function fixture(t, source, files = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-portable-ephemeral-resource-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const mirror = join(directory, 'mirror');
  const bin = join(mirror, 'registry.terraform.io/example/example/0.1.0',
    `${process.platform}_${process.arch === 'x64' ? 'amd64' : process.arch}`);
  mkdirSync(bin, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  writeFileSync(join(bin, 'terraform-provider-example_v0.1.0'),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(provider)}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(directory, 'main.tf'), `
terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
${source}
`);
  for (const [filename, content] of Object.entries(files)) {
    const path = join(directory, filename);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  const events = join(directory, 'events');
  const run = (args, native = false, expected = 0) => {
    const result = spawnSync(native ? reference : process.execPath, native ? args : [cli, ...args], {
      cwd: directory, encoding: 'utf8', timeout: 90_000,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1',
        TERRAFORM_EPHEMERAL_EVENTS: events },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };
  const readEvents = () => readFileSync(events, 'utf8').trim().split('\n').map(JSON.parse);
  run(['init', '-input=false', '-plugin-dir=' + mirror], true);
  return { directory, events, run, readEvents };
}

const source = `
provider "example" { alias = "bootstrap" }
provider "example" { token = ephemeral.example_token.session.result }
ephemeral "example_token" "session" { provider = example.bootstrap }
resource "example_item" "item" {
  name = "item"
  password_wo = ephemeral.example_token.session.result
}
`;

for (const [planNative, applyNative] of [[true, true], [false, true], [true, false], [false, false]]) {
  test(`exchanges ephemeral resources from ${planNative ? 'Terraform' : 'TypeScript'} to ${applyNative ? 'Terraform' : 'TypeScript'}`,
    options, async (t) => {
      const { directory, events, run, readEvents } = fixture(t, source);
      run(['plan', '-out=saved'], planNative);
      const planned = readEvents();
      const planToken = planned.find((event) => event.type === 'open').value;
      const bytes = readFileSync(join(directory, 'saved'));
      assert.equal(isTerraformPlanArchive(bytes), true);
      const archive = await readTerraformPlanArchive(bytes);
      for (const [name, contents] of archive.files) assert.equal(contents.includes(Buffer.from(planToken)), false, name);
      writeFileSync(events, '');
      run(['apply', 'saved'], applyNative);
      const applied = readEvents();
      const opens = applied.filter((event) => event.type === 'open');
      const closes = applied.filter((event) => event.type === 'close');
      assert.equal(opens.length, 1, JSON.stringify(applied));
      assert.equal(closes.length, 1, JSON.stringify(applied));
      assert.equal(closes[0].value, opens[0].value);
      assert.notEqual(opens[0].value, planToken);
      assert.equal(applied.find((event) => event.type === 'apply').value, opens[0].value);
      assert.ok(applied.some((event) => event.type === 'configure' && event.value === opens[0].value));
      assert.doesNotMatch(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'), new RegExp(opens[0].value));
    });
}

for (const planNative of [false, true]) {
  test(`defers an ephemeral resource until its input is applied from ${planNative ? 'Terraform' : 'TypeScript'} plans`,
    options, async (t) => {
      const { directory, events, run, readEvents } = fixture(t, `
provider "example" { alias = "bootstrap" }
provider "example" { token = ephemeral.example_token.session.result }
resource "terraform_data" "source" { input = "seed-value" }
ephemeral "example_token" "session" {
  provider = example.bootstrap
  seed = terraform_data.source.output
}
resource "example_item" "item" {
  name = "item"
  password_wo = ephemeral.example_token.session.result
}
`);
      run(['plan', '-out=saved'], planNative);
      assert.equal(readEvents().filter((event) => event.type === 'open').length, 0);
      assert.equal(isTerraformPlanArchive(readFileSync(join(directory, 'saved'))), true);
      writeFileSync(events, '');
      run(['apply', 'saved'], !planNative);
      const applied = readEvents();
      const opens = applied.filter((event) => event.type === 'open');
      assert.equal(opens.length, 1, JSON.stringify(applied));
      assert.equal(opens[0].seed, 'seed-value');
      assert.equal(applied.find((event) => event.type === 'apply').value, opens[0].value);
      assert.equal(applied.filter((event) => event.type === 'close').length, 1);
    });
}

for (const planNative of [false, true]) {
  test(`passes ephemeral module outputs to providers from ${planNative ? 'Terraform' : 'TypeScript'} plans`,
    options, async (t) => {
      const { directory, events, run, readEvents } = fixture(t, `
provider "example" { alias = "bootstrap" }
module "credentials" {
  source = "./credentials"
  providers = { example = example.bootstrap }
}
provider "example" { token = module.credentials.token }
resource "example_item" "item" {
  name = "item"
  password_wo = module.credentials.token
}
`, {
        'credentials/main.tf': `
terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
ephemeral "example_token" "session" {}
output "token" {
  value = ephemeral.example_token.session.result
  ephemeral = true
}
`,
      });
      run(['plan', '-out=saved'], planNative);
      const planToken = readEvents().find((event) => event.type === 'open').value;
      const archive = await readTerraformPlanArchive(readFileSync(join(directory, 'saved')));
      for (const [name, contents] of archive.files) assert.equal(contents.includes(Buffer.from(planToken)), false, name);
      writeFileSync(events, '');
      run(['apply', 'saved'], !planNative);
      const applied = readEvents();
      const opens = applied.filter((event) => event.type === 'open');
      assert.equal(opens.length, 1, JSON.stringify(applied));
      assert.equal(applied.find((event) => event.type === 'apply').value, opens[0].value);
      assert.equal(applied.filter((event) => event.type === 'close').length, 1);
    });
}

const unused = `ephemeral "example_token" "session" {}
`;

function assertLease(events) {
  const opens = events.filter((event) => event.type === 'open');
  const closes = events.filter((event) => event.type === 'close');
  assert.equal(opens.length, 1, JSON.stringify(events));
  assert.equal(closes.length, 1, JSON.stringify(events));
  assert.equal(closes[0].value, opens[0].value);
  return opens[0].value;
}

for (const planNative of [false, true]) for (const applyNative of [false, true]) {
  test(`opens unused ephemeral resources in no-op plans from ${planNative ? 'Terraform' : 'TypeScript'} to ${applyNative ? 'Terraform' : 'TypeScript'}`,
    options, async (t) => {
      const { directory, events, run, readEvents } = fixture(t, unused);
      run(['plan', '-detailed-exitcode', '-out=saved'], planNative);
      const planToken = assertLease(readEvents());
      const archive = await readTerraformPlanArchive(readFileSync(join(directory, 'saved')));
      for (const [name, contents] of archive.files) assert.equal(contents.includes(Buffer.from(planToken)), false, name);
      writeFileSync(events, '');
      run(['apply', 'saved'], applyNative);
      assert.notEqual(assertLease(readEvents()), planToken);
    });
}

for (const native of [false, true]) {
  test(`opens unused ephemeral resources during refresh and skips them during destroy with ${native ? 'Terraform' : 'TypeScript'}`,
    options, (t) => {
      const { events, run, readEvents } = fixture(t, unused);
      run(['plan', '-refresh-only', '-detailed-exitcode'], native);
      assertLease(readEvents());
      writeFileSync(events, '');
      run(['plan', '-destroy', '-detailed-exitcode'], native);
      assert.equal(readFileSync(events, 'utf8'), '');
    });

  test(`checks unused ephemeral resource conditions with ${native ? 'Terraform' : 'TypeScript'}`, options, (t) => {
    const { run } = fixture(t, `
ephemeral "example_token" "session" {
  lifecycle {
    postcondition {
      condition = self.result == "unavailable"
      error_message = "Token rejected."
    }
  }
}
`);
    assert.match(run(['plan'], native, 1), /Token rejected/);
  });

  test(`opens unused ephemeral resources in child modules from ${native ? 'Terraform' : 'TypeScript'} plans`,
    options, (t) => {
      const { directory, events, run, readEvents } = fixture(t, 'module "child" { source = "./child" }', {
        'child/main.tf': `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
` + unused,
      });
      run(['plan', '-detailed-exitcode', '-out=saved'], native);
      assertLease(readEvents());
      writeFileSync(events, '');
      run(['apply', 'saved'], !native);
      assertLease(readEvents());
      assert.equal(isTerraformPlanArchive(readFileSync(join(directory, 'saved'))), true);
    });
}

for (const native of [false, true]) {
  test(`opens ephemeral inputs for resource destruction with ${native ? 'Terraform' : 'TypeScript'}`,
    options, (t) => {
      const { events, run, readEvents } = fixture(t, unused + `
resource "example_item" "item" {
  name = "item"
  password_wo = ephemeral.example_token.session.result
}
`);
      run(['apply', '-auto-approve'], native);
      writeFileSync(events, '');
      run(['plan', '-destroy', '-detailed-exitcode'], native, 2);
      assertLease(readEvents());
    });
}

for (const native of [false, true]) {
  test(`skips unused ephemeral references during destroy with ${native ? 'Terraform' : 'TypeScript'}`,
    options, (t) => {
      const { events, run } = fixture(t, unused + `
locals { token = ephemeral.example_token.session.result }
resource "example_item" "absent" {
  name = "absent"
  password_wo = local.token
}
`);
      writeFileSync(events, '');
      run(['plan', '-destroy', '-detailed-exitcode'], native);
      assert.equal(readFileSync(events, 'utf8'), '');
    });
}

for (const native of [false, true]) {
  test(`targets resources while retaining unused ephemeral references with ${native ? 'Terraform' : 'TypeScript'}`,
    options, (t) => {
      const { events, run } = fixture(t, unused + `
locals { token = ephemeral.example_token.session.result }
resource "terraform_data" "present" { input = "present" }
resource "example_item" "absent" {
  name = "absent"
  password_wo = local.token
}
`);
      writeFileSync(events, '');
      run(['plan', '-target=terraform_data.present', '-detailed-exitcode'], native, 2);
      assert.equal(readFileSync(events, 'utf8'), '');
    });
}
