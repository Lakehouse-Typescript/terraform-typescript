import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function run(directory, args, status = 0, input) {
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
  assert.equal(run(directory, ['state', 'list', 'example_item.item']).stdout.trim(), 'example_item.item');
  assert.match(run(directory, ['state', 'show', 'example_item.item']).stdout, /id\s*=\s*"id-one"/);

  const detail = JSON.parse(run(directory, ['state', 'show', '-json', 'example_item.item']).stdout);
  assert.equal(detail.resource.address, 'example_item.item');
  assert.deepEqual(detail.resource.values, { id: 'id-one', name: 'one' });
  const identities = JSON.parse(run(directory, ['state', 'identities', '-json']).stdout);
  assert.deepEqual(identities['example_item.item'], { id: 'id-one' });
  assert.deepEqual(JSON.parse(run(directory, ['state', 'identities', '-json', '-id=id-one']).stdout), identities);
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
  assert.match(run(directory, ['state', 'show', 'example_item.item', 'other'], 1).stderr, /exactly one resource instance/);
  assert.match(run(directory, ['state', 'unknown'], 1).stderr, /Usage: terraform-ts state/);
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

  const pushed = run(directory, ['state', 'push', '-force', '-lock=false', '-backup=push-backup.tfstate', 'snapshot.tfstate']);
  assert.match(pushed.stdout, /State pushed to/);
  assert.equal(JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8')).resources.length, 1);
  assert.equal(JSON.parse(readFileSync(join(directory, 'push-backup.tfstate'), 'utf8')).resources.length, 0);

  run(directory, ['state', 'push', '-force', '-lock=false', '-'], 0, Buffer.from(original));

  const replaced = run(directory, ['state', 'replace-provider', '-auto-approve', '-backup=replaced.tfstate',
    'example/example', 'example/replacement']);
  assert.match(replaced.stdout, /Successfully replaced provider for 1 resources/);
  const state = JSON.parse(readFileSync(join(directory, 'terraform.tfstate'), 'utf8'));
  assert.equal(state.resources[0].provider, 'provider["registry.terraform.io/example/replacement"]');
  assert.equal(JSON.parse(readFileSync(join(directory, 'replaced.tfstate'), 'utf8')).resources[0].provider,
    'provider["registry.terraform.io/example/example"]');

  const aliased = JSON.parse(original);
  aliased.resources[0].module = 'module.child';
  aliased.resources[0].provider = 'module.child.provider["registry.terraform.io/example/example"].alias';
  writeFileSync(join(directory, 'aliased.tfstate'), JSON.stringify(aliased));
  run(directory, ['state', 'replace-provider', '-auto-approve', '-lock=false', '-state=aliased.tfstate',
    'example/example', 'example/replacement']);
  assert.equal(JSON.parse(readFileSync(join(directory, 'aliased.tfstate'), 'utf8')).resources[0].provider,
    'module.child.provider["registry.terraform.io/example/replacement"].alias');

  assert.match(run(directory, ['state', 'rm'], 1).stderr, /requires.*ADDRESS|Usage: terraform-ts state rm/);
  assert.match(run(directory, ['state', 'rm', '-unknown', 'example_item.item'], 1).stderr, /Unknown state rm option/);
  assert.match(run(directory, ['state', 'push'], 1).stderr, /Usage: terraform-ts state push/);
  assert.match(run(directory, ['state', 'push', '-unknown', 'snapshot.tfstate'], 1).stderr, /Unknown state push option/);
  assert.match(run(directory, ['state', 'push', '-lock-timeout=bad', 'snapshot.tfstate'], 1).stderr, /must use ms, s, m, or h/);
  assert.match(run(directory, ['state', 'push', 'snapshot.tfstate', 'other.tfstate'], 1).stderr, /Usage: terraform-ts state push/);
  assert.match(run(directory, ['state', 'replace-provider', 'example/example'], 1).stderr, /FROM_PROVIDER_FQN TO_PROVIDER_FQN/);
  assert.match(run(directory, ['state', 'replace-provider', 'invalid', 'example/replacement'], 1).stderr, /Invalid "from" provider/);
  assert.match(run(directory, ['state', 'replace-provider', '-backup=terraform.tfstate', '-auto-approve',
    'example/example', 'example/replacement'], 1).stderr, /backup path must be different from the state file path/);
  assert.match(run(directory, ['state', 'replace-provider', '-auto-approve', 'example/unused', 'example/replacement']).stdout,
    /No matching resources found/);
});
