import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import pg from 'pg';
import { acquirePgStateLock, createPgStateLocation, readPgState } from '../dist/state/pg-backend.js';
import { checkPortableBackendPlans } from './fixtures/portable-backend-plans.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const database = process.env.TERRAFORM_TEST_POSTGRES_URL;
const reference = process.env.TERRAFORM_REFERENCE;

const resources = `variable "value" { default = "one" }
resource "terraform_data" "example" { input = var.value }
output "value" { value = terraform_data.example.output }
`;

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-pg-'));
  const schema = 'tf_ts_' + randomUUID().replaceAll('-', '');
  const client = new pg.Client({ connectionString: database });
  await client.connect();
  t.after(async () => {
    try {
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await client.end();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const env = { ...process.env, CHECKPOINT_DISABLE: '1', NO_COLOR: '1', TF_IN_AUTOMATION: '1',
    PG_CONN_STR: database, PG_SCHEMA_NAME: schema };
  delete env.TF_WORKSPACE;
  delete env.TF_DATA_DIR;
  for (const key of ['PG_SKIP_SCHEMA_CREATION', 'PG_SKIP_TABLE_CREATION', 'PG_SKIP_INDEX_CREATION']) delete env[key];
  const config = `terraform {
  backend "pg" {
    schema_name = "${schema}"
  }
}
` + resources;
  const root = join(directory, 'current');
  const native = join(directory, 'reference');
  mkdirSync(root);
  mkdirSync(native);
  writeFileSync(join(root, 'main.tf'), config);
  writeFileSync(join(native, 'main.tf'), config);
  const run = (cwd, args, useReference = false, status = 0, extraEnv = {}) => {
    const result = spawnSync(useReference ? reference : process.execPath, useReference ? args : [cli, ...args], {
      cwd, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 60_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result;
  };
  return { directory, schema, client, env, root, native, config, run };
}

test('parses PostgreSQL settings and keeps credentials out of state names', () => {
  const location = createPgStateLocation({
    conn_str: 'postgresql://alice:private-password@db.example:5433/warehouse?sslmode=disable',
    schema_name: 'team "one"',
    skip_schema_creation: 'TRUE',
    skip_table_creation: false,
  }, 'blue');
  assert.equal(location.settings.schema, 'team "one"');
  assert.equal(location.settings.skipSchema, true);
  assert.equal(location.settings.connection.host, 'db.example');
  assert.equal(location.settings.connection.port, 5433);
  assert.equal(location.settings.connection.database, 'warehouse');
  assert.doesNotMatch(location.displayName, /alice|private-password/);
  assert.match(location.displayName, /blue$/);
  assert.throws(() => createPgStateLocation({ skip_schema_creation: 'maybe' }, 'default'), /skip_schema_creation/);
  assert.throws(() => createPgStateLocation({ conn_str: "host='unfinished" }, 'default'), /connection string/);
  assert.throws(() => createPgStateLocation({ conn_str: 'postgresql://db/?sslmode=prefer' }, 'default'), /sslmode/);
  assert.throws(() => createPgStateLocation({ schema_name: '\0' }, 'default'), /schema/);
});

test('stores state, manages workspaces, and reads remote state', { skip: !database }, async (t) => {
  const f = await fixture(t);
  f.run(f.root, ['init']);
  f.run(f.root, ['apply', '-auto-approve', '-var=value=first']);
  assert.equal(JSON.parse(f.run(f.root, ['output', '-json']).stdout).value.value, 'first');
  f.run(f.root, ['workspace', 'new', 'blue']);
  f.run(f.root, ['apply', '-auto-approve', '-var=value=second']);
  assert.match(f.run(f.root, ['workspace', 'list']).stdout, /\* blue/);
  const reader = join(f.directory, 'reader');
  mkdirSync(reader);
  writeFileSync(join(reader, 'main.tf'), `data "terraform_remote_state" "source" {
  backend = "pg"
  config = { schema_name = "${f.schema}" }
  workspace = "blue"
}
output "value" { value = data.terraform_remote_state.source.outputs.value }
`);
  f.run(reader, ['init']);
  f.run(reader, ['apply', '-auto-approve']);
  assert.equal(JSON.parse(f.run(reader, ['output', '-json']).stdout).value.value, 'second');
  f.run(f.root, ['workspace', 'select', 'default']);
  f.run(f.root, ['workspace', 'delete', '-force', 'blue']);
  assert.doesNotMatch(f.run(f.root, ['workspace', 'list']).stdout, /blue/);
  f.run(f.root, ['force-unlock', '-force', randomUUID()], false, 1);
});

test('shares state and locks with Terraform', { skip: !database || !reference }, async (t) => {
  const f = await fixture(t);
  f.run(f.root, ['init']);
  f.run(f.root, ['apply', '-auto-approve']);
  f.run(f.native, ['init'], true);
  assert.equal(JSON.parse(f.run(f.native, ['output', '-json'], true).stdout).value.value, 'one');
  f.run(f.native, ['plan', '-detailed-exitcode'], true);
  f.run(f.native, ['apply', '-auto-approve', '-var=value=native'], true);
  assert.equal(JSON.parse(f.run(f.root, ['output', '-json']).stdout).value.value, 'native');
  const location = createPgStateLocation({ conn_str: database, schema_name: f.schema }, 'default');
  const release = await acquirePgStateLock(location, 'test');
  try {
    assert.ok(await readPgState(location));
    assert.match(f.run(f.native, ['plan', '-lock-timeout=0s'], true, 1).stderr, /lock/i);
  } finally {
    await release();
  }
  f.run(f.native, ['workspace', 'new', 'blue'], true);
  f.run(f.native, ['apply', '-auto-approve', '-var=value=blue'], true);
  f.run(f.root, ['workspace', 'select', 'blue']);
  assert.equal(JSON.parse(f.run(f.root, ['output', '-json']).stdout).value.value, 'blue');
});

test('exchanges saved plans with Terraform', { skip: !database || !reference }, async (t) => {
  checkPortableBackendPlans(await fixture(t));
});

test('respects a lock held by Terraform', { skip: !database || !reference || process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  f.run(f.root, ['init']);
  f.run(f.native, ['init'], true);
  writeFileSync(join(f.native, 'main.tf'), f.config + `resource "terraform_data" "hold" {
  provisioner "local-exec" { command = "node hold.mjs" }
}
`);
  writeFileSync(join(f.native, 'hold.mjs'), `import { existsSync, writeFileSync } from 'node:fs';
writeFileSync('ready', '');
const timer = setInterval(() => { if (existsSync('continue')) clearInterval(timer); }, 20);
setTimeout(() => clearInterval(timer), 30000).unref();
`);
  const child = spawn(reference, ['apply', '-auto-approve'], { cwd: f.native, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  try {
    const deadline = Date.now() + 25_000;
    while (!existsSync(join(f.native, 'ready')) && child.exitCode === null && Date.now() < deadline) await delay(30);
    assert.ok(existsSync(join(f.native, 'ready')), output);
    assert.match(f.run(f.root, ['plan', '-lock-timeout=0s'], false, 1).stderr, /locked/);
  } finally {
    writeFileSync(join(f.native, 'continue'), '');
    assert.equal(await finished, 0, output);
  }
});

test('migrates state between local and PostgreSQL storage', { skip: !database }, async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.root, 'main.tf'), resources);
  f.run(f.root, ['init']);
  f.run(f.root, ['apply', '-auto-approve', '-var=value=migrated']);
  writeFileSync(join(f.root, 'main.tf'), f.config);
  f.run(f.root, ['init', '-migrate-state', '-force-copy']);
  assert.equal(JSON.parse(f.run(f.root, ['output', '-json']).stdout).value.value, 'migrated');
  writeFileSync(join(f.root, 'main.tf'), resources);
  f.run(f.root, ['init', '-migrate-state', '-force-copy']);
  assert.equal(JSON.parse(f.run(f.root, ['output', '-json']).stdout).value.value, 'migrated');
});
