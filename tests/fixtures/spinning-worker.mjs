import { parentPort, BroadcastChannel } from 'node:worker_threads';

parentPort.on('message', ({ params }) => {
  if (params.onCallDoctors === 4) {
    const ready = new BroadcastChannel('lab-spin-start');
    ready.postMessage('spinning');
    for (;;) { /* only the worker deadline can interrupt this fixture */ }
  }
  parentPort.postMessage({ ok: true, data: 'replacement' });
});
