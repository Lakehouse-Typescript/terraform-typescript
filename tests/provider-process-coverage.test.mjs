import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { encode } from '@msgpack/msgpack';
import {
  closeProviderEphemeralResource,
  configureProvider,
  openProviderEphemeralResource,
  planProviderAction,
  prepareProviderConfiguration,
  renewProviderEphemeralResource,
  startProviderPlugin,
  validateProviderActionConfiguration,
  validateProviderDataConfiguration,
  validateProviderEphemeralConfiguration,
  validateProviderResourceConfiguration,
} from '../dist/providers/process.js';

const fixture = fileURLToPath(new URL('./fixtures/process-provider.mjs', import.meta.url));
const config = { msgpack: Buffer.from('config') };
const privateState = Buffer.from('private');
const dynamic = (value) => ({ msgpack: Buffer.from(encode(value)) });
const skipPosixFixture = process.platform === 'win32';

function createExecutable(directory, fixturePath = fixture) {
  const executable = join(directory, 'provider-fixture');
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  writeFileSync(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixturePath)} "$@"\n`);
  chmodSync(executable, 0o755);
  return executable;
}

async function withEnvironment(values, operation) {
  const previous = new Map(Object.keys(values).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await operation();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test('dispatches provider calls to the correct protocol methods', async () => {
  for (const protocolVersion of [5, 6]) {
    const calls = [];
    const connection = {
      protocolVersion,
      call: async (...args) => {
        calls.push(args);
        return {};
      },
    };
    await prepareProviderConfiguration(connection, config);
    await configureProvider(connection, '1.9.0', config);
    await validateProviderResourceConfiguration(connection, 'example_item', config);
    await validateProviderDataConfiguration(connection, 'example_lookup', config);
    await validateProviderEphemeralConfiguration(connection, 'example_session', config);
    await validateProviderActionConfiguration(connection, 'example_run', config);
    await planProviderAction(connection, 'example_run', config);
    await openProviderEphemeralResource(connection, 'example_session', config);
    await renewProviderEphemeralResource(connection, 'example_session', privateState);
    await closeProviderEphemeralResource(connection, 'example_session', privateState);

    const methodNames = calls.map(([methodName]) => methodName);
    assert.deepEqual(methodNames, protocolVersion === 5
      ? ['prepareProviderConfig', 'configure', 'validateResourceTypeConfig', 'validateDataSourceConfig',
        'validateEphemeralResourceConfig', 'validateActionConfig', 'planAction', 'openEphemeralResource',
        'renewEphemeralResource', 'closeEphemeralResource']
      : ['validateProviderConfig', 'configureProvider', 'validateResourceConfig', 'validateDataResourceConfig',
        'validateEphemeralResourceConfig', 'validateActionConfig', 'planAction', 'openEphemeralResource',
        'renewEphemeralResource', 'closeEphemeralResource']);
    assert.deepEqual(calls[0][1], { config });
    assert.deepEqual(calls[1][1], { terraform_version: '1.9.0', config });
    assert.deepEqual(calls[2][1], { type_name: 'example_item', config });
    assert.deepEqual(calls[6][1], { action_type: 'example_run', config, client_capabilities: {} });
    assert.deepEqual(calls[8][1], { type_name: 'example_session', private: privateState });
  }
});

test('rejects invalid provider startup handshakes and early exits', { skip: skipPosixFixture }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-process-handshake-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const executable = createExecutable(directory);
  const cases = [
    ['core', /unsupported plugin core protocol/],
    ['protocol', /unsupported Terraform provider protocol/],
    ['network', /invalid plugin address/],
    ['address', /invalid plugin address/],
    ['transport', /unsupported transport/],
    ['oversize', /did not return a valid startup handshake/],
    ['exit', /exited before its startup handshake/],
  ];
  for (const [mode, pattern] of cases) {
    await withEnvironment({ TF_PROCESS_FIXTURE_MODE: mode }, async () => {
      await assert.rejects(startProviderPlugin(executable), pattern, mode);
    });
  }
  await assert.rejects(startProviderPlugin(join(directory, 'missing-provider')), /Unable to start provider/);
});

test('reports unsupported and failed provider RPC calls', { skip: skipPosixFixture }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-process-rpc-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const executable = createExecutable(directory);
  const connection = await withEnvironment({ TF_PROCESS_FIXTURE_MODE: 'normal' }, () => startProviderPlugin(executable));
  t.after(() => connection.close().catch(() => undefined));
  await assert.rejects(connection.call('missingRpc', {}), /does not support the missingRpc RPC/);

  const errorExecutable = createExecutable(directory).replace('provider-fixture', 'provider-fixture-error');
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  writeFileSync(errorExecutable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`);
  chmodSync(errorExecutable, 0o755);
  const errorConnection = await withEnvironment({ TF_PROCESS_FIXTURE_MODE: 'rpc-error' }, () => startProviderPlugin(errorExecutable));
  t.after(() => errorConnection.close().catch(() => undefined));
  await assert.rejects(errorConnection.getProviderSchema(), /getProviderSchema RPC failed: .*Schema RPC failed/);
});

