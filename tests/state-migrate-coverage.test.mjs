import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { stateLocationForWorkspace } from '../dist/state/backend.js';
import { stateLocationForBackend } from '../dist/state/local-backend.js';
import { migrateStateLocations } from '../dist/state/migrate.js';

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'terraform-ts-state-migrate-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function localLocation(root, path, workspaceDir = 'terraform.tfstate.d') {
  return stateLocationForBackend(root, 'local', { path, workspace_dir: workspaceDir }, 'default');
}

function state(serial = 1, lineage = 'migration-lineage', value = 'source') {
  return JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial,
    lineage,
    outputs: { message: { value, type: 'string' } },
    resources: [],
  });
}

function writeState(location, source) {
  mkdirSync(dirname(location.filename), { recursive: true });
  writeFileSync(location.filename, source);
}

async function withTerminalAnswer(answer, action) {
  const original = process.stdin;
  const input = new PassThrough();
  Object.defineProperty(input, 'isTTY', { value: true });
  Object.defineProperty(process, 'stdin', { configurable: true, enumerable: true, value: input });
  const timer = setTimeout(() => input.end(`${answer}\n`), 0);
  try {
    return await action();
  } finally {
    clearTimeout(timer);
    Object.defineProperty(process, 'stdin', { configurable: true, enumerable: true, value: original });
  }
}

const forceOptions = { currentWorkspace: 'default', forceCopy: true, input: false };

test('returns immediately for the same state path and for empty source state', async (t) => {
  const root = directory(t);
  const same = localLocation(root, 'same.tfstate');
  assert.equal(await migrateStateLocations(same, same, forceOptions), 0);

  const source = localLocation(root, 'empty-source.tfstate');
  const destination = localLocation(root, 'empty-destination.tfstate');
  assert.equal(await migrateStateLocations(source, destination, forceOptions), 0);
  assert.equal(existsSync(destination.filename), false);
});

test('copies valid source state and skips destinations with newer matching lineage', async (t) => {
  const root = directory(t);
  const source = localLocation(root, 'source.tfstate');
  const destination = localLocation(root, 'destination.tfstate');
  const sourceText = state(2, 'shared-lineage', 'source-value');
  writeState(source, sourceText);

  assert.equal(await migrateStateLocations(source, destination, forceOptions), 1);
  assert.equal(JSON.parse(readFileSync(destination.filename, 'utf8')).outputs.message.value, 'source-value');

  writeState(destination, state(3, 'shared-lineage', 'newer-destination'));
  assert.equal(await migrateStateLocations(source, destination, forceOptions), 0);
  assert.equal(JSON.parse(readFileSync(destination.filename, 'utf8')).outputs.message.value, 'newer-destination');

  writeState(destination, state(1, 'shared-lineage', 'older-destination'));
  assert.equal(await migrateStateLocations(source, destination, forceOptions), 1);
  assert.equal(JSON.parse(readFileSync(destination.filename, 'utf8')).outputs.message.value, 'source-value');

  writeState(destination, state(99, 'another-lineage', 'different-destination'));
  assert.equal(await migrateStateLocations(source, destination, forceOptions), 1);
  assert.equal(JSON.parse(readFileSync(destination.filename, 'utf8')).outputs.message.value, 'source-value');
});

test('copies every populated local workspace using the matching workspace name', async (t) => {
  const root = directory(t);
  const source = localLocation(join(root, 'source'), 'terraform.tfstate');
  const destination = localLocation(join(root, 'destination'), 'terraform.tfstate');
  const sourceWorkspaces = [
    ['default', source.defaultFilename],
    ['blue', join(source.workspaceDirectory, 'blue', 'terraform.tfstate')],
    ['green', join(source.workspaceDirectory, 'green', 'terraform.tfstate')],
  ];
  for (const [workspace, filename] of sourceWorkspaces) {
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, state(1, `lineage-${workspace}`, `value-${workspace}`));
  }

  assert.equal(await migrateStateLocations(source, destination, { ...forceOptions, currentWorkspace: 'blue' }), 3);
  for (const [workspace] of sourceWorkspaces) {
    const target = stateLocationForWorkspace(destination, workspace);
    assert.equal(JSON.parse(readFileSync(target.filename, 'utf8')).outputs.message.value, `value-${workspace}`);
  }
});

test('requires confirmation before migration when force-copy is disabled', async (t) => {
  const root = directory(t);
  const source = localLocation(root, 'source.tfstate');
  const destination = localLocation(root, 'destination.tfstate');
  writeState(source, state());

  await assert.rejects(
    migrateStateLocations(source, destination, { currentWorkspace: 'default', forceCopy: false, input: false }),
    /needs confirmation/,
  );
  assert.equal(existsSync(destination.filename), false);
});

test('accepts terminal confirmation and closes the prompt when migration is declined', async (t) => {
  const root = directory(t);
  const source = localLocation(join(root, 'source'), 'terraform.tfstate');
  const destination = localLocation(join(root, 'destination'), 'terraform.tfstate');
  writeState(source, state(1, 'default-lineage', 'default-value'));
  const blueSource = stateLocationForWorkspace(source, 'blue');
  writeState(blueSource, state(1, 'blue-lineage', 'blue-value'));

  const copied = await withTerminalAnswer('yes', () => migrateStateLocations(source, destination, {
    currentWorkspace: 'blue',
    forceCopy: false,
    input: true,
  }));
  assert.equal(copied, 2);

  const declinedSource = localLocation(join(root, 'declined-source'), 'terraform.tfstate');
  const declinedDestination = localLocation(join(root, 'declined-destination'), 'terraform.tfstate');
  writeState(declinedSource, state());
  await assert.rejects(withTerminalAnswer('no', () => migrateStateLocations(
    declinedSource,
    declinedDestination,
    { currentWorkspace: 'default', forceCopy: false, input: true },
  )), /was declined/);
  assert.equal(existsSync(declinedDestination.filename), false);
});

test('reports invalid source state and releases earlier locks on lock failure', async (t) => {
  const root = directory(t);
  const invalidSource = localLocation(root, 'invalid.tfstate');
  const invalidDestination = localLocation(root, 'invalid-destination.tfstate');
  writeState(invalidSource, '{bad json');
  await assert.rejects(migrateStateLocations(invalidSource, invalidDestination, forceOptions));

  const source = localLocation(root, 'a-source.tfstate');
  const destination = localLocation(root, 'z-destination.tfstate');
  writeState(source, state());
  writeFileSync(`${destination.filename}.lock`, 'held by another process');

  await assert.rejects(migrateStateLocations(source, destination, forceOptions), /locked by another operation/);
  assert.equal(existsSync(`${source.filename}.lock`), false);
  assert.equal(readFileSync(`${destination.filename}.lock`, 'utf8'), 'held by another process');
});
