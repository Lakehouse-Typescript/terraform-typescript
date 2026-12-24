import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const identityProvider = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-state-commands-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = 'registry.terraform.io/example/example';
  const os = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const mirror = join(directory, 'mirror');
  const providerDirectory = join(mirror, ...source.split('/'), '0.1.0', `${os}_${architecture}`);
  mkdirSync(providerDirectory, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  const executable = `terraform-provider-example_v0.1.0${os === 'windows' ? '.exe' : ''}`;
  writeFileSync(join(providerDirectory, executable),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(identityProvider)}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(directory, 'cli.tfrc'), '');
  writeFileSync(join(directory, 'main.tf'), `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
resource "example_item" "item" { name = "one" }
`);
  run(directory, ['init', `-plugin-dir=${mirror}`]);
  run(directory, ['apply', '-auto-approve']);
  return directory;
}

function run(directory, args, status = 0, input, extraEnvironment = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: directory,
    encoding: 'utf8',
    input,
    timeout: 90_000,
    env: {
      ...process.env,
      CHECKPOINT_DISABLE: '1',
      TF_CLI_CONFIG_FILE: join(directory, 'cli.tfrc'),
      TF_DATA_DIR: join(directory, '.terraform'),
      TF_IN_AUTOMATION: '1',
      NO_COLOR: '1',
      ...extraEnvironment,
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

test('removing a for_each key destroys its provider resource', {
  skip: process.platform === 'win32',
}, (t) => {
  const directory = fixture(t);
  const configuration = (keys) => `terraform {
  required_providers { example = { source = "example/example", version = "0.1.0" } }
}
resource "example_item" "item" {
  for_each = toset(${JSON.stringify(keys)})
  name = each.key
}
`;
  const main = join(directory, 'main.tf');
  writeFileSync(main, configuration(['a', 'b']));
  run(directory, ['apply', '-auto-approve']);
  writeFileSync(main, configuration(['a']));
  run(directory, ['plan', '-out=removed']);
  const plan = JSON.parse(run(directory, ['show', '-json', 'removed']).stdout);
  const removed = plan.resource_changes.find(({ address }) => address === 'example_item.item["b"]');
  assert.deepEqual(removed.change.actions, ['delete']);
  run(directory, ['apply', 'removed']);
  assert.equal(run(directory, ['state', 'list']).stdout.trim(), 'example_item.item["a"]');
});

function runTerminal(directory, args, input, status = 0) {
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  const command = [process.execPath, cli, ...args].map(quote).join(' ');
  const result = spawnSync('script', ['-qec', command, '/dev/null'], {
    cwd: directory,
    encoding: 'utf8',
    input,
    timeout: 90_000,
    env: {
      ...process.env,
      CHECKPOINT_DISABLE: '1',
      TF_CLI_CONFIG_FILE: join(directory, 'cli.tfrc'),
      TF_DATA_DIR: join(directory, '.terraform'),
      TF_IN_AUTOMATION: '1',
      NO_COLOR: '1',
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

test('state reads list, show, identities, and pull provider state', { skip: process.platform === 'win32' }, (t) => {
  const directory = fixture(t);
  assert.equal(run(directory, ['state', 'list']).stdout.trim(), 'example_item.item');
  assert.equal(run(directory, ['state', 'list', '-id=id-one']).stdout.trim(), 'example_item.item');
  assert.equal(run(directory, ['state', 'list', '-id', 'id-one']).stdout.trim(), 'example_item.item');
  assert.equal(run(directory, ['state', 'list', 'example_item.item']).stdout.trim(), 'example_item.item');
  assert.equal(run(directory, ['state', 'list', '-id=missing']).stdout, '');
  assert.match(run(directory, ['state', 'show', 'example_item.item']).stdout, /id\s*=\s*"id-one"/);
  assert.match(run(directory, ['state', 'show', '-json=false', '-no-color', '--', 'example_item.item']).stdout,
    /id\s*=\s*"id-one"/);

  const detail = JSON.parse(run(directory, ['state', 'show', '-json', 'example_item.item']).stdout);
  assert.equal(detail.resource.address, 'example_item.item');
  assert.deepEqual(detail.resource.values, { id: 'id-one', name: 'one' });
  const identities = JSON.parse(run(directory, ['state', 'identities', '-json']).stdout);
  assert.deepEqual(identities['example_item.item'], { id: 'id-one' });
  assert.deepEqual(JSON.parse(run(directory, ['state', 'identities', '-json', '-id=id-one']).stdout), identities);
  assert.deepEqual(JSON.parse(run(directory, ['state', 'identities', '-json', '-id', 'id-one']).stdout), identities);
  assert.equal(run(directory, ['state', 'identities', '-json', 'example_item.item']).stdout, run(directory,
    ['state', 'identities', '-json']).stdout);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  const identity = state.resources[0].instances[0].identity;
  state.resources[0].instances[0].identity = JSON.stringify(identity);
  writeFileSync(join(directory, 'identity-string.tfstate'), JSON.stringify(state));
  assert.deepEqual(JSON.parse(run(directory, ['state', 'identities', '-json', '-state=identity-string.tfstate']).stdout), identities);
  state.resources[0].instances[0].identity = JSON.stringify('invalid');
  writeFileSync(join(directory, 'identity-invalid.tfstate'), JSON.stringify(state));
  assert.match(run(directory, ['state', 'identities', '-json', '-state=identity-invalid.tfstate'], 1).stderr,
    /Resource identity JSON must be an object/);
  assert.deepEqual(JSON.parse(run(directory, ['state', 'pull']).stdout).resources.map((resource) => resource.type), ['example_item']);
  assert.equal(run(directory, ['workspace', 'show']).stdout.trim(), 'default');

  assert.match(run(directory, ['state', 'identities'], 1).stderr, /requires the -json flag/);
  assert.match(run(directory, ['state', 'list', '-unknown'], 1).stderr, /Unknown state list option/);
  assert.match(run(directory, ['state', 'list', '-state'], 1).stderr, /requires a value/);
  assert.match(run(directory, ['state', 'list', 'example_item.missing'], 1).stderr, /No resource instances match/);
  assert.match(run(directory, ['state', 'show', '-json=maybe', 'example_item.item'], 1).stderr, /-json accepts true or false/);
  assert.match(run(directory, ['state', 'show', '-json', 'example_item.missing'], 1).stdout, /No instance found for the given address/);
  assert.match(run(directory, ['state', 'show', 'example_item.missing'], 1).stderr, /No instance found for address/);
  assert.match(run(directory, ['state', 'show', 'example_item.item', 'other'], 1).stderr, /exactly one resource instance/);
  assert.match(run(directory, ['state', 'show', '-help']).stdout, /Usage: terraform-ts state show/);
  assert.match(run(directory, ['state', 'show', 'example_item.item'], 0, undefined,
    { TF_IDENTITY_FIXTURE_SCHEMA_WARNING: '1' }).stderr, /Fixture schema warning/);
  assert.match(run(directory, ['state', 'show', 'example_item.item'], 0, undefined,
    { TF_IDENTITY_FIXTURE_SCHEMA_WARNING: '1' }).stderr, /Fixture schema warning detail/);
  const schemaDiagnosticDefaults = run(directory, ['state', 'show', '-json', 'example_item.item'], 1, undefined,
    { TF_IDENTITY_FIXTURE_SCHEMA_DIAGNOSTIC_DEFAULTS: '1' });
  assert.match(JSON.parse(schemaDiagnosticDefaults.stdout).diagnostics[0].detail,
    /returned an error while loading its schema/);
  const schemaError = run(directory, ['state', 'show', '-json', 'example_item.item'], 1, undefined,
    { TF_IDENTITY_FIXTURE_SCHEMA_ERROR: '1' });
  assert.match(JSON.parse(schemaError.stdout).diagnostics[0].detail, /Fixture schema error/);
  const schemaMismatch = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  schemaMismatch.resources[0].instances[0].schema_version = 1;
  writeFileSync(join(directory, 'schema-mismatch.tfstate'), JSON.stringify(schemaMismatch));
  assert.match(run(directory, ['state', 'show', '-state=schema-mismatch.tfstate', 'example_item.item'], 1).stderr,
    /uses schema version 1/);
  assert.match(run(directory, ['state', 'unknown'], 1).stderr, /Usage: terraform-ts state/);
});

test('state show and pull report missing and malformed local state', { skip: process.platform === 'win32' }, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-state-empty-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'resource "terraform_data" "item" { input = "ready" }\n');
  assert.match(run(directory, ['state', 'show', 'terraform_data.item'], 1).stderr, /No state file was found/);
  const missingJson = run(directory, ['state', 'show', '-json', '-state=missing.tfstate', 'terraform_data.item'], 1);
  assert.equal(JSON.parse(missingJson.stdout).diagnostics[0].summary, 'State file not found');
  assert.match(run(directory, ['state', 'pull'], 1).stderr, /No state file was found/);

  writeFileSync(join(directory, 'malformed.tfstate'), '{ invalid');
  const malformed = run(directory, ['state', 'show', '-json', '-state=malformed.tfstate', 'terraform_data.item'], 1);
  assert.match(JSON.stringify(JSON.parse(malformed.stdout).diagnostics[0]), /JSON|object|state|quoted property/i);
  const malformedHuman = run(directory, ['state', 'show', '-state=malformed.tfstate', 'terraform_data.item'], 1);
  assert.match(malformedHuman.stderr, /Error|JSON|object|state|quoted property/i);

  writeFileSync(join(directory, 'unsupported-version.tfstate'), JSON.stringify({
    version: 3,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: '12345678-1234-1234-1234-123456789abc',
    outputs: {},
    resources: [],
  }));
  const unsupported = run(directory, ['state', 'show', '-json', '-state=unsupported-version.tfstate', 'terraform_data.item'], 1);
  assert.match(JSON.parse(unsupported.stdout).diagnostics[0].detail, /supports Terraform state format version 4/);
});

test('state show reports invalid provider state and unavailable provider schemas', {
  skip: process.platform === 'win32',
}, (t) => {
  const directory = fixture(t);
  const original = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));

  const invalidAttributes = structuredClone(original);
  invalidAttributes.resources[0].instances[0].attributes = null;
  writeFileSync(join(directory, 'invalid-attributes.tfstate'), JSON.stringify(invalidAttributes));
  const attributes = run(directory, ['state', 'show', '-json', '-state=invalid-attributes.tfstate', 'example_item.item'], 1);
  assert.match(JSON.parse(attributes.stdout).diagnostics[0].detail, /no object attributes/);

  const invalidProvider = structuredClone(original);
  invalidProvider.resources[0].provider = 'not a provider address';
  writeFileSync(join(directory, 'invalid-provider.tfstate'), JSON.stringify(invalidProvider));
  const providerAddress = run(directory, ['state', 'show', '-json', '-state=invalid-provider.tfstate', 'example_item.item'], 1);
  assert.match(JSON.parse(providerAddress.stdout).diagnostics[0].detail, /invalid provider address/);

  const unknownType = structuredClone(original);
  unknownType.resources[0].type = 'example_missing';
  writeFileSync(join(directory, 'unknown-type.tfstate'), JSON.stringify(unknownType));
  const schema = run(directory, ['state', 'show', '-json', '-state=unknown-type.tfstate', 'example_missing.item'], 1);
  assert.match(JSON.parse(schema.stdout).diagnostics[0].detail, /does not define a schema/);

  rmSync(join(directory, '.terraform', 'providers'), { recursive: true, force: true });
  const unavailable = run(directory, ['state', 'show', '-json', 'example_item.item'], 1);
  assert.match(JSON.parse(unavailable.stdout).diagnostics[0].detail, /is not installed/);
});

test('state show reports provider schema warnings and malformed diagnostics', {
  skip: process.platform === 'win32',
}, (t) => {
  const directory = fixture(t);
  const warning = run(directory, ['state', 'show', 'example_item.item'], 0, undefined, {
    TF_IDENTITY_FIXTURE_SCHEMA_WARNING: '1',
  });
  assert.match(warning.stderr, /Warning from provider .*Fixture schema warning\.: Fixture schema warning detail\./u);
  assert.match(warning.stdout, /example_item\.item/u);

  const sparseWarning = run(directory, ['state', 'show', 'example_item.item'], 0, undefined, {
    TF_IDENTITY_FIXTURE_SCHEMA_SPARSE_WARNING: '1',
  });
  assert.match(sparseWarning.stderr, /Warning from provider .*:\s*$/u);

  const defaults = run(directory, ['state', 'show', 'example_item.item'], 1, undefined, {
    TF_IDENTITY_FIXTURE_SCHEMA_DIAGNOSTIC_DEFAULTS: '1',
  });
  assert.match(defaults.stderr, /returned an error while loading its schema/u);

});

test('state show reads typed remote-state outputs without an external provider', {
  skip: process.platform === 'win32',
}, (t) => {
  const directory = fixture(t);
  const providerState = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  providerState.resources = [{
    mode: 'data',
    type: 'example_lookup',
    name: 'lookup',
    provider: 'provider["registry.terraform.io/example/example"]',
    instances: [{ schema_version: 0, attributes: { id: 'id-one', name: 'one' }, dependencies: [] }],
  }];
  writeFileSync(join(directory, 'provider-data.tfstate'), JSON.stringify(providerState));
  const providerData = run(directory, ['state', 'show', '-json', '-state=provider-data.tfstate', 'data.example_lookup.lookup']);
  assert.deepEqual(JSON.parse(providerData.stdout).resource.values, { id: 'id-one', name: 'one' });

  const dynamic = (type, value) => ({ type, value });
  writeFileSync(join(directory, 'remote.tfstate'), JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: '12345678-1234-1234-1234-123456789abc',
    outputs: {},
    resources: [{
      mode: 'data',
      type: 'terraform_remote_state',
      name: 'sample',
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [{
        schema_version: 0,
        attributes: {
          config: dynamic(['object', {}], {}),
          defaults: dynamic(['object', {}], {}),
          outputs: dynamic(['object', { name: 'string' }], { name: 'remote' }),
          workspace: 'default',
        },
        dependencies: [],
      }],
    }],
  }));
  const shown = run(directory, ['state', 'show', '-json', '-state', 'remote.tfstate', 'data.terraform_remote_state.sample']);
  const resource = JSON.parse(shown.stdout).resource;
  assert.equal(resource.address, 'data.terraform_remote_state.sample');
  assert.equal(resource.values.outputs.name, 'remote');
});

