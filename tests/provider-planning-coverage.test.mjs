import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readTerraformPlanArchive } from '../dist/operations/terraform-plan-archive.js';
import { loadConfiguration } from '../dist/config/loader.js';
import { buildProviderExecutionPlan, createProviderConfigurationBindings, selectProvider } from '../dist/operations/provider-planning.js';
import { emptyStateSource, parseStateFile } from '../dist/state/statefile.js';
import { createTargetSelection, parseTargetAddress } from '../dist/operations/targeting.js';
import { objectValue, stringType, stringValue, tupleValue, unknownValue } from '../dist/runtime/value.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const provider = fileURLToPath(new URL('./fixtures/ephemeral-provider.mjs', import.meta.url));
const identityProvider = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));
const actionProvider = fileURLToPath(new URL('./fixtures/action-provider.mjs', import.meta.url));
const skip = process.platform === 'win32';

function configuration(source) {
  return `terraform {\n  required_providers { example = { source = "example/example", version = "0.1.0" } }\n}\n${source}`;
}

function providerTypeMoveConfiguration() {
  return `moved {
  from = example_item.old
  to = example_renamed.new
}
resource "example_renamed" "new" {
  name = "one"
}
`;
}

function fixture(t, source, providerExecutable = provider, extraEnvironment = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-planning-'));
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
  writeFileSync(join(directory, 'main.tf'), configuration(source));
  const events = join(directory, 'events.jsonl');
  const run = (args, expected = 0, runEnvironment = {}) => {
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
        ...extraEnvironment,
        ...runEnvironment,
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    return result;
  };
  run(['init', '-input=false', `-plugin-dir=${mirror}`]);
  const readEvents = () => existsSync(events)
    ? readFileSync(events, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : [];
  const clearEvents = () => writeFileSync(events, '');
  const updateConfiguration = (nextSource) => writeFileSync(join(directory, 'main.tf'), configuration(nextSource));
  return { directory, events, run, readEvents, clearEvents, updateConfiguration };
}

test('opens and closes unused ephemeral resources during a saved no-op plan', { skip }, async (t) => {
  const project = fixture(t, 'ephemeral "example_token" "session" {}\n');
  project.run(['plan', '-out=saved']);
  const events = project.readEvents();
  const leaseEvents = events.filter((event) => event.type === 'open' || event.type === 'close');
  assert.deepEqual(leaseEvents.map((event) => event.type), ['open', 'close']);
  assert.equal(leaseEvents[1].value, leaseEvents[0].value);
  const archive = await readTerraformPlanArchive(readFileSync(join(project.directory, 'saved')));
  for (const [name, contents] of archive.files) assert.equal(contents.includes(Buffer.from(leaseEvents[0].value)), false, name);
});

test('rejects an ephemeral resource omitted from the installed provider schema', { skip }, (t) => {
  const project = fixture(t, 'ephemeral "example_token" "session" {}\n', provider, {
    TF_EPHEMERAL_FIXTURE_OMIT_SCHEMA: '1',
  });
  const result = project.run(['plan'], 1);
  assert.match(result.stdout + result.stderr, /does not define ephemeral resource "example_token"/u);
});

test('plans only the selected key of a keyed ephemeral resource', { skip }, async (t) => {
  const project = fixture(t, `ephemeral "example_token" "session" {
  for_each = toset(["east", "west"])
  seed = each.key
}
`);
  const configuration = await loadConfiguration(project.directory);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const root = { address: '', name: 'root', source: '', directory: project.directory, configuration, children: [] };
  const targetSelection = createTargetSelection(root, [
    parseTargetAddress('ephemeral.example_token.session["east"]'),
  ], false, state);
  const result = await buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state,
    targetSelection,
  });
  assert.deepEqual(result.provider_ephemeral_operations?.map((operation) => operation.instance_key?.value), ['east']);
});

