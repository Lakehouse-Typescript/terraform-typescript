import assert from 'node:assert/strict';
import test from 'node:test';
import { runDependencyTasks, WorkLimit } from '../dist/operations/dependency-execution.js';

const task = (key, ...dependencies) => ({ key, dependencies });
const run = (tasks, parallelism, execute) => runDependencyTasks({
  tasks, parallelism, key: (item) => item.key, dependencies: (item) => item.dependencies, execute,
});
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const turn = () => new Promise((resolve) => setImmediate(resolve));

test('dependency tasks respect dependencies and the concurrency limit', async () => {
  const gates = new Map(['a', 'b', 'c', 'd'].map((key) => [key, deferred()]));
  const started = [];
  const done = run([task('d', 'b', 'c'), task('c', 'a'), task('a', 'external'), task('b')], 2, async ({ key }) => {
    started.push(key);
    await gates.get(key).promise;
  });
  await turn();
  assert.deepEqual(started, ['a', 'b']);
  gates.get('a').resolve();
  await turn();
  assert.deepEqual(started, ['a', 'b', 'c']);
  gates.get('c').resolve();
  await turn();
  assert.deepEqual(started, ['a', 'b', 'c']);
  gates.get('b').resolve();
  await turn();
  assert.deepEqual(started, ['a', 'b', 'c', 'd']);
  gates.get('d').resolve();
  await done;
});

test('dependency tasks drain running work after failure and stop scheduling', async () => {
  const gate = deferred();
  const started = [];
  let settled = false;
  const done = run([task('fail'), task('running'), task('later', 'running')], 2, async ({ key }) => {
    started.push(key);
    if (key === 'fail') throw new Error('failed');
    if (key === 'running') await gate.promise;
  });
  const outcome = done.catch((error) => { settled = true; return error; });
  await turn();
  assert.deepEqual(started, ['fail', 'running']);
  assert.equal(settled, false);
  gate.resolve();
  assert.match((await outcome).message, /failed/);
  assert.deepEqual(started, ['fail', 'running']);
  await assert.rejects(run([task('only')], 1, async () => { throw new Error('single failure'); }), /single failure/);
});

test('dependency tasks report cycles, duplicate keys and invalid limits', async () => {
  const execute = async () => {};
  await assert.rejects(run([task('a', 'b'), task('b', 'a')], 2, execute), /cycle/);
  await assert.rejects(run([task('a'), task('a')], 2, execute), /Duplicate/);
  await assert.rejects(run([], 0, execute), /positive integer/);
  await run([], 1, execute);
});

test('shared work limit releases slots after errors', async () => {
  assert.throws(() => new WorkLimit(0), /positive integer/);
  const limit = new WorkLimit(1);
  const gate = deferred();
  const started = [];
  const first = limit.run(async () => { started.push('first'); await gate.promise; throw new Error('failed'); });
  const failure = assert.rejects(first, /failed/);
  const second = limit.run(async () => { started.push('second'); return 42; });
  await turn();
  assert.deepEqual(started, ['first']);
  gate.resolve();
  await failure;
  assert.equal(await second, 42);
  assert.deepEqual(started, ['first', 'second']);
});