test('state show renders an instance without stored attributes', { skip: process.platform === 'win32' }, (t) => {
  const directory = fixture(t);
  writeFileSync(join(directory, 'empty-attributes.tfstate'), JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: '12345678-1234-1234-1234-123456789abc',
    outputs: {},
    resources: [{
      mode: 'managed',
      type: 'terraform_data',
      name: 'empty',
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [{ schema_version: 0, dependencies: [] }],
    }],
  }));
  const shown = run(directory, ['state', 'show', '-json', '-state=empty-attributes.tfstate', 'terraform_data.empty']);
  assert.deepEqual(JSON.parse(shown.stdout).resource.values, {});
  assert.deepEqual(JSON.parse(shown.stdout).resource.sensitive_values, {});

  writeFileSync(join(directory, 'missing-attributes.tfstate'), JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: '12345678-1234-1234-1234-123456789abc',
    outputs: {},
    resources: [{
      mode: 'managed',
      type: 'terraform_data',
      name: 'empty',
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [{ schema_version: 0, dependencies: [] }],
    }],
  }));
  const missing = run(directory, ['state', 'show', '-json', '-state=missing-attributes.tfstate', 'terraform_data.empty']);
  assert.deepEqual(JSON.parse(missing.stdout).resource.values, {});
  assert.deepEqual(JSON.parse(missing.stdout).resource.sensitive_values, {});
});

