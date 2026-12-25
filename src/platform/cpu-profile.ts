import { Session } from 'node:inspector/promises';
import { randomUUID } from 'node:crypto';
import { readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const owned = /^mbl-cpu-\d{13}-[a-f0-9-]{36}\.cpuprofile$/;

/** One capture per process, including the time spent saving and rotating. */
export function cpuProfiler(directory: string, durationMs = 10_000) {
  let active = false;
  return async function capture(): Promise<string | undefined> {
    if (active) return;
    active = true;
    try {
      const session = new Session();
      session.connect();
      const { profile } = await (async () => {
        try {
          await session.post('Profiler.enable');
          await session.post('Profiler.start');
          await delay(durationMs);
          return await session.post('Profiler.stop');
        } finally {
          session.disconnect();
        }
      })();
      const file = join(directory, `mbl-cpu-${Date.now()}-${randomUUID()}.cpuprofile`);
      await writeFile(file, JSON.stringify(profile), { flag: 'wx', mode: 0o600 });
      const profiles = (await readdir(directory)).filter(name => owned.test(name)).sort();
      for (const stale of profiles.slice(0, -3)) await unlink(join(directory, stale));
      return file;
    } finally {
      active = false;
    }
  };
}
