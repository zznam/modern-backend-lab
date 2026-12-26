import { Worker } from 'node:worker_threads';

const entry = import.meta.url.endsWith('.ts')
  ? new URL('./lab-worker.ts', import.meta.url)
  : new URL('./lab-worker.js', import.meta.url);

/** The runner owns admission. A worker handles at most one computation at a time. */
export class LabWorkers {
  private readonly all = new Set<Worker>();
  private readonly idle = new Set<Worker>();
  private closed = false;

  constructor(private readonly limit: number, private readonly url = entry) {}

  private acquire(): Worker {
    if (this.closed) throw new Error('Lab workers closed');
    const spare = this.idle.values().next().value;
    if (spare) {
      this.idle.delete(spare);
      spare.ref();
      return spare;
    }
    if (this.all.size >= this.limit) throw new Error('Lab worker capacity exhausted');
    const worker = new Worker(this.url, {
      execArgv: this.url.pathname.endsWith('.ts') ? ['--import', 'tsx/esm'] : [],
    });
    this.all.add(worker);
    const forget = () => {
      this.all.delete(worker);
      this.idle.delete(worker);
    };
    worker.once('exit', forget);
    worker.once('error', forget);
    return worker;
  }

  async run(id: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    const worker = this.acquire();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener('abort', abort);
        worker.off('message', message);
        worker.off('error', fail);
        worker.off('exit', exit);
      };
      const fail = (error: unknown) => {
        cleanup();
        reject(error);
      };
      const exit = (code: number) => fail(new Error('Lab worker exited with code ' + code));
      const abort = () => {
        cleanup();
        // Keep the runner slot until the spinning thread has actually stopped.
        void worker.terminate().then(() => reject(signal.reason), reject);
      };
      const message = (reply: { ok: boolean; data?: unknown; error?: unknown }) => {
        cleanup();
        this.idle.add(worker);
        worker.unref();
        if (reply.ok) resolve(reply.data);
        else reject(reply.error);
      };
      signal.addEventListener('abort', abort, { once: true });
      worker.once('message', message);
      worker.once('error', fail);
      worker.once('exit', exit);
      try { worker.postMessage({ id, params }); }
      catch (error) { message({ ok: false, error }); }
    });
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.all].map(worker => worker.terminate()));
  }
}