test('state show selects provider ephemeral-resource schemas', { skip: process.platform === 'win32' }, (t) => {
  const directory = fixture(t);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  state.resources[0].mode = 'ephemeral';
  writeFileSync(join(directory, 'ephemeral.tfstate'), JSON.stringify(state));

  const result = run(directory, ['state', 'show', '-json', '-state=ephemeral.tfstate', 'ephemeral.example_item.item'], 0,
    undefined, { TF_IDENTITY_FIXTURE_EPHEMERAL_SCHEMA: '1' });
  assert.equal(JSON.parse(result.stdout).resource.address, 'ephemeral.example_item.item');
  assert.deepEqual(JSON.parse(result.stdout).resource.values, { id: 'id-one', name: 'one' });
});

test('state list and remove select nested and keyed modules', { skip: process.platform === 'win32' }, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-state-module-addresses-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'outer', 'inner'), { recursive: true });
  mkdirSync(join(directory, 'child'));
  writeFileSync(join(directory, 'main.tf'), `module "outer" { source = "./outer" }
module "keyed" {
  source = "./child"
  for_each = { one = "one" }
}
`);
  writeFileSync(join(directory, 'outer', 'main.tf'), 'module "inner" { source = "./inner" }\n');
  writeFileSync(join(directory, 'outer', 'inner', 'main.tf'), 'resource "terraform_data" "item" { input = "nested" }\n');
  writeFileSync(join(directory, 'child', 'main.tf'), 'resource "terraform_data" "item" { input = "keyed" }\n');
  run(directory, ['init']);
  run(directory, ['apply', '-auto-approve']);

  const nestedAddress = 'module.outer.module.inner.terraform_data.item';
  const keyedAddress = 'module.keyed["one"].terraform_data.item';
  assert.equal(run(directory, ['state', 'list', 'module.outer']).stdout.trim(), nestedAddress);
  assert.equal(run(directory, ['state', 'list', 'module.outer.module.inner']).stdout.trim(), nestedAddress);
  assert.equal(run(directory, ['state', 'list', 'module.keyed']).stdout.trim(), keyedAddress);
  assert.deepEqual(run(directory, ['state', 'list']).stdout.trim().split('\n'), [
    'module.keyed["one"].terraform_data.item',
    'module.outer.module.inner.terraform_data.item',
  ]);
  assert.match(run(directory, ['state', 'show', nestedAddress]).stdout, /input\s*=\s*"nested"/);
  assert.match(run(directory, ['state', 'rm', '-dry-run', 'module.outer']).stdout, /Would remove module\.outer\.module\.inner/);
  assert.match(run(directory, ['state', 'rm', '-dry-run', 'module.keyed']).stdout, /Would remove module\.keyed\["one"\]/);
  assert.match(run(directory, ['state', 'mv', '-dry-run', 'module.outer', 'module.relocated']).stdout,
    /Would move module\.outer\.module\.inner to module\.relocated\.module\.inner/);
  assert.match(run(directory, ['state', 'mv', '-backup=terraform.tfstate', keyedAddress,
    'module.keyed["one"].terraform_data.renamed'], 1).stderr, /backup path must be different/);
  const movedModule = run(directory, ['state', 'mv', '-lock=true', '-lock-timeout', '10ms', '-backup', 'module-move-backup.tfstate',
    'module.outer', 'module.relocated']);
  assert.match(movedModule.stdout, /Moved module\.outer\.module\.inner to module\.relocated\.module\.inner/);
  assert.equal(run(directory, ['state', 'list', 'module.relocated']).stdout.trim(), nestedAddress
    .replace('module.outer', 'module.relocated'));
  assert.equal(JSON.parse(readFileSync(join(directory, 'module-move-backup.tfstate'), 'utf8')).resources[0].module,
    'module.outer.module.inner');
  assert.match(run(directory, ['state', 'mv', 'module.missing', 'module.unused'], 1).stderr,
    /source module does not match any state/);
  const movedResource = run(directory, ['state', 'mv', '-dry-run', keyedAddress,
    'module.keyed["one"].terraform_data.renamed']);
  assert.match(movedResource.stdout, /Would move module\.keyed\["one"\]\.terraform_data\.item/);
  assert.match(run(directory, ['state', 'mv', '-lock=false', keyedAddress,
    'module.keyed["one"].terraform_data.renamed']).stdout,
  /Moved module\.keyed\["one"\]\.terraform_data\.item to module\.keyed\["one"\]\.terraform_data\.renamed/);
  assert.equal(run(directory, ['state', 'list', 'module.keyed']).stdout.trim(),
    'module.keyed["one"].terraform_data.renamed');
  assert.match(run(directory, ['state', 'mv', '-unknown', keyedAddress, 'terraform_data.renamed'], 1).stderr,
    /Unknown state mv option/);
});

