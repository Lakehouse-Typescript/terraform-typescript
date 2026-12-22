import { parentPort, workerData } from 'node:worker_threads';

await import(new URL('../../dist/providers/function-worker.js', import.meta.url));

parentPort.on('message', ({ request, signal }) => {
  if (request.operation !== 'close') return;
  const timer = setInterval(() => {
    if (Atomics.load(signal, 0) !== 1) return;
    clearInterval(timer);
    workerData.port.close();
    parentPort.close();
  }, 1);
});
