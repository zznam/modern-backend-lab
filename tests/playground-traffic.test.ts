import { describe, expect, it } from 'vitest';
import { replay, type Command } from '../src/playground/model.js';
import { httpCache } from '../src/playground/http-cache.js';
import { connectionPool } from '../src/playground/connection-pool.js';
import { trafficLabs } from '../src/playground/traffic.js';

function command(action: string, args: Command['args'] = {}): Command { return { action, args }; }
function commands(list: (Command | string)[]): Command[] { return list.map(c => typeof c === 'string' ? { action: c } : c); }
function cache(...list: (string | Command)[]) { return replay(httpCache, commands(list)); }
function pool(...list: (string | Command)[]) { return replay(connectionPool, commands(list)); }

it.each(trafficLabs)('$id has nine discoverable operations and a repeatable guided example', lab => {
  expect(new Set(lab.actions.map(a => a.id)).size).toBe(9);
  const result = replay(lab, lab.example);
  expect(result.steps).toHaveLength(lab.example.length);
  expect(replay(lab, lab.example)).toEqual(result);
});

describe('HTTP cache revalidation', () => {
  const vi = { locale: 'vi' };
  it('keeps language variants separate, uses new content on revalidation and honors a variant purge', () => {
    const { steps } = cache('get', command('get', vi), 'publish', 'get', 'revalidate', 'purge', 'cache-only', command('cache-only', vi));
    expect(steps[0].state).toMatchObject({ lastResponse: { originStatus: 200, body: 'In stock' } });
    expect(steps[3].state).toMatchObject({ lastResponse: { originStatus: null, etag: '"en-1"', body: 'In stock' } });
    expect(steps[4].state).toMatchObject({ lastResponse: { originStatus: 200, etag: '"en-2"', body: 'Sold out' } });
    expect(steps[6].state).toMatchObject({ lastResponse: { status: 504, originStatus: null, body: null } });
    expect(steps[7].state).toMatchObject({ lastResponse: { status: 200, originStatus: null, body: 'Còn hàng' } });
  });

  it('distinguishes client and origin 304 responses, with a new freshness window after validation', () => {
    const { steps } = cache('get', 'conditional-get', 'advance', 'cache-only', 'conditional-get', command('advance', { seconds: 4 }),
      command('conditional-get', { etag: '"other"' }));
    expect(steps[1].state).toMatchObject({ lastResponse: { status: 304, originStatus: null, body: null } });
    expect(steps[3].state).toMatchObject({ lastResponse: { status: 504, originStatus: null } });
    expect(steps[4].state).toMatchObject({ entries: { en: { storedAt: 10 } }, lastResponse: { status: 304, originStatus: 304, body: null, age: 0 } });
    expect(steps[6].state).toMatchObject({ lastResponse: { status: 200, originStatus: null, body: 'In stock', age: 4 } });
  });

  it('serves stale on origin errors only through the inclusive window, and recovers when the origin returns', () => {
    const { steps } = cache('get', 'availability', 'get', 'advance', 'get', 'revalidate', command('advance', { seconds: 5 }), 'get',
      command('advance', { seconds: 1 }), 'get', command('availability', { status: 'online' }), 'get');
    expect(steps[2].state).toMatchObject({ lastResponse: { status: 200, originStatus: null } });
    expect(steps[4].state).toMatchObject({ lastResponse: { status: 200, originStatus: 503, age: 10 } });
    expect(steps[5].state).toMatchObject({ lastResponse: { status: 503, body: null } });
    expect(steps[7].state).toMatchObject({ lastResponse: { status: 200, originStatus: 503, age: 15 } });
    expect(steps[9].state).toMatchObject({ lastResponse: { status: 503, etag: null } });
    expect(steps[11].state).toMatchObject({ lastResponse: { status: 200, originStatus: 304, age: 0 } });
  });

  it('applies policy changes on the next origin response and forgets responses marked no-store', () => {
    const { steps } = cache('get', command('policy', { maxAge: 0, staleIfError: 0 }), 'get', 'revalidate', 'cache-only', 'availability', 'get',
      command('availability', { status: 'online' }), command('policy', { storage: 'no-store' }), 'revalidate', 'get', 'cache-only');
    expect(steps[2].state).toMatchObject({ entries: { en: { maxAge: 10 } } });
    expect(steps[4].state).toMatchObject({ lastResponse: { status: 504 } });
    expect(steps[6].state).toMatchObject({ lastResponse: { status: 503 } });
    expect(steps[9].state).not.toHaveProperty('entries.en');
    expect(steps[9].state).toMatchObject({ lastResponse: { status: 200, originStatus: 304, body: 'In stock' } });
    expect(steps[10].state).toMatchObject({ lastResponse: { originStatus: 200 } });
    expect(steps[11].state).toMatchObject({ lastResponse: { status: 504 } });
  });

  it('rejects invalid cache edits and unknown language variants', () => {
    expect(() => cache('purge')).toThrow(/Fetch this variant/);
    expect(() => cache(command('publish', { body: 'In stock' }))).toThrow(/changed response/);
    expect(() => cache(command('get', { locale: '__proto__' }))).toThrow(/listed option/);
    expect(() => cache(command('policy', { maxAge: -1 }))).toThrow(/integer between/);
  });
});