test('state rm, push, and provider replacement preserve snapshots and backups', {
  skip: process.platform === 'win32',
}, (t) => {
  const directory = fixture(t);
  const original = readFileSync(join(directory, 'terraform.tfstate'), 'utf8');
  writeFileSync(join(directory, 'snapshot.tfstate'), original);

  const preview = run(directory, ['state', 'rm', '-dry-run', 'example_item.item']);
  assert.match(preview.stdout, /Would remove example_item\.item/);
  assert.equal(JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8')).resources.length, 1);
  assert.match(run(directory, ['state', 'rm', '-dry-run', '-lock=true', '-lock-timeout', '10ms', '-backup', 'unused.tfstate',
    'example_item.item']).stdout, /Would remove example_item\.item/);
  assert.match(run(directory, ['state', 'rm', '-backup=terraform.tfstate', 'example_item.item'], 1).stderr,
    /backup path must be different/);
  assert.match(run(directory, ['state', 'rm', 'example_item.missing'], 1).stderr, /No resource instances match/);

  const removed = run(directory, ['state', 'rm', '-lock-timeout=10ms', '-backup=removed.tfstate', 'example_item.item']);
  assert.match(removed.stdout, /Removed example_item\.item from state/);
  assert.equal(JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8')).resources.length, 0);
  assert.equal(JSON.parse(readFileSync(join(directory, 'removed.tfstate'), 'utf8')).resources.length, 1);

  const differentLineage = JSON.parse(original);
  differentLineage.lineage = 'different-lineage';
  writeFileSync(join(directory, 'different-lineage.tfstate'), JSON.stringify(differentLineage));
  assert.match(run(directory, ['state', 'push', 'different-lineage.tfstate'], 1).stderr, /Cannot push state with lineage/);
  assert.match(run(directory, ['state', 'push', '-backup=terraform.tfstate', 'snapshot.tfstate'], 1).stderr,
    /backup path must be different from the state file path/);
  assert.match(run(directory, ['state', 'push', '-backup=snapshot.tfstate', 'snapshot.tfstate'], 1).stderr,
    /backup path must be different from the pushed state file path/);
  assert.match(run(directory, ['state', 'push', '-'], 1, Buffer.from([0xef, 0xbb, 0xbf])).stderr,
    /without a byte order mark/);
  assert.match(run(directory, ['state', 'push', '-'], 1, Buffer.from([0xff])).stderr, /valid UTF-8/);

  const pushed = run(directory, ['state', 'push', '-force', '-lock=true', '-lock-timeout', '10ms', '-lock-timeout=10ms', '-backup',
    'push-backup.tfstate', 'snapshot.tfstate']);
  assert.match(pushed.stdout, /State pushed to/);
  assert.equal(JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8')).resources.length, 1);
  assert.equal(JSON.parse(readFileSync(join(directory, 'push-backup.tfstate'), 'utf8')).resources.length, 0);

  run(directory, ['state', 'push', '-force', '-lock=false', '-'], 0, Buffer.from(original));

  const replaced = run(directory, ['state', 'replace-provider', '-auto-approve', '-backup', 'replaced.tfstate',
    'example/example', 'example/replacement']);
  assert.match(replaced.stdout, /Successfully replaced provider for 1 resources/);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.resources[0].provider, 'provider["registry.terraform.io/example/replacement"]');
  assert.equal(JSON.parse(readFileSync(join(directory, 'replaced.tfstate'), 'utf8')).resources[0].provider,
    'provider["registry.terraform.io/example/example"]');

  if (process.platform === 'linux') {
    assert.match(run(directory, ['state', 'replace-provider', '-state=snapshot.tfstate',
      'example/example', 'example/replacement'], 1).stderr, /requires interactive approval/);
    const declined = runTerminal(directory, ['state', 'replace-provider', '-state=snapshot.tfstate',
      'example/example', 'example/replacement'], 'no\n');
    assert.match(declined.stdout, /Cancelled replacing providers/);
    assert.equal(JSON.parse(readFileSync(join(directory, 'snapshot.tfstate'), 'utf8')).resources[0].provider,
      'provider["registry.terraform.io/example/example"]');
    const approved = runTerminal(directory, ['state', 'replace-provider', '-state=snapshot.tfstate',
      'example/example', 'example/replacement'], 'yes\n');
    assert.match(approved.stdout, /Successfully replaced provider for 1 resources/);
    assert.equal(JSON.parse(readFileSync(join(directory, 'snapshot.tfstate'), 'utf8')).resources[0].provider,
      'provider["registry.terraform.io/example/replacement"]');
  }

  const aliased = JSON.parse(original);
  aliased.resources[0].module = 'module.child';
  aliased.resources[0].provider = 'module.child.provider["registry.terraform.io/example/example"].alias';
  writeFileSync(join(directory, 'aliased.tfstate'), JSON.stringify(aliased));
  run(directory, ['state', 'replace-provider', '-auto-approve', '-lock=false', '-state', 'aliased.tfstate',
    'example/example', 'example/replacement']);
  assert.equal(JSON.parse(readFileSync(join(directory, 'aliased.tfstate'), 'utf8')).resources[0].provider,
    'module.child.provider["registry.terraform.io/example/replacement"].alias');

  assert.match(run(directory, ['state', 'rm'], 1).stderr, /requires.*ADDRESS|Usage: terraform-ts state rm/);
  assert.match(run(directory, ['state', 'rm', '-unknown', 'example_item.item'], 1).stderr, /Unknown state rm option/);
  assert.match(run(directory, ['state', 'push'], 1).stderr, /Usage: terraform-ts state push/);
  assert.match(run(directory, ['state', 'push', '-unknown', 'snapshot.tfstate'], 1).stderr, /Unknown state push option/);
  assert.match(run(directory, ['state', 'push', '-lock-timeout=bad', 'snapshot.tfstate'], 1).stderr, /must use ms, s, m, or h/);
  assert.match(run(directory, ['state', 'push', '-lock=false', '-lock-timeout=999999999999999999999h',
    'snapshot.tfstate'], 1).stderr, /too large or precise/);
  assert.match(run(directory, ['state', 'push', 'snapshot.tfstate', 'other.tfstate'], 1).stderr, /Usage: terraform-ts state push/);
  assert.match(run(directory, ['state', 'replace-provider', 'example/example'], 1).stderr, /FROM_PROVIDER_FQN TO_PROVIDER_FQN/);
  assert.match(run(directory, ['state', 'replace-provider', 'invalid', 'example/replacement'], 1).stderr, /Invalid "from" provider/);
  assert.match(run(directory, ['state', 'replace-provider', '-backup=terraform.tfstate', '-auto-approve',
    'example/example', 'example/replacement'], 1).stderr, /backup path must be different from the state file path/);
  assert.match(run(directory, ['state', 'replace-provider', '-auto-approve', 'example/unused', 'example/replacement']).stdout,
    /No matching resources found/);
  const lowerSerial = JSON.parse(original);
  lowerSerial.serial = 0;
  writeFileSync(join(directory, 'lower-serial.tfstate'), JSON.stringify(lowerSerial));
  assert.match(run(directory, ['state', 'push', '-lock=false', 'lower-serial.tfstate'], 1).stderr,
    /destination state has a higher serial/);
  const invalidProvider = JSON.parse(original);
  invalidProvider.resources[0].provider = 'invalid provider address';
  writeFileSync(join(directory, 'invalid-provider.tfstate'), JSON.stringify(invalidProvider));
  assert.match(run(directory, ['state', 'replace-provider', '-state=invalid-provider.tfstate', '-auto-approve',
    'example/example', 'example/replacement'], 1).stderr, /invalid provider address/);
  assert.match(run(directory, ['state', 'replace-provider', '-state'], 1).stderr, /Option -state requires a path/);
  assert.match(run(directory, ['state', 'replace-provider', '-state=', 'example/example', 'example/replacement'], 1).stderr,
    /Option -state requires a path/);
  assert.match(run(directory, ['state', 'replace-provider', '-backup'], 1).stderr, /Option -backup requires a path/);
  assert.match(run(directory, ['state', 'replace-provider', '-backup=', 'example/example', 'example/replacement'], 1).stderr,
    /Option -backup requires a path/);
  assert.match(run(directory, ['state', 'replace-provider', '-lock-timeout'], 1).stderr,
    /Option -lock-timeout requires a duration/);
  assert.match(run(directory, ['state', 'replace-provider', '-var'], 1).stderr, /Option -var requires a value/);
  assert.match(run(directory, ['state', 'replace-provider', '-var-file'], 1).stderr, /Option -var-file requires a value/);
  assert.match(run(directory, ['state', 'replace-provider', '-unknown', 'example/example', 'example/replacement'], 1).stderr,
    /Unknown state replace-provider option/);
  assert.match(run(directory, ['state', 'replace-provider', '-lock=false', '-backup=-', '-var', 'unused=1',
    '-var-file', 'unused.tfvars', '-ignore-remote-version', '-no-color', 'example/unused', 'example/replacement']).stdout,
  /No matching resources found/);
  assert.match(run(directory, ['state', 'replace-provider', '-lock=true', '-lock-timeout', '10ms', '-backup', '-',
    '-auto-approve', 'example/unused', 'example/replacement']).stdout, /No matching resources found/);
  assert.match(run(directory, ['state', 'replace-provider', '-lock=false', '-lock-timeout=10ms', '-backup=-',
    '-auto-approve', 'example/unused', 'example/replacement']).stdout, /No matching resources found/);
});

test('state push reports malformed destination state after acquiring its lock', { skip: process.platform === 'win32' }, (t) => {
  const directory = fixture(t);
  writeFileSync(join(directory, 'terraform.tfstate'), '{ invalid');
  writeFileSync(join(directory, 'valid-input.tfstate'), JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 0,
    lineage: '12345678-1234-1234-1234-123456789abc',
    outputs: {},
    resources: [],
  }));
  const result = run(directory, ['state', 'push', 'valid-input.tfstate'], 1);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Error|JSON|object|quoted property/i);
  assert.equal(existsSync(join(directory, 'terraform.tfstate.lock')), false);
});