test('defers an ephemeral resource until dependent resource inputs are available', { skip }, (t) => {
  const project = fixture(t, `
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
  project.run(['plan', '-out=saved']);
  assert.equal(project.readEvents().filter((event) => event.type === 'open').length, 0);
  project.run(['apply', 'saved']);
  const events = project.readEvents();
  const opened = events.find((event) => event.type === 'open');
  assert.equal(opened.seed, 'seed-value');
  assert.equal(events.find((event) => event.type === 'apply').value, opened.value);
  assert.equal(events.filter((event) => event.type === 'close').length, 1);
});

test('opens chained ephemeral resources in dependency order', { skip }, (t) => {
  const project = fixture(t, `ephemeral "example_token" "first" { seed = "root" }
ephemeral "example_token" "second" {
  seed = ephemeral.example_token.first.result
}
resource "example_item" "item" {
  name = "item"
  password_wo = ephemeral.example_token.second.result
}
`);

  project.run(['plan', '-out=saved']);
  const events = project.readEvents();
  const opened = events.filter((event) => event.type === 'open');
  const closed = events.filter((event) => event.type === 'close');
  assert.equal(opened.length, 2);
  assert.equal(opened[0].seed, 'root');
  assert.equal(opened[1].seed, opened[0].value);
  assert.deepEqual(closed.map((event) => event.value).sort(), opened.map((event) => event.value).sort());
});

test('opens transitive ephemeral dependencies needed for destroy-time provider configuration', { skip }, (t) => {
  const project = fixture(t, `provider "example" { alias = "bootstrap" }
provider "example" {
  token = ephemeral.example_token.second.result
}
resource "example_item" "item" {
  name = "one"
  password_wo = ephemeral.example_token.second.result
}
ephemeral "example_token" "first" {
  provider = example.bootstrap
  seed = "root"
}
ephemeral "example_token" "second" {
  provider = example.bootstrap
  seed = ephemeral.example_token.first.result
}
`, provider);
  project.run(['apply', '-auto-approve']);
  project.clearEvents();

  project.run(['plan', '-destroy', '-out=destroy']);

  const events = project.readEvents().filter((event) => event.type === 'open' || event.type === 'close');
  const opened = events.filter((event) => event.type === 'open');
  const closed = events.filter((event) => event.type === 'close');
  assert.equal(opened.length, 2);
  assert.deepEqual(opened.map((event) => event.seed), ['root', opened[0].value]);
  assert.deepEqual(events.map((event) => event.type), ['open', 'open', 'close', 'close']);
  assert.deepEqual(closed.map((event) => event.value).sort(), opened.map((event) => event.value).sort());
});

test('rejects cyclic ephemeral resource dependencies', { skip }, (t) => {
  const project = fixture(t, `ephemeral "example_token" "first" {
  seed = ephemeral.example_token.second.result
}
ephemeral "example_token" "second" {
  seed = ephemeral.example_token.first.result
}
resource "example_item" "item" {
  name = "item"
  password_wo = ephemeral.example_token.first.result
}
`);

  const result = project.run(['plan'], 1);
  assert.match(result.stdout + result.stderr, /Ephemeral resource dependency cycle/u);
  assert.equal(project.readEvents().filter((event) => event.type === 'open').length, 0);
});

test('honors target selection and omits unused ephemeral resources during destroy', { skip }, (t) => {
  const project = fixture(t, `
ephemeral "example_token" "session" {}
resource "terraform_data" "present" { input = "present" }
`);
  project.run(['apply', '-auto-approve']);
  project.clearEvents();
  project.run(['plan', '-target=terraform_data.present']);
  assert.equal(project.readEvents().filter((event) => event.type === 'open').length, 0);

  project.run(['plan', '-refresh-only']);
  assert.deepEqual(project.readEvents().filter((event) => event.type === 'open' || event.type === 'close')
    .map((event) => event.type), ['open', 'close']);
  project.clearEvents();
  project.run(['plan', '-destroy', '-detailed-exitcode'], 2);
  assert.deepEqual(project.readEvents(), []);
});

test('closes ephemeral leases when an ephemeral postcondition fails', { skip }, (t) => {
  const project = fixture(t, `
ephemeral "example_token" "session" {
  lifecycle {
    postcondition {
      condition = self.result == "unavailable"
      error_message = "Token rejected."
    }
  }
}
`);
  const result = project.run(['plan'], 1);
  assert.match(result.stdout + result.stderr, /Token rejected/);
  const events = project.readEvents();
  const leaseEvents = events.filter((event) => event.type === 'open' || event.type === 'close');
  assert.deepEqual(leaseEvents.map((event) => event.type), ['open', 'close']);
  assert.equal(leaseEvents[1].value, leaseEvents[0].value);
});

test('rejects an incomplete result from an ephemeral provider', { skip }, (t) => {
  const project = fixture(t, 'ephemeral "example_token" "session" {}\n', provider, {
    TF_EPHEMERAL_FIXTURE_INCOMPLETE_RESULT: '1',
  });
  const result = project.run(['plan'], 1);
  assert.match(result.stdout + result.stderr, /returned an incomplete value for ephemeral\.example_token\.session/u);
  const leaseEvents = project.readEvents().filter((event) => event.type === 'open' || event.type === 'close');
  assert.deepEqual(leaseEvents.map((event) => event.type), ['open', 'close']);
  assert.equal(leaseEvents[1].value, leaseEvents[0].value);
});

test('restores for_each ephemeral values into provider resource scopes', { skip }, (t) => {
  const project = fixture(t, 'ephemeral "example_token" "session" {\n'
    + '  for_each = toset(["east", "west"])\n  seed = each.key\n}\n'
    + 'resource "example_item" "item" {\n  name = "one"\n'
    + '  password_wo = ephemeral.example_token.session["east"].result\n}\n');
  project.run(['apply', '-auto-approve']);
  const events = project.readEvents();
  const selected = events.filter((event) => event.type === 'open' && event.seed === 'east').map((event) => event.value);
  assert.ok(selected.includes(events.find((event) => event.type === 'apply')?.value));
});

test('resolves a known variable key for an ephemeral resource dependency', { skip }, (t) => {
  const project = fixture(t, 'variable "zone" { default = "west" }\n'
    + 'ephemeral "example_token" "session" {\n'
    + '  for_each = toset(["east", "west"])\n  seed = each.key\n}\n'
    + 'resource "example_item" "item" {\n  name = "one"\n'
    + '  password_wo = ephemeral.example_token.session[var.zone].result\n}\n');
  project.run(['apply', '-auto-approve']);
  const events = project.readEvents();
  const selected = events.filter((event) => event.type === 'open' && event.seed === 'west').map((event) => event.value);
  assert.ok(selected.includes(events.find((event) => event.type === 'apply')?.value));
});

test('resolves a known variable index for an ephemeral resource dependency', { skip }, (t) => {
  const project = fixture(t, 'variable "index" { default = 1 }\n'
    + 'ephemeral "example_token" "session" {\n'
    + '  count = 2\n  seed = tostring(count.index)\n}\n'
    + 'resource "example_item" "item" {\n  name = "one"\n'
    + '  password_wo = ephemeral.example_token.session[var.index].result\n}\n');
  project.run(['apply', '-auto-approve']);
  const events = project.readEvents();
  const selected = events.filter((event) => event.type === 'open' && event.seed === '1').map((event) => event.value);
  assert.ok(selected.includes(events.find((event) => event.type === 'apply')?.value));
});

test('restores count-based ephemeral values into provider resource scopes', { skip }, (t) => {
  const project = fixture(t, 'ephemeral "example_token" "session" {\n'
    + '  count = 2\n  seed = tostring(count.index)\n}\n'
    + 'resource "example_item" "item" {\n  name = "one"\n'
    + '  password_wo = ephemeral.example_token.session[0].result\n}\n');
  project.run(['apply', '-auto-approve']);
  const events = project.readEvents();
  const selected = events.filter((event) => event.type === 'open' && event.seed === '0').map((event) => event.value);
  assert.ok(selected.includes(events.find((event) => event.type === 'apply')?.value));
});

test('reads a provider data source after its managed resource dependency applies', { skip }, (t) => {
  const project = fixture(t, `
resource "example_item" "item" { name = "one" }
data "example_lookup" "after_item" { name = example_item.item.id }
output "lookup_id" { value = data.example_lookup.after_item.id }
`, identityProvider);
  project.run(['plan', '-out=saved']);
  project.run(['apply', 'saved']);
  const state = JSON.parse(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.outputs.lookup_id.value, 'id-id-one');
  assert.deepEqual(state.resources.map((resource) => [resource.mode, resource.type]), [
    ['managed', 'example_item'], ['data', 'example_lookup'],
  ]);
});

test('plans provider data sources through provider data dependencies', { skip }, async (t) => {
  const project = fixture(t, `
data "example_lookup" "first" { name = "one" }
data "example_lookup" "second" { name = data.example_lookup.first.id }
output "lookup_id" { value = data.example_lookup.second.id }
`, identityProvider);
  const configuration = await loadConfiguration(project.directory);
  const parsedState = parseStateFile(emptyStateSource());
  assert.ok(parsedState.state);
  const plan = await buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state: parsedState.state,
  });
  assert.deepEqual(plan.provider_data_operations?.map((operation) => operation.data_name), ['first', 'second']);
  assert.deepEqual(plan.provider_data_operations?.[1]?.dependencies, ['data.example_lookup.first']);

  project.run(['plan', '-out=saved']);
  project.run(['apply', 'saved']);
  const state = JSON.parse(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.outputs.lookup_id.value, 'id-id-one');
  assert.deepEqual(state.resources.filter((resource) => resource.mode === 'data').map((resource) => resource.name), ['first', 'second']);
});

test('uses known cached data and refreshes cached values that still contain unknown fields', { skip }, async (t) => {
  const project = fixture(t, 'data "example_lookup" "item" { name = "one" }\n', identityProvider);
  const configuration = await loadConfiguration(project.directory);
  const parsed = parseStateFile(emptyStateSource());
  assert.ok(parsed.state);
  const build = (cachedValue) => buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state: parsed.state,
    providerDataValues: new Map([['data.example_lookup.item', cachedValue]]),
  });

  const cached = await build(objectValue(new Map([
    ['id', stringValue('cached-id')],
    ['name', stringValue('one')],
  ])));
  assert.deepEqual(cached.data_reads ?? [], []);
  assert.equal(cached.provider_data_operations?.length, 1);

  const refreshed = await build(objectValue(new Map([
    ['id', unknownValue(stringType)],
    ['name', stringValue('one')],
  ])));
  assert.deepEqual(refreshed.data_reads ?? [], []);
  assert.equal(refreshed.provider_data_operations?.length, 1);

  project.updateConfiguration(`data "example_lookup" "counted" {
  count = 2
  name = "lookup-${'${count.index}'}"
}
data "example_lookup" "keyed" {
  for_each = { east = "one", west = "two" }
  name = each.value
}
`);
  const collectionConfiguration = await loadConfiguration(project.directory);
  const value = (name, id) => objectValue(new Map([
    ['id', stringValue(id)],
    ['name', stringValue(name)],
  ]));
  const collections = await buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration: collectionConfiguration,
    state: parsed.state,
    providerDataValues: new Map([
      ['data.example_lookup.counted', tupleValue([value('lookup-0', 'id-0'), value('lookup-1', 'id-1')])],
      ['data.example_lookup.keyed', objectValue(new Map([
        ['east', value('one', 'id-east')],
        ['west', value('two', 'id-west')],
      ]))],
    ]),
  });
  assert.equal(collections.provider_data_operations?.length, 4);
  assert.deepEqual(collections.data_reads ?? [], []);
});

test('reports provider data-read failures through the planning callback', { skip }, async (t) => {
  const previous = process.env.TF_IDENTITY_FIXTURE_DATA_MISSING_STATE;
  process.env.TF_IDENTITY_FIXTURE_DATA_MISSING_STATE = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.TF_IDENTITY_FIXTURE_DATA_MISSING_STATE;
    else process.env.TF_IDENTITY_FIXTURE_DATA_MISSING_STATE = previous;
  });
  const project = fixture(t, 'data "example_lookup" "item" { name = "one" }\n', identityProvider);
  const configuration = await loadConfiguration(project.directory);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const events = [];

  await assert.rejects(buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state,
    onDataRead: (event) => events.push(event),
  }), /Provider returned no state for data\.example_lookup\.item/u);
  assert.deepEqual(events.map((event) => event.phase), ['start', 'errored']);
});

test('rejects provider resource and data-source dependency cycles', { skip }, async (t) => {
  const project = fixture(t, `
resource "example_item" "first" { name = example_item.second.name }
resource "example_item" "second" { name = example_item.first.name }
`, identityProvider);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);

  const resourceConfiguration = await loadConfiguration(project.directory);
  await assert.rejects(buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration: resourceConfiguration,
    state,
  }), /Provider resource dependency cycle includes/u);

  project.updateConfiguration(`
data "example_lookup" "first" { name = data.example_lookup.second.name }
data "example_lookup" "second" { name = data.example_lookup.first.name }
`);
  const dataConfiguration = await loadConfiguration(project.directory);
  await assert.rejects(buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration: dataConfiguration,
    state,
  }), /Data source dependency cycle includes/u);
});

test('plans mocked provider config with each nested block mode', { skip }, async (t) => {
  const previous = process.env.TF_IDENTITY_FIXTURE_NESTED_PROVIDER_SCHEMA;
  process.env.TF_IDENTITY_FIXTURE_NESTED_PROVIDER_SCHEMA = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.TF_IDENTITY_FIXTURE_NESTED_PROVIDER_SCHEMA;
    else process.env.TF_IDENTITY_FIXTURE_NESTED_PROVIDER_SCHEMA = previous;
  });
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  const configuration = await loadConfiguration(project.directory);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const plan = await buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state,
    testMockProviders: new Map([['example|', {
      overrideDuring: 'plan',
      resources: new Map(),
      dataSources: new Map(),
    }]]),
  });

  assert.equal(plan.provider_operations?.length, 1);
  assert.equal(plan.provider_operations?.[0]?.type_name, 'example_item');
  assert.equal(plan.provider_operations?.[0]?.resource_name, 'item');
});

test('rejects direct actions through mocked providers', { skip }, async (t) => {
  const project = fixture(t, [
    'action "example_record" "run" {',
    '  config { message = "hello" }',
    '}',
  ].join('\n'), actionProvider);
  const configuration = await loadConfiguration(project.directory);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);

  await assert.rejects(buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state,
    invokeAction: 'action.example_record.run',
    testMockProviders: new Map([['example|', {
      overrideDuring: 'plan',
      resources: new Map(),
      dataSources: new Map(),
    }]]),
  }), /cannot be invoked through a mock provider/u);
});

test('reports provider planning failures while closing ephemeral leases', { skip }, async (t) => {
  const previous = process.env.TF_EPHEMERAL_FIXTURE_CLOSE_ERROR;
  process.env.TF_EPHEMERAL_FIXTURE_CLOSE_ERROR = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.TF_EPHEMERAL_FIXTURE_CLOSE_ERROR;
    else process.env.TF_EPHEMERAL_FIXTURE_CLOSE_ERROR = previous;
  });
  const project = fixture(t, 'ephemeral "example_token" "session" {}\n');
  const configuration = await loadConfiguration(project.directory);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);

  await assert.rejects(buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state,
  }), /could not be closed after planning/u);
});

test('uses provider test overrides when planning a forced replacement', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  project.run(['apply', '-auto-approve']);
  const configuration = await loadConfiguration(project.directory);
  const state = parseStateFile(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8')).state;
  assert.ok(state);
  const target = parseTargetAddress('example_item.item');
  const overrides = new Map([['example_item.item', {
    kind: 'resource',
    address: 'example_item.item',
    target,
    values: new Map([['id', stringValue('mocked-id')]]),
    during: 'plan',
  }]]);

  const plan = await buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state,
    forceReplaceAddresses: ['example_item.item'],
    testOverrides: overrides,
  });

  assert.equal(plan.provider_operations?.[0]?.action, 'replace');
  assert.ok(plan.provider_operations?.[0]?.planned_state);
});

test('defers mocked data reads that still contain unknown defaults', { skip }, async (t) => {
  const project = fixture(t, 'data "example_lookup" "item" { name = "one" }\n', identityProvider);
  const configuration = await loadConfiguration(project.directory);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);

  const plan = await buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state,
    testMockProviders: new Map([['example|', {
      overrideDuring: 'plan',
      resources: new Map(),
      dataSources: new Map([['example_lookup', { defaults: new Map([['id', unknownValue(stringType)]]) }]]),
    }]]),
  });

  assert.deepEqual(plan.data_reads, ['data.example_lookup.item']);
  assert.equal(plan.provider_data_operations?.[0]?.planned_value, undefined);
});

test('defers provider data reads whose provider data dependency is unknown', { skip }, async (t) => {
  const project = fixture(t, `
data "example_lookup" "first" { name = "one" }
data "example_lookup" "second" { name = data.example_lookup.first.id }
`, identityProvider);
  const configuration = await loadConfiguration(project.directory);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);

  const plan = await buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state,
    testMockProviders: new Map([['example|', {
      overrideDuring: 'plan',
      resources: new Map(),
      dataSources: new Map([['example_lookup', { defaults: new Map([['id', unknownValue(stringType)]]) }]]),
    }]]),
  });

  assert.deepEqual(plan.data_reads, ['data.example_lookup.first', 'data.example_lookup.second']);
  assert.deepEqual(plan.provider_data_operations?.map((operation) => operation.planned_value), [undefined, undefined]);
});

test('preserves ignored attributes from prior state for legacy provider responses', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_LEGACY_TYPE_SYSTEM: '1',
  });
  project.run(['apply', '-auto-approve']);
  project.updateConfiguration(`resource "example_item" "item" {
  name = "two"
  lifecycle { ignore_changes = [name] }
}
`);

  const plan = project.run(['plan', '-detailed-exitcode']);
  assert.match(plan.stdout, /No changes/u);
});

test('records provider data read failures in check results', { skip }, async (t) => {
  const previous = process.env.TF_IDENTITY_FIXTURE_DATA_MISSING_STATE;
  process.env.TF_IDENTITY_FIXTURE_DATA_MISSING_STATE = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.TF_IDENTITY_FIXTURE_DATA_MISSING_STATE;
    else process.env.TF_IDENTITY_FIXTURE_DATA_MISSING_STATE = previous;
  });
  const project = fixture(t, `check "remote" {
  data "example_lookup" "item" { name = "one" }
  assert {
    condition = data.example_lookup.item.id != ""
    error_message = "missing remote id"
  }
}
`, identityProvider);
  const configuration = await loadConfiguration(project.directory);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);

  const plan = await buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state,
  });

  assert.ok(plan.check_diagnostics?.some((diagnostic) => diagnostic.summary.includes('Provider returned no state')));
  assert.ok(plan.provider_data_operations?.some((operation) => operation.check_read_failed));
});

test('rejects an empty dynamic value returned by a provider data source', { skip }, (t) => {
  const project = fixture(t, 'data "example_lookup" "item" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_DATA_EMPTY_STATE: '1',
  });
  const result = project.run(['plan'], 1);
  assert.match(result.stdout + result.stderr, /Provider returned no state for data\.example_lookup\.item/u);
});

test('handles deferred, absent, and incomplete provider planning responses', { skip }, (t) => {
  const deferredResource = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_PLAN_DEFERRED: '1',
  });
  const deferredResourceResult = deferredResource.run(['plan'], 1);
  assert.match(deferredResourceResult.stdout + deferredResourceResult.stderr, /deferred planning.*deferred changes are not supported/u);

  const deferredData = fixture(t, 'data "example_lookup" "item" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_DATA_DEFERRED: '1',
  });
  deferredData.run(['plan', '-out=deferred']);
  assert.match(deferredData.run(['show', '-json', 'deferred']).stdout, /example_lookup/u);

  const missingData = fixture(t, 'data "example_lookup" "item" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_DATA_MISSING_STATE: '1',
  });
  const missingDataResult = missingData.run(['plan'], 1);
  assert.match(missingDataResult.stdout + missingDataResult.stderr, /Provider returned no state/);

  const incompleteData = fixture(t, 'data "example_lookup" "item" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_DATA_INCOMPLETE: '1',
  });
  const incompleteDataResult = incompleteData.run(['plan'], 1);
  assert.match(incompleteDataResult.stdout + incompleteDataResult.stderr, /returned an incomplete value/);

  const missingResource = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_PLAN_MISSING_STATE: '1',
  });
  const missingResourceResult = missingResource.run(['plan'], 1);
  assert.match(missingResourceResult.stdout + missingResourceResult.stderr, /Provider returned no planned state/);

  const deferredReplacement = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  deferredReplacement.run(['apply', '-auto-approve']);
  const deferredReplacementResult = deferredReplacement.run(['plan', '-replace=example_item.item'], 1, {
    TF_IDENTITY_FIXTURE_PLAN_REPLACEMENT_DEFERRED: '1',
  });
  assert.match(deferredReplacementResult.stdout + deferredReplacementResult.stderr, /deferred planning.*deferred changes are not supported/);
});

test('rejects native plans that omit configured provider resources or data sources', { skip }, async (t) => {
  const resourceProject = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  const resourceConfiguration = await loadConfiguration(resourceProject.directory);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  await assert.rejects(buildProviderExecutionPlan({
    directory: resourceProject.directory,
    workspace: 'default',
    stateFile: join(resourceProject.directory, 'terraform.tfstate'),
    configuration: resourceConfiguration,
    state,
    nativeResourceChanges: new Map(),
  }), /The saved plan does not contain a matching change for example_item\.item/u);

  const dataProject = fixture(t, 'data "example_lookup" "item" { name = "one" }\n', identityProvider);
  const dataConfiguration = await loadConfiguration(dataProject.directory);
  await assert.rejects(buildProviderExecutionPlan({
    directory: dataProject.directory,
    workspace: 'default',
    stateFile: join(dataProject.directory, 'terraform.tfstate'),
    configuration: dataConfiguration,
    state,
    nativeDataChanges: new Map(),
  }), /The saved plan does not contain matching data for data\.example_lookup\.item/u);
});

test('rejects a native plan without a deletion for a state-only provider resource', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  project.run(['apply', '-auto-approve']);
  project.updateConfiguration('');

  const configuration = await loadConfiguration(project.directory);
  const parsedState = parseStateFile(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(parsedState.diagnostics, []);
  assert.ok(parsedState.state);

  await assert.rejects(buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state: parsedState.state,
    nativeResourceChanges: new Map(),
  }), /The saved plan does not contain a matching deletion for example_item\.item/u);
});

test('rejects an indexed provider instance whose saved state has no attributes', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  project.updateConfiguration('');
  const configuration = await loadConfiguration(project.directory);
  const parsedState = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 1,
    lineage: 'provider-missing-attributes',
    outputs: {},
    resources: [{
      mode: 'managed',
      type: 'example_item',
      name: 'item',
      provider: 'provider["registry.terraform.io/example/example"]',
      instances: [{ schema_version: 0, index_key: 0, dependencies: [] }],
    }],
  }));
  assert.deepEqual(parsedState.diagnostics, []);
  assert.ok(parsedState.state);

  await assert.rejects(buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state: parsedState.state,
    refresh: false,
  }), /State for example_item\.item has no object attributes/u);
});

test('creates refresh-only provider snapshots and destroys managed provider resources', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  project.run(['apply', '-auto-approve']);
  project.run(['plan', '-refresh-only', '-out=refresh']);
  project.run(['apply', 'refresh']);
  const refreshed = JSON.parse(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(refreshed.resources[0].instances[0].attributes.id, 'id-one');

  project.run(['plan', '-destroy', '-out=destroy']);
  project.run(['apply', 'destroy']);
  const destroyed = JSON.parse(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8'));
  assert.deepEqual(destroyed.resources, []);
});

test('builds refresh-only provider operations for managed state', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  project.run(['apply', '-auto-approve']);
  const statePath = join(project.directory, 'terraform.tfstate');
  const stateDocument = JSON.parse(readFileSync(statePath, 'utf8'));
  stateDocument.resources[0].instances[0].attributes.id = 'stale';
  writeFileSync(statePath, JSON.stringify(stateDocument));
  const configuration = await loadConfiguration(project.directory);
  const parsed = parseStateFile(readFileSync(statePath, 'utf8'));
  assert.ok(parsed.state);

  const plan = await buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: statePath,
    configuration,
    state: parsed.state,
    refreshOnly: true,
  });
  assert.equal(plan.planning_mode, 'refresh-only');
  assert.ok(plan.provider_operations.some((operation) => operation.refresh_only));
});

test('covers provider refresh warnings and malformed diagnostics', { skip }, (t) => {
  const warning = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  warning.run(['apply', '-auto-approve']);
  const warningResult = warning.run(['plan', '-refresh-only'], 0, {
    TF_IDENTITY_FIXTURE_IMPORT_MODE: 'read-warning',
  });
  assert.match(warningResult.stderr, /Warning from provider .*for example_item\.item:/u);

  const invalid = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  invalid.run(['apply', '-auto-approve']);
  const invalidResult = invalid.run(['plan', '-refresh-only'], 1, {
    TF_IDENTITY_FIXTURE_IMPORT_MODE: 'read-invalid-diagnostic',
  });
  assert.match(invalidResult.stdout + invalidResult.stderr, /readResource RPC failed: 13 INTERNAL: Error serializing response/u);
});

test('rejects deferred, missing, and unknown provider refresh states', { skip }, (t) => {
  for (const [mode, message] of [
    ['read-deferred', /deferred refreshing example_item\.item/u],
    ['read-missing-state', /Provider returned no refreshed state for example_item\.item/u],
    ['read-unknown-state', /returned unknown state while refreshing example_item\.item/u],
  ]) {
    const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
    project.run(['apply', '-auto-approve']);
    const result = project.run(['plan', '-refresh-only'], 1, {
      TF_IDENTITY_FIXTURE_IMPORT_MODE: mode,
    });
    assert.match(result.stdout + result.stderr, message, mode);
  }
});

test('serializes refresh-only updates and deletions for keyed aliased provider resources', { skip }, async (t) => {
  const project = fixture(t, `
provider "example" { alias = "secondary" }
resource "example_item" "keyed" {
  provider = example.secondary
  for_each = { east = "one" }
  name = each.value
}
`, identityProvider);
  project.run(['apply', '-auto-approve']);
  const statePath = join(project.directory, 'terraform.tfstate');
  const stateDocument = JSON.parse(readFileSync(statePath, 'utf8'));
  stateDocument.resources[0].instances[0].attributes.id = 'stale';
  writeFileSync(statePath, JSON.stringify(stateDocument));
  const state = parseStateFile(readFileSync(statePath, 'utf8')).state;
  assert.ok(state);
  const configuration = await loadConfiguration(project.directory);
  const updatePlan = await buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: statePath,
    configuration,
    state,
    refreshOnly: true,
  });
  const update = updatePlan.provider_operations.find((operation) => operation.refresh_only);
  assert.equal(update?.action, 'update');
  assert.equal(update?.provider_alias, 'secondary');
  assert.equal(update?.each_mode, 'map');
  assert.equal(update?.instance_key?.value, 'east');

  project.updateConfiguration('provider "example" { alias = "secondary" }\n');
  const removedConfiguration = await loadConfiguration(project.directory);
  const previousReadMode = process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE;
  process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE = 'read-null-state';
  try {
    const deletePlan = await buildProviderExecutionPlan({
      directory: project.directory,
      workspace: 'default',
      stateFile: statePath,
      configuration: removedConfiguration,
      state,
      refreshOnly: true,
    });
    const deletion = deletePlan.provider_operations.find((operation) => operation.refresh_only);
    assert.equal(deletion?.action, 'delete');
    assert.equal(deletion?.provider_alias, 'secondary');
    assert.equal(deletion?.each_mode, 'map');
    assert.equal(deletion?.instance_key?.value, 'east');
  } finally {
    if (previousReadMode === undefined) delete process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE;
    else process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE = previousReadMode;
  }
});

test('records removed keyed aliased resources when refresh reports no prior object', { skip }, async (t) => {
  const project = fixture(t, `
provider "example" { alias = "secondary" }
resource "example_item" "keyed" {
  provider = example.secondary
  for_each = { east = "one" }
  name = each.value
}
resource "example_item" "plain" {
  name = "plain"
}
`, identityProvider);
  project.run(['apply', '-auto-approve']);
  project.updateConfiguration('provider "example" { alias = "secondary" }\n');
  const stateFile = join(project.directory, 'terraform.tfstate');
  const stateDocument = JSON.parse(readFileSync(stateFile, 'utf8'));
  const keyedState = stateDocument.resources.find((resource) => resource.name === 'keyed');
  assert.ok(keyedState);
  const deposedResource = structuredClone(keyedState);
  deposedResource.name = 'old';
  deposedResource.instances = [{ ...structuredClone(keyedState.instances[0]), deposed: 'old-object' }];
  stateDocument.resources.push(deposedResource);
  writeFileSync(stateFile, JSON.stringify(stateDocument));
  const parsed = parseStateFile(readFileSync(stateFile, 'utf8'));
  assert.ok(parsed.state);
  const configuration = await loadConfiguration(project.directory);
  const previousReadMode = process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE;
  process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE = 'read-null-state';
  try {
    const plan = await buildProviderExecutionPlan({
      directory: project.directory,
      workspace: 'default',
      stateFile,
      configuration,
      state: parsed.state,
    });
    const keyedDeletion = plan.provider_operations.find((operation) => operation.resource_name === 'keyed');
    assert.equal(keyedDeletion?.action, 'delete');
    assert.equal(keyedDeletion?.provider_alias, 'secondary');
    assert.equal(keyedDeletion?.each_mode, 'map');
    assert.equal(keyedDeletion?.instance_key?.value, 'east');
    const plainDeletion = plan.provider_operations.find((operation) => operation.resource_name === 'plain');
    assert.equal(plainDeletion?.action, 'delete');
    assert.equal(plainDeletion?.provider_alias, undefined);
    assert.equal(plainDeletion?.each_mode, undefined);
    assert.equal(plainDeletion?.instance_key, undefined);
    const deposedDeletion = plan.provider_operations.find((operation) => operation.resource_name === 'old');
    assert.equal(deposedDeletion?.deposed_key, 'old-object');

    const overrides = new Map(['keyed', 'old'].map((name) => {
      const address = `example_item.${name}["east"]`;
      return [address, {
        kind: 'resource',
        address,
        target: parseTargetAddress(address),
        values: new Map([['id', stringValue(`mocked-${name}`)]]),
        during: 'apply',
      }];
    }));
    const destroyPlan = await buildProviderExecutionPlan({
      directory: project.directory,
      workspace: 'default',
      stateFile,
      configuration,
      state: parsed.state,
      refresh: false,
      destroy: true,
      testOverrides: overrides,
    });
    const mockedDelete = destroyPlan.provider_operations.find((operation) => operation.resource_name === 'keyed');
    assert.equal(mockedDelete?.test_mock?.overrideDuring, 'apply');
    const mockedDeposedDelete = destroyPlan.provider_operations.find((operation) => operation.resource_name === 'old');
    assert.equal(mockedDeposedDelete?.deposed_key, 'old-object');
    assert.equal(mockedDeposedDelete?.test_mock?.overrideDuring, 'apply');
    assert.equal(destroyPlan.changes.find((change) => change.address.includes('example_item.old'))?.reason, 'deposed object');
  } finally {
    if (previousReadMode === undefined) delete process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE;
    else process.env.TF_IDENTITY_FIXTURE_IMPORT_MODE = previousReadMode;
  }
});

test('plans removal of every count-indexed provider instance from state', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "counted" {\n  count = 2\n  name = "item-${count.index}"\n}\n', identityProvider);
  project.run(['apply', '-auto-approve']);
  project.updateConfiguration('');
  const stateFile = join(project.directory, 'terraform.tfstate');
  const parsed = parseStateFile(readFileSync(stateFile, 'utf8'));
  assert.ok(parsed.state);
  const configuration = await loadConfiguration(project.directory);

  const plan = await buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile,
    configuration,
    state: parsed.state,
    refresh: false,
  });

  const removals = plan.provider_operations.filter((operation) => operation.resource_name === 'counted');
  assert.deepEqual(removals.map((operation) => operation.instance_key?.value), [0, 1]);
  assert.deepEqual(removals.map((operation) => operation.each_mode), ['list', 'list']);
  assert.deepEqual(plan.changes.filter((change) => change.address.startsWith('example_item.counted['))
    .map((change) => change.action), ['delete', 'delete']);
});

test('refreshes and replans a changed resource in minimal-refresh mode', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  project.run(['apply', '-auto-approve']);
  const stateFile = join(project.directory, 'terraform.tfstate');
  const parsed = parseStateFile(readFileSync(stateFile, 'utf8'));
  assert.ok(parsed.state);

  const unchangedConfiguration = await loadConfiguration(project.directory);
  const unchanged = await buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile,
    configuration: unchangedConfiguration,
    state: parsed.state,
    minimalRefresh: true,
  });
  assert.equal(unchanged.changed, false);

  project.updateConfiguration('resource "example_item" "item" { name = "two" }\n');
  const configuration = await loadConfiguration(project.directory);
  const plan = await buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile,
    configuration,
    state: parsed.state,
    minimalRefresh: true,
  });

  assert.equal(plan.changed, true);
  assert.equal(plan.provider_operations?.[0]?.action, 'update');
});

test('moves a provider resource between addresses without replacing its state', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "old" { name = "one" }\n', identityProvider);
  project.run(['apply', '-auto-approve']);
  project.updateConfiguration(`
moved {
  from = example_item.old
  to = example_item.new
}
resource "example_item" "new" { name = "one" }
`);
  project.run(['plan', '-out=moved']);
  project.run(['apply', 'moved']);
  assert.equal(project.run(['state', 'list']).stdout.trim(), 'example_item.new');
  const state = JSON.parse(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.resources[0].instances[0].attributes.id, 'id-one');
});

test('migrates valid null_resource state to terraform_data and rejects malformed attributes', { skip }, async (t) => {
  const project = fixture(t, [
    'moved {',
    '  from = null_resource.old',
    '  to = terraform_data.new',
    '}',
    'resource "terraform_data" "new" { input = "migrated" }',
  ].join('\n'), identityProvider);
  const configuration = await loadConfiguration(project.directory);
  const movedBlock = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .find((item) => item.kind === 'block' && item.type === 'moved');
  assert.ok(movedBlock && movedBlock.kind === 'block');
  const providerStateMigrations = [{ from: 'null_resource.old', to: 'terraform_data.new', block: movedBlock }];
  const makeState = (attributes, provider = 'provider["registry.terraform.io/hashicorp/null"]') => {
    const parsed = parseStateFile(JSON.stringify({
      version: 4,
      terraform_version: '1.17.3',
      serial: 1,
      lineage: 'null-resource-migration',
      outputs: {},
      resources: [{
        mode: 'managed',
        type: 'null_resource',
        name: 'old',
        provider,
        instances: [{ schema_version: 0, attributes, dependencies: [] }],
      }],
    }));
    assert.deepEqual(parsed.diagnostics, []);
    assert.ok(parsed.state);
    return parsed.state;
  };
  const plan = (state) => buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state,
    providerStateMigrations,
  });

  for (const triggers of [{ region: 'west' }, null]) {
    const migration = await plan(makeState({ id: 'saved-id', triggers }));
    const moved = JSON.parse(migration.moved_state).resources[0];
    assert.equal(moved.type, 'terraform_data');
    assert.equal(moved.name, 'new');
    assert.equal(moved.instances[0].attributes.id, 'saved-id');
    const triggerValue = moved.instances[0].attributes.triggers_replace;
    assert.deepEqual(triggerValue?.value ?? triggerValue, triggers);
  }

  for (const attributes of [
    { triggers: {} },
    { id: { invalid: true }, triggers: {} },
    { id: 'saved-id' },
    { id: 'saved-id', triggers: 'invalid' },
    { id: 'saved-id', triggers: { region: 1 } },
  ]) {
    await assert.rejects(plan(makeState(attributes)), /null_resource state has invalid attributes/u);
  }
  await assert.rejects(plan(makeState({ id: 'saved-id', triggers: {} },
    'provider["registry.terraform.io/example/example"]')), /Only the official hashicorp\/null provider/u);
});

test('plans configured same-type provider state migrations', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "old" { name = "one" }\n', identityProvider);
  project.run(['apply', '-auto-approve']);
  project.updateConfiguration(`moved {
  from = example_item.old
  to = example_item.new
}
resource "example_item" "new" { name = "one" }
`);
  const configuration = await loadConfiguration(project.directory);
  const parsed = parseStateFile(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8'));
  assert.ok(parsed.state);
  const block = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .find((item) => item.kind === 'block' && item.type === 'moved');
  assert.ok(block && block.kind === 'block');

  const plan = await buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state: parsed.state,
    providerStateMigrations: [{ from: 'example_item.old', to: 'example_item.new', block }],
  });
  assert.deepEqual(plan.moved_addresses, [{ from: 'example_item.old', to: 'example_item.new' }]);
  assert.equal(plan.changed, true);
  assert.equal(JSON.parse(plan.resulting_state).resources[0].name, 'new');
});

test('rejects same-type provider state migrations to unconfigured resources', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "old" { name = "one" }\n', identityProvider);
  project.run(['apply', '-auto-approve']);
  project.updateConfiguration(`moved {
  from = example_item.old
  to = example_item.missing
}
`);
  const configuration = await loadConfiguration(project.directory);
  const parsed = parseStateFile(readFileSync(join(project.directory, 'terraform.tfstate'), 'utf8'));
  assert.ok(parsed.state);
  const block = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .find((item) => item.kind === 'block' && item.type === 'moved');
  assert.ok(block && block.kind === 'block');

  await assert.rejects(() => buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state: parsed.state,
    providerStateMigrations: [{ from: 'example_item.old', to: 'example_item.missing', block }],
  }), /does not identify a configured managed resource/);
});

test('moves provider state across resource types when the provider supports migration', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "old" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_MOVE_SUPPORTED: '1',
  });
  project.run(['apply', '-auto-approve']);
  const statePath = join(project.directory, 'terraform.tfstate');
  const priorState = JSON.parse(readFileSync(statePath, 'utf8'));
  priorState.resources[0].instances[0].identity_schema_version = 2;
  writeFileSync(statePath, JSON.stringify(priorState));
  project.updateConfiguration(`
moved {
  from = example_item.old
  to = example_renamed.new
}
resource "example_renamed" "new" { name = "one" }
`);
  project.run(['plan', '-out=moved']);
  project.run(['apply', 'moved']);
  const movedState = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(movedState.resources.length, 1);
  assert.equal(movedState.resources[0].type, 'example_renamed');
  assert.equal(movedState.resources[0].instances[0].attributes.id, 'id-one');
  assert.equal(movedState.resources[0].instances[0].identity.id, 'id-one');
});

test('rejects provider state moves when the provider does not advertise migration support', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "old" { name = "one" }\n', identityProvider);
  project.run(['apply', '-auto-approve']);
  project.updateConfiguration(`
moved {
  from = example_item.old
  to = example_renamed.new
}
resource "example_renamed" "new" { name = "one" }
`);
  const result = project.run(['plan'], 1);
  assert.match(result.stdout + result.stderr, /does not support moving state/);
});

test('validates state and identity returned by provider state migration', { skip }, async (t) => {
  const incompleteState = fixture(t, 'resource "example_item" "old" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_MOVE_SUPPORTED: '1',
    TF_IDENTITY_FIXTURE_MOVE_INCOMPLETE: '1',
  });
  incompleteState.run(['apply', '-auto-approve']);
  incompleteState.updateConfiguration(providerTypeMoveConfiguration());
  const incompleteStateResult = incompleteState.run(['plan'], 1);
  assert.match(incompleteStateResult.stdout + incompleteStateResult.stderr, /returned incomplete migrated state/);

  const incompleteIdentity = fixture(t, 'resource "example_item" "old" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_MOVE_SUPPORTED: '1',
    TF_IDENTITY_FIXTURE_MOVE_IDENTITY_INCOMPLETE: '1',
  });
  incompleteIdentity.run(['apply', '-auto-approve']);
  incompleteIdentity.updateConfiguration(providerTypeMoveConfiguration());
  const incompleteIdentityResult = incompleteIdentity.run(['plan'], 1);
  assert.match(incompleteIdentityResult.stdout + incompleteIdentityResult.stderr, /returned incomplete identity data/);
});

test('requires an identity schema for migrated provider identity data', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "old" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_MOVE_SUPPORTED: '1',
    TF_IDENTITY_FIXTURE_OMIT_RENAMED_IDENTITY: '1',
  });
  project.run(['apply', '-auto-approve']);
  project.updateConfiguration(providerTypeMoveConfiguration());
  const result = project.run(['plan'], 1);
  assert.match(result.stdout + result.stderr, /identity data without an identity schema/);
});

test('reports provider diagnostics during state migration', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "old" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_MOVE_SUPPORTED: '1',
    TF_IDENTITY_FIXTURE_MOVE_DIAGNOSTIC: '1',
  });
  project.run(['apply', '-auto-approve']);
  project.updateConfiguration(providerTypeMoveConfiguration());
  const result = project.run(['plan'], 1);
  assert.match(result.stdout + result.stderr, /Move rejected by fixture/);
});

test('rejects provider state migration when the source has no JSON attributes', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "old" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_MOVE_SUPPORTED: '1',
  });
  project.run(['apply', '-auto-approve']);
  const statePath = join(project.directory, 'terraform.tfstate');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  delete state.resources[0].instances[0].attributes;
  writeFileSync(statePath, JSON.stringify(state));
  project.updateConfiguration(providerTypeMoveConfiguration());
  const result = project.run(['plan'], 1);
  assert.match(result.stdout + result.stderr, /has no JSON attributes for provider migration/);
});

test('plans and refreshes provider resources retained only in state', { skip }, (t) => {
  const project = fixture(t, `
resource "example_item" "item" { name = "one" }
resource "example_item" "counted" {
  count = 2
  name = tostring(count.index)
}
resource "example_item" "mapped" {
  for_each = { east = "one", west = "two" }
  name = each.value
}
`, identityProvider);
  project.run(['apply', '-auto-approve']);

  writeFileSync(join(project.directory, 'main.tf'), '');
  const destroy = project.run(['plan', '-destroy']);
  assert.match(destroy.stdout, /5 to destroy/);

  const refresh = project.run(['plan', '-refresh-only']);
  assert.match(refresh.stdout, /No changes/);
});

test('reports a missing provider schema for a resource retained only in state', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  project.run(['apply', '-auto-approve']);
  project.updateConfiguration('');
  const result = project.run(['plan'], 1, { TF_IDENTITY_FIXTURE_OMIT_ITEM: '1' });
  assert.match(result.stdout + result.stderr, /does not define resource "example_item" from state/u);
});

test('rejects an invalid provider address in state before migration', { skip }, async (t) => {
  const project = fixture(t, 'resource "example_item" "old" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_MOVE_SUPPORTED: '1',
  });
  project.run(['apply', '-auto-approve']);
  const statePath = join(project.directory, 'terraform.tfstate');
  project.updateConfiguration(providerTypeMoveConfiguration());
  const configuration = await loadConfiguration(project.directory);
  const parsed = parseStateFile(readFileSync(statePath, 'utf8'));
  assert.ok(parsed.state);
  const state = {
    ...parsed.state,
    resources: parsed.state.resources.map((resource) => ({ ...resource, provider: 'invalid-provider-address' })),
  };
  const block = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .find((item) => item.kind === 'block' && item.type === 'moved');
  assert.ok(block && block.kind === 'block');
  await assert.rejects(() => buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state,
    providerStateMigrations: [{ from: 'example_item.old', to: 'example_renamed.new', block }],
  }), /State provider address "invalid-provider-address" is invalid/);
});

test('rejects provider state migration when only a deposed source instance remains', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "old" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_MOVE_SUPPORTED: '1',
  });
  project.run(['apply', '-auto-approve']);
  const statePath = join(project.directory, 'terraform.tfstate');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  state.resources[0].instances[0].deposed = 'old-deposed';
  writeFileSync(statePath, JSON.stringify(state));
  project.updateConfiguration(providerTypeMoveConfiguration());
  const result = project.run(['plan'], 1);
  assert.match(result.stdout + result.stderr, /contains a deposed instance without a current object/);
});

test('rejects provider moves to missing destinations and unknown resource schemas', { skip }, (t) => {
  const missingDestination = fixture(t, 'resource "example_item" "old" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_MOVE_SUPPORTED: '1',
  });
  missingDestination.run(['apply', '-auto-approve']);
  missingDestination.updateConfiguration(`moved {
  from = example_item.old
  to = example_renamed.new
}
`);
  const missing = missingDestination.run(['plan'], 1);
  assert.match(missing.stdout + missing.stderr, /does not identify a configured provider-managed resource/);

  const unknownSchema = fixture(t, 'resource "example_item" "old" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_MOVE_SUPPORTED: '1',
  });
  unknownSchema.run(['apply', '-auto-approve']);
  unknownSchema.updateConfiguration(`moved {
  from = example_item.old
  to = example_missing.new
}
resource "example_missing" "new" { name = "one" }
`);
  const unknown = unknownSchema.run(['plan'], 1);
  assert.match(unknown.stdout + unknown.stderr, /does not define resource "example_missing"/);
});

test('accepts an unimplemented optional identity schema RPC for data sources', { skip }, (t) => {
  const project = fixture(t, 'data "example_lookup" "item" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_IDENTITY_RPC_UNIMPLEMENTED: '1',
  });
  project.run(['plan']);
});

test('closes provider connections when provider schema diagnostics fail', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_SCHEMA_ERROR: '1',
  });
  const result = project.run(['plan'], 1);
  assert.match(result.stdout + result.stderr, /Fixture schema error/);
});

test('reports resource identity schema RPC failures during planning', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_IDENTITY_RPC_ERROR: '1',
  });
  const result = project.run(['plan'], 1);
  assert.match(result.stdout + result.stderr, /identity schemas failed/);
});

test('rejects undeclared provider aliases and missing configured schemas during planning', { skip }, (t) => {
  const alias = fixture(t,
    `resource "example_item" "item" {
  provider = example.west
  name = "one"
}
`, identityProvider);
  const aliasResult = alias.run(['plan'], 1);
  assert.match(aliasResult.stdout + aliasResult.stderr, /Provider configuration "example.west" is not declared/);

  const resource = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_OMIT_ITEM: '1',
  });
  const resourceResult = resource.run(['plan'], 1);
  assert.match(resourceResult.stdout + resourceResult.stderr, /does not define resource "example_item"/);

  const data = fixture(t, 'data "example_lookup" "item" { name = "one" }\n', identityProvider, {
    TF_IDENTITY_FIXTURE_OMIT_DATA: '1',
  });
  const dataResult = data.run(['plan'], 1);
  assert.match(dataResult.stdout + dataResult.stderr, /does not define data source "example_lookup"/);
});

test('prepares and configures explicit provider settings', { skip }, (t) => {
  const project = fixture(t, `
provider "example" { token = "configured" }
resource "example_item" "item" { name = "one" }
`, identityProvider);
  project.run(['plan']);
});

test('reports provider configuration validation diagnostics', { skip }, (t) => {
  const project = fixture(t, `
provider "example" { token = "configured" }
resource "example_item" "item" { name = "one" }
`, identityProvider, { TF_IDENTITY_FIXTURE_PROVIDER_VALIDATION_ERROR: '1' });
  const result = project.run(['plan'], 1);
  assert.match(result.stdout + result.stderr, /Provider configuration rejected by fixture/);
});

test('reports provider configuration RPC diagnostics', { skip }, (t) => {
  const project = fixture(t, `
provider "example" { token = "configured" }
resource "example_item" "item" { name = "one" }
`, identityProvider, { TF_IDENTITY_FIXTURE_PROVIDER_CONFIGURATION_ERROR: '1' });
  const result = project.run(['plan'], 1);
  assert.match(result.stdout + result.stderr, /Provider configuration failed in fixture/);
});

test('upgrades provider state before refreshing it', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  project.run(['apply', '-auto-approve']);
  project.run(['plan', '-refresh-only'], 0, { TF_IDENTITY_FIXTURE_VERSION: '1' });
});

test('reports provider state upgrade diagnostics', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  project.run(['apply', '-auto-approve']);
  const result = project.run(['plan', '-refresh-only'], 1, {
    TF_IDENTITY_FIXTURE_VERSION: '1',
    TF_IDENTITY_FIXTURE_UPGRADE_DIAGNOSTIC: '1',
  });
  assert.match(result.stdout + result.stderr, /Upgrade rejected by fixture/);
});

test('rejects an unknown identity returned for a no-op provider plan', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  project.run(['apply', '-auto-approve']);
  const result = project.run(['plan'], 1, { TF_IDENTITY_FIXTURE_UNKNOWN_PLAN_IDENTITY: '1' });
  assert.match(result.stdout + result.stderr, /returned an unknown identity/);
});

test('rejects provider schema changes between planning and applying', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  project.run(['plan', '-out=saved']);
  const result = project.run(['apply', 'saved'], 1, { TF_IDENTITY_FIXTURE_VERSION: '1' });
  assert.match(result.stdout + result.stderr, /Provider schema for example_item is version 1/);
});

test('rejects provider identity schema changes between planning and applying', { skip }, (t) => {
  const project = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  project.run(['plan', '-out=saved']);
  const result = project.run(['apply', 'saved'], 1, { TF_IDENTITY_FIXTURE_IDENTITY_VERSION: '1' });
  assert.match(result.stdout + result.stderr, /Provider identity schema for example_item has changed/);
});

test('reports provider apply diagnostics and incomplete state', { skip }, (t) => {
  const diagnostics = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  diagnostics.run(['plan', '-out=saved']);
  const diagnosticResult = diagnostics.run(['apply', 'saved'], 1, { TF_IDENTITY_FIXTURE_APPLY_DIAGNOSTIC: '1' });
  assert.match(diagnosticResult.stdout + diagnosticResult.stderr, /Apply rejected by fixture/);

  const incomplete = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  incomplete.run(['plan', '-out=saved']);
  const incompleteResult = incomplete.run(['apply', 'saved'], 1, { TF_IDENTITY_FIXTURE_UNKNOWN_APPLY_STATE: '1' });
  assert.match(incompleteResult.stdout + incompleteResult.stderr, /returned unknown value at example_item\.item\.id after apply/);
});

test('rejects non-null provider state returned while deleting and replacing', { skip }, (t) => {
  const deleting = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  deleting.run(['apply', '-auto-approve']);
  deleting.run(['plan', '-destroy', '-out=destroy']);
  const deleteResult = deleting.run(['apply', 'destroy'], 1, { TF_IDENTITY_FIXTURE_NON_NULL_DELETE: '1' });
  assert.match(deleteResult.stdout + deleteResult.stderr, /returned a non-null state while deleting/);

  const replacing = fixture(t, 'resource "example_item" "item" { name = "one" }\n', identityProvider);
  replacing.run(['apply', '-auto-approve']);
  replacing.run(['plan', '-replace=example_item.item', '-out=replace']);
  const replaceResult = replacing.run(['apply', 'replace'], 1, { TF_IDENTITY_FIXTURE_NON_NULL_DELETE: '1' });
  assert.match(replaceResult.stdout + replaceResult.stderr, /returned a non-null state while replacing/);
});

test('plans list and map instances for provider resources and data sources', { skip }, (t) => {
  const project = fixture(t, `
resource "example_item" "counted" {
  count = 2
  name = "item-${'${count.index}'}"
}
resource "example_item" "keyed" {
  for_each = { west = "one", east = "two" }
  name = each.value
}
data "example_lookup" "counted" {
  count = 2
  name = "lookup-${'${count.index}'}"
}
data "example_lookup" "keyed" {
  for_each = { west = "one", east = "two" }
  name = each.value
}
`, identityProvider);
  project.run(['plan', '-out=instances']);
  project.run(['apply', 'instances']);
  const addresses = project.run(['state', 'list']).stdout.trim().split('\n').sort();
  assert.deepEqual(addresses, [
    'data.example_lookup.counted[0]', 'data.example_lookup.counted[1]',
    'data.example_lookup.keyed["east"]', 'data.example_lookup.keyed["west"]',
    'example_item.counted[0]', 'example_item.counted[1]',
    'example_item.keyed["east"]', 'example_item.keyed["west"]',
  ]);
});

test('filters keyed provider resources and data sources at the instance level', { skip }, async (t) => {
  const project = fixture(t, `
resource "example_item" "keyed" {
  for_each = { east = "one", west = "two" }
  name = each.value
}
data "example_lookup" "keyed" {
  for_each = { east = "one", west = "two" }
  name = each.value
}
`, identityProvider);
  const configuration = await loadConfiguration(project.directory);
  const state = parseStateFile(emptyStateSource()).state;
  assert.ok(state);
  const root = {
    address: '', name: 'root', source: '', directory: project.directory, configuration, children: [],
  };
  const targetSelection = createTargetSelection(root, [
    parseTargetAddress('example_item.keyed["east"]'),
    parseTargetAddress('data.example_lookup.keyed["east"]'),
  ], false, state);
  const plan = await buildProviderExecutionPlan({
    directory: project.directory,
    workspace: 'default',
    stateFile: join(project.directory, 'terraform.tfstate'),
    configuration,
    state,
    targetSelection,
  });

  assert.deepEqual(plan.provider_operations?.map((operation) => [operation.resource_name, operation.instance_key?.value]), [
    ['keyed', 'east'],
  ]);
  assert.deepEqual(plan.provider_data_operations?.map((operation) => [operation.data_name, operation.instance_key?.value]), [
    ['keyed', 'east'],
  ]);
});

test('declares lifecycle conditions for provider resources without expanded instances', { skip }, (t) => {
  const project = fixture(t, `variable "check" { default = true }
resource "example_item" "empty" {
  count = 0
  name = "unused"
  lifecycle {
    precondition {
      condition = var.check
      error_message = "This condition has no instances."
    }
  }
}
`, identityProvider);
  project.run(['plan']);
  project.run(['plan', '-refresh-only']);
});

test('evaluates lifecycle conditions on unchanged provider resources', { skip }, (t) => {
  const project = fixture(t, `resource "example_item" "item" {
  name = "one"
  lifecycle {
    postcondition {
      condition = self.name == "one"
      error_message = "The provider resource name must remain unchanged."
    }
  }
}
`, identityProvider);
  project.run(['apply', '-auto-approve']);
  const result = project.run(['plan']);
  assert.match(result.stdout, /No changes/u);
  assert.doesNotMatch(result.stdout + result.stderr, /The provider resource name must remain unchanged/u);
});

test('passes unknown child values into initial builtin planning', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-module-output-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'module "child" { source = "./child" }\n');
  const configuration = await loadConfiguration(directory);
  const parsed = parseStateFile(emptyStateSource());
  assert.ok(parsed.state);

  const plan = await buildProviderExecutionPlan({
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    configuration,
    state: parsed.state,
  });
  assert.deepEqual(plan.planned_outputs, []);
});

test('direct action invocation follows transitive local dependencies and ignores unrelated targets', { skip }, (t) => {
  const source = `
locals {
  source = terraform_data.seed.output
  message = local.source
}
resource "terraform_data" "source" { input = "seed" }
resource "terraform_data" "seed" { input = terraform_data.source.output }
resource "terraform_data" "other" { input = "other" }
action "example_record" "run" {
  config { message = local.message }
}
`;
  const project = fixture(t, source, actionProvider);
  project.run(['apply', '-auto-approve']);
  project.clearEvents();
  project.updateConfiguration(`${source}\ndata "example_lookup" "unrelated" { name = "unused" }\n`);
  project.run(['plan', '-invoke=action.example_record.run', '-target=terraform_data.other', '-out=saved']);
  const plan = JSON.parse(project.run(['show', '-json', 'saved']).stdout);
  assert.equal(plan.action_invocations.length, 1);
  assert.deepEqual(plan.resource_changes ?? [], []);
  project.run(['apply', 'saved']);
  assert.deepEqual(project.readEvents(), [{ type: 'invoke', message: 'seed' }]);
});

test('direct action invocation selects only provider data sources in its dependencies', { skip }, (t) => {
  const project = fixture(t, `
data "example_lookup" "selected" { name = "used" }
data "example_lookup" "unrelated" { name = "unused" }
action "example_record" "run" {
  config { message = data.example_lookup.selected.id }
}
`, actionProvider);
  project.run(['apply', '-auto-approve']);
  const statePath = join(project.directory, 'terraform.tfstate');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  state.resources.push({
    mode: 'managed',
    type: 'example_item',
    name: 'unrelated',
    provider: 'provider["registry.terraform.io/example/example"]',
    instances: [{ schema_version: 0, attributes: { id: 'saved', name: 'unrelated' }, dependencies: [] }],
  });
  writeFileSync(statePath, JSON.stringify(state));
  project.clearEvents();
  project.run(['plan', '-invoke=action.example_record.run', '-out=saved']);
  assert.deepEqual(project.readEvents(), [{ type: 'data-read', name: 'used' }]);
  const plan = JSON.parse(project.run(['show', '-json', 'saved']).stdout);
  assert.deepEqual(plan.resource_changes ?? [], []);
  project.run(['apply', 'saved']);
  assert.deepEqual(project.readEvents(), [
    { type: 'data-read', name: 'used' },
    { type: 'invoke', message: 'id-used' },
  ]);
});

test('direct action invocation resolves each existing caller instance', { skip }, (t) => {
  const project = fixture(t, `
action "example_record" "run" {
  config { message = caller.input }
}
resource "terraform_data" "item" {
  count = 2
  input = count.index == 0 ? "one" : "two"
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.example_record.run]
    }
  }
}
`, actionProvider);
  project.run(['apply', '-auto-approve']);
  project.clearEvents();
  project.run(['plan', '-invoke=action.example_record.run', '-out=direct']);
  const plan = JSON.parse(project.run(['show', '-json', 'direct']).stdout);
  assert.deepEqual(plan.action_invocations.map((action) => action.invoke_action_trigger.calling_resource_address).sort(), [
    'terraform_data.item[0]', 'terraform_data.item[1]',
  ]);
  project.run(['apply', 'direct']);
  assert.deepEqual(project.readEvents().map((event) => event.message).sort(), ['one', 'two']);

  const mapped = fixture(t, `
