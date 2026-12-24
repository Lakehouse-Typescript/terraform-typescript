import assert from 'node:assert/strict';
import test from 'node:test';
import { bytes, dynamicMessage, hasDeferredResult } from '../dist/operations/provider-protocol-values.js';

test('normalizes provider dynamic message payloads and byte values', () => {
  const msgpack = Buffer.from([0x91, 0x01]);
  const json = new Uint8Array([0x7b, 0x7d]);

  assert.equal(bytes(msgpack), msgpack);
  assert.deepEqual(bytes(json), Buffer.from(json));
  assert.equal(bytes(undefined).length, 0);
  assert.deepEqual(dynamicMessage({ msgpack }, 'missing payload'), { msgpack });
  assert.deepEqual(dynamicMessage({ json }, 'missing payload'), { json: Buffer.from(json) });
  assert.throws(() => dynamicMessage(undefined, 'missing payload'), /missing payload/u);
  assert.throws(() => dynamicMessage([], 'missing payload'), /missing payload/u);
  assert.throws(() => dynamicMessage({ msgpack: Buffer.alloc(0), json: new Uint8Array(0) }, 'missing payload'), /missing payload/u);
});

test('recognizes non-empty provider deferred responses', () => {
  assert.equal(hasDeferredResult(undefined), false);
  assert.equal(hasDeferredResult(null), false);
  assert.equal(hasDeferredResult([]), false);
  assert.equal(hasDeferredResult({}), false);
  assert.equal(hasDeferredResult({ reason: 'pending' }), true);
});