test('state rm initializes a missing lineage after removing an instance', { skip: process.platform === 'win32' }, (t) => {
  const directory = fixture(t);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  state.lineage = '';
  writeFileSync(join(directory, 'terraform.tfstate'), JSON.stringify(state));
  const removed = run(directory, ['state', 'rm', '-lock=false', 'example_item.item']);
  assert.match(removed.stdout, /Removed example_item\.item/);
  assert.match(JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8')).lineage,
    /^[0-9a-f-]{36}$/u);
});

test('state rm keeps untouched resources and the unremoved instances of a resource', {
  skip: process.platform === 'win32',
}, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-state-partial-rm-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), `
resource "terraform_data" "items" {
  count = 2
  input = "item"
}
resource "terraform_data" "keep" { input = "kept" }
`);
  run(directory, ['init']);
  run(directory, ['apply', '-auto-approve']);
  const removed = run(directory, ['state', 'rm', '-lock=false', 'terraform_data.items[0]']);
  assert.match(removed.stdout, /Removed terraform_data\.items\[0\]/);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.resources.find((resource) => resource.name === 'items').instances.length, 1);
  assert.equal(state.resources.some((resource) => resource.name === 'keep'), true);
});

test('state mv clears dependencies on a moved resource address', { skip: process.platform === 'win32' }, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-state-move-dependencies-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), `
resource "terraform_data" "source" { input = "seed" }
resource "terraform_data" "dependent" { input = terraform_data.source.output }
`);
  run(directory, ['init']);
  run(directory, ['apply', '-auto-approve']);
  const before = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(before.resources.find((resource) => resource.name === 'dependent').instances[0].dependencies,
    ['terraform_data.source']);
  before.resources.find((resource) => resource.name === 'dependent').instances[0].dependencies.unshift('[');
  writeFileSync(join(directory, 'terraform.tfstate'), JSON.stringify(before));
  const moved = run(directory, ['state', 'mv', '-lock=false', 'terraform_data.source', 'terraform_data.renamed']);
  assert.match(moved.stdout, /Moved terraform_data\.source to terraform_data\.renamed/);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  const dependent = state.resources.find((resource) => resource.name === 'dependent');
  assert.deepEqual(dependent.instances[0].dependencies ?? [], []);
});