test('opens protocol five providers and reports unavailable streaming RPCs', { skip: skipPosixFixture }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-process-protocol-five-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const executable = createExecutable(directory, fileURLToPath(new URL('./fixtures/protocol5-import-provider.mjs', import.meta.url)));
  const connection = await startProviderPlugin(executable);
  t.after(() => connection.close().catch(() => undefined));
  assert.equal(connection.protocolVersion, 5);
  assert.equal(typeof (await connection.getProviderSchema()).resource_schemas, 'object');
  await assert.rejects(connection.invokeAction('example_run', config), /UNIMPLEMENTED|does not support action invocation/);
  await assert.rejects(connection.listResource({}, 1n), /UNIMPLEMENTED|does not support resource queries/);
});

test('handles provider action stream completion, invalid events and errors', { skip: skipPosixFixture }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-process-action-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const executable = createExecutable(directory);
  const connection = await withEnvironment({ TF_PROCESS_FIXTURE_MODE: 'normal' }, () => startProviderPlugin(executable));
  t.after(() => connection.close().catch(() => undefined));

  const progress = [];
  const diagnostics = await connection.invokeAction('example_run', dynamic({ mode: 'normal' }), (message) => progress.push(message));
  assert.deepEqual(progress, ['Action started.']);
  assert.equal(diagnostics.length, 1);
  assert.deepEqual(await connection.invokeAction('example_run', dynamic({ mode: 'progress-empty' })), [
    { severity: 'WARNING', summary: 'Action completed.', detail: '', attribute: null },
  ]);
  assert.deepEqual(await connection.invokeAction('example_run', dynamic({ mode: 'completion-no-diagnostics' })), []);
  await assert.rejects(connection.invokeAction('example_run', dynamic({ mode: 'empty' })),
    /ended the action stream without a completion event/);
  await assert.rejects(connection.invokeAction('example_run', dynamic({ mode: 'after-complete' })),
    /invalid action event/);
  await assert.rejects(connection.invokeAction('example_run', dynamic({ mode: 'stream-error' })), /Action stream failed/);
});

test('handles list resource result limits, diagnostics and stream failures', { skip: skipPosixFixture }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-process-list-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const executable = createExecutable(directory);
  const connection = await withEnvironment({ TF_PROCESS_FIXTURE_MODE: 'normal' }, () => startProviderPlugin(executable));
  t.after(() => connection.close().catch(() => undefined));

  const limited = await connection.listResource({ config: dynamic({ mode: 'normal' }) }, 2n);
  assert.equal(limited.length, 3);
  const warningOnly = await connection.listResource({ config: dynamic({ mode: 'warning-empty' }) }, 3n);
  assert.equal(warningOnly.length, 1);
  assert.equal((await connection.listResource({ config: dynamic({ mode: 'no-diagnostic' }) }, 3n)).length, 1);
  const error = await connection.listResource({ config: dynamic({ mode: 'error' }) }, 3n);
  assert.equal(error.length, 1);
  assert.deepEqual(await connection.listResource({ config: dynamic({ mode: 'normal' }) }, 0n), []);
  await assert.rejects(connection.listResource({ config: dynamic({ mode: 'stream-error' }) }, 2n), /List stream failed/);
});

test('stops an unresponsive provider process after graceful shutdown times out', { skip: skipPosixFixture }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-process-stop-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const executable = createExecutable(directory);
  const connection = await withEnvironment({
    TF_PROCESS_FIXTURE_MODE: 'normal',
    TF_PROCESS_FIXTURE_IGNORE_SIGTERM: '1',
  }, () => startProviderPlugin(executable));
  await connection.close();
});

test('closes provider clients when their shutdown RPC fails', { skip: skipPosixFixture }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-process-stop-error-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const executable = createExecutable(directory);
  const connection = await withEnvironment({
    TF_PROCESS_FIXTURE_MODE: 'normal',
    TF_PROCESS_FIXTURE_STOP_ERROR: '1',
  }, () => startProviderPlugin(executable));
  await connection.close();
});
