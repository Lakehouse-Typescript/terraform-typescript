import { lockProviderFixture } from './fixtures/provider-lock.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import { dynamicType, numberValue, objectValue, stringType, stringValue, unknownValue, nullValue } from '../dist/runtime/value.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const providerFixture = fileURLToPath(new URL('./fixtures/function-provider.mjs', import.meta.url));
const workerEntry = fileURLToPath(new URL('./fixtures/function-worker-coverage-entry.mjs', import.meta.url));
const coveragePreload = fileURLToPath(new URL('../scripts/coverage-preload.cjs', import.meta.url));
const source = 'registry.terraform.io/example/example';
const skip = process.platform === 'win32';

function installProvider(directory) {
  const operatingSystem = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  const providerDirectory = join(directory, '.terraform', 'providers', 'registry.terraform.io', 'example', 'example',
    '0.1.0', `${operatingSystem}_${architecture}`);
  mkdirSync(providerDirectory, { recursive: true });
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  writeFileSync(join(providerDirectory, 'terraform-provider-example_v0.1.0'),
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(providerFixture)} "$@"\n`, { mode: 0o755 });
  writeFileSync(join(directory, '.terraform.lock.hcl'),
    'provider "registry.terraform.io/example/example" {\n  version = "0.1.0"\n}\n');
  lockProviderFixture(directory);
}

function makeDirectory(t, name) {
  const directory = mkdtempSync(join(tmpdir(), `terraform-function-worker-${name}-`));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function startWorker(t, directory, trace, fixtureEnvironment = {}) {
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(workerEntry, {
    workerData: { port: port2 }, transferList: [port2],
    execArgv: ['--require', coveragePreload],
    env: {
      ...process.env,
      TF_FUNCTION_FIXTURE_TRACE: trace,
      TF_FUNCTION_FIXTURE_WORKER_EDGE_CASES: '1',
      ...fixtureEnvironment,
    },
  });
  const call = (request) => {
    const signal = new Int32Array(new SharedArrayBuffer(4));
    worker.postMessage({ request, signal });
    if (Atomics.wait(signal, 0, 0, 30_000) === 'timed-out') {
      throw new Error('Timed out while calling the provider function worker.');
    }
    const reply = receiveMessageOnPort(port1)?.message;
    assert.ok(reply, 'provider function worker returned a response');
    if (!reply.ok) throw new Error(reply.error);
    return reply.value;
  };
  let closing;
  const close = () => {
    if (closing) return closing;
    closing = (async () => {
      if (worker.threadId === -1) {
        port1.close();
        return;
      }
      const exited = once(worker, 'exit');
      try { call({ operation: 'close' }); } catch { /* The worker may have failed before closing. */ }
      await exited;
      port1.close();
    })();
    return closing;
  };
  t.after(close);
  return {
    call: (name, args = [], directoryOverride = directory) => call({
      operation: 'call', directory: directoryOverride, source, name, args,
    }),
    close,
  };
}

test('provider function worker validates calls, caches providers, and closes cleanly', { skip }, async (t) => {
  const directory = makeDirectory(t, 'calls');
  const trace = join(directory, 'trace.jsonl');
  installProvider(directory);
  const worker = startWorker(t, directory, trace);

  assert.equal(worker.call('echo', [numberValue(42n)]).value, '42');
  assert.equal(worker.call('echo', [numberValue(42n)]).value, '42');
  assert.equal(worker.call('join', [stringValue(','), stringValue('a'), stringValue('b')]).value, 'a,b');
  assert.equal(worker.call('nullable', [nullValue(stringType)]).value, 'null');
  assert.equal(worker.call('inspect', [unknownValue(stringType)]).value, 'unknown');
  const deferred = worker.call('known', [unknownValue(dynamicType)]);
  assert.equal(deferred.state, 'unknown');
  assert.equal(worker.call('no_parameters').value, 'no-parameters');

  assert.throws(() => worker.call('echo'), /Exactly 1 arguments are required/);
  assert.throws(() => worker.call('join'), /At least 1 arguments are required/);
  assert.throws(() => worker.call('echo', [nullValue(stringType)]), /argument must not be null/);
  assert.throws(() => worker.call('echo', [objectValue(new Map([['nested', stringValue('value')]]))]), /Invalid value for "value" parameter/);
  assert.throws(() => worker.call('missing'), /has no function named "missing"/);
  assert.throws(() => worker.call('bad_return'), /Provider function has no return type/);
  assert.throws(() => worker.call('bad_type'), /JSON/);
  assert.throws(() => worker.call('fail', [stringValue('x')]), /Invalid value for "value" parameter: fixture rejected the value/);
  assert.throws(() => worker.call('fail_unknown'), /fixture rejected without an argument/);
  assert.throws(() => worker.call('fail_bad_index', [stringValue('x')]), /fixture rejected with an unknown argument index/);
  assert.throws(() => worker.call('fail_variadic', [stringValue(','), stringValue('x')]), /Invalid value for "part" parameter/);
  assert.throws(() => worker.call('empty'), /Provider function returned no result/);
  assert.equal(worker.call('changing').value, '1');
  assert.throws(() => worker.call('changing'), /inconsistent results/);

  const events = (await import('node:fs')).readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(events.filter((event) => event.event === 'start').length, 1);
  assert.equal(events.filter((event) => event.event === 'schema').length, 1);

  const missingDirectory = makeDirectory(t, 'missing-provider');
  assert.throws(() => worker.call('echo', [stringValue('x')], missingDirectory), /must be installed to use its functions/);
  await worker.close();
});

test('provider function worker closes a provider whose schema reports errors', { skip }, async (t) => {
  const directory = makeDirectory(t, 'schema-error');
  const trace = join(directory, 'trace.jsonl');
  installProvider(directory);
  const worker = startWorker(t, directory, trace, { TF_FUNCTION_FIXTURE_SCHEMA_ERROR: '1' });
  assert.throws(() => worker.call('echo', [stringValue('x')]), /fixture schema failure/);
  await worker.close();
});

test('provider function worker treats an omitted function map as an empty schema', { skip }, async (t) => {
  const directory = makeDirectory(t, 'empty-schema');
  const trace = join(directory, 'trace.jsonl');
  installProvider(directory);
  const worker = startWorker(t, directory, trace, { TF_FUNCTION_FIXTURE_EMPTY_SCHEMA: '1' });
  assert.throws(() => worker.call('echo', [stringValue('x')]), /has no function named "echo"/);
  await worker.close();
});
