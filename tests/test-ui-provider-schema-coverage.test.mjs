import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const identityProvider = fileURLToPath(new URL('./fixtures/identity-provider.mjs', import.meta.url));
const testUiModule = new URL('../dist/commands/test-ui.js', import.meta.url).href;
const statefileModule = new URL('../dist/state/statefile.js', import.meta.url).href;

test('test UI loads provider schemas and tolerates unimplemented identity schema RPCs', {
  skip: process.platform === 'win32',
}, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-test-ui-provider-schema-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const tracePath = join(directory, 'provider-trace.jsonl');
  const os = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const providerDirectory = join(directory, '.terraform', 'providers', 'registry.terraform.io', 'example', 'example',
    '0.1.0', `${os}_${architecture}`);
  mkdirSync(providerDirectory, { recursive: true });
  const quote = (value) => value.replaceAll("'", "'\\''");
  writeFileSync(join(providerDirectory, 'terraform-provider-example_v0.1.0'),
    `#!/bin/sh\nexec '${quote(process.execPath)}' '${quote(identityProvider)}' "$@"\n`, { mode: 0o755 });

  lockProviderFixture(directory);
  const source = `const [{ TestUi }, statefile] = await Promise.all([import(${JSON.stringify(testUiModule)}), import(${JSON.stringify(statefileModule)})]);
const emptySource = statefile.emptyStateSource();
const state = statefile.parseStateFile(emptySource).state;
const builtinSource = JSON.stringify({
  version: 4,
  terraform_version: '1.17.3',
  serial: 1,
  lineage: 'ui-built-in-state',
  outputs: { result: { value: 'result', type: 'string', sensitive: false } },
  resources: [{
    mode: 'managed', type: 'terraform_data', name: 'item',
    provider: 'provider["terraform.io/builtin/terraform"]',
    instances: [{ schema_version: 0, attributes: { id: 'id', input: 'input', output: 'output' }, dependencies: [] }],
  }],
});
const builtinState = statefile.parseStateFile(builtinSource).state;
if (!state || !builtinState) throw new Error('Expected state fixtures.');
const plan = {
  directory: process.cwd(),
  resulting_state: emptySource,
  provider_operations: [{ source: 'registry.terraform.io/example/example', provider_version: '0.1.0' }],
};
const ui = new TestUi(true);
await ui.verbose('tests/provider.tftest.hcl', 'checks_provider', plan, state);
await ui.verbose('tests/builtin.tftest.hcl', 'reads_builtin_schema', { directory: process.cwd(), resulting_state: builtinSource }, builtinState);
try {
  await ui.verbose('tests/invalid-state.tftest.hcl', 'invalid_state', { directory: process.cwd(), resulting_state: '{}' });
} catch {}
delete process.env.TF_IDENTITY_FIXTURE_IDENTITY_RPC_UNIMPLEMENTED;
process.env.TF_IDENTITY_FIXTURE_IDENTITY_RPC_ERROR = '1';
try {
  await ui.verbose('tests/provider-error.tftest.hcl', 'identity_schema_error', plan);
  throw new Error('Expected identity schema RPC failure.');
} catch (error) {
  if (!(error instanceof Error) || !error.message.includes('fixture identity schemas failed')) throw error;
}
await ui.verbose('tests/plan.tftest.hcl', 'prints_plan', {
  format_version: 1,
  terraform_version: '1.17.3',
  directory: process.cwd(),
  workspace: 'default',
  state_file: 'terraform.tfstate',
  prior_serial: '0',
  prior_lineage: '',
  prior_state_snapshot: emptySource,
  changes: [],
  outputs_changed: false,
  changed: false,
  resulting_state: emptySource,
});
ui.abstract({ 'one.tftest.hcl': ['first'], 'two.tftest.hcl': ['second', 'third'] });
ui.diagnostic({ severity: 'warning', summary: 'A warning.' });
ui.diagnostic({ severity: 'error', summary: 'An error.' }, { file: 'tests/provider.tftest.hcl', run: 'checks_provider' });
ui.summary(1, 0, 0, 0);
ui.summary(0, 1, 0, 0);
ui.summary(0, 0, 1, 0);
ui.summary(0, 0, 0, 1);
ui.summary(0, 0, 0, 0);
new TestUi(false).abstract({});
await new TestUi(false).verbose('', '', {});`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      TF_DATA_DIR: '.terraform',
      TF_IDENTITY_FIXTURE_TRACE: tracePath,
      TF_IDENTITY_FIXTURE_IDENTITY_RPC_UNIMPLEMENTED: '1',
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const events = result.stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.slice(0, 3).map((event) => event.type), ['test_state', 'test_state', 'test_plan']);
  assert.ok(events[0].test_state.provider_schemas['registry.terraform.io/example/example'].provider);
  assert.ok(events[1].test_state.provider_schemas['terraform.io/builtin/terraform'].provider);
  assert.deepEqual(events.filter((event) => event.type === 'test_summary').map((event) => event.test_summary.status),
    ['pass', 'fail', 'error', 'skip', 'pass']);
  assert.ok(readFileSync(tracePath, 'utf8').includes('identity_schemas'));
});

test('test UI reports a provider missing from the installed provider paths', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-test-ui-missing-provider-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = `const { TestUi } = await import(${JSON.stringify(testUiModule)});
await new TestUi(true).verbose('tests/missing.tftest.hcl', 'missing', {
  directory: process.cwd(),
  resulting_state: JSON.stringify({ version: 4, terraform_version: '1.17.3', serial: 0, lineage: '', outputs: {}, resources: [] }),
  provider_operations: [{ source: 'registry.terraform.io/coverage/missing-unique-provider', provider_version: '0.0.0' }],
});`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, TF_DATA_DIR: '.terraform', TF_PLUGIN_CACHE_DIR: join(directory, 'cache') },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is not installed/);
});