action "example_record" "run" {
  config { message = caller.input }
}
resource "terraform_data" "item" {
  for_each = { east = "one", west = "two" }
  input = each.value
  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.example_record.run]
    }
  }
}
`, actionProvider);
  mapped.run(['apply', '-auto-approve']);
  mapped.clearEvents();
  mapped.run(['plan', '-invoke=action.example_record.run', '-out=direct']);
  const mappedPlan = JSON.parse(mapped.run(['show', '-json', 'direct']).stdout);
  assert.deepEqual(mappedPlan.action_invocations.map((action) => action.invoke_action_trigger.calling_resource_address).sort(), [
    'terraform_data.item["east"]', 'terraform_data.item["west"]',
  ]);
  mapped.run(['apply', 'direct']);
  assert.deepEqual(mapped.readEvents().map((event) => event.message).sort(), ['one', 'two']);
});

test('selects providers and binds inherited configurations by source and alias', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-bindings-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), `
provider "aws" { region = "eu-west-1" }
provider "aws" { alias = "west" region = "eu-west-1" }
provider "widget" { alias = "west" }
resource "aws_instance" "regional" { provider = aws.west }
resource "aws_instance" "default" {}
resource "widget_thing" "selected" { provider = widget }
resource "widget_thing" "invalid" { provider = widget.extra.second }
`);
  const configuration = await loadConfiguration(directory);
  const blocks = configuration.files.flatMap((file) => file.parseResult?.body.items ?? [])
    .filter((item) => item.kind === 'block');
  const regional = blocks.find((block) => block.type === 'resource' && block.labels[1] === 'regional');
  const implicit = blocks.find((block) => block.type === 'resource' && block.labels[1] === 'default');
  const selected = blocks.find((block) => block.type === 'resource' && block.labels[1] === 'selected');
  const invalid = blocks.find((block) => block.type === 'resource' && block.labels[1] === 'invalid');
  const aws = { localName: 'aws', source: 'registry.terraform.io/hashicorp/aws' };
  const widget = { localName: 'widget', source: 'registry.terraform.io/example/widget' };
  assert.deepEqual(selectProvider(regional, 'aws_instance', [aws]), { localName: 'aws', alias: 'west' });
  assert.deepEqual(selectProvider(implicit, 'aws_instance', [aws]), { localName: 'aws' });
  assert.deepEqual(selectProvider(selected, 'widget_thing', [widget]), { localName: 'widget' });
  assert.throws(() => selectProvider(invalid, 'widget_thing', [widget]), /must be a provider reference/);
  assert.throws(() => selectProvider(implicit, 'aws_instance', [
    aws, { localName: 'cloud', source: 'registry.terraform.io/another/aws' },
  ]), /matches more than one provider source/);

  const parentBinding = { localName: 'aws', source: aws.source, scope: {} };
  const bindings = createProviderConfigurationBindings(configuration, [aws, widget], {}, 'module.child',
    new Map([['aws.', parentBinding]]));
  assert.equal(bindings.get('aws.').moduleAddress, 'module.child');
  assert.equal(bindings.get('aws.west').alias, 'west');
  assert.equal(bindings.get('widget.west').source, widget.source);
  const emptyDirectory = join(directory, 'empty');
  mkdirSync(emptyDirectory);
  writeFileSync(join(emptyDirectory, 'main.tf'), '');
  const emptyConfiguration = await loadConfiguration(emptyDirectory);
  assert.throws(() => createProviderConfigurationBindings(emptyConfiguration, [aws], {}, 'module.child',
    new Map([['aws.', { ...parentBinding, source: 'registry.terraform.io/other/aws' }]])), /resolves to/);
  const invalidDirectory = join(directory, 'invalid');
  mkdirSync(invalidDirectory);
  writeFileSync(join(invalidDirectory, 'main.tf'), 'provider "widget" { alias = local.alias_name }\n');
  const invalidConfiguration = await loadConfiguration(invalidDirectory);
  assert.throws(() => createProviderConfigurationBindings(invalidConfiguration, [widget], {}), /alias must be a string literal/);
});

test('rejects provider configurations unavailable to a test mapping or child module', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-unavailable-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const parsedState = parseStateFile(emptyStateSource());
  assert.ok(parsedState.state);
  const options = {
    directory,
    workspace: 'default',
    stateFile: join(directory, 'terraform.tfstate'),
    state: parsedState.state,
  };

  writeFileSync(join(directory, 'main.tf'), configuration('resource "example_item" "item" { name = "one" }\n'));
  const rootConfiguration = await loadConfiguration(directory);
  await assert.rejects(() => buildProviderExecutionPlan({
    ...options,
    configuration: rootConfiguration,
    testProviderMappings: [],
  }), /not available in this test run/);

  writeFileSync(join(directory, 'main.tf'), configuration('resource "example_item" "item" { provider = example.west name = "one" }\n'));
  const childConfiguration = await loadConfiguration(directory);
  await assert.rejects(() => buildProviderExecutionPlan({
    ...options,
    configuration: childConfiguration,
    moduleAddress: 'module.child',
  }), /not available to module/);
});
