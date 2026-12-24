import assert from 'node:assert/strict';
import test from 'node:test';
import { ProviderEphemeralLease } from '../dist/providers/ephemeral.js';

function connection(handler) {
  const calls = [];
  return {
    calls,
    value: {
      call: async (method, request) => {
        calls.push({ method, request });
        return handler(method, request);
      },
    },
  };
}

const waitForRenewal = () => new Promise((resolve) => setTimeout(resolve, 15));

test('ephemeral leases skip invalid renewal times and close once', async () => {
  const client = connection(() => ({ diagnostics: ['closed'] }));
  const diagnostics = [];
  for (const renewAt of [undefined, null, [], { seconds: 'invalid' }, { nanos: Infinity }, { seconds: Number.MAX_VALUE }]) {
    const lease = new ProviderEphemeralLease(client.value, 'example_token', (value) => diagnostics.push(value), Buffer.from('initial'), renewAt);
    await lease.ensureHealthy();
    await lease.close();
    await lease.close();
  }

  assert.equal(client.calls.length, 6);
  assert.ok(client.calls.every((call) => call.method === 'closeEphemeralResource'));
  assert.equal(diagnostics.length, 6);
});

test('ephemeral leases renew private state, report diagnostics, and close active timers', async () => {
  const client = connection((method) => method === 'renewEphemeralResource'
    ? { private: Buffer.from('renewed'), diagnostics: ['renewed'] }
    : { diagnostics: ['closed'] });
  const diagnostics = [];
  const lease = new ProviderEphemeralLease(
    client.value,
    'example_token',
    (value) => diagnostics.push(value),
    Buffer.from('initial'),
    { seconds: 0 },
  );
  await waitForRenewal();
  await lease.ensureHealthy();
  await lease.close();

  assert.deepEqual(client.calls.map((call) => call.method), ['renewEphemeralResource', 'closeEphemeralResource']);
  assert.equal(client.calls[0].request.private.toString(), 'initial');
  assert.equal(client.calls[1].request.private.toString(), 'renewed');
  assert.deepEqual(diagnostics, [['renewed'], ['closed']]);

  const future = new ProviderEphemeralLease(
    client.value, 'example_token', () => undefined, Buffer.alloc(0),
    { seconds: Date.now() / 1000 + 2_000_000 },
  );
  await future.close();
  assert.equal(client.calls.at(-1).method, 'closeEphemeralResource');
});

test('does not reschedule a renewal while close waits for it', async () => {
  let finishRenewal;
  const client = connection((method) => method === 'renewEphemeralResource'
    ? new Promise((resolve) => { finishRenewal = resolve; })
    : { diagnostics: [] });
  const lease = new ProviderEphemeralLease(client.value, 'example_token', () => undefined, Buffer.alloc(0), { seconds: 0 });
  await waitForRenewal();
  assert.equal(typeof finishRenewal, 'function');

  const closing = lease.close();
  finishRenewal({ private: Buffer.from('renewed'), diagnostics: [], renew_at: { seconds: 60 } });
  await closing;

  assert.deepEqual(client.calls.map((call) => call.method), ['renewEphemeralResource', 'closeEphemeralResource']);
});

test('ephemeral renewal failures remain observable and close still releases the lease', async () => {
  const failure = new Error('renewal failed');
  const client = connection((method) => {
    if (method === 'renewEphemeralResource') throw failure;
    return { diagnostics: ['closed'] };
  });
  const lease = new ProviderEphemeralLease(client.value, 'example_token', () => undefined, Buffer.alloc(0), { seconds: 0 });
  await waitForRenewal();
  await assert.rejects(lease.ensureHealthy(), failure);
  await assert.rejects(lease.close(), failure);
  assert.deepEqual(client.calls.map((call) => call.method), ['renewEphemeralResource', 'closeEphemeralResource']);
});