test('state mv traverses dependency cycles and module selectors', { skip: process.platform === 'win32' }, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-state-move-dependency-edges-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'terraform {}\n');
  const provider = 'provider["terraform.io/builtin/terraform"]';
  const resource = (name, dependencies = [], module) => ({
    ...(module ? { module } : {}),
    mode: 'managed',
    type: 'terraform_data',
    name,
    provider,
    instances: [{ schema_version: 0, attributes: { id: name }, dependencies }],
  });
  writeFileSync(join(directory, 'terraform.tfstate'), JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: '12345678-1234-1234-1234-123456789abc',
    outputs: {},
    resources: [
      resource('source'),
      resource('cycle-a', ['terraform_data.cycle-b', 'terraform_data.missing']),
      resource('cycle-b', ['terraform_data.cycle-a']),
      resource('nested', ['terraform_data.source'], 'module.child'),
      resource('nested-dependent', ['module.child']),
    ],
  }));

  const moved = run(directory, ['state', 'mv', '-lock=false', 'terraform_data.source', 'terraform_data.renamed']);
  assert.match(moved.stdout, /Moved terraform_data\.source to terraform_data\.renamed/);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(state.resources.find((item) => item.name === 'cycle-a').instances[0].dependencies,
    ['terraform_data.cycle-b', 'terraform_data.missing']);
  assert.deepEqual(state.resources.find((item) => item.name === 'nested-dependent').instances[0].dependencies ?? [], []);
});
