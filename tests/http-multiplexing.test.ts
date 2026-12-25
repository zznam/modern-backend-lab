import http from 'node:http';
import http2 from 'node:http2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { measureMultiplexing } from '../src/01-runtime-systems/protocols/http-multiplexing.js';

afterEach(() => { vi.restoreAllMocks(); });
const servers = () => process.getActiveResourcesInfo().filter(name => name === 'TCPServerWrap').length;

describe('HTTP multiplexing measurement', () => {
  it('delays fast responses on one HTTP/1.1 connection but not on HTTP/2', async () => {
    const before = servers();
    const [one, six, multiplexed] = await measureMultiplexing(300);
    expect(one.completions[0].path).toBe('/slow');
    expect(six.completions.at(-1)!.path).toBe('/slow');
    expect(multiplexed.completions.at(-1)!.path).toBe('/slow');
    expect([one.connections, six.connections, multiplexed.connections]).toEqual([1, 6, 1]);
    for (const run of [one, six, multiplexed]) expect(run.completions).toHaveLength(6);
    await expect.poll(servers).toBe(before); // handles close just after the callback
  });
  it('closes both servers when a measurement fails', async () => {
    const before = servers();
    const created: http.Server[] = [];
    const create = http.createServer.bind(http);
    vi.spyOn(http, 'createServer').mockImplementation(((...args: Parameters<typeof create>) => { const server = create(...args); created.push(server); return server; }) as typeof http.createServer);
    vi.spyOn(http2, 'connect').mockImplementation(() => { throw new Error('no session'); });
    await expect(measureMultiplexing(1)).rejects.toThrow('no session');
    expect(created[0].listening).toBe(false);
    await expect.poll(servers).toBe(before); // handles close just after the callback
  });
});