describe('connection pool management', () => {
  const acquire = (client: string, wait = 5) => command('acquire', { client, wait });
  const release = (client: string) => command('release', { client });
  it('reuses prewarmed connections in FIFO order, admits waiters on growth and replaces discarded connections', () => {
    const { steps } = pool('prewarm', acquire('a'), acquire('b'), acquire('c'), acquire('d'), acquire('e'), release('a'), 'resize', 'discard');
    expect(steps[0].state).toMatchObject({ connections: [{ id: 1, client: null }, { id: 2, client: null }] });
    expect(steps[6].state).toMatchObject({ connections: [{ id: 1, client: 'c' }, { id: 2, client: 'b' }], queue: [{ client: 'd' }, { client: 'e' }] });
    expect(steps[7].state).toMatchObject({ connections: [{ client: 'c' }, { client: 'b' }, { client: 'd' }], queue: [{ client: 'e' }] });
    expect(steps[8].state).toMatchObject({ connections: [{ id: 2, client: 'b' }, { id: 3, client: 'd' }, { id: 4, client: 'e' }], queue: [] });
  });

  it('cancels, times out at the exact deadline and gives zero-wait borrowers an immediate outcome', () => {
    const { steps } = pool(acquire('a', 0), acquire('b'), acquire('c', 4), acquire('d', 5), acquire('e', 6), acquire('f', 0),
      command('cancel', { client: 'c' }), 'advance', release('b'));
    expect(steps[5].state).toMatchObject({ timedOut: 1, queue: [{ client: 'c' }, { client: 'd' }, { client: 'e' }] });
    expect(steps[7].state).toMatchObject({ timedOut: 2, queue: [{ client: 'e' }] });
    expect(steps[8].state).toMatchObject({ connections: [{ client: 'a' }, { client: 'e' }], queue: [] });
  });

  it('shrinks around active clients and serves waiters after excess connections retire', () => {
    const { steps } = pool('resize', command('prewarm', { count: 3 }), acquire('a'), acquire('b'), command('resize', { capacity: 1 }),
      acquire('c'), release('a'), release('b'));
    expect(steps[4].state).toMatchObject({ capacity: 1, connections: [{ client: 'a' }, { client: 'b' }] });
    expect(steps[6].state).toMatchObject({ connections: [{ id: 2, client: 'b' }], queue: [{ client: 'c' }] });
    expect(steps[7].state).toMatchObject({ connections: [{ id: 2, client: 'c' }], queue: [] });
  });

  it('measures idle age from last release and drains outstanding work to closure', () => {
    const { steps } = pool('prewarm', acquire('a'), 'advance', release('a'), 'reap', acquire('b'), acquire('c'), acquire('d'),
      'drain', command('discard', { connection: 1 }), release('c'));
    expect(steps[4].state).toMatchObject({ connections: [{ id: 1, client: null, idleSince: 5 }] });
    expect(steps[8].state).toMatchObject({ phase: 'draining', queue: [], connections: [{ client: 'b' }, { client: 'c' }] });
    expect(steps[10].state).toMatchObject({ phase: 'closed', connections: [] });
    expect(pool('prewarm', 'drain').state).toMatchObject({ phase: 'closed', connections: [] });
  });

  it('enforces queue and capacity bounds, client identity and drain admission', () => {
    const saturated = Array.from({ length: 10 }, (_, i) => acquire(`c${i}`));
    expect(() => pool(...saturated, acquire('late'))).toThrow(/queue is full/);
    expect(() => pool(...saturated, acquire('c9'))).toThrow(/already holds or awaits/);
    expect(() => pool('acquire', 'acquire')).toThrow(/already holds or awaits/);
    expect(() => pool('prewarm', 'prewarm')).toThrow(/exceeds available/);
    expect(() => pool('release')).toThrow(/does not hold/);
    expect(() => pool('cancel')).toThrow(/no queued/);
    expect(() => pool('discard')).toThrow(/open connection ID/);
    expect(() => pool('drain', 'acquire')).toThrow(/stopped accepting/);
    expect(() => pool('drain', 'resize')).toThrow(/stopped accepting/);
  });
});
